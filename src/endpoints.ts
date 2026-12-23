import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from './audit.ts';
import { endpointSocialStats } from './community.ts';
import { transaction } from './db.ts';
import { assertNotReadOnly, getEmergencyControls } from './emergency.ts';
import { HttpError, json, readJson } from './http.ts';
import { accessibleModels } from './models.ts';
import {
  createInitialQuota, DEFAULT_QUOTA, deleteTargetQuotas, handleQuotaRoutes,
  listQuotaProfiles, resolveEffectiveQuota, syncEndpointVisibility,
} from './quotas.ts';
import { disconnectEndpoint, drainWorker, relayStats } from './relay.ts';
import type { Context, EffectiveQuota, Endpoint, Model, User } from './types.ts';

const reportReasons = new Set(['impersonation', 'malicious_output', 'privacy_violation', 'spam', 'other']);

export function initEndpoints(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS endpoints (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), model TEXT NOT NULL UNIQUE,
      upstream TEXT NOT NULL, profile TEXT NOT NULL, context INTEGER NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('private','public')),
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS endpoint_owner ON endpoints(owner_id);
    CREATE TABLE IF NOT EXISTS endpoint_access (
      endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(endpoint_id,user_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS model_registry (
      model TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('community','operator')),
      endpoint_id TEXT,
      owner_id TEXT NOT NULL,
      upstream TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      retired_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS abuse_reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL REFERENCES users(id),
      endpoint_id TEXT REFERENCES endpoints(id) ON DELETE SET NULL,
      model TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('impersonation','malicious_output','privacy_violation','spam','other')),
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','dismissed')),
      resolution TEXT NOT NULL DEFAULT '',
      resolved_by TEXT REFERENCES users(id),
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS abuse_reports_status ON abuse_reports(status, created_at DESC);
  `);
  const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('endpoints')").all().map(r => String(r.name)));
  if (!cols.has('revision')) db.exec('ALTER TABLE endpoints ADD COLUMN revision TEXT');
  if (!cols.has('suspended')) db.exec('ALTER TABLE endpoints ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('suspended_reason')) db.exec("ALTER TABLE endpoints ADD COLUMN suspended_reason TEXT NOT NULL DEFAULT ''");
  if (!cols.has('suspended_at')) db.exec('ALTER TABLE endpoints ADD COLUMN suspended_at INTEGER');
  if (!cols.has('routing_version')) db.exec('ALTER TABLE endpoints ADD COLUMN routing_version INTEGER NOT NULL DEFAULT 1');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('api_keys') WHERE name='endpoint_id'").get()) {
    // A deleted endpoint must never turn a scoped key into a global one.
    db.exec('ALTER TABLE api_keys ADD COLUMN endpoint_id TEXT; CREATE INDEX endpoint_keys ON api_keys(endpoint_id)');
  }
  // Backfill permanent model registry for existing endpoints and operator models.
  db.exec(`
    INSERT OR IGNORE INTO model_registry(model,kind,endpoint_id,owner_id,upstream,created_at,retired_at)
    SELECT model, 'community', id, owner_id, upstream, created_at, NULL FROM endpoints;
    INSERT OR IGNORE INTO model_registry(model,kind,endpoint_id,owner_id,upstream,created_at,retired_at)
    SELECT id, 'operator', NULL, 'operator', upstream, 0, NULL FROM models;
  `);
}

const select = `SELECT e.id, e.owner_id AS ownerId, u.email AS owner, u.publisher_handle AS publisherHandle,
  u.verified_publisher AS verifiedPublisher,
  e.model, e.upstream, e.revision, e.profile, e.context, e.visibility, e.enabled,
  e.suspended, e.suspended_reason AS suspendedReason, e.routing_version AS routingVersion,
  e.created_at AS createdAt
  FROM endpoints e JOIN users u ON e.owner_id=u.id`;

export function ownerDisplay(email: string, publisherHandle?: string | null): string {
  if (email === 'local@operator.invalid') return 'Local operator';
  if (email.endsWith('@deleted.invalid')) return 'Deleted account';
  if (publisherHandle) return '@' + publisherHandle;
  if (email.endsWith('@accounts.invalid')) return '@' + email.split('@')[0];
  return 'Community member';
}

export function hasPublisherConsent(ctx: Context, user: User, publisherId: string): boolean {
  if (publisherId === user.id) return true;
  if (user.communityConsentAt != null) return true;
  return !!ctx.db.prepare('SELECT 1 FROM community_consents WHERE user_id=? AND publisher_id=?')
    .get(user.id, publisherId);
}

function endpoint(row: Record<string, unknown>): Endpoint {
  const email = String(row.owner);
  const publisherHandle = row.publisherHandle == null ? null : String(row.publisherHandle);
  return {
    id: String(row.id), ownerId: String(row.ownerId), owner: ownerDisplay(email, publisherHandle),
    verifiedPublisher: !!row.verifiedPublisher,
    model: String(row.model), upstream: String(row.upstream),
    revision: row.revision == null ? null : String(row.revision),
    profile: row.profile as Model['profile'],
    context: Number(row.context), visibility: row.visibility as Endpoint['visibility'],
    enabled: !!row.enabled, suspended: !!row.suspended, suspendedReason: String(row.suspendedReason ?? ''),
    routingVersion: Number(row.routingVersion ?? 1), createdAt: Number(row.createdAt),
  };
}

function missing(): never {
  throw new HttpError(404, 'endpoint_not_found', 'Endpoint not found.');
}

// Strict owner-only control. Administrators cannot edit, share, or attach workers to another user's endpoint.
export function owned(ctx: Context, user: User, id: string) {
  const row = ctx.db.prepare(select + ' WHERE e.id=? AND e.owner_id=?').get(id, user.id);
  if (!row) missing();
  const ep = endpoint(row);
  return { ...ep, quotas: listQuotaProfiles(ctx.db, 'endpoint', ep.id) };
}

// Strict privacy: private endpoints are accessible ONLY to their owner and accounts granted a quota profile.
// Administrators never receive implicit inference or discovery access to private endpoints.
export function accessibleWithQuota(
  ctx: Context,
  user: User | null,
  model?: string,
  scope?: string | null,
): { endpoint: Endpoint; quota: EffectiveQuota }[] {
  const actor = user?.id ?? '';
  const params: (string | number)[] = [actor, actor];
  let sql = select + ` WHERE e.enabled=1 AND e.suspended=0 AND u.enabled=1 AND u.deleted_at IS NULL
    AND (EXISTS (SELECT 1 FROM quota_profiles q WHERE q.owner_kind='endpoint' AND q.target_id=e.id AND q.visibility='public')
      OR e.owner_id=?
      OR EXISTS (SELECT 1 FROM quota_grants g WHERE g.owner_kind='endpoint' AND g.target_id=e.id AND g.user_id=?))`;
  if (model !== undefined) {
    sql += ' AND e.model=?';
    params.push(model);
  }
  if (scope) {
    sql += ' AND e.id=?';
    params.push(scope);
  }
  const out: { endpoint: Endpoint; quota: EffectiveQuota }[] = [];
  for (const row of ctx.db.prepare(sql + ' ORDER BY e.model').all(...params)) {
    const ep = endpoint(row);
    const quota = resolveEffectiveQuota(ctx.db, 'endpoint', ep.id, ep.context, user, !!user && ep.ownerId === user.id);
    if (!quota) continue;
    out.push({ endpoint: ep, quota });
  }
  return out;
}

export function accessible(ctx: Context, user: User | null, model?: string, scope?: string | null): Endpoint[] {
  return accessibleWithQuota(ctx, user, model, scope).map(entry => entry.endpoint);
}

export function catalog(ctx: Context, user: User | null) {
  const emergency = getEmergencyControls(ctx);
  const social = endpointSocialStats(ctx, user);
  const entries = accessibleWithQuota(ctx, user).map(({ endpoint: item, quota }) => {
    const stats = emergency.communityPaused || emergency.inferencePaused
      ? { online: 0, active: 0, available: 0 }
      : relayStats(ctx, item.id);
    const feedback = social.get(item.id) ?? { likes: 0, dislikes: 0, commentCount: 0, myVote: 0 as const };
    return {
      id: item.id, model: item.model, context: quota.context, modelContext: item.context, profile: item.profile,
      visibility: item.visibility, source: 'community' as const, trustTier: 'community' as const,
      publisher: item.owner ?? 'Community member', ownerId: item.ownerId,
      verifiedPublisher: !!item.verifiedPublisher, modelRevision: item.revision,
      routingVersion: item.routingVersion,
      quota,
      privacyNotice: 'Third-party community host receives your prompts, images, code and tool definitions.',
      paused: emergency.communityPaused || emergency.inferencePaused,
      ...feedback,
      ...stats,
    };
  });
  return [
    ...accessibleModels(ctx, user).map(({ model: item, quota }) => ({
      id: null, model: item.id, context: quota.context, modelContext: item.context, profile: item.profile,
      visibility: item.visibility ?? ('public' as const), source: 'operator' as const, trustTier: 'operator' as const,
      publisher: 'Site operator', ownerId: null, verifiedPublisher: true,
      modelRevision: null, routingVersion: 1,
      quota,
      privacyNotice: 'Processed on site operator infrastructure.',
      paused: emergency.inferencePaused,
    })),
    ...entries,
  ];
}

function invalid(): never {
  throw new HttpError(400, 'invalid_endpoint', 'Check the model IDs, revision, context size, profile and visibility.');
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(value)
    && !value.split('/').some(part => !part || part === '..' || part === '.');
}

function validRevision(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value.trim())) {
    throw new HttpError(400, 'invalid_revision', 'Model revision must be a 40-character lowercase hexadecimal Git commit SHA.');
  }
  return value.trim();
}

function options(input: Record<string, unknown>): {
  profile: Model['profile'];
  context: number;
  visibility: Endpoint['visibility'];
  enabled: boolean;
} {
  const { profile, context, enabled, visibility } = input;
  if (profile !== 'openai' && profile !== 'qwen' && profile !== 'deepseek') invalid();
  if (typeof context !== 'number' || !Number.isInteger(context) || context < 128 || context > 16_777_216) invalid();
  if (typeof enabled !== 'boolean') invalid();
  if (visibility !== 'public' && visibility !== 'private') invalid();
  return { profile, context, visibility, enabled };
}

export async function endpointRoute(ctx: Context, user: User, request: Request, ip = '') {
  const { db } = ctx;
  const { pathname } = new URL(request.url);
  const match = /^\/api\/fleet\/endpoints(?:\/([^/]+)(?:\/(drain|access|quotas)(?:\/([^/]+))?)?)?$/.exec(pathname);
  if (!match) missing();
  const [, id, sub, itemId] = match;
  const { method } = request;
  if (method !== 'GET') assertNotReadOnly(ctx, user.admin);

  if (!id && method === 'GET') {
    const rows = db.prepare(select + ' WHERE e.owner_id=? ORDER BY e.created_at DESC').all(user.id);
    return json({
      endpoints: rows.map(row => {
        const ep = endpoint(row);
        return { ...ep, quotas: listQuotaProfiles(db, 'endpoint', ep.id) };
      }),
    });
  }
  if (!id && method === 'POST') {
    const body = await readJson(request);
    const allowedFields = new Set([
      'model', 'upstream', 'revision', 'profile', 'context', 'visibility', 'enabled',
      'quotaName', 'dailyTokens', 'requestsPerMinute', 'concurrency', 'quotaContext',
    ]);
    if (Object.keys(body).some(k => !allowedFields.has(k))) invalid();
    const { model, upstream } = body;
    if (!validName(model) || !validName(upstream)) invalid();
    const revision = validRevision(body.revision);
    const { profile, context, visibility, enabled } = options(body);
    if (db.prepare('SELECT 1 FROM model_registry WHERE model=? UNION ALL SELECT 1 FROM endpoints WHERE model=? UNION ALL SELECT 1 FROM models WHERE id=?')
      .get(model, model, model)) {
      throw new HttpError(409, 'model_conflict', 'This model ID is already in use or permanently retired.');
    }
    if (Number(db.prepare('SELECT COUNT(*) AS n FROM endpoints WHERE owner_id=?').get(user.id)!.n) >= 100) {
      throw new HttpError(409, 'endpoint_limit', 'This account already owns 100 endpoints.');
    }
    const created = randomUUID();
    const now = Date.now();
    transaction(db, () => {
      db.prepare(`INSERT INTO endpoints(id,owner_id,model,upstream,revision,profile,context,visibility,enabled,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(created, user.id, model, upstream, revision, profile, context, visibility, +enabled, now);
      db.prepare(`INSERT INTO model_registry(model,kind,endpoint_id,owner_id,upstream,created_at,retired_at)
        VALUES(?,'community',?,?,?,?,NULL)`).run(model, created, user.id, upstream, now);
      createInitialQuota(db, 'endpoint', created, {
        name: typeof body.quotaName === 'string' && body.quotaName.trim() ? body.quotaName.trim() : DEFAULT_QUOTA.name,
        visibility,
        dailyTokens: typeof body.dailyTokens === 'number' ? body.dailyTokens : DEFAULT_QUOTA.dailyTokens,
        requestsPerMinute: typeof body.requestsPerMinute === 'number' ? body.requestsPerMinute : DEFAULT_QUOTA.requestsPerMinute,
        concurrency: typeof body.concurrency === 'number' ? body.concurrency : DEFAULT_QUOTA.concurrency,
        context: typeof body.quotaContext === 'number' ? body.quotaContext : context,
      });
      recordAudit(ctx, user.id, 'Endpoint created', model, { visibility, upstream, revision: revision ?? '' }, ip);
    });
    return json({ endpoint: owned(ctx, user, created) }, 201);
  }
  if (!id) missing();
  const current = owned(ctx, user, id);

  if (sub === 'quotas' || sub === 'access') {
    return handleQuotaRoutes(
      ctx, user, 'endpoint', id, current.model, current.context, current.ownerId,
      sub, itemId, request, ip, ownerDisplay,
      () => { db.prepare('UPDATE endpoints SET routing_version=routing_version+1 WHERE id=?').run(id); },
    );
  }

  const body = method === 'PATCH' || method === 'POST' ? await readJson(request) : {};
  if (sub === 'drain' && !itemId && method === 'PATCH') {
    const { draining } = body;
    if (typeof draining !== 'boolean' || Object.keys(body).length !== 1) invalid();
    const targets = db.prepare('SELECT id FROM workers WHERE endpoint_id=? AND draining<>?').all(id, +draining);
    transaction(db, () => {
      for (const item of targets) drainWorker(ctx, user, String(item.id), draining);
      recordAudit(ctx, user.id, draining ? 'Fleet drained' : 'Fleet resumed', current.model, undefined, ip);
    });
    return json({ ok: true, changed: targets.length });
  }
  if (sub) missing();
  if (method === 'PATCH') {
    const fields = Object.keys(body);
    if (!fields.length || fields.some(field => !['profile', 'context', 'visibility', 'enabled'].includes(field))) invalid();
    const { profile, context, visibility, enabled } = options({ ...current, ...body });
    transaction(db, () => {
      if (body.visibility === 'private') {
        db.prepare("UPDATE quota_profiles SET visibility='private' WHERE owner_kind='endpoint' AND target_id=?").run(id);
      } else if (body.visibility === 'public') {
        const hasPub = db.prepare("SELECT 1 FROM quota_profiles WHERE owner_kind='endpoint' AND target_id=? AND visibility='public' LIMIT 1").get(id);
        if (!hasPub) {
          db.prepare(`UPDATE quota_profiles SET visibility='public' WHERE id=(
            SELECT id FROM quota_profiles WHERE owner_kind='endpoint' AND target_id=? ORDER BY created_at ASC LIMIT 1
          )`).run(id);
        }
      }
      const nextVis = body.visibility !== undefined ? syncEndpointVisibility(db, id) : visibility;
      db.prepare('UPDATE endpoints SET profile=?, context=?, visibility=?, enabled=?, routing_version=routing_version+1 WHERE id=?')
        .run(profile, context, nextVis, +enabled, id);
      recordAudit(ctx, user.id, 'Endpoint updated', current.model, { visibility: nextVis, enabled }, ip);
    });
    return json({ endpoint: owned(ctx, user, id) });
  }
  if (method === 'DELETE') {
    if (db.prepare('SELECT 1 FROM workers WHERE endpoint_id=?').get(id)) {
      throw new HttpError(409, 'workers_attached', 'Drain and remove all attached workers before deleting it.');
    }
    const now = Date.now();
    transaction(db, () => {
      db.prepare('UPDATE api_keys SET revoked_at=? WHERE endpoint_id=? AND revoked_at IS NULL').run(now, id);
      db.prepare('UPDATE model_registry SET retired_at=? WHERE model=?').run(now, current.model);
      deleteTargetQuotas(db, 'endpoint', id);
      db.prepare('DELETE FROM endpoints WHERE id=?').run(id);
      recordAudit(ctx, user.id, 'Endpoint deleted (model ID retired)', current.model, undefined, ip);
    });
    return json({ ok: true });
  }
  missing();
}

