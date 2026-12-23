import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from './audit.ts';
import { transaction } from './db.ts';
import { HttpError, json, readJson } from './http.ts';
import type { Context, EffectiveQuota, QuotaOwnerKind, QuotaProfile, User } from './types.ts';

export const DEFAULT_QUOTA = {
  name: 'Default',
  dailyTokens: 100_000,
  requestsPerMinute: 20,
  concurrency: 2,
};

export function initQuotas(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quota_profiles (
      id TEXT PRIMARY KEY,
      owner_kind TEXT NOT NULL CHECK(owner_kind IN ('endpoint','operator')),
      target_id TEXT NOT NULL,
      name TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK(visibility IN ('private','public')),
      daily_tokens INTEGER NOT NULL CHECK(daily_tokens >= 0),
      requests_per_minute INTEGER NOT NULL CHECK(requests_per_minute >= 1),
      concurrency INTEGER NOT NULL CHECK(concurrency >= 1),
      context INTEGER NOT NULL CHECK(context >= 128),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS quota_profiles_target ON quota_profiles(owner_kind, target_id, created_at);
    CREATE TABLE IF NOT EXISTS quota_grants (
      quota_id TEXT NOT NULL REFERENCES quota_profiles(id) ON DELETE CASCADE,
      owner_kind TEXT NOT NULL CHECK(owner_kind IN ('endpoint','operator')),
      target_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(owner_kind, target_id, user_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS quota_grants_quota ON quota_grants(quota_id);
    CREATE INDEX IF NOT EXISTS quota_grants_user ON quota_grants(user_id);
  `);

  // Forward-only backfill for existing endpoints, operator models, and legacy endpoint_access rows.
  const now = Date.now();
  const insertProfile = db.prepare(`INSERT INTO quota_profiles(
    id, owner_kind, target_id, name, visibility, daily_tokens, requests_per_minute, concurrency, context, created_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const existingEndpoints = db.prepare(`SELECT e.id, e.visibility, e.context, e.created_at
    FROM endpoints e WHERE NOT EXISTS (
      SELECT 1 FROM quota_profiles q WHERE q.owner_kind='endpoint' AND q.target_id=e.id
    )`).all();
  for (const row of existingEndpoints) {
    insertProfile.run(
      randomUUID(), 'endpoint', String(row.id), DEFAULT_QUOTA.name,
      row.visibility === 'public' ? 'public' : 'private',
      DEFAULT_QUOTA.dailyTokens, DEFAULT_QUOTA.requestsPerMinute, DEFAULT_QUOTA.concurrency,
      Math.max(128, Number(row.context) || 8192), Number(row.created_at) || now,
    );
  }
  const existingModels = db.prepare(`SELECT m.id, m.context
    FROM models m WHERE NOT EXISTS (
      SELECT 1 FROM quota_profiles q WHERE q.owner_kind='operator' AND q.target_id=m.id
    )`).all();
  for (const row of existingModels) {
    insertProfile.run(
      randomUUID(), 'operator', String(row.id), DEFAULT_QUOTA.name, 'public',
      DEFAULT_QUOTA.dailyTokens, DEFAULT_QUOTA.requestsPerMinute, DEFAULT_QUOTA.concurrency,
      Math.max(128, Number(row.context) || 8192), now,
    );
  }
  const legacyGrants = db.prepare(`SELECT a.endpoint_id, a.user_id FROM endpoint_access a
    WHERE NOT EXISTS (
      SELECT 1 FROM quota_grants g WHERE g.owner_kind='endpoint' AND g.target_id=a.endpoint_id AND g.user_id=a.user_id
    )`).all();
  const findFirst = db.prepare(`SELECT id FROM quota_profiles WHERE owner_kind='endpoint' AND target_id=?
    ORDER BY created_at ASC LIMIT 1`);
  const insertGrant = db.prepare(`INSERT OR IGNORE INTO quota_grants(quota_id, owner_kind, target_id, user_id, created_at)
    VALUES(?, 'endpoint', ?, ?, ?)`);
  for (const row of legacyGrants) {
    const epId = String(row.endpoint_id);
    const first = findFirst.get(epId);
    if (first) insertGrant.run(String(first.id), epId, String(row.user_id), now);
  }
}

function mapProfile(row: Record<string, unknown>): QuotaProfile {
  return {
    id: String(row.id),
    ownerKind: row.owner_kind as QuotaOwnerKind,
    targetId: String(row.target_id),
    name: String(row.name),
    visibility: row.visibility as QuotaProfile['visibility'],
    dailyTokens: Number(row.daily_tokens),
    requestsPerMinute: Number(row.requests_per_minute),
    concurrency: Number(row.concurrency),
    context: Number(row.context),
    createdAt: Number(row.created_at),
    ...(row.member_count !== undefined && { memberCount: Number(row.member_count) }),
  };
}

export function listQuotaProfiles(db: DatabaseSync, ownerKind: QuotaOwnerKind, targetId: string): QuotaProfile[] {
  return db.prepare(`SELECT q.*, (SELECT COUNT(*) FROM quota_grants g JOIN users u ON u.id=g.user_id
      WHERE g.quota_id=q.id AND u.deleted_at IS NULL) AS member_count
    FROM quota_profiles q WHERE q.owner_kind=? AND q.target_id=? ORDER BY q.created_at ASC, q.id ASC`)
    .all(ownerKind, targetId).map(mapProfile);
}

export function hasPublicQuota(db: DatabaseSync, ownerKind: QuotaOwnerKind, targetId: string): boolean {
  return !!db.prepare("SELECT 1 FROM quota_profiles WHERE owner_kind=? AND target_id=? AND visibility='public' LIMIT 1")
    .get(ownerKind, targetId);
}

export function syncEndpointVisibility(db: DatabaseSync, endpointId: string): 'public' | 'private' {
  const next: 'public' | 'private' = hasPublicQuota(db, 'endpoint', endpointId) ? 'public' : 'private';
  db.prepare('UPDATE endpoints SET visibility=? WHERE id=?').run(next, endpointId);
  return next;
}

export function parseQuotaInput(input: Record<string, unknown>, fallbackContext: number, partial = false) {
  const fields = Object.keys(input);
  const allowed = new Set(['name', 'visibility', 'dailyTokens', 'requestsPerMinute', 'concurrency', 'context']);
  if (!fields.length || fields.some(k => !allowed.has(k))) {
    throw new HttpError(400, 'invalid_quota', 'Check the quota profile name, visibility and limits.');
  }
  const out: Partial<Pick<QuotaProfile, 'name' | 'visibility' | 'dailyTokens' | 'requestsPerMinute' | 'concurrency' | 'context'>> = {};
  if (!partial || input.name !== undefined) {
    const raw = typeof input.name === 'string' ? input.name.trim() : '';
    if (!raw || raw.length > 60) {
      throw new HttpError(400, 'invalid_quota', 'Quota profile name must be between 1 and 60 characters.');
    }
    out.name = raw;
  }
  if (!partial || input.visibility !== undefined) {
    if (input.visibility !== 'private' && input.visibility !== 'public') {
      throw new HttpError(400, 'invalid_quota', 'Quota profile visibility must be private or public.');
    }
    out.visibility = input.visibility;
  }
  const intField = (value: unknown, min: number, max: number, label: string) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new HttpError(400, 'invalid_quota', `Invalid ${label} (must be an integer between ${min} and ${max}).`);
    }
    return value;
  };
  if (!partial || input.dailyTokens !== undefined) {
    out.dailyTokens = intField(input.dailyTokens, 0, 1_000_000_000_000, 'dailyTokens');
  }
  if (!partial || input.requestsPerMinute !== undefined) {
    out.requestsPerMinute = intField(input.requestsPerMinute, 1, 1_000_000, 'requestsPerMinute');
  }
  if (!partial || input.concurrency !== undefined) {
    out.concurrency = intField(input.concurrency, 1, 10_000, 'concurrency');
  }
  if (!partial || input.context !== undefined) {
    const val = input.context === undefined ? fallbackContext : input.context;
    out.context = intField(val, 128, 16_777_216, 'context');
  }
  return out;
}

export function createInitialQuota(
  db: DatabaseSync,
  ownerKind: QuotaOwnerKind,
  targetId: string,
  opts: {
    name?: string;
    visibility: 'private' | 'public';
    dailyTokens?: number;
    requestsPerMinute?: number;
    concurrency?: number;
    context: number;
  },
) {
  const id = randomUUID();
  const parsed = parseQuotaInput({
    name: opts.name ?? DEFAULT_QUOTA.name,
    visibility: opts.visibility,
    dailyTokens: opts.dailyTokens ?? DEFAULT_QUOTA.dailyTokens,
    requestsPerMinute: opts.requestsPerMinute ?? DEFAULT_QUOTA.requestsPerMinute,
    concurrency: opts.concurrency ?? DEFAULT_QUOTA.concurrency,
    context: opts.context,
  }, opts.context, false);
  db.prepare(`INSERT INTO quota_profiles(
    id, owner_kind, target_id, name, visibility, daily_tokens, requests_per_minute, concurrency, context, created_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    id, ownerKind, targetId, parsed.name!, parsed.visibility!,
    parsed.dailyTokens!, parsed.requestsPerMinute!, parsed.concurrency!, parsed.context!, Date.now(),
  );
  return id;
}

export function resolveEffectiveQuota(
  db: DatabaseSync,
  ownerKind: QuotaOwnerKind,
  targetId: string,
  modelContext: number,
  user: User | null,
  isOwner: boolean,
): EffectiveQuota | null {
  if (isOwner) {
    return {
      id: null,
      name: ownerKind === 'operator' ? 'Operator' : 'Owner',
      visibility: 'owner',
      dailyTokens: null,
      requestsPerMinute: null,
      concurrency: null,
      context: modelContext,
    };
  }
  if (user) {
    const granted = db.prepare(`SELECT q.* FROM quota_grants g
      JOIN quota_profiles q ON q.id=g.quota_id
      WHERE g.owner_kind=? AND g.target_id=? AND g.user_id=?`).get(ownerKind, targetId, user.id);
    if (granted) {
      const p = mapProfile(granted);
      return {
        id: p.id, name: p.name, visibility: p.visibility,
        dailyTokens: p.dailyTokens, requestsPerMinute: p.requestsPerMinute,
        concurrency: p.concurrency, context: Math.min(modelContext, p.context),
      };
    }
  }
  const pub = db.prepare(`SELECT * FROM quota_profiles
    WHERE owner_kind=? AND target_id=? AND visibility='public'
    ORDER BY daily_tokens DESC, requests_per_minute DESC, concurrency DESC, context DESC, created_at ASC
    LIMIT 1`).get(ownerKind, targetId);
  if (!pub) return null;
  const p = mapProfile(pub);
  return {
    id: p.id, name: p.name, visibility: p.visibility,
    dailyTokens: p.dailyTokens, requestsPerMinute: p.requestsPerMinute,
    concurrency: p.concurrency, context: Math.min(modelContext, p.context),
  };
}

export function deleteTargetQuotas(db: DatabaseSync, ownerKind: QuotaOwnerKind, targetId: string) {
  db.prepare('DELETE FROM quota_grants WHERE owner_kind=? AND target_id=?').run(ownerKind, targetId);
  db.prepare('DELETE FROM quota_profiles WHERE owner_kind=? AND target_id=?').run(ownerKind, targetId);
}

export function lookupGrantTarget(db: DatabaseSync, rawAccount: unknown): string {
  if (typeof rawAccount !== 'string' || !rawAccount.trim()) {
    throw new HttpError(400, 'invalid_account', 'Specify a public @handle or account ID.');
  }
  const input = rawAccount.trim().toLowerCase();
  // Never allow raw email lookup here (prevents email-existence enumeration).
  let target: Record<string, unknown> | undefined;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input)) {
    target = db.prepare('SELECT id FROM users WHERE enabled=1 AND deleted_at IS NULL AND id=?').get(input);
  } else if (/^@?[a-z0-9][a-z0-9_-]{2,31}$/.test(input)) {
    const clean = input.replace(/^@/, '');
    target = db.prepare(`SELECT id FROM users WHERE enabled=1 AND deleted_at IS NULL
      AND (lower(publisher_handle)=? OR email=?)`).get(clean, clean + '@accounts.invalid');
  } else {
    throw new HttpError(400, 'invalid_account', 'Grant access using a public @handle or account ID, not an email address.');
  }
  if (!target) throw new HttpError(404, 'unknown_account', 'Account not found.');
  return String(target.id);
}

export function listTargetGrants(
  db: DatabaseSync,
  ownerKind: QuotaOwnerKind,
  targetId: string,
  displayOwner: (email: string, publisherHandle?: string | null) => string,
) {
  const rows = db.prepare(`SELECT g.user_id AS id, g.quota_id AS quotaId, g.created_at AS createdAt,
      q.name AS quotaName, q.visibility AS quotaVisibility, u.email, u.publisher_handle AS publisherHandle
    FROM quota_grants g
    JOIN quota_profiles q ON q.id=g.quota_id
    JOIN users u ON u.id=g.user_id
    WHERE g.owner_kind=? AND g.target_id=? AND u.deleted_at IS NULL
    ORDER BY q.created_at ASC, u.publisher_handle ASC, u.id ASC`).all(ownerKind, targetId);
  return rows.map(row => {
    const display = displayOwner(String(row.email), row.publisherHandle == null ? null : String(row.publisherHandle));
    return {
      id: String(row.id),
      handle: display,
      email: display,
      quotaId: String(row.quotaId),
      quotaName: String(row.quotaName),
      quotaVisibility: String(row.quotaVisibility),
      createdAt: Number(row.createdAt),
    };
  });
}

export async function handleQuotaRoutes(
  ctx: Context,
  actor: User,
  ownerKind: QuotaOwnerKind,
  targetId: string,
  targetLabel: string,
  modelContext: number,
  ownerId: string | null,
  sub: 'quotas' | 'access',
  itemId: string | undefined,
  request: Request,
  ip: string,
  displayOwner: (email: string, publisherHandle?: string | null) => string,
  onMutate?: () => void,
) {
  const { db } = ctx;
  const { method } = request;
  const body = method === 'POST' || method === 'PATCH' ? await readJson(request) : {};

  if (sub === 'quotas') {
    if (!itemId && method === 'GET') {
      return json({
        quotas: listQuotaProfiles(db, ownerKind, targetId),
        grants: listTargetGrants(db, ownerKind, targetId, displayOwner),
      });
    }
    if (!itemId && method === 'POST') {
      const existing = listQuotaProfiles(db, ownerKind, targetId);
      if (existing.length >= 20) {
        throw new HttpError(409, 'quota_limit', 'A model can have at most 20 quota profiles.');
      }
      const parsed = parseQuotaInput(body, modelContext, false);
      const id = randomUUID();
      transaction(db, () => {
        db.prepare(`INSERT INTO quota_profiles(
          id, owner_kind, target_id, name, visibility, daily_tokens, requests_per_minute, concurrency, context, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
          id, ownerKind, targetId, parsed.name!, parsed.visibility!,
          parsed.dailyTokens!, parsed.requestsPerMinute!, parsed.concurrency!, parsed.context!, Date.now(),
        );
        if (ownerKind === 'endpoint') syncEndpointVisibility(db, targetId);
        onMutate?.();
        recordAudit(ctx, actor.id, 'Quota profile created', targetLabel, {
          name: parsed.name, visibility: parsed.visibility, dailyTokens: parsed.dailyTokens,
        }, ip);
      });
      const created = listQuotaProfiles(db, ownerKind, targetId).find(q => q.id === id)!;
      return json({ quota: created }, 201);
    }
    if (itemId && method === 'PATCH') {
      const current = db.prepare('SELECT * FROM quota_profiles WHERE id=? AND owner_kind=? AND target_id=?')
        .get(itemId, ownerKind, targetId);
      if (!current) throw new HttpError(404, 'quota_not_found', 'Quota profile not found.');
      const parsed = parseQuotaInput(body, Number(current.context), true);
      const next = {
        name: parsed.name ?? String(current.name),
        visibility: parsed.visibility ?? (current.visibility as 'private' | 'public'),
        dailyTokens: parsed.dailyTokens ?? Number(current.daily_tokens),
        requestsPerMinute: parsed.requestsPerMinute ?? Number(current.requests_per_minute),
        concurrency: parsed.concurrency ?? Number(current.concurrency),
        context: parsed.context ?? Number(current.context),
      };
      transaction(db, () => {
        db.prepare(`UPDATE quota_profiles SET name=?, visibility=?, daily_tokens=?, requests_per_minute=?, concurrency=?, context=?
          WHERE id=?`).run(next.name, next.visibility, next.dailyTokens, next.requestsPerMinute, next.concurrency, next.context, itemId);
        if (ownerKind === 'endpoint') syncEndpointVisibility(db, targetId);
        onMutate?.();
        recordAudit(ctx, actor.id, 'Quota profile updated', targetLabel, {
          quotaId: itemId, name: next.name, visibility: next.visibility, dailyTokens: next.dailyTokens,
        }, ip);
      });
      const updated = listQuotaProfiles(db, ownerKind, targetId).find(q => q.id === itemId)!;
      return json({ quota: updated });
    }
    if (itemId && method === 'DELETE') {
      const all = listQuotaProfiles(db, ownerKind, targetId);
      const target = all.find(q => q.id === itemId);
      if (!target) throw new HttpError(404, 'quota_not_found', 'Quota profile not found.');
      if (all.length <= 1) {
        throw new HttpError(409, 'last_quota_profile', 'Every model must keep at least one quota profile.');
      }
      transaction(db, () => {
        db.prepare('DELETE FROM quota_profiles WHERE id=?').run(itemId);
        if (ownerKind === 'endpoint') {
          db.prepare('DELETE FROM endpoint_access WHERE endpoint_id=? AND user_id NOT IN (SELECT user_id FROM quota_grants WHERE owner_kind=? AND target_id=?)')
            .run(targetId, 'endpoint', targetId);
          syncEndpointVisibility(db, targetId);
        }
        onMutate?.();
        recordAudit(ctx, actor.id, 'Quota profile deleted', targetLabel, { quotaId: itemId, name: target.name }, ip);
      });
      return json({ ok: true });
    }
    throw new HttpError(404, 'not_found', 'Quota route not found.');
  }

  // sub === 'access'
  if (!itemId && method === 'GET') {
    return json({
      members: listTargetGrants(db, ownerKind, targetId, displayOwner),
      quotas: listQuotaProfiles(db, ownerKind, targetId),
    });
  }
  if (!itemId && method === 'POST') {
    const keys = Object.keys(body);
    if (!keys.length || keys.some(k => k !== 'account' && k !== 'quotaId')) {
      throw new HttpError(400, 'invalid_request', 'Specify account and optional quotaId.');
    }
    const targetUserId = lookupGrantTarget(db, body.account);
    if (ownerId && targetUserId === ownerId) {
      throw new HttpError(409, 'owner_access', 'The owner already has access.');
    }
    const profiles = listQuotaProfiles(db, ownerKind, targetId);
    let quota: QuotaProfile | undefined;
    if (body.quotaId !== undefined && body.quotaId !== null && body.quotaId !== '') {
      if (typeof body.quotaId !== 'string') throw new HttpError(400, 'invalid_quota', 'Invalid quota profile ID.');
      quota = profiles.find(q => q.id === body.quotaId);
      if (!quota) throw new HttpError(404, 'quota_not_found', 'Quota profile not found for this model.');
    } else {
      quota = profiles[0];
    }
    if (!quota) throw new HttpError(409, 'quota_not_found', 'Create a quota profile first.');
    transaction(db, () => {
      db.prepare(`INSERT OR REPLACE INTO quota_grants(quota_id, owner_kind, target_id, user_id, created_at)
        VALUES(?,?,?,?,?)`).run(quota!.id, ownerKind, targetId, targetUserId, Date.now());
      if (ownerKind === 'endpoint') {
        db.prepare('INSERT OR IGNORE INTO endpoint_access VALUES(?,?)').run(targetId, targetUserId);
      }
      recordAudit(ctx, actor.id, 'Quota access granted', targetLabel + ': ' + targetUserId, {
        quotaId: quota!.id, quotaName: quota!.name,
      }, ip);
    });
    return json({ ok: true, quotaId: quota.id, quotaName: quota.name });
  }
  if (itemId && method === 'DELETE') {
    let changes = 0;
    transaction(db, () => {
      changes = Number(db.prepare('DELETE FROM quota_grants WHERE owner_kind=? AND target_id=? AND user_id=?')
        .run(ownerKind, targetId, itemId).changes);
      if (ownerKind === 'endpoint') {
        db.prepare('DELETE FROM endpoint_access WHERE endpoint_id=? AND user_id=?').run(targetId, itemId);
      }
      if (changes) {
        recordAudit(ctx, actor.id, 'Quota access revoked', targetLabel + ': ' + itemId, undefined, ip);
      }
    });
    if (!changes) throw new HttpError(404, 'grant_not_found', 'Access grant not found.');
    return json({ ok: true });
  }
  throw new HttpError(404, 'not_found', 'Access route not found.');
}
