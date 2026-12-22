import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordAudit } from './audit.ts';
import { transaction } from './db.ts';
import { HttpError, isObject, json, readJson } from './http.ts';
import { generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, totpUri, verifyTotp } from './mfa.ts';
import type { Context, SessionInfo, User } from './types.ts';
import { createUser, getUser, normalizeEmail } from './users.ts';
import { seal, unseal } from './vault.ts';

const memberSessionSeconds = 7 * 86400;
const adminSessionSeconds = 12 * 3600;
const pendingMfaSeconds = 10 * 60;
const reauthWindowMs = 10 * 60_000;
const stateSeconds = 10 * 60;
const inviteSeconds = 24 * 3600;
const maxMfaPendingAttempts = 5;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const localSuffix = '@accounts.invalid';
const setup = new WeakMap<Context, { digest: string; path: string }>();

export function enableSetup(ctx: Context) {
  if (ctx.db.prepare('SELECT 1 FROM users WHERE admin=1 AND enabled=1').get()) return;
  const dbPath = ctx.env.DB_PATH || (ctx.env.STATE_DIRECTORY ? join(ctx.env.STATE_DIRECTORY, 'router.sqlite') : 'data/router.sqlite');
  const path = dbPath + '.setup';
  const token = secret();
  writeFileSync(path, token + '\n', { mode: 0o600 });
  setup.set(ctx, { digest: hash(token), path });
}

export function setupOpen(ctx: Context) {
  return setup.has(ctx) && !ctx.db.prepare('SELECT 1 FROM users WHERE admin=1 AND enabled=1').get();
}