export async function reportRoute(ctx: Context, user: User, request: Request, ip = '') {
  const body = await readJson(request);
  const keys = Object.keys(body);
  if (!keys.length || keys.some(k => !['model', 'reason', 'details'].includes(k))) {
    throw new HttpError(400, 'invalid_report', 'Specify the model, reason, and optional details.');
  }
  const modelName = typeof body.model === 'string' ? body.model.trim() : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  const details = typeof body.details === 'string' ? body.details.trim() : '';
  if (!modelName || !reportReasons.has(reason) || details.length > 500) {
    throw new HttpError(400, 'invalid_report', 'Select a valid model and abuse reason (details max 500 chars).');
  }
  const [target] = accessible(ctx, user, modelName);
  if (!target) throw new HttpError(404, 'model_not_found', 'Accessible community model not found.');
  const recent = Number(ctx.db.prepare('SELECT COUNT(*) AS n FROM abuse_reports WHERE reporter_id=? AND created_at>?')
    .get(user.id, Date.now() - 3_600_000)!.n);
  if (recent >= 10) throw new HttpError(429, 'report_limit', 'Too many reports submitted this hour. Try again later.', 3600);
  const id = randomUUID();
  ctx.db.prepare(`INSERT INTO abuse_reports(id,reporter_id,endpoint_id,model,reason,details,status,created_at)
    VALUES(?,?,?,?,?,?,'open',?)`).run(id, user.id, target.id, target.model, reason, details, Date.now());
  recordAudit(ctx, user.id, 'Abuse report filed', target.model, { reason, reportId: id }, ip);
  return json({ id, status: 'open' }, 201);
}

