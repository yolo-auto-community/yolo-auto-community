import { disconnectOwnerAgents } from './agents.ts';
import { userModelQuotas } from './api.ts';
import { recordAudit } from './audit.ts';
import { invalidateSessions, issueInviteCode, issueRegistrationInvite, requireReauth } from './auth.ts';
import { deleteUserCommunityData, disconnectUserStreams } from './community.ts';
import { transaction } from './db.ts';
import { assertNotReadOnly, getEmergencyControls, saveGlobalLimits, setEmergencyControls } from './emergency.ts';
import { accessible, catalog, hasPublisherConsent, ownerDisplay } from './endpoints.ts';
import { HttpError, json, readJson } from './http.ts';
import { models, setModel } from './models.ts';
import { deleteTargetQuotas, handleQuotaRoutes } from './quotas.ts';
import { disconnectAllCommunity, disconnectOwner } from './relay.ts';
import type { Context, TrustScope, User } from './types.ts';
import type { Accounting } from './usage.ts';
import { createUser, getUser, issueKey } from './users.ts';
import { seal, vaultStatus } from './vault.ts';

function invalid(): never {
  throw new HttpError(400, 'invalid_request', 'Check the supplied fields.');
}

function clearSessionCookie(ctx: Context) {
  const secure = ctx.origin.startsWith('https:') ? '; Secure' : '';
  const name = (ctx.origin.startsWith('https:') ? '__Host-' : '') + 'yolo_session';
  return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
}

