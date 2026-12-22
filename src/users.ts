import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from './http.ts';
import type { Context, TrustScope, User } from './types.ts';

function defaultPublisherHandle(id: string, email: string): string {
  if (email === 'local@operator.invalid') return 'local-operator';
  if (email.endsWith('@accounts.invalid')) return email.split('@')[0];
  return 'member-' + id.replaceAll('-', '').slice(0, 8);
}

export function getUser(ctx: Context, id: string): User | undefined {
  const row = ctx.db.prepare(`SELECT u.id,u.email,u.admin,u.enabled,u.plan,u.verified_publisher,
    u.community_consent_at,u.claimed_at,u.deleted_at,u.publisher_handle,
    COALESCE(m.enabled,0) AS mfa_enabled,
    EXISTS(SELECT 1 FROM passwords p WHERE p.user_id=u.id) AS has_password,
    (SELECT provider FROM oauth_identities oi WHERE oi.user_id=u.id LIMIT 1) AS oauth_provider
    FROM users u LEFT JOIN user_mfa m ON m.user_id=u.id WHERE u.id=?`).get(id);
  if (!row || row.deleted_at != null) return;
  const email = String(row.email);
  const handle = email.endsWith('@accounts.invalid') ? email.split('@')[0] : undefined;
  const publisherHandle = row.publisher_handle ? String(row.publisher_handle) : defaultPublisherHandle(id, email);
  return {
    id, email, ...(handle && { handle }), publisherHandle,
    hasPassword: !!row.has_password,
    oauthProvider: row.oauth_provider == null ? null : String(row.oauth_provider),
    admin: !!row.admin, enabled: !!row.enabled, plan: String(row.plan),
    mfaEnabled: !!row.mfa_enabled, verifiedPublisher: !!row.verified_publisher,
    communityConsentAt: row.community_consent_at == null ? null : Number(row.community_consent_at),
    claimed: row.claimed_at != null,
  };
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && !email.includes('\0') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function createUser(ctx: Context, address: string, admin = false, claimed = true): User {
  const email = normalizeEmail(address);
  if (!email) throw new HttpError(400, 'invalid_email', 'Enter a valid email.');
  const id = randomUUID();
  const now = Date.now();
  const publisherHandle = defaultPublisherHandle(id, email);
  const result = ctx.db.prepare(`INSERT INTO users(id,email,admin,created_at,claimed_at,publisher_handle) VALUES (?,?,?,?,?,?)
    ON CONFLICT(email) DO NOTHING`).run(id, email, +admin, now, claimed ? now : null, publisherHandle);
  if (!result.changes) throw new HttpError(409, 'duplicate_email', 'That account already exists.');
  const handle = email.endsWith('@accounts.invalid') ? email.split('@')[0] : undefined;
  return {
    id, email, ...(handle && { handle }), publisherHandle,
    hasPassword: false, oauthProvider: null,
    admin, enabled: true, plan: 'free', mfaEnabled: false,
    verifiedPublisher: false, communityConsentAt: null, claimed,
  };
}

function digest(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

export function issueKey(
  ctx: Context,
  userId: string,
  name: unknown,
  endpointId: string | null = null,
  trustScope: TrustScope = endpointId ? 'community' : 'operator',
) {
  if (typeof name !== 'string' || !name.trim() || name.length > 80) {
    throw new HttpError(400, 'invalid_name', 'Key names must be between 1 and 80 characters.');
  }
  if (!['operator', 'community', 'all'].includes(trustScope)) {
    throw new HttpError(400, 'invalid_scope', 'Choose operator, community, or all trust scope.');
  }
  const count = ctx.db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE user_id=? AND kind='bearer' AND revoked_at IS NULL").get(userId)!;
  if (Number(count.n) >= 50) throw new HttpError(409, 'key_limit', 'Revoke an existing key first.');
  const secret = 'ya_' + randomBytes(32).toString('base64url');
  const key = {
    id: randomUUID(), name: name.trim(), prefix: secret.slice(0, 11),
    createdAt: Date.now(), revokedAt: null, endpointId, trustScope,
  };
  ctx.db.prepare('INSERT INTO api_keys(id,user_id,digest,name,prefix,created_at,endpoint_id,trust_scope) VALUES (?,?,?,?,?,?,?,?)')
    .run(key.id, userId, digest(secret), key.name, key.prefix, key.createdAt, endpointId, trustScope);
  return { key, secret };
}

export function authenticateKey(ctx: Context, req: Request) {
  const match = /^Bearer (ya_[\w-]{43})$/i.exec(req.headers.get('authorization') ?? '');
  const row = match && ctx.db.prepare(`SELECT id,user_id,name,prefix,endpoint_id,trust_scope FROM api_keys
    WHERE digest=? AND kind='bearer' AND revoked_at IS NULL`).get(digest(match[1]));
  const user = row && getUser(ctx, String(row.user_id));
  if (!row || !user) throw new HttpError(401, 'invalid_api_key', 'Missing or invalid API key.');
  if (!user.enabled) throw new HttpError(403, 'account_disabled', 'This account is disabled.');
  return {
    user,
    key: {
      id: String(row.id), name: row.name, keyPrefix: row.prefix,
      endpointId: row.endpoint_id as string | null,
      trustScope: (row.trust_scope as TrustScope) || 'all',
    },
  };
}