export async function moderationRoute(ctx: Context, user: User, request: Request, ip = '') {
  if (!user.admin || !user.enabled) throw new HttpError(403, 'admin_required', 'Administrator access required.');
  const { pathname } = new URL(request.url);
  const { method } = request;

  // Moderation lists ONLY public endpoints or endpoints with an abuse report (never browsing private un-reported endpoints).
  if (pathname === '/api/admin/moderation/endpoints' && method === 'GET') {
    const rows = ctx.db.prepare(`SELECT e.id, e.owner_id AS ownerId, u.email AS owner, u.publisher_handle AS publisherHandle,
      u.verified_publisher AS verifiedPublisher,
      e.model, e.upstream, e.revision, e.visibility, e.enabled, e.suspended, e.suspended_reason AS suspendedReason,
      e.created_at AS createdAt,
      (SELECT COUNT(*) FROM abuse_reports r WHERE r.endpoint_id=e.id AND r.status='open') AS openReports
      FROM endpoints e JOIN users u ON u.id=e.owner_id
      WHERE e.visibility='public' OR e.suspended=1 OR EXISTS (SELECT 1 FROM abuse_reports r WHERE r.endpoint_id=e.id)
      ORDER BY openReports DESC, e.created_at DESC`).all();
    return json({
      endpoints: rows.map(row => ({
        id: String(row.id), ownerId: String(row.ownerId),
        owner: ownerDisplay(String(row.owner), row.publisherHandle == null ? null : String(row.publisherHandle)),
        verifiedPublisher: !!row.verifiedPublisher, model: String(row.model), upstream: String(row.upstream),
        revision: row.revision == null ? null : String(row.revision),
        visibility: String(row.visibility), enabled: !!row.enabled,
        suspended: !!row.suspended, suspendedReason: String(row.suspendedReason ?? ''),
        openReports: Number(row.openReports),
        createdAt: Number(row.createdAt),
        ...relayStats(ctx, String(row.id)),
      })),
    });
  }

  const suspendMatch = /^\/api\/admin\/moderation\/endpoints\/([^/]+)\/suspend$/.exec(pathname);
  if (suspendMatch && method === 'POST') {
    const id = suspendMatch[1];
    const body = await readJson(request);
    if (typeof body.suspended !== 'boolean' || Object.keys(body).some(k => k !== 'suspended' && k !== 'reason')) {
      throw new HttpError(400, 'invalid_request', 'Provide suspended status and reason.');
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (body.suspended && (reason.length < 3 || reason.length > 240)) {
      throw new HttpError(400, 'reason_required', 'Provide a suspension reason between 3 and 240 characters.');
    }
    const row = ctx.db.prepare('SELECT id, model FROM endpoints WHERE id=?').get(id);
    if (!row) missing();
    const now = Date.now();
    ctx.db.prepare('UPDATE endpoints SET suspended=?, suspended_reason=?, suspended_at=?, routing_version=routing_version+1 WHERE id=?')
      .run(+body.suspended, body.suspended ? reason : '', body.suspended ? now : null, id);
    if (body.suspended) disconnectEndpoint(ctx, id);
    recordAudit(ctx, user.id, body.suspended ? 'Endpoint suspended' : 'Endpoint unsuspended', String(row.model),
      { endpointId: id, reason }, ip);
    return json({ ok: true });
  }

  if (pathname === '/api/admin/reports' && method === 'GET') {
    const rows = ctx.db.prepare(`SELECT r.id, r.reporter_id AS reporterId, u.email AS reporter,
      u.publisher_handle AS publisherHandle,
      r.endpoint_id AS endpointId, r.model, r.reason, r.details, r.status, r.resolution,
      r.created_at AS createdAt, r.resolved_at AS resolvedAt
      FROM abuse_reports r JOIN users u ON u.id=r.reporter_id
      ORDER BY CASE r.status WHEN 'open' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 100`).all();
    return json({
      reports: rows.map(row => ({
        id: String(row.id), reporterId: String(row.reporterId),
        reporter: ownerDisplay(String(row.reporter), row.publisherHandle == null ? null : String(row.publisherHandle)),
        endpointId: row.endpointId == null ? null : String(row.endpointId),
        model: String(row.model), reason: String(row.reason), details: String(row.details),
        status: String(row.status), resolution: String(row.resolution),
        createdAt: Number(row.createdAt), resolvedAt: row.resolvedAt == null ? null : Number(row.resolvedAt),
      })),
    });
  }

  const reportMatch = /^\/api\/admin\/reports\/([^/]+)$/.exec(pathname);
  if (reportMatch && method === 'PATCH') {
    const reportId = reportMatch[1];
    const body = await readJson(request);
    const { status, resolution, suspendEndpoint } = body;
    if ((status !== 'resolved' && status !== 'dismissed')
      || (resolution !== undefined && (typeof resolution !== 'string' || resolution.length > 240))
      || (suspendEndpoint !== undefined && typeof suspendEndpoint !== 'boolean')
      || Object.keys(body).some(k => !['status', 'resolution', 'suspendEndpoint'].includes(k))) {
      throw new HttpError(400, 'invalid_request', 'Specify resolved or dismissed status.');
    }
    const existing = ctx.db.prepare('SELECT id, endpoint_id, model FROM abuse_reports WHERE id=?').get(reportId);
    if (!existing) throw new HttpError(404, 'report_not_found', 'Report not found.');
    const note = typeof resolution === 'string' ? resolution.trim() : '';
    const now = Date.now();
    transaction(ctx.db, () => {
      ctx.db.prepare('UPDATE abuse_reports SET status=?, resolution=?, resolved_by=?, resolved_at=? WHERE id=?')
        .run(status, note, user.id, now, reportId);
      if (suspendEndpoint && existing.endpoint_id) {
        ctx.db.prepare('UPDATE endpoints SET suspended=1, suspended_reason=?, suspended_at=?, routing_version=routing_version+1 WHERE id=?')
          .run(note || 'Suspended following abuse report.', now, existing.endpoint_id);
      }
      recordAudit(ctx, user.id, `Report ${status}`, String(existing.model), { reportId, suspendEndpoint: !!suspendEndpoint }, ip);
    });
    if (suspendEndpoint && existing.endpoint_id) disconnectEndpoint(ctx, String(existing.endpoint_id));
    return json({ ok: true });
  }

  throw new HttpError(404, 'not_found', 'Moderation route not found.');
}