export async function consoleRoute(
  ctx: Context,
  accounting: Accounting,
  request: Request,
  url: URL,
  user: User,
  ip = '',
  preview = false,
) {
  const { method } = request;
  const { pathname: path, searchParams } = url;
  const { db } = ctx;
  function audit(action: string, target: string, details?: Record<string, unknown>) {
    recordAudit(ctx, user.id, action, target, details, ip);
  }

  if (path === '/api/app/me' && method === 'GET') {
    return json({ user, models: catalog(ctx, user).map(m => m.model) });
  }

  if (path === '/api/app/consent' && method === 'GET') {
    const rows = db.prepare(`SELECT c.publisher_id AS publisherId, c.consented_at AS consentedAt,
      u.email, u.publisher_handle AS publisherHandle
      FROM community_consents c LEFT JOIN users u ON u.id=c.publisher_id
      WHERE c.user_id=? ORDER BY c.consented_at DESC`).all(user.id);
    return json({
      communityConsentAt: user.communityConsentAt,
      publishers: rows.map(row => ({
        publisherId: String(row.publisherId),
        publisher: row.email ? ownerDisplay(String(row.email), row.publisherHandle == null ? null : String(row.publisherHandle)) : 'Deleted account',
        consentedAt: Number(row.consentedAt),
      })),
    });
  }

  if (path === '/api/app/consent' && method === 'POST') {
    const body = await readJson(request);
    const fields = Object.keys(body);
    if (typeof body.accepted !== 'boolean' || fields.some(k => k !== 'accepted' && k !== 'publisherId')) invalid();
    if (body.publisherId !== undefined) {
      if (typeof body.publisherId !== 'string' || !body.publisherId.trim() || body.publisherId.length > 64) invalid();
      const publisherId = body.publisherId.trim();
      const now = Date.now();
      if (body.accepted) {
        const pub = db.prepare('SELECT id FROM users WHERE id=? AND deleted_at IS NULL').get(publisherId);
        if (!pub) throw new HttpError(404, 'publisher_not_found', 'Community host not found.');
        db.prepare('INSERT OR REPLACE INTO community_consents(user_id, publisher_id, consented_at) VALUES(?,?,?)')
          .run(user.id, publisherId, now);
        audit('Community host consent accepted', publisherId);
        return json({ ok: true, publisherId, consentedAt: now });
      }
      db.prepare('DELETE FROM community_consents WHERE user_id=? AND publisher_id=?').run(user.id, publisherId);
      audit('Community host consent withdrawn', publisherId);
      return json({ ok: true, publisherId, consentedAt: null });
    }
    const now = body.accepted ? Date.now() : null;
    db.prepare('UPDATE users SET community_consent_at=? WHERE id=?').run(now, user.id);
    audit(body.accepted ? 'Community privacy consent accepted' : 'Community privacy consent withdrawn', user.id);
    return json({ ok: true, communityConsentAt: now });
  }

  if (path === '/api/app/profile' && method === 'PATCH') {
    assertNotReadOnly(ctx, user.admin);
    if (user.email === 'local@operator.invalid') {
      throw new HttpError(403, 'restricted', 'Cannot rename the local preview operator account.');
    }
    const body = await readJson(request);
    if (Object.keys(body).length !== 1 || typeof body.handle !== 'string') invalid();
    const raw = body.handle.trim();
    if (!/^@?[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/.test(raw)) {
      throw new HttpError(400, 'invalid_handle', 'Use 3 to 32 letters, numbers, underscores or hyphens. Start with a letter or number.');
    }
    const clean = raw.replace(/^@/, '').toLowerCase();
    if (db.prepare('SELECT 1 FROM users WHERE (lower(publisher_handle)=? OR email=?) AND id<>?')
      .get(clean, clean + '@accounts.invalid', user.id)) {
      throw new HttpError(409, 'handle_taken', 'That public handle is already in use.');
    }
    db.prepare('UPDATE users SET publisher_handle=? WHERE id=?').run(clean, user.id);
    audit('Publisher handle updated', clean);
    return json({ user: getUser(ctx, user.id) });
  }

  if (path === '/api/app/account' && method === 'DELETE') {
    requireReauth(ctx, request, preview);
    const body = await readJson(request);
    if (body.confirm !== 'DELETE' || Object.keys(body).length !== 1) {
      throw new HttpError(400, 'confirm_required', 'Type DELETE to permanently delete your account.');
    }
    if (user.email === 'local@operator.invalid') {
      throw new HttpError(403, 'restricted', 'Cannot delete the local preview operator account.');
    }
    if (user.admin) {
      const others = Number(db.prepare('SELECT COUNT(*) AS n FROM users WHERE admin=1 AND enabled=1 AND deleted_at IS NULL AND id<>?')
        .get(user.id)!.n);
      if (!others) {
        throw new HttpError(409, 'last_admin', 'Assign another enabled administrator before deleting this account.');
      }
    }
    const now = Date.now();
    disconnectOwner(ctx, user.id);
    disconnectOwnerAgents(ctx, user.id);
    disconnectUserStreams(ctx, user.id);
    transaction(db, () => {
      deleteUserCommunityData(db, user.id);
      db.prepare('UPDATE model_registry SET retired_at=COALESCE(retired_at,?) WHERE owner_id=?').run(now, user.id);
      db.prepare('DELETE FROM workers WHERE endpoint_id IN (SELECT id FROM endpoints WHERE owner_id=?)').run(user.id);
      db.prepare("DELETE FROM quota_grants WHERE user_id=? OR (owner_kind='endpoint' AND target_id IN (SELECT id FROM endpoints WHERE owner_id=?))")
        .run(user.id, user.id);
      db.prepare("DELETE FROM quota_profiles WHERE owner_kind='endpoint' AND target_id IN (SELECT id FROM endpoints WHERE owner_id=?)")
        .run(user.id);
      db.prepare('DELETE FROM endpoint_access WHERE user_id=? OR endpoint_id IN (SELECT id FROM endpoints WHERE owner_id=?)')
        .run(user.id, user.id);
      db.prepare('DELETE FROM endpoints WHERE owner_id=?').run(user.id);
      db.prepare('DELETE FROM local_agents WHERE owner_id=?').run(user.id);
      db.prepare("UPDATE api_keys SET revoked_at=? WHERE user_id=? AND kind='bearer' AND revoked_at IS NULL").run(now, user.id);
      db.prepare('DELETE FROM auth_tokens WHERE user_id=?').run(user.id);
      db.prepare('DELETE FROM passwords WHERE user_id=?').run(user.id);
      db.prepare('DELETE FROM oauth_identities WHERE user_id=?').run(user.id);
      db.prepare('DELETE FROM user_mfa WHERE user_id=?').run(user.id);
      db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id=?').run(user.id);
      db.prepare('DELETE FROM community_consents WHERE user_id=? OR publisher_id=?').run(user.id, user.id);
      db.prepare(`UPDATE users SET email=?, publisher_handle=NULL, admin=0, enabled=0, verified_publisher=0, community_consent_at=NULL, deleted_at=?
        WHERE id=?`).run(`deleted-${user.id}@deleted.invalid`, now, user.id);
      audit('Account deleted by owner', user.id);
    });
    return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(ctx), 'Cache-Control': 'no-store' });
  }

  if (path === '/api/app/keys' && method === 'GET') {
    const keys = db.prepare(`SELECT id,name,prefix,created_at AS createdAt,revoked_at AS revokedAt,
      endpoint_id AS endpointId,trust_scope AS trustScope
      FROM api_keys WHERE user_id=? AND kind='bearer' ORDER BY created_at DESC`).all(user.id);
    return json({ keys, endpoints: accessible(ctx, user).map(({ id, model, ownerId, owner }) => ({ id, model, ownerId, owner })) });
  }
  if (path === '/api/app/keys' && method === 'POST') {
    assertNotReadOnly(ctx, user.admin);
    const body = await readJson(request);
    if (Object.keys(body).some(key => !['name', 'endpointId', 'trustScope'].includes(key))) invalid();
    const scope = body.endpointId ?? null;
    let trustScope: TrustScope;
    if (scope !== null) {
      if (typeof scope !== 'string' || !scope) invalid();
      const [target] = accessible(ctx, user, undefined, scope);
      if (!target) invalid();
      if (!hasPublisherConsent(ctx, user, target.ownerId)) {
        throw new HttpError(403, 'community_consent_required',
          'Allow this community host in Account or Playground before issuing an API key for their model.');
      }
      trustScope = 'community';
    } else {
      const requested = body.trustScope ?? 'operator';
      if (requested !== 'operator' && requested !== 'community' && requested !== 'all') invalid();
      if ((requested === 'community' || requested === 'all') && user.communityConsentAt == null) {
        throw new HttpError(403, 'community_consent_required',
          'Accept community privacy consent in Account before issuing a key that can access community models.');
      }
      trustScope = requested;
    }
    const created = issueKey(ctx, user.id, body.name, scope, trustScope);
    audit('API key created', created.key.id, { trustScope, scoped: !!scope });
    return json(created, 201);
  }
  const key = /^\/api\/app\/keys\/([^/]+)$/.exec(path);
  if (key && method === 'PATCH') {
    const body = await readJson(request);
    if (body.revoked !== true || Object.keys(body).length !== 1) invalid();
    const result = db.prepare("UPDATE api_keys SET revoked_at=? WHERE id=? AND user_id=? AND kind='bearer' AND revoked_at IS NULL")
      .run(Date.now(), key[1], user.id);
    if (!result.changes) throw new HttpError(404, 'key_not_found', 'Active key not found.');
    audit('API key revoked', key[1]);
    return json({ ok: true });
  }
  if (path === '/api/app/usage' && method === 'GET') {
    return json({ ...accounting.summary(user.id), quotas: userModelQuotas(ctx, accounting, user) });
  }

  if (!path.startsWith('/api/admin/')) return;
  if (!user.admin) throw new HttpError(403, 'admin_required', 'Administrator access required.');

  if (path === '/api/admin/stats' && method === 'GET') {
    const q = searchParams.get('q') ?? '';
    const offset = Math.max(0, Number(searchParams.get('offset') || 0) || 0);
    const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit') || 50) || 50));
    return json({
      ...accounting.stats(q, limit, offset),
      emergency: getEmergencyControls(ctx),
      globalLimits: ctx.globalLimits,
      vault: vaultStatus(ctx),
    });
  }

  if (path === '/api/admin/global-limits') {
    if (method === 'GET') return json({ globalLimits: ctx.globalLimits });
    if (method === 'PUT') {
      const body = await readJson(request);
      const { concurrency, requestsPerMinute, maxSignupsPerIpHour, maxSignupsGlobalHour } = body;
      const check = (n: unknown, min: number, max: number): n is number =>
        typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
      if (Object.keys(body).length !== 4
        || !check(concurrency, 1, 100_000)
        || !check(requestsPerMinute, 1, 1_000_000)
        || !check(maxSignupsPerIpHour, 1, 10_000)
        || !check(maxSignupsGlobalHour, 1, 100_000)) invalid();
      saveGlobalLimits(ctx, { concurrency, requestsPerMinute, maxSignupsPerIpHour, maxSignupsGlobalHour });
      audit('Global limits updated', 'global_limits', { concurrency, requestsPerMinute, maxSignupsPerIpHour, maxSignupsGlobalHour });
      return json({ globalLimits: ctx.globalLimits });
    }
  }

  if (path === '/api/admin/emergency') {
    if (method === 'GET') return json({ emergency: getEmergencyControls(ctx) });
    if (method === 'PUT') {
      requireReauth(ctx, request, preview);
      const body = await readJson(request);
      const { inferencePaused, communityPaused, readOnlyMode, reason } = body;
      if (typeof inferencePaused !== 'boolean' || typeof communityPaused !== 'boolean'
        || typeof readOnlyMode !== 'boolean'
        || (reason !== undefined && (typeof reason !== 'string' || reason.length > 240))
        || Object.keys(body).some(k => !['inferencePaused', 'communityPaused', 'readOnlyMode', 'reason'].includes(k))) {
        invalid();
      }
      const next = setEmergencyControls(ctx, {
        inferencePaused, communityPaused, readOnlyMode, reason: typeof reason === 'string' ? reason : '',
      });
      if (next.communityPaused) disconnectAllCommunity(ctx);
      audit('Emergency controls updated', 'emergency', { inferencePaused, communityPaused, readOnlyMode });
      return json({ emergency: next });
    }
  }

  if (path === '/api/admin/providers') {
    if (method === 'GET') {
      const web = new Set(db.prepare('SELECT id FROM providers').all().map(r => String(r.id)));
      return json({ providers: Array.from(ctx.providers, ([id, p]) => ({ id, url: p.url, credential: !!p.key, managed: web.has(id) })) });
    }
    if (method === 'PUT') {
      requireReauth(ctx, request, preview);
      const body = await readJson(request);
      const { id, key } = body;
      const url = typeof body.url === 'string' && URL.parse(body.url);
      if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(id) || !url
        || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
        || url.username || url.password || url.search || url.hash || typeof key !== 'string' || !/^[!-~]{0,4096}$/.test(key)
        || Object.keys(body).length !== 3) invalid();
      const saved = db.prepare('SELECT url FROM providers WHERE id=?').get(id);
      if (ctx.providers.has(id) && !saved) throw new HttpError(409, 'reserved', 'This provider is managed outside this form.');
      const origin = url.href.replace(/\/+$/, '');
      if (saved && origin !== saved.url) throw new HttpError(409, 'url_change', 'Use a new provider ID to change the upstream address.');
      db.prepare('INSERT OR REPLACE INTO providers VALUES(?,?,?)').run(id, origin, key ? seal(ctx, id + ':' + origin, key) : null);
      ctx.providers.set(id, { url: origin, key: key || undefined });
      audit('Provider configured', id);
      return json({ ok: true });
    }
  }
  const provider = /^\/api\/admin\/providers\/([a-z0-9_-]+)$/.exec(path);
  if (provider && method === 'DELETE') {
    requireReauth(ctx, request, preview);
    if (db.prepare('SELECT 1 FROM models WHERE provider=?').get(provider[1])) {
      throw new HttpError(409, 'provider_in_use', 'Move or delete the models on this provider first.');
    }
    if (!db.prepare('DELETE FROM providers WHERE id=?').run(provider[1]).changes) invalid();
    ctx.providers.delete(provider[1]);
    audit('Provider removed', provider[1]);
    return json({ ok: true });
  }
  if (path === '/api/admin/users' && method === 'GET') {
    const q = searchParams.get('q')?.trim().toLowerCase() ?? '';
    const offset = Number(searchParams.get('offset') || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) invalid();
    const filter = ' FROM users WHERE deleted_at IS NULL AND (instr(email,?) OR instr(id,?))';
    const total = db.prepare('SELECT COUNT(*) AS n' + filter).get(q, q)!.n;
    const rows = db.prepare('SELECT id' + filter + ' ORDER BY email LIMIT 50 OFFSET ?').all(q, q, offset);
    const users = rows.map(row => {
      const target = getUser(ctx, String(row.id))!;
      return { ...target, canDisable: !target.admin };
    });
    return json({ users, total });
  }
  if (path === '/api/admin/invitations' && method === 'POST') {
    const body = await readJson(request);
    if (Object.keys(body).some(k => k !== 'note')
      || (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 120))) invalid();
    const invite = issueRegistrationInvite(ctx, user.id, typeof body.note === 'string' ? body.note : '');
    audit('Registration invite created', 'invitation', { note: typeof body.note === 'string' ? body.note.trim().slice(0, 60) : '' });
    return json(invite, 201, { 'Cache-Control': 'no-store' });
  }
  if (path === '/api/admin/users' && method === 'POST') {
    const body = await readJson(request);
    if (typeof body.email !== 'string' || /@(accounts|operator|deleted)\.invalid$/i.test(body.email.trim()) || Object.keys(body).length !== 1) invalid();
    // Create an unclaimed invited account with a one-time onboarding invite code.
    // Once claimed, administrators can never mint login codes for this account.
    const target = createUser(ctx, body.email, false, false);
    const code = issueInviteCode(ctx, target.id);
    audit('Account invited', target.id);
    return json({ user: target, code }, 201);
  }
  const account = /^\/api\/admin\/users\/([^/]+)(?:\/(usage|code))?$/.exec(path);
  if (account) {
    if (method === 'POST' && account[2] === 'code') {
      audit('Blocked admin impersonation attempt', account[1]);
      throw new HttpError(410, 'impersonation_removed',
        'Administrators cannot issue login codes for existing accounts.');
    }
    const target = getUser(ctx, account[1]);
    if (!target) throw new HttpError(404, 'account_not_found', 'Account not found.');
    if (method === 'GET' && account[2] === 'usage') {
      return json({ ...accounting.summary(target.id), quotas: userModelQuotas(ctx, accounting, target) });
    }
    if (method === 'PATCH' && !account[2]) {
      const body = await readJson(request);
      const fields = Object.keys(body);
      if (fields.length === 1 && typeof body.admin === 'boolean') {
        requireReauth(ctx, request, preview);
        if (target.id === user.id || !target.enabled || target.email.endsWith('@operator.invalid')) {
          throw new HttpError(403, 'restricted', 'Cannot change this role.');
        }
        db.prepare('UPDATE users SET admin=? WHERE id=?').run(+body.admin, target.id);
        invalidateSessions(ctx, target.id);
        audit(body.admin ? 'Administrator granted' : 'Administrator removed', target.id);
        return json({ user: getUser(ctx, target.id) });
      }
      if (fields.length === 1 && typeof body.verifiedPublisher === 'boolean') {
        if (!target.enabled) throw new HttpError(403, 'restricted', 'Cannot verify a disabled account.');
        db.prepare('UPDATE users SET verified_publisher=? WHERE id=?').run(+body.verifiedPublisher, target.id);
        audit(body.verifiedPublisher ? 'Publisher verified' : 'Publisher verification removed', target.id);
        return json({ user: getUser(ctx, target.id) });
      }
      if (fields.length !== 1 || typeof body.enabled !== 'boolean') invalid();
      if (target.admin && body.enabled === false) throw new HttpError(403, 'restricted', 'Cannot disable an administrator.');
      db.prepare('UPDATE users SET enabled=? WHERE id=?').run(+body.enabled, target.id);
      if (body.enabled === false) {
        invalidateSessions(ctx, target.id);
        disconnectOwner(ctx, target.id);
        disconnectOwnerAgents(ctx, target.id);
        disconnectUserStreams(ctx, target.id);
        db.prepare('DELETE FROM quota_grants WHERE user_id=?').run(target.id);
        db.prepare('DELETE FROM endpoint_access WHERE user_id=?').run(target.id);
        db.prepare("UPDATE api_keys SET revoked_at=? WHERE user_id=? AND kind='bearer' AND revoked_at IS NULL").run(Date.now(), target.id);
      }
      audit(body.enabled ? 'Account enabled' : 'Account disabled', target.id);
      return json({ user: getUser(ctx, target.id) });
    }
  }
  if (path === '/api/admin/models' && method === 'GET') {
    return json({ models: models(ctx), providers: [...ctx.providers.keys()] });
  }
  if (path === '/api/admin/models' && method === 'PUT') {
    const model = setModel(ctx, await readJson(request));
    audit('Model saved', model.id);
    return json({ model });
  }
  const modelQuotaPath = /^\/api\/admin\/models\/([^/]+)\/(quotas|access)(?:\/([^/]+))?$/.exec(path);
  if (modelQuotaPath) {
    let modelId: string;
    try { modelId = decodeURIComponent(modelQuotaPath[1]); } catch { invalid(); }
    const targetModel = models(ctx, modelId)[0];
    if (!targetModel) throw new HttpError(404, 'model_not_found', 'Model not found.');
    return handleQuotaRoutes(
      ctx, user, 'operator', targetModel.id, targetModel.id, targetModel.context, null,
      modelQuotaPath[2] as 'quotas' | 'access', modelQuotaPath[3], request, ip, ownerDisplay,
    );
  }
  const modelPath = /^\/api\/admin\/models\/([^/]+)$/.exec(path);
  if (modelPath && method === 'DELETE') {
    let id: string;
    try { id = decodeURIComponent(modelPath[1]); } catch { invalid(); }
    let changes = 0;
    transaction(db, () => {
      changes = Number(db.prepare('DELETE FROM models WHERE id=?').run(id).changes);
      if (changes) {
        deleteTargetQuotas(db, 'operator', id);
        db.prepare('UPDATE model_registry SET retired_at=? WHERE model=?').run(Date.now(), id);
        audit('Model deleted (ID retired)', id);
      }
    });
    if (!changes) throw new HttpError(404, 'model_not_found', 'Model not found.');
    return json({ ok: true });
  }
}
