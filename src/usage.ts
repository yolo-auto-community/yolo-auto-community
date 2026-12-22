import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './db.ts';
import { HttpError } from './http.ts';
import type { GlobalLimits, Plan, Usage } from './types.ts';

const DAY = 86_400_000;
const MINUTE = 60_000;
const totals = `COALESCE(SUM(requests),0) AS requests, COALESCE(SUM(unmetered),0) AS unmetered,
  COALESCE(SUM(input),0) AS inputTokens, COALESCE(SUM(cached),0) AS cacheHitTokens,
  COALESCE(SUM(output),0) AS outputTokens, COALESCE(SUM(total),0) AS totalTokens`;

function date(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

export class Accounting {
  private db: DatabaseSync;
  private active = new Map<string, number>();
  private requests = new Map<string, number>();
  private globalRequests = 0;
  private minute = 0;
  private inFlight = 0;
  private usageToday;
  private sessionSource;
  private upsert;
  private log;
  private count;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.usageToday = db.prepare('SELECT SUM(total) AS used FROM usage_daily WHERE user_id=? AND day=?');
    this.sessionSource = db.prepare(`INSERT INTO api_keys(id,user_id,kind,name,prefix,digest,created_at)
      VALUES(?,?,'session','Playground','',?,?) ON CONFLICT(id) DO NOTHING`);
    this.upsert = db.prepare(`INSERT INTO usage_daily VALUES(?,?,?,?,1,?,?,?,?,?)
      ON CONFLICT(user_id,day,key_id,model) DO UPDATE SET requests=requests+1,
      unmetered=unmetered+excluded.unmetered, input=input+excluded.input, cached=cached+excluded.cached,
      output=output+excluded.output, total=total+excluded.total`);
    this.log = db.prepare('INSERT INTO requests(user_id,key_id,model,status,created_at,total) VALUES(?,?,?,?,?,?)');
    this.count = db.prepare(`INSERT INTO metrics VALUES(?,1,?,?,?) ON CONFLICT(status) DO UPDATE SET
      requests=requests+1, input=input+excluded.input, cached=cached+excluded.cached, output=output+excluded.output`);
  }

  // Admission and release are synchronous on a single Node event loop. No waiting list.
  admit(userId: string, keyId: string | null, model: string, plan: Plan, globalLimits?: GlobalLimits) {
    const now = Date.now();
    const day = date(now);
    const minute = Math.floor(now / MINUTE);
    if (this.minute !== minute) {
      this.minute = minute;
      this.requests.clear();
      this.globalRequests = 0;
    }
    if (globalLimits) {
      if (this.inFlight >= globalLimits.concurrency) {
        throw new HttpError(429, 'global_concurrency_exceeded', 'Site inference capacity is currently saturated. Try again shortly.', 1);
      }
      if (this.globalRequests >= globalLimits.requestsPerMinute) {
        throw new HttpError(429, 'global_rate_limit_exceeded', 'Site-wide requests per minute limit reached. Try again next minute.',
          Math.ceil((MINUTE - now % MINUTE) / 1000));
      }
    }
    const count = this.requests.get(userId) ?? 0;
    const active = this.active.get(userId) ?? 0;
    if (active >= plan.concurrency) {
      throw new HttpError(429, 'concurrency_exceeded', 'All concurrent request slots are in use.', 1);
    }
    if (count >= plan.requestsPerMinute) {
      throw new HttpError(429, 'rate_limit_exceeded', 'Requests per minute limit reached.', Math.ceil((MINUTE - now % MINUTE) / 1000));
    }
    if (Number(this.usageToday.get(userId, day)!.used) >= plan.dailyTokens) {
      throw new HttpError(429, 'quota_exceeded', 'Daily token limit reached. Resets at 00:00 UTC.', Math.ceil((DAY - now % DAY) / 1000));
    }
    this.active.set(userId, active + 1);
    this.inFlight++;
    this.requests.set(userId, count + 1);
    this.globalRequests++;
    let settled = false;
    return (usage: Usage | null, status: number) => {
      if (settled) return;
      settled = true;
      const remaining = this.active.get(userId)! - 1;
      if (remaining) this.active.set(userId, remaining);
      else this.active.delete(userId);
      this.inFlight--;
      const input = usage?.inputTokens ?? 0;
      const cached = usage?.cacheHitTokens ?? 0;
      const output = usage?.outputTokens ?? 0;
      transaction(this.db, () => {
        const source = keyId ?? 'session:' + userId;
        if (!keyId) this.sessionSource.run(source, userId, source, now);
        this.upsert.run(userId, day, source, model, +!usage, input, cached, output, usage?.totalTokens ?? 0);
        this.log.run(userId, source, model, status, now, usage?.totalTokens ?? null);
        this.count.run(status, input, cached, output);
      });
    };
  }

  summary(userId: string, keyId?: string, scoped = false) {
    const now = Date.now();
    const day = date(now);
    const week = date(now - ((new Date(now).getUTCDay() + 6) % 7) * DAY);
    const params = scoped && keyId ? [userId, keyId] : [userId];
    const filter = ' WHERE user_id=?' + (scoped ? ' AND key_id=?' : '');
    const where = ' FROM usage_daily' + filter;
    const period = this.db.prepare('SELECT ' + totals + where + ' AND day>=?');
    const key = keyId && !scoped ? this.db.prepare('SELECT ' + totals + where + ' AND day>=? AND key_id=?') : null;
    function bucket(start: string) {
      const project = period.get(...params, start)!;
      if (scoped) return { ...project, key: project };
      return key && keyId ? { ...project, project, key: key.get(userId, start, keyId) } : project;
    }
    return {
      day: bucket(day), week: bucket(week), all: bucket(''), active: scoped ? undefined : this.active.get(userId) ?? 0,
      byModel: this.db.prepare('SELECT model,' + totals + where + ' GROUP BY model ORDER BY totalTokens DESC').all(...params),
      history: this.db.prepare('SELECT day AS date,' + totals + where + ' AND day>=? GROUP BY day ORDER BY day')
        .all(...params, date(now - 29 * DAY)),
      recent: this.db.prepare(`SELECT model, status, created_at AS createdAt, total AS totalTokens FROM requests
        ${filter} ORDER BY created_at DESC LIMIT 30`).all(...params),
    };
  }

  stats(search = '', limit = 50, offset = 0) {
    const now = Date.now();
    const q = search.trim().toLowerCase();
    const events = q
      ? this.db.prepare(`SELECT id, actor, action, target, details, ip, time FROM security_events
          WHERE instr(lower(action),?) OR instr(lower(target),?) OR instr(lower(details),?) OR instr(lower(COALESCE(actor,'')),?)
          ORDER BY id DESC LIMIT ? OFFSET ?`).all(q, q, q, q, limit, offset)
      : this.db.prepare('SELECT id, actor, action, target, details, ip, time FROM security_events ORDER BY id DESC LIMIT ? OFFSET ?')
          .all(limit, offset);
    const openReports = Number(this.db.prepare("SELECT COUNT(*) AS n FROM abuse_reports WHERE status='open'").get()!.n);
    return {
      users: this.db.prepare('SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL').get()!.n,
      active: this.inFlight,
      openReports,
      day: this.db.prepare('SELECT ' + totals + ' FROM usage_daily WHERE day=?').get(date(now)),
      errors: this.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE created_at>=? AND status>=400').get(now - now % DAY)!.n,
      events,
    };
  }

  metrics() {
    let input = 0, cached = 0, output = 0;
    const lines = ['# TYPE yolo_requests_total counter'];
    for (const row of this.db.prepare('SELECT * FROM metrics').all()) {
      lines.push(`yolo_requests_total{status="${row.status}"} ${row.requests}`);
      input += Number(row.input);
      cached += Number(row.cached);
      output += Number(row.output);
    }
    lines.push('# TYPE yolo_tokens_total counter', `yolo_tokens_total{kind="input"} ${input}`,
      `yolo_tokens_total{kind="cached"} ${cached}`, `yolo_tokens_total{kind="output"} ${output}`,
      '# TYPE yolo_active_requests gauge', `yolo_active_requests ${this.inFlight}`);
    return lines.join('\n') + '\n';
  }
}