export function initAuth(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_tokens (
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('session', 'code')),
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS auth_tokens_user ON auth_tokens(user_id);
    CREATE INDEX IF NOT EXISTS auth_tokens_expiry ON auth_tokens(expires_at);
    CREATE TABLE IF NOT EXISTS passwords (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      salt TEXT NOT NULL,
      digest BLOB NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS registration (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS invitations (
      hash TEXT PRIMARY KEY,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS invitations_expiry ON invitations(expires_at);
    CREATE TABLE IF NOT EXISTS oauth_clients (
      provider TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      client_id TEXT,
      sealed_secret TEXT,
      CHECK ((client_id IS NULL) = (sealed_secret IS NULL))
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS oauth_states (
      state_hash TEXT NOT NULL,
      verifier_hash TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS oauth_states_expiry ON oauth_states(expires_at);
    CREATE TABLE IF NOT EXISTS oauth_identities (
      provider TEXT NOT NULL,
      subject TEXT NOT NULL,
      user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (provider, subject)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS user_mfa (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      sealed_secret TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      last_step INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      enabled_at INTEGER
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      digest TEXT NOT NULL UNIQUE,
      used_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mfa_recovery_user ON mfa_recovery_codes(user_id);
    CREATE TABLE IF NOT EXISTS signup_events (
      ip TEXT NOT NULL,
      time INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS signup_events_time ON signup_events(time);
  `);
  const tokenCols = new Set(db.prepare("SELECT name FROM pragma_table_info('auth_tokens')").all().map(r => String(r.name)));
  if (!tokenCols.has('mfa_verified')) db.exec('ALTER TABLE auth_tokens ADD COLUMN mfa_verified INTEGER NOT NULL DEFAULT 0');
  if (!tokenCols.has('mfa_pending')) db.exec('ALTER TABLE auth_tokens ADD COLUMN mfa_pending INTEGER NOT NULL DEFAULT 0');
  if (!tokenCols.has('reauth_at')) db.exec('ALTER TABLE auth_tokens ADD COLUMN reauth_at INTEGER NOT NULL DEFAULT 0');
  if (!tokenCols.has('purpose')) db.exec("ALTER TABLE auth_tokens ADD COLUMN purpose TEXT NOT NULL DEFAULT 'login'");
  if (!tokenCols.has('mfa_attempts')) db.exec('ALTER TABLE auth_tokens ADD COLUMN mfa_attempts INTEGER NOT NULL DEFAULT 0');

  const mfaCols = new Set(db.prepare("SELECT name FROM pragma_table_info('user_mfa')").all().map(r => String(r.name)));
  if (!mfaCols.has('failed_attempts')) db.exec('ALTER TABLE user_mfa ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0');
  if (!mfaCols.has('locked_until')) db.exec('ALTER TABLE user_mfa ADD COLUMN locked_until INTEGER NOT NULL DEFAULT 0');

  if (!db.prepare("SELECT 1 FROM pragma_table_info('oauth_states') WHERE name='reauth_user_id'").get()) {
    db.exec('ALTER TABLE oauth_states ADD COLUMN reauth_user_id TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('registration') WHERE name='oauth_only'").get()) {
    db.exec('ALTER TABLE registration ADD COLUMN oauth_only INTEGER NOT NULL DEFAULT 0');
  }
}

function secret() {
  return randomBytes(32).toString('base64url');
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

function cookieName(ctx: Context, name: string) {
  return (ctx.origin.startsWith('https:') ? '__Host-' : '') + 'yolo_' + name;
}

function setCookie(ctx: Context, name: string, value: string, seconds: number) {
  const secure = ctx.origin.startsWith('https:') ? '; Secure' : '';
  return `${cookieName(ctx, name)}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${secure}`;
}

function cookie(ctx: Context, request: Request, name: string) {
  const prefix = cookieName(ctx, name) + '=';
  for (const pair of request.headers.get('cookie')?.split(';') ?? []) {
    const part = pair.trim();
    if (part.startsWith(prefix)) {
      const value = part.slice(prefix.length);
      return tokenPattern.test(value) ? value : null;
    }
  }
  return null;
}

type TokenOptions = {
  mfaVerified?: boolean;
  mfaPending?: boolean;
  reauthAt?: number;
  purpose?: string;
};

function issueToken(ctx: Context, userId: string, kind: 'session' | 'code', seconds: number, opts: TokenOptions = {}) {
  const value = secret();
  const now = Date.now();
  ctx.db.prepare('DELETE FROM auth_tokens WHERE expires_at <= ?').run(now);
  const result = ctx.db.prepare(`INSERT INTO auth_tokens
    (hash, kind, user_id, expires_at, mfa_verified, mfa_pending, reauth_at, purpose, mfa_attempts)
    SELECT ?, ?, id, ?, ?, ?, ?, ?, 0 FROM users WHERE id = ? AND enabled = 1 AND deleted_at IS NULL`)
    .run(hash(value), kind, now + seconds * 1000, +(opts.mfaVerified ?? false), +(opts.mfaPending ?? false),
      opts.reauthAt ?? 0, opts.purpose ?? 'login', userId);
  if (!result.changes) throw new HttpError(403, 'account_disabled', 'An enabled account is required.');
  return value;
}

// Break-glass CLI / local preview recovery code only. Never exposed on web admin routes.
export function issueLoginCode(ctx: Context, userId: string): string {
  return issueToken(ctx, userId, 'code', 15 * 60, { purpose: 'recovery' });
}

// Single-use onboarding invite code for an unclaimed invited account only.
export function issueInviteCode(ctx: Context, userId: string): string {
  const row = ctx.db.prepare('SELECT claimed_at, enabled FROM users WHERE id = ? AND deleted_at IS NULL').get(userId);
  if (!row || !row.enabled) throw new HttpError(403, 'account_disabled', 'An enabled account is required.');
  if (row.claimed_at != null) {
    throw new HttpError(403, 'impersonation_forbidden', 'Cannot issue login codes for an existing claimed account.');
  }
  return issueToken(ctx, userId, 'code', 15 * 60, { purpose: 'invite' });
}

// Registration invite token allowing an invitee to register their own handle+password when signups are closed.
export function issueRegistrationInvite(ctx: Context, adminId: string, note = ''): { token: string; expiresAt: number } {
  const token = secret();
  const now = Date.now();
  const expiresAt = now + inviteSeconds * 1000;
  ctx.db.prepare('DELETE FROM invitations WHERE expires_at <= ? AND used_at IS NULL').run(now);
  ctx.db.prepare('INSERT INTO invitations(hash, note, created_by, created_at, expires_at) VALUES(?,?,?,?,?)')
    .run(hash(token), note.trim().slice(0, 120), adminId, now, expiresAt);
  return { token, expiresAt };
}

export function invalidateSessions(ctx: Context, userId: string): void {
  ctx.db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(userId);
}

export function currentSession(ctx: Context, request: Request): SessionInfo | null {
  const token = cookie(ctx, request, 'session');
  if (!token) return null;
  const tokenHash = hash(token);
  const row = ctx.db.prepare(`SELECT user_id, mfa_verified, reauth_at FROM auth_tokens
    WHERE hash = ? AND kind = 'session' AND mfa_pending = 0 AND expires_at > ?`)
    .get(tokenHash, Date.now());
  if (!row) return null;
  const user = getUser(ctx, String(row.user_id));
  if (!user?.enabled) return null;
  return { user, tokenHash, mfaVerified: !!row.mfa_verified, reauthAt: Number(row.reauth_at) };
}

export function pendingMfaSession(ctx: Context, request: Request): { user: User; tokenHash: string; attempts: number } | null {
  const token = cookie(ctx, request, 'session');
  if (!token) return null;
  const tokenHash = hash(token);
  const row = ctx.db.prepare(`SELECT user_id, mfa_attempts FROM auth_tokens
    WHERE hash = ? AND kind = 'session' AND mfa_pending = 1 AND expires_at > ?`)
    .get(tokenHash, Date.now());
  if (!row) return null;
  const user = getUser(ctx, String(row.user_id));
  return user?.enabled ? { user, tokenHash, attempts: Number(row.mfa_attempts ?? 0) } : null;
}

export function currentUser(ctx: Context, request: Request): User | null {
  return currentSession(ctx, request)?.user ?? null;
}

export function requireAdminMfa(ctx: Context, request: Request, preview = false): SessionInfo {
  const session = currentSession(ctx, request);
  if (!session?.user.enabled) throw new HttpError(401, 'login_required', 'Sign in to continue.');
  if (!session.user.admin) throw new HttpError(403, 'admin_required', 'Administrator access required.');
  if (preview && session.user.email === 'local@operator.invalid') return session;
  if (!session.user.mfaEnabled) {
    throw new HttpError(403, 'mfa_enrollment_required',
      'Administrators must enroll multi-factor authentication in Account before using admin controls.');
  }
  if (!session.mfaVerified) {
    throw new HttpError(403, 'mfa_required', 'Multi-factor authentication verification is required.');
  }
  return session;
}

export function requireReauth(ctx: Context, request: Request, preview = false): SessionInfo {
  const session = currentSession(ctx, request);
  if (!session?.user.enabled) throw new HttpError(401, 'login_required', 'Sign in to continue.');
  if (preview && session.user.email === 'local@operator.invalid') return session;
  if (!session.reauthAt || Date.now() - session.reauthAt > reauthWindowMs) {
    throw new HttpError(403, 'reauth_required', 'Recent authentication is required for this sensitive action.');
  }
  return session;
}

function endSession(ctx: Context, request: Request) {
  const old = cookie(ctx, request, 'session');
  if (old) ctx.db.prepare("DELETE FROM auth_tokens WHERE hash = ? AND kind = 'session'").run(hash(old));
}

export function startSession(
  ctx: Context,
  request: Request,
  userId: string,
  opts: { mfaVerified?: boolean; reauth?: boolean; forceDirect?: boolean } = {},
): { cookie: string; mfaPending: boolean } {
  endSession(ctx, request);
  const user = getUser(ctx, userId);
  if (!user?.enabled) throw new HttpError(403, 'account_disabled', 'An enabled account is required.');
  const now = Date.now();
  if (!opts.forceDirect && !opts.mfaVerified && user.mfaEnabled) {
    const token = issueToken(ctx, userId, 'session', pendingMfaSeconds, { mfaPending: true, mfaVerified: false, reauthAt: 0 });
    return { cookie: setCookie(ctx, 'session', token, pendingMfaSeconds), mfaPending: true };
  }
  const ttl = user.admin ? adminSessionSeconds : memberSessionSeconds;
  const token = issueToken(ctx, userId, 'session', ttl, {
    mfaPending: false,
    mfaVerified: !!opts.mfaVerified,
    reauthAt: opts.reauth ? now : 0,
  });
  return { cookie: setCookie(ctx, 'session', token, ttl), mfaPending: false };
}

function verifyUserMfaCode(ctx: Context, userId: string, rawCode: unknown, allowRecovery = true): 'totp' | 'recovery' | null {
  const row = ctx.db.prepare('SELECT sealed_secret, enabled, last_step, failed_attempts, locked_until FROM user_mfa WHERE user_id = ?').get(userId);
  if (!row || !row.enabled) return null;
  const now = Date.now();
  const lockedUntil = Number(row.locked_until ?? 0);
  if (lockedUntil > now) {
    throw new HttpError(429, 'mfa_locked', 'Too many failed MFA attempts on this account. Try again shortly.',
      Math.max(1, Math.ceil((lockedUntil - now) / 1000)));
  }
  if (typeof rawCode !== 'string' || !rawCode.trim() || rawCode.length > 64) {
    recordMfaFailure(ctx, userId, Number(row.failed_attempts ?? 0));
    return null;
  }
  const trimmed = rawCode.trim();
  const secretValue = unseal(ctx, `mfa:${userId}`, String(row.sealed_secret));
  const check = verifyTotp(secretValue, trimmed, Number(row.last_step));
  if (check.valid) {
    const updated = ctx.db.prepare('UPDATE user_mfa SET last_step = ?, failed_attempts = 0, locked_until = 0 WHERE user_id = ? AND last_step < ?')
      .run(check.step, userId, check.step);
    return updated.changes ? 'totp' : null;
  }
  if (allowRecovery) {
    const digest = hashRecoveryCode(trimmed);
    const used = ctx.db.prepare('UPDATE mfa_recovery_codes SET used_at = ? WHERE user_id = ? AND digest = ? AND used_at IS NULL')
      .run(now, userId, digest);
    if (used.changes) {
      ctx.db.prepare('UPDATE user_mfa SET failed_attempts = 0, locked_until = 0 WHERE user_id = ?').run(userId);
      return 'recovery';
    }
  }
  recordMfaFailure(ctx, userId, Number(row.failed_attempts ?? 0));
  return null;
}

function recordMfaFailure(ctx: Context, userId: string, previous: number) {
  const next = previous + 1;
  const lockMs = next >= 5 ? Math.min(900_000, 30_000 * Math.pow(2, Math.min(5, next - 5))) : 0;
  const lockedUntil = lockMs ? Date.now() + lockMs : 0;
  ctx.db.prepare('UPDATE user_mfa SET failed_attempts = ?, locked_until = ? WHERE user_id = ?')
    .run(next, lockedUntil, userId);
}

async function redeem(ctx: Context, request: Request, ip: string) {
  const { code } = await readJson(request);
  const value = typeof code === 'string' ? code.trim() : '';
  const started = tokenPattern.test(value) && transaction(ctx.db, () => {
    const row = ctx.db.prepare("DELETE FROM auth_tokens WHERE hash = ? AND kind = 'code' AND expires_at > ? RETURNING user_id, purpose")
      .get(hash(value), Date.now());
    if (!row) return null;
    const userId = String(row.user_id);
    if (String(row.purpose) === 'invite') {
      const claimed = ctx.db.prepare('UPDATE users SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL AND enabled = 1')
        .run(Date.now(), userId);
      if (!claimed.changes) return null;
      ctx.db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND kind = 'code' AND purpose = 'invite'").run(userId);
      recordAudit(ctx, userId, 'Invitation claimed', userId, undefined, ip);
    } else {
      recordAudit(ctx, userId, 'Recovery code redeemed', userId, undefined, ip);
    }
    return startSession(ctx, request, userId, { reauth: true });
  });
  if (!started) {
    recordAudit(ctx, null, 'Login code rejected', 'auth', undefined, ip);
    throw new HttpError(401, 'invalid_code', 'This login code is invalid or has expired.');
  }
  return sessionResponse(started.cookie, started.mfaPending);
}

async function verifyMfaLogin(ctx: Context, request: Request, ip: string) {
  const pending = pendingMfaSession(ctx, request);
  if (!pending) throw new HttpError(401, 'mfa_session_expired', 'Sign in again to complete multi-factor verification.');
  const body = await readJson(request);
  if (Object.keys(body).length !== 1 || typeof body.code !== 'string') {
    throw new HttpError(400, 'invalid_request', 'Enter your 6-digit authenticator code or a recovery code.');
  }
  const outcome = transaction(ctx.db, () => {
    const current = pendingMfaSession(ctx, request);
    if (!current) return { ok: false as const, revoked: true };
    const kind = verifyUserMfaCode(ctx, current.user.id, body.code, true);
    if (!kind) {
      const nextAttempts = current.attempts + 1;
      if (nextAttempts >= maxMfaPendingAttempts) {
        ctx.db.prepare('DELETE FROM auth_tokens WHERE hash = ?').run(current.tokenHash);
        recordAudit(ctx, current.user.id, 'MFA pending session revoked (brute force)', current.user.id, { attempts: nextAttempts }, ip);
        return { ok: false as const, revoked: true };
      }
      ctx.db.prepare('UPDATE auth_tokens SET mfa_attempts = ? WHERE hash = ?').run(nextAttempts, current.tokenHash);
      recordAudit(ctx, current.user.id, 'MFA verification failed', current.user.id, { attempts: nextAttempts }, ip);
      return { ok: false as const, revoked: false };
    }
    const session = startSession(ctx, request, current.user.id, { mfaVerified: true, reauth: true });
    recordAudit(ctx, current.user.id, 'MFA verified', current.user.id, { method: kind }, ip);
    return { ok: true as const, session };
  });
  if (!outcome.ok) {
    if (outcome.revoked) {
      throw new HttpError(401, 'mfa_session_revoked', 'Too many failed MFA attempts. Sign in again.');
    }
    throw new HttpError(401, 'invalid_mfa_code', 'Invalid authenticator or recovery code.');
  }
  return sessionResponse(outcome.session.cookie, false);
}

function sessionResponse(session: string, mfaRequired = false) {
  return json(mfaRequired ? { ok: true, mfaRequired: true } : { ok: true }, 200, { 'Set-Cookie': session, 'Cache-Control': 'no-store' });
}

export function signupsEnabled(ctx: Context): boolean {
  const row = ctx.db.prepare('SELECT enabled FROM registration WHERE id = 1').get();
  return row ? !!row.enabled : ctx.env.SIGNUPS_ENABLED?.trim().toLowerCase() !== 'false';
}

export function oauthOnlySignup(ctx: Context): boolean {
  const row = ctx.db.prepare('SELECT oauth_only FROM registration WHERE id = 1').get();
  return row ? !!row.oauth_only : false;
}

function requireOpen(ctx: Context, local = false, hasValidInvite = false) {
  if (!hasValidInvite && !signupsEnabled(ctx)) throw new HttpError(403, 'signups_disabled', 'New accounts require an invitation.');
  if (!hasValidInvite && local && oauthOnlySignup(ctx)) {
    throw new HttpError(403, 'oauth_signup_only', 'New signups require an enabled OAuth provider.');
  }
}

function checkSignupAbuse(ctx: Context, ip: string) {
  if (ctx.env.DISABLE_SIGNUP_RATE_LIMIT === 'true') return;
  const cutoff = Date.now() - 3_600_000;
  ctx.db.prepare('DELETE FROM signup_events WHERE time < ?').run(cutoff);
  const ipCount = Number(ctx.db.prepare('SELECT COUNT(*) AS n FROM signup_events WHERE ip = ?').get(ip)!.n);
  if (ipCount >= ctx.globalLimits.maxSignupsPerIpHour) {
    recordAudit(ctx, null, 'Signup throttled (IP)', ip, { count: ipCount }, ip);
    throw new HttpError(429, 'signup_rate_limited', 'Too many new accounts created from this address. Try again later.', 3600);
  }
  const globalCount = Number(ctx.db.prepare('SELECT COUNT(*) AS n FROM signup_events').get()!.n);
  if (globalCount >= ctx.globalLimits.maxSignupsGlobalHour) {
    recordAudit(ctx, null, 'Signup throttled (global)', 'registration', { count: globalCount }, ip);
    throw new HttpError(429, 'signup_rate_limited', 'Account registration is temporarily busy. Try again later.', 600);
  }
}

function recordSignup(ctx: Context, ip: string) {
  ctx.db.prepare('INSERT INTO signup_events(ip, time) VALUES (?, ?)').run(ip, Date.now());
}

function localAddress(handle: unknown) {
  const name = typeof handle === 'string' ? handle.trim() : '';
  if (!/^@?[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/.test(name)) {
    throw new HttpError(400, 'invalid_handle', 'Use 3 to 32 letters, numbers, underscores or hyphens. Start with a letter or number.');
  }
  return name.replace(/^@/, '').toLowerCase() + localSuffix;
}

function password(value: unknown) {
  if (typeof value !== 'string' || value.length > 128 || value.length < 12 || !value.trim() || !value.isWellFormed()) {
    throw new HttpError(400, 'invalid_password', 'Use a password of 12 to 128 characters.');
  }
  return value;
}

// Bound both worker-pool occupancy and memory (32 MiB per scrypt); never queue passwords.
let hashing = 0;
async function digest(value: string, salt: string) {
  if (hashing >= 2) throw new HttpError(429, 'auth_busy', 'Sign-in is busy. Try again shortly.', 1);
  hashing++;
  try {
    const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
    scrypt(value, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
    return await promise;
  } finally {
    hashing--;
  }
}

async function localAuth(ctx: Context, request: Request, ip: string, signup: boolean, bootstrap = false) {
  const body = await readJson(request);
  const initial = setup.get(ctx);
  const inviteToken = signup && !bootstrap && typeof body.invite === 'string' ? body.invite.trim() : '';
  const allowedKeys = bootstrap ? ['handle', 'password', 'code'] : signup ? ['handle', 'password', 'invite'] : ['handle', 'password'];
  const keys = Object.keys(body);
  if (keys.some(k => !allowedKeys.includes(k)) || (!bootstrap && !signup && keys.length !== 2)
    || (bootstrap && keys.length !== 3) || (signup && !bootstrap && (keys.length < 2 || keys.length > 3))) {
    throw new HttpError(400, 'invalid_request', 'Enter a handle and password.');
  }
  function checkInvite(consume: boolean): boolean {
    if (!inviteToken) return false;
    if (!tokenPattern.test(inviteToken)) throw new HttpError(403, 'invalid_invite', 'This invitation token is invalid or has expired.');
    const now = Date.now();
    const h = hash(inviteToken);
    if (!consume) {
      const ok = ctx.db.prepare('SELECT 1 FROM invitations WHERE hash=? AND used_at IS NULL AND expires_at>?').get(h, now);
      if (!ok) throw new HttpError(403, 'invalid_invite', 'This invitation token is invalid or has expired.');
      return true;
    }
    const used = ctx.db.prepare('UPDATE invitations SET used_at=? WHERE hash=? AND used_at IS NULL AND expires_at>?').run(now, h, now);
    if (!used.changes) throw new HttpError(403, 'invalid_invite', 'This invitation token is invalid or has expired.');
    return true;
  }
  function authorizeSignup(consume: boolean) {
    if (!bootstrap) {
      const invited = checkInvite(consume);
      requireOpen(ctx, true, invited);
      if (!invited) checkSignupAbuse(ctx, ip);
      return;
    }
    if (!initial || !setupOpen(ctx) || typeof body.code !== 'string' || hash(body.code.trim()) !== initial.digest) {
      recordAudit(ctx, null, 'Setup denied', 'setup', undefined, ip);
      throw new HttpError(403, 'setup_denied', 'Setup is closed or the operator code is invalid.');
    }
  }
  const email = localAddress(body.handle);
  const cleanHandle = email.split('@')[0];
  const value = password(body.password);
  if (signup) {
    authorizeSignup(false);
    const salt = secret();
    const key = await digest(value, salt);
    const response = transaction(ctx.db, () => {
      authorizeSignup(true);
      if (ctx.db.prepare('SELECT 1 FROM users WHERE email = ? OR publisher_handle = ?').get(email, cleanHandle)) {
        throw new HttpError(409, 'handle_taken', 'That handle is already in use.');
      }
      const user = createUser(ctx, email, bootstrap, true);
      ctx.db.prepare('INSERT INTO passwords(user_id,salt,digest) VALUES (?,?,?)').run(user.id, salt, key);
      if (!bootstrap) recordSignup(ctx, ip);
      recordAudit(ctx, user.id, bootstrap ? 'Initial administrator created' : 'Account registered', user.id,
        { method: inviteToken ? 'invite_password' : 'password' }, ip);
      const started = startSession(ctx, request, user.id, { reauth: true });
      return sessionResponse(started.cookie, started.mfaPending);
    });
    if (bootstrap && initial) {
      setup.delete(ctx);
      unlinkSync(initial.path);
    }
    return response;
  }

  const row = ctx.db.prepare(`SELECT p.user_id, p.salt, p.digest FROM passwords p JOIN users u ON u.id = p.user_id
    WHERE u.email = ? AND u.enabled = 1 AND u.deleted_at IS NULL`).get(email);
  // Unknown and disabled handles go through the same expensive operation.
  const key = await digest(value, row ? String(row.salt) : secret());
  if (!row || !timingSafeEqual(key, row.digest as Uint8Array)) {
    recordAudit(ctx, null, 'Password login failed', email.split('@')[0], undefined, ip);
    throw new HttpError(401, 'invalid_credentials', 'Incorrect handle or password.');
  }
  return transaction(ctx.db, () => {
    if (!ctx.db.prepare('SELECT 1 FROM passwords WHERE user_id = ? AND salt = ?').get(row.user_id, row.salt)) {
      throw new HttpError(401, 'invalid_credentials', 'Incorrect handle or password.');
    }
    const userId = String(row.user_id);
    const started = startSession(ctx, request, userId, { reauth: true });
    recordAudit(ctx, userId, 'Password login', userId, { mfaPending: started.mfaPending }, ip);
    return sessionResponse(started.cookie, started.mfaPending);
  });
}

async function changePassword(ctx: Context, user: User, request: Request, ip: string) {
  const body = await readJson(request);
  if (Object.keys(body).length !== 2) throw new HttpError(400, 'invalid_request', 'Enter your current and new passwords.');
  const current = password(body.currentPassword);
  const next = password(body.newPassword);
  const row = ctx.db.prepare('SELECT salt, digest FROM passwords WHERE user_id = ?').get(user.id);
  if (!row || !timingSafeEqual(await digest(current, String(row.salt)), row.digest as Uint8Array)) {
    throw new HttpError(403, 'incorrect_password', 'Incorrect current password.');
  }
  if (current === next) throw new HttpError(400, 'unchanged_password', 'Choose a different password.');
  const salt = secret();
  const key = await digest(next, salt);
  return transaction(ctx.db, () => {
    // Hashing yields the event loop. Another change or logout must win over a stale session.
    const live = currentSession(ctx, request);
    if (live?.user.id !== user.id || !ctx.db.prepare(
      'UPDATE passwords SET salt = ?, digest = ? WHERE user_id = ? AND salt = ?').run(salt, key, user.id, row.salt).changes) {
      throw new HttpError(401, 'login_required', 'Sign in again to change your password.');
    }
    invalidateSessions(ctx, user.id);
    const started = startSession(ctx, request, user.id, { mfaVerified: live.mfaVerified, reauth: true, forceDirect: true });
    recordAudit(ctx, user.id, 'Password changed', user.id, undefined, ip);
    return sessionResponse(started.cookie, false);
  });
}

// Allows an invited account without a password or OAuth identity to set a permanent handle + password
// so they are never locked out when their initial 7-day onboarding session expires.
async function setInitialPassword(ctx: Context, user: User, request: Request, ip: string, preview = false) {
  requireReauth(ctx, request, preview);
  if (user.hasPassword || user.oauthProvider) {
    throw new HttpError(409, 'credentials_exist', 'This account already has sign-in credentials configured.');
  }
  const body = await readJson(request);
  if (Object.keys(body).length !== 2) throw new HttpError(400, 'invalid_request', 'Choose a handle and password.');
  const email = localAddress(body.handle);
  const cleanHandle = email.split('@')[0];
  const next = password(body.password);
  const salt = secret();
  const key = await digest(next, salt);
  return transaction(ctx.db, () => {
    const live = currentSession(ctx, request);
    if (live?.user.id !== user.id) throw new HttpError(401, 'login_required', 'Sign in again.');
    if (ctx.db.prepare('SELECT 1 FROM passwords WHERE user_id=?').get(user.id)) {
      throw new HttpError(409, 'credentials_exist', 'Password is already set.');
    }
    if (ctx.db.prepare('SELECT 1 FROM users WHERE (email=? OR publisher_handle=?) AND id<>?').get(email, cleanHandle, user.id)) {
      throw new HttpError(409, 'handle_taken', 'That handle is already in use.');
    }
    ctx.db.prepare('UPDATE users SET email=?, publisher_handle=? WHERE id=?').run(email, cleanHandle, user.id);
    ctx.db.prepare('INSERT INTO passwords(user_id,salt,digest) VALUES (?,?,?)').run(user.id, salt, key);
    invalidateSessions(ctx, user.id);
    const started = startSession(ctx, request, user.id, { mfaVerified: live.mfaVerified, reauth: true, forceDirect: true });
    recordAudit(ctx, user.id, 'Initial handle and password set', user.id, undefined, ip);
    return sessionResponse(started.cookie, false);
  });
}

async function reauth(ctx: Context, user: User, request: Request, ip: string) {
  const session = currentSession(ctx, request);
  if (!session || session.user.id !== user.id) throw new HttpError(401, 'login_required', 'Sign in to continue.');
  const body = await readJson(request);
  const fields = Object.keys(body);
  if (!fields.length || fields.some(f => f !== 'password' && f !== 'code')) {
    throw new HttpError(400, 'invalid_request', 'Provide your authenticator code or password.');
  }
  const hasPassword = ctx.db.prepare('SELECT salt, digest FROM passwords WHERE user_id = ?').get(user.id);
  if (user.mfaEnabled) {
    if (typeof body.code !== 'string') throw new HttpError(400, 'mfa_code_required', 'Enter your authenticator code to confirm.');
    const kind = verifyUserMfaCode(ctx, user.id, body.code, true);
    if (!kind) {
      recordAudit(ctx, user.id, 'Step-up reauth failed', user.id, { method: 'mfa' }, ip);
      throw new HttpError(403, 'invalid_mfa_code', 'Invalid authenticator code.');
    }
  } else if (hasPassword) {
    const supplied = password(body.password);
    const derived = await digest(supplied, String(hasPassword.salt));
    if (!timingSafeEqual(derived, hasPassword.digest as Uint8Array)) {
      recordAudit(ctx, user.id, 'Step-up reauth failed', user.id, { method: 'password' }, ip);
      throw new HttpError(403, 'incorrect_password', 'Incorrect password.');
    }
  } else {
    throw new HttpError(403, 'oauth_reauth_required',
      'Use OAuth re-authentication or enroll multi-factor authentication to confirm your identity.');
  }
  const now = Date.now();
  const updated = ctx.db.prepare("UPDATE auth_tokens SET reauth_at = ? WHERE hash = ? AND kind = 'session' AND mfa_pending = 0")
    .run(now, session.tokenHash);
  if (!updated.changes) throw new HttpError(401, 'login_required', 'Sign in again.');
  recordAudit(ctx, user.id, 'Step-up re-authenticated', user.id, undefined, ip);
  return json({ ok: true, reauthUntil: now + reauthWindowMs });
}

export async function mfaRoute(ctx: Context, user: User, request: Request, ip: string, preview = false): Promise<Response> {
  const path = new URL(request.url).pathname;
  const { method } = request;
  if (path === '/api/app/mfa' && method === 'GET') {
    const row = ctx.db.prepare('SELECT enabled, enabled_at FROM user_mfa WHERE user_id = ?').get(user.id);
    const remaining = Number(ctx.db.prepare('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL').get(user.id)!.n);
    const session = currentSession(ctx, request);
    return json({
      enabled: !!row?.enabled,
      required: user.admin,
      verified: !!session?.mfaVerified,
      recoveryRemaining: remaining,
      enabledAt: row?.enabled_at ? Number(row.enabled_at) : null,
      reauthActive: !!session && (preview && user.email === 'local@operator.invalid' || (Date.now() - session.reauthAt <= reauthWindowMs)),
    });
  }
  if (path === '/api/app/mfa/enroll' && method === 'POST') {
    requireReauth(ctx, request, preview);
    const existing = ctx.db.prepare('SELECT enabled FROM user_mfa WHERE user_id = ?').get(user.id);
    if (existing?.enabled) throw new HttpError(409, 'mfa_already_enabled', 'Multi-factor authentication is already enabled.');
    const totpSecret = generateTotpSecret();
    const sealed = seal(ctx, `mfa:${user.id}`, totpSecret);
    ctx.db.prepare(`INSERT INTO user_mfa(user_id,sealed_secret,enabled,last_step,created_at,enabled_at,failed_attempts,locked_until)
      VALUES(?,?,0,0,?,NULL,0,0) ON CONFLICT(user_id) DO UPDATE SET
      sealed_secret=excluded.sealed_secret,enabled=0,last_step=0,created_at=excluded.created_at,enabled_at=NULL,failed_attempts=0,locked_until=0`)
      .run(user.id, sealed, Date.now());
    const label = '@' + user.publisherHandle;
    return json({ secret: totpSecret, uri: totpUri(totpSecret, label) }, 200, { 'Cache-Control': 'no-store' });
  }
  if (path === '/api/app/mfa/confirm' && method === 'POST') {
    // Require recent authentication so a stale hijacked session cannot lock out the real owner by enrolling attacker MFA.
    requireReauth(ctx, request, preview);
    const body = await readJson(request);
    if (Object.keys(body).length !== 1 || typeof body.code !== 'string') {
      throw new HttpError(400, 'invalid_request', 'Enter the 6-digit code from your authenticator app.');
    }
    const row = ctx.db.prepare('SELECT sealed_secret, enabled FROM user_mfa WHERE user_id = ?').get(user.id);
    if (!row || row.enabled) throw new HttpError(409, 'mfa_not_pending', 'Start MFA enrollment first.');
    const secretValue = unseal(ctx, `mfa:${user.id}`, String(row.sealed_secret));
    const check = verifyTotp(secretValue, body.code, 0);
    if (!check.valid) throw new HttpError(400, 'invalid_mfa_code', 'The 6-digit code did not match. Check your device clock and try again.');
    const recoveryCodes = generateRecoveryCodes(10);
    const cookieHeader = transaction(ctx.db, () => {
      const now = Date.now();
      ctx.db.prepare('UPDATE user_mfa SET enabled = 1, last_step = ?, enabled_at = ?, failed_attempts = 0, locked_until = 0 WHERE user_id = ?')
        .run(check.step, now, user.id);
      ctx.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(user.id);
      const insert = ctx.db.prepare('INSERT INTO mfa_recovery_codes(id,user_id,digest) VALUES(?,?,?)');
      for (const code of recoveryCodes) insert.run(randomUUID(), user.id, hashRecoveryCode(code));
      invalidateSessions(ctx, user.id);
      const started = startSession(ctx, request, user.id, { mfaVerified: true, reauth: true, forceDirect: true });
      recordAudit(ctx, user.id, 'MFA enabled', user.id, undefined, ip);
      return started.cookie;
    });
    return json({ ok: true, recoveryCodes }, 200, { 'Set-Cookie': cookieHeader, 'Cache-Control': 'no-store' });
  }
  if (path === '/api/app/mfa/disable' && method === 'POST') {
    if (user.admin) throw new HttpError(403, 'admin_mfa_required', 'Administrators cannot disable multi-factor authentication.');
    requireReauth(ctx, request, preview);
    const body = await readJson(request);
    if (Object.keys(body).length !== 1 || typeof body.code !== 'string') {
      throw new HttpError(400, 'invalid_request', 'Enter your authenticator or recovery code.');
    }
    transaction(ctx.db, () => {
      if (!verifyUserMfaCode(ctx, user.id, body.code, true)) {
        throw new HttpError(403, 'invalid_mfa_code', 'Invalid authenticator or recovery code.');
      }
      ctx.db.prepare('DELETE FROM user_mfa WHERE user_id = ?').run(user.id);
      ctx.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(user.id);
      recordAudit(ctx, user.id, 'MFA disabled', user.id, undefined, ip);
    });
    return json({ ok: true });
  }
  if (path === '/api/app/mfa/recovery' && method === 'POST') {
    if (!user.mfaEnabled) throw new HttpError(409, 'mfa_not_enabled', 'Enable multi-factor authentication first.');
    requireReauth(ctx, request, preview);
    const body = await readJson(request);
    if (Object.keys(body).length !== 1 || typeof body.code !== 'string') {
      throw new HttpError(400, 'invalid_request', 'Enter a current 6-digit authenticator code.');
    }
    const recoveryCodes = generateRecoveryCodes(10);
    transaction(ctx.db, () => {
      if (!verifyUserMfaCode(ctx, user.id, body.code, false)) {
        throw new HttpError(403, 'invalid_mfa_code', 'Enter a current 6-digit authenticator code.');
      }
      ctx.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(user.id);
      const insert = ctx.db.prepare('INSERT INTO mfa_recovery_codes(id,user_id,digest) VALUES(?,?,?)');
      for (const code of recoveryCodes) insert.run(randomUUID(), user.id, hashRecoveryCode(code));
      recordAudit(ctx, user.id, 'MFA recovery codes regenerated', user.id, undefined, ip);
    });
    return json({ ok: true, recoveryCodes }, 200, { 'Cache-Control': 'no-store' });
  }
  throw new HttpError(404, 'not_found', 'MFA route not found.');
}

const providers = [
  {
    name: 'google', scope: 'openid email',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    profile: 'https://openidconnect.googleapis.com/v1/userinfo',
  },
  {
    name: 'github', scope: 'read:user user:email',
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    profile: 'https://api.github.com/user',
  },
  {
    name: 'discord', scope: 'identify email',
    authorize: 'https://discord.com/oauth2/authorize',
    token: 'https://discord.com/api/oauth2/token',
    profile: 'https://discord.com/api/users/@me',
  },
] as const;

type OAuthProvider = typeof providers[number];

function callbackURL(ctx: Context, provider: OAuthProvider) {
  return `${ctx.origin}/auth/user/${provider.name}/callback`;
}

function credentials(ctx: Context, provider: OAuthProvider) {
  const row = ctx.db.prepare('SELECT enabled, client_id, sealed_secret FROM oauth_clients WHERE provider = ?').get(provider.name);
  if (row?.client_id) return { enabled: !!row.enabled, id: String(row.client_id), key: String(row.sealed_secret), source: 'web' };
  const prefix = provider.name.toUpperCase();
  const id = ctx.env[`${prefix}_CLIENT_ID`]?.trim();
  const key = ctx.env[`${prefix}_CLIENT_SECRET`]?.trim();
  return id && key ? { enabled: !row || !!row.enabled, id, key, source: 'environment' } : null;
}

export function oauthProviders(ctx: Context): string[] {
  return providers.filter(provider => credentials(ctx, provider)?.enabled).map(provider => provider.name);
}

function saveClient(ctx: Context, provider: OAuthProvider, body: Record<string, unknown>) {
  const { enabled, clientId, clientSecret } = body;
  const current = credentials(ctx, provider);
  const id = typeof clientId === 'string' ? clientId.trim() : '';
  if (typeof enabled !== 'boolean' || !/^[!-~]{1,512}$/.test(id) ||
    Object.keys(body).some(key => !['enabled', 'clientId', 'clientSecret'].includes(key))) {
    throw new HttpError(400, 'invalid_client', 'Enter a valid OAuth client ID and access setting.');
  }
  let sealed: string | null;
  if (clientSecret === undefined) {
    if (current?.id !== id) throw new HttpError(400, 'secret_required', 'Enter the secret for this client ID.');
    sealed = current.source === 'web' ? current.key : null;
  } else {
    if (typeof clientSecret !== 'string' || !/^[!-~]{1,4096}$/.test(clientSecret)) {
      throw new HttpError(400, 'invalid_secret', 'Enter a valid OAuth client secret.');
    }
    sealed = seal(ctx, `oauth:${provider.name}:${id}`, clientSecret);
  }
  // An enable/disable override for environment credentials never copies their secret into the database.
  ctx.db.prepare(`INSERT OR REPLACE INTO oauth_clients(provider,enabled,client_id,sealed_secret) VALUES (?,?,?,?)`)
    .run(provider.name, +enabled, sealed ? id : null, sealed);
}

export async function settingsRoute(ctx: Context, user: User, request: Request, ip = '', preview = false): Promise<Response> {
  const path = new URL(request.url).pathname;
  const { method } = request;
  if (path === '/api/app/password' && method === 'POST') return changePassword(ctx, user, request, ip);
  if (path === '/api/app/password/set' && method === 'POST') return setInitialPassword(ctx, user, request, ip, preview);
  if (path === '/api/app/reauth' && method === 'POST') return reauth(ctx, user, request, ip);
  if (path === '/api/app/sessions/revoke' && method === 'POST') {
    const live = currentSession(ctx, request);
    if (!live) throw new HttpError(401, 'login_required', 'Sign in to continue.');
    ctx.db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND hash <> ?').run(user.id, live.tokenHash);
    recordAudit(ctx, user.id, 'Other sessions signed out', user.id, undefined, ip);
    return json({ ok: true });
  }
  if (path.startsWith('/api/app/mfa')) return mfaRoute(ctx, user, request, ip, preview);
  if (!user.admin) throw new HttpError(403, 'admin_required', 'Administrator access required.');
  const root = '/api/admin/identity';
  if (path === root && method === 'GET') {
    const clients = providers.map(provider => {
      const client = credentials(ctx, provider);
      return {
        name: provider.name, callback: callbackURL(ctx, provider), clientId: client?.id ?? '',
        enabled: client?.enabled ?? false, source: client?.source ?? 'none',
      };
    });
    return json({ signups: signupsEnabled(ctx), oauthOnly: oauthOnlySignup(ctx), providers: clients }, 200, { 'Cache-Control': 'no-store' });
  }
  if (path === root && method === 'PATCH') {
    const body = await readJson(request);
    const { signups, oauthOnly } = body;
    const keys = Object.keys(body);
    if (!keys.length || keys.some(k => k !== 'signups' && k !== 'oauthOnly')
      || (signups !== undefined && typeof signups !== 'boolean')
      || (oauthOnly !== undefined && typeof oauthOnly !== 'boolean')) {
      throw new HttpError(400, 'invalid_registration', 'Choose whether to allow signups.');
    }
    const nextEnabled = signups ?? signupsEnabled(ctx);
    const nextOauthOnly = oauthOnly ?? oauthOnlySignup(ctx);
    transaction(ctx.db, () => {
      ctx.db.prepare('INSERT OR REPLACE INTO registration(id, enabled, oauth_only) VALUES (1, ?, ?)')
        .run(+nextEnabled, +nextOauthOnly);
      recordAudit(ctx, user.id, nextEnabled ? 'Signups opened' : 'Signups closed', 'registration',
        { oauthOnly: nextOauthOnly }, ip);
    });
    return json({ ok: true });
  }
  const provider = providers.find(item => path === `${root}/${item.name}`);
  if (provider && (method === 'PUT' || method === 'DELETE')) {
    const body = method === 'PUT' ? await readJson(request) : null;
    transaction(ctx.db, () => {
      if (body) saveClient(ctx, provider, body);
      else ctx.db.prepare('INSERT OR REPLACE INTO oauth_clients(provider, enabled) VALUES (?, 0)').run(provider.name);
      ctx.db.prepare('DELETE FROM oauth_states WHERE provider = ?').run(provider.name);
      recordAudit(ctx, user.id, body ? 'OAuth settings saved' : 'OAuth credentials removed', provider.name, undefined, ip);
    });
    return json({ ok: true });
  }
  throw new HttpError(404, 'not_found', 'Identity settings route not found.');
}

function redirect(location: string, session?: string) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (session) headers.set('Set-Cookie', session);
  return new Response(null, { status: 302, headers });
}

function oauthError(error: string) {
  return redirect(`/login?error=${error}`);
}

function startOAuth(ctx: Context, provider: OAuthProvider, clientId: string, callback: string, reauthUserId: string | null = null) {
  const state = secret();
  // Only the initiating browser holds the PKCE verifier. The URL carries no usable cookie value.
  const verifier = secret();
  const challenge = hash(verifier);
  const now = Date.now();
  ctx.db.prepare('DELETE FROM oauth_states WHERE expires_at <= ?').run(now);
  ctx.db.prepare('INSERT INTO oauth_states (state_hash, verifier_hash, provider, expires_at, reauth_user_id) VALUES (?, ?, ?, ?, ?)')
    .run(hash(state), challenge, provider.name, now + stateSeconds * 1000, reauthUserId);
  const query = new URLSearchParams({
    client_id: clientId, redirect_uri: callback, response_type: 'code', scope: provider.scope, state,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  return redirect(`${provider.authorize}?${query}`, setCookie(ctx, 'oauth', verifier, stateSeconds));
}

type Identity = { subject: string; email: string };
type Identification = Identity | 'email_unverified' | 'oauth_failed';

async function identify(ctx: Context, provider: OAuthProvider, body: URLSearchParams, signal: AbortSignal): Promise<Identification> {
  const options = { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) } as const;
  const tokenResponse = await ctx.fetch(provider.token, {
    ...options, method: 'POST', headers: { Accept: 'application/json' }, body,
  });
  if (!tokenResponse.ok) return 'oauth_failed';
  const token: unknown = await tokenResponse.json();
  if (!isObject(token) || typeof token.access_token !== 'string' || !token.access_token) return 'oauth_failed';
  const headers = { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json', 'User-Agent': 'yolo-auto-community' };
  const response = await ctx.fetch(provider.profile, { ...options, headers });
  if (!response.ok) return 'oauth_failed';
  const profile: unknown = await response.json();
  if (!isObject(profile)) return 'oauth_failed';

  if (provider.name === 'github') {
    if (typeof profile.id !== 'number' || !Number.isSafeInteger(profile.id) || profile.id <= 0) return 'oauth_failed';
    const lookup = await ctx.fetch('https://api.github.com/user/emails', { ...options, headers });
    if (!lookup.ok) return 'oauth_failed';
    const emails: unknown = await lookup.json();
    if (!Array.isArray(emails)) return 'oauth_failed';
    const primary = emails.find(entry => isObject(entry) && entry.primary === true);
    const email = primary?.verified === true && normalizeEmail(primary.email);
    return email ? { subject: String(profile.id), email } : 'email_unverified';
  }

  const google = provider.name === 'google';
  const subject = google ? profile.sub : profile.id;
  if (typeof subject !== 'string' || !subject.trim()) return 'oauth_failed';
  const verified = google ? profile.email_verified : profile.verified;
  const email = verified === true && normalizeEmail(profile.email);
  return email ? { subject, email } : 'email_unverified';
}

function signIn(ctx: Context, request: Request, provider: string, identity: Identity, ip: string, reauthUserId: string | null) {
  return transaction(ctx.db, () => {
    const row = ctx.db.prepare(`SELECT u.id, u.enabled, u.deleted_at FROM oauth_identities i JOIN users u ON u.id = i.user_id
      WHERE i.provider = ? AND i.subject = ?`).get(provider, identity.subject);
    if (reauthUserId) {
      const live = currentSession(ctx, request);
      if (!live || live.user.id !== reauthUserId || !row || String(row.id) !== reauthUserId || !row.enabled || row.deleted_at != null) {
        return redirect('/app#account?reauth=failed');
      }
      ctx.db.prepare("UPDATE auth_tokens SET reauth_at = ? WHERE hash = ? AND kind = 'session' AND mfa_pending = 0")
        .run(Date.now(), live.tokenHash);
      recordAudit(ctx, reauthUserId, 'OAuth step-up re-authenticated', reauthUserId, { provider }, ip);
      return redirect('/app#account?reauth=ok');
    }
    let userId: string;
    if (row) {
      if (!row.enabled || row.deleted_at != null) return oauthError('account_disabled');
      userId = String(row.id);
    } else {
      if (!signupsEnabled(ctx)) return oauthError('signups_disabled');
      try {
        checkSignupAbuse(ctx, ip);
      } catch {
        return oauthError('signup_rate_limited');
      }
      // Email collisions never link a new identity, including to locally provisioned accounts.
      if (ctx.db.prepare('SELECT 1 FROM users WHERE email = ?').get(identity.email)) return oauthError('email_in_use');
      userId = createUser(ctx, identity.email, false, true).id;
      ctx.db.prepare('INSERT INTO oauth_identities (provider, subject, user_id) VALUES (?, ?, ?)')
        .run(provider, identity.subject, userId);
      recordSignup(ctx, ip);
      recordAudit(ctx, userId, 'Account registered', userId, { method: provider }, ip);
    }
    const started = startSession(ctx, request, userId, { reauth: true });
    recordAudit(ctx, userId, 'OAuth login', userId, { provider, mfaPending: started.mfaPending }, ip);
    return redirect(started.mfaPending ? '/login?mfa=1' : '/app', started.cookie);
  });
}

async function oauth(ctx: Context, request: Request, url: URL, provider: OAuthProvider, mode: 'start' | 'reauth' | 'callback', ip: string) {
  const client = credentials(ctx, provider);
  if (!client?.enabled) return oauthError('oauth_failed');
  const callback = callbackURL(ctx, provider);
  if (mode === 'start') return startOAuth(ctx, provider, client.id, callback, null);
  if (mode === 'reauth') {
    const live = currentSession(ctx, request);
    if (!live || live.user.oauthProvider !== provider.name) return redirect('/app#account?reauth=failed');
    return startOAuth(ctx, provider, client.id, callback, live.user.id);
  }

  const verifier = cookie(ctx, request, 'oauth');
  const states = url.searchParams.getAll('state');
  if (!verifier || states.length !== 1 || !tokenPattern.test(states[0])) return oauthError('invalid_state');
  const stateRow = ctx.db.prepare(`DELETE FROM oauth_states
    WHERE state_hash = ? AND verifier_hash = ? AND provider = ? AND expires_at > ? RETURNING reauth_user_id`)
    .get(hash(states[0]), hash(verifier), provider.name, Date.now());
  if (!stateRow) return oauthError('invalid_state');
  const reauthUserId = stateRow.reauth_user_id == null ? null : String(stateRow.reauth_user_id);
  const codes = url.searchParams.getAll('code');
  if (url.searchParams.has('error') || codes.length !== 1 || !codes[0]) return oauthError('oauth_failed');
  let identity: Identification;
  try {
    const key = client.source === 'web' ? unseal(ctx, `oauth:${provider.name}:${client.id}`, client.key) : client.key;
    const body = new URLSearchParams({
      client_id: client.id, client_secret: key, grant_type: 'authorization_code',
      redirect_uri: callback, code: codes[0], code_verifier: verifier,
    });
    identity = await identify(ctx, provider, body, request.signal);
  } catch {
    // Never forward vault, network or provider errors to the browser.
    return oauthError('oauth_failed');
  }
  if (typeof identity === 'string') return oauthError(identity);
  if (/@(?:accounts|operator|deleted)\.invalid\.?$/.test(identity.email) || identity.email.includes('\0') || identity.subject.includes('\0')) {
    return oauthError('email_unverified');
  }
  const latest = credentials(ctx, provider);
  if (!latest?.enabled || latest.id !== client.id || latest.key !== client.key) return oauthError('oauth_failed');
  return signIn(ctx, request, provider.name, identity, ip, reauthUserId);
}

export async function authRoute(ctx: Context, request: Request, ip = ''): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'POST') {
    if (url.pathname === '/auth/code') return redeem(ctx, request, ip);
    if (url.pathname === '/auth/mfa/verify') return verifyMfaLogin(ctx, request, ip);
    if (url.pathname === '/auth/setup') return localAuth(ctx, request, ip, true, true);
    if (url.pathname === '/auth/signup') return localAuth(ctx, request, ip, true);
    if (url.pathname === '/auth/login') return localAuth(ctx, request, ip, false);
    if (url.pathname === '/auth/logout') {
      endSession(ctx, request);
      const verifier = cookie(ctx, request, 'oauth');
      if (verifier) ctx.db.prepare('DELETE FROM oauth_states WHERE verifier_hash = ?').run(hash(verifier));
      return json({ ok: true }, 200, { 'Set-Cookie': setCookie(ctx, 'session', '', 0), 'Cache-Control': 'no-store' });
    }
  }
  if (request.method === 'GET') {
    const match = /^\/auth\/user\/([a-z]+)\/(start|reauth|callback)$/.exec(url.pathname);
    if (match) {
      const provider = providers.find(item => item.name === match[1]);
      if (provider) return oauth(ctx, request, url, provider, match[2] as 'start' | 'reauth' | 'callback', ip);
    }
  }
  throw new HttpError(404, 'not_found', 'Authentication route not found.');
}
