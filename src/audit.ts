import type { Context } from './types.ts';

function sanitizeDetails(details?: Record<string, unknown>): string {
  if (!details) return '';
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(details)) {
    if (typeof v === 'string') clean[k] = v.slice(0, 240);
    else if (typeof v === 'number' || typeof v === 'boolean') clean[k] = v;
  }
  return JSON.stringify(clean);
}

// Cap anonymous security event writes per (ip, action) per minute so unauthenticated
// spam cannot bloat SQLite disk usage.
let anonMinute = 0;
const anonCounts = new Map<string, number>();

export function recordAudit(
  ctx: Context,
  actorId: string | null,
  action: string,
  target: string,
  details?: Record<string, unknown>,
  ip = '',
) {
  const now = Date.now();
  const cleanIp = ip.slice(0, 64);
  if (!actorId) {
    const minute = Math.floor(now / 60_000);
    if (minute !== anonMinute) {
      anonMinute = minute;
      anonCounts.clear();
    }
    const key = cleanIp + '|' + action;
    const n = anonCounts.get(key) ?? 0;
    if (n >= 10 || anonCounts.size >= 10_000) return;
    anonCounts.set(key, n + 1);
  }
  const meta = sanitizeDetails(details);
  if (actorId) {
    ctx.db.prepare('INSERT INTO audit(actor,action,target,details,ip,time) VALUES(?,?,?,?,?,?)')
      .run(actorId, action, target, meta, cleanIp, now);
  }
  ctx.db.prepare('INSERT INTO security_events(actor,action,target,details,ip,time) VALUES(?,?,?,?,?,?)')
    .run(actorId, action, target, meta, cleanIp, now);
}
