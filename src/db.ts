import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { initAgents } from './agents.ts';
import { initAuth } from './auth.ts';
import { initCloud } from './cloud.ts';
import { initCommunity } from './community.ts';
import { initDeploy } from './deploy.ts';
import { initOperatorControls } from './emergency.ts';
import { initEndpoints } from './endpoints.ts';
import { initGateway } from './gateway.ts';
import { initQuotas } from './quotas.ts';
import { initRelay } from './relay.ts';

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_metadata (id INTEGER PRIMARY KEY CHECK(id=1)) STRICT;
    CREATE TABLE IF NOT EXISTS site_limits (
      id TEXT PRIMARY KEY, dailyTokens INTEGER NOT NULL, requestsPerMinute INTEGER NOT NULL,
      concurrency INTEGER NOT NULL, context INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY,url TEXT NOT NULL,credential TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      admin INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
      plan TEXT NOT NULL DEFAULT 'free', created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users, digest TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, prefix TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS user_keys ON api_keys(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, upstream TEXT NOT NULL,
      profile TEXT NOT NULL, context INTEGER NOT NULL, plans TEXT NOT NULL, enabled INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS usage_daily (
      user_id TEXT NOT NULL REFERENCES users, day TEXT NOT NULL, key_id TEXT NOT NULL REFERENCES api_keys,
      model TEXT NOT NULL, requests INTEGER NOT NULL, unmetered INTEGER NOT NULL,
      input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL, total INTEGER NOT NULL,
      PRIMARY KEY (user_id, day, key_id, model)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_by_day ON usage_daily(day);
    CREATE TABLE IF NOT EXISTS requests (
      user_id TEXT NOT NULL REFERENCES users, key_id TEXT NOT NULL REFERENCES api_keys,
      model TEXT NOT NULL, status INTEGER NOT NULL, created_at INTEGER NOT NULL, total INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS recent_requests ON requests(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS request_time ON requests(created_at);
    CREATE TABLE IF NOT EXISTS audit (
      actor TEXT NOT NULL REFERENCES users, action TEXT NOT NULL, target TEXT NOT NULL, time INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS security_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      time INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS security_events_time ON security_events(time DESC);
    CREATE TABLE IF NOT EXISTS community_consents (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      publisher_id TEXT NOT NULL,
      consented_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, publisher_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS metrics (
      status INTEGER PRIMARY KEY, requests INTEGER NOT NULL, input INTEGER NOT NULL,
      cached INTEGER NOT NULL, output INTEGER NOT NULL
    ) STRICT;
  `);

  // Forward-only column migrations for existing databases.
  const userCols = new Set(db.prepare("SELECT name FROM pragma_table_info('users')").all().map(r => String(r.name)));
  if (!userCols.has('claimed_at')) {
    db.exec('ALTER TABLE users ADD COLUMN claimed_at INTEGER');
    db.exec('UPDATE users SET claimed_at = created_at WHERE claimed_at IS NULL');
  }
  if (!userCols.has('verified_publisher')) db.exec('ALTER TABLE users ADD COLUMN verified_publisher INTEGER NOT NULL DEFAULT 0');
  if (!userCols.has('community_consent_at')) db.exec('ALTER TABLE users ADD COLUMN community_consent_at INTEGER');
  if (!userCols.has('deleted_at')) db.exec('ALTER TABLE users ADD COLUMN deleted_at INTEGER');
  if (!userCols.has('publisher_handle')) {
    db.exec('ALTER TABLE users ADD COLUMN publisher_handle TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_publisher_handle ON users(publisher_handle COLLATE NOCASE) WHERE publisher_handle IS NOT NULL');
    // Populate non-PII handles for existing accounts (never deriving from personal OAuth emails).
    const rows = db.prepare('SELECT id, email FROM users WHERE publisher_handle IS NULL').all();
    const update = db.prepare('UPDATE users SET publisher_handle = ? WHERE id = ?');
    for (const row of rows) {
      const email = String(row.email).toLowerCase();
      const id = String(row.id);
      const handle = email.endsWith('@accounts.invalid') ? email.split('@')[0]
        : email === 'local@operator.invalid' ? 'local-operator'
        : `member-${id.replaceAll('-', '').slice(0, 8)}`;
      update.run(handle, id);
    }
  }

  const keyCols = new Set(db.prepare("SELECT name FROM pragma_table_info('api_keys')").all().map(r => String(r.name)));
  if (!keyCols.has('kind')) {
    db.exec("ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'bearer' CHECK(kind IN ('bearer','session'))");
  }
  if (!keyCols.has('trust_scope')) {
    db.exec("ALTER TABLE api_keys ADD COLUMN trust_scope TEXT NOT NULL DEFAULT 'all' CHECK(trust_scope IN ('operator','community','all'))");
  }

  const auditCols = new Set(db.prepare("SELECT name FROM pragma_table_info('audit')").all().map(r => String(r.name)));
  if (!auditCols.has('details')) db.exec("ALTER TABLE audit ADD COLUMN details TEXT NOT NULL DEFAULT ''");
  if (!auditCols.has('ip')) db.exec("ALTER TABLE audit ADD COLUMN ip TEXT NOT NULL DEFAULT ''");

  initOperatorControls(db);
  initAuth(db);
  initEndpoints(db);
  initQuotas(db);
  initCommunity(db);
  initRelay(db);
  initDeploy(db);
  initCloud(db);
  initAgents(db);
  initGateway(db);
  return db;
}
