import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './http.ts';
import type { Context, EmergencyControls, GlobalLimits } from './types.ts';

export const defaultGlobalLimits: GlobalLimits = {
  concurrency: 256,
  requestsPerMinute: 2000,
  maxSignupsPerIpHour: 5,
  maxSignupsGlobalHour: 50,
};

export function initOperatorControls(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS global_limits (
      id INTEGER PRIMARY KEY CHECK(id=1),
      concurrency INTEGER NOT NULL,
      requests_per_minute INTEGER NOT NULL,
      max_signups_per_ip_hour INTEGER NOT NULL,
      max_signups_global_hour INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS emergency_controls (
      id INTEGER PRIMARY KEY CHECK(id=1),
      inference_paused INTEGER NOT NULL DEFAULT 0,
      community_paused INTEGER NOT NULL DEFAULT 0,
      read_only_mode INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;
  `);
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number) {
  const raw = env[name];
  if (raw == null || !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}

export function loadGlobalLimits(db: DatabaseSync, env: NodeJS.ProcessEnv): GlobalLimits {
  const row = db.prepare('SELECT concurrency,requests_per_minute,max_signups_per_ip_hour,max_signups_global_hour FROM global_limits WHERE id=1').get();
  if (row) {
    return {
      concurrency: Number(row.concurrency),
      requestsPerMinute: Number(row.requests_per_minute),
      maxSignupsPerIpHour: Number(row.max_signups_per_ip_hour),
      maxSignupsGlobalHour: Number(row.max_signups_global_hour),
    };
  }
  return {
    concurrency: envInt(env, 'GLOBAL_MAX_CONCURRENCY', defaultGlobalLimits.concurrency, 1, 100_000),
    requestsPerMinute: envInt(env, 'GLOBAL_MAX_RPM', defaultGlobalLimits.requestsPerMinute, 1, 1_000_000),
    maxSignupsPerIpHour: envInt(env, 'SIGNUP_MAX_PER_IP_HOUR', defaultGlobalLimits.maxSignupsPerIpHour, 1, 10_000),
    maxSignupsGlobalHour: envInt(env, 'SIGNUP_MAX_GLOBAL_HOUR', defaultGlobalLimits.maxSignupsGlobalHour, 1, 100_000),
  };
}

export function saveGlobalLimits(ctx: Context, limits: GlobalLimits) {
  ctx.db.prepare(`INSERT OR REPLACE INTO global_limits
    (id,concurrency,requests_per_minute,max_signups_per_ip_hour,max_signups_global_hour)
    VALUES(1,?,?,?,?)`).run(
    limits.concurrency, limits.requestsPerMinute, limits.maxSignupsPerIpHour, limits.maxSignupsGlobalHour,
  );
  Object.assign(ctx.globalLimits, limits);
}

export function getEmergencyControls(ctx: Context): EmergencyControls {
  const row = ctx.db.prepare('SELECT inference_paused,community_paused,read_only_mode,reason,updated_at FROM emergency_controls WHERE id=1').get();
  if (!row) {
    return { inferencePaused: false, communityPaused: false, readOnlyMode: false, reason: '', updatedAt: 0 };
  }
  return {
    inferencePaused: !!row.inference_paused,
    communityPaused: !!row.community_paused,
    readOnlyMode: !!row.read_only_mode,
    reason: String(row.reason),
    updatedAt: Number(row.updated_at),
  };
}

export function setEmergencyControls(ctx: Context, next: Omit<EmergencyControls, 'updatedAt'>): EmergencyControls {
  const updatedAt = Date.now();
  ctx.db.prepare(`INSERT OR REPLACE INTO emergency_controls
    (id,inference_paused,community_paused,read_only_mode,reason,updated_at)
    VALUES(1,?,?,?,?,?)`).run(
    +next.inferencePaused, +next.communityPaused, +next.readOnlyMode, next.reason.trim().slice(0, 240), updatedAt,
  );
  return { ...next, reason: next.reason.trim().slice(0, 240), updatedAt };
}

export function assertNotReadOnly(ctx: Context, isAdmin: boolean) {
  if (isAdmin) return;
  const state = getEmergencyControls(ctx);
  if (state.readOnlyMode) {
    throw new HttpError(503, 'read_only_mode', state.reason || 'Account modifications are temporarily paused by the operator.');
  }
}
