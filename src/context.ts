import { join } from 'node:path';
import { openDatabase } from './db.ts';
import { loadGlobalLimits } from './emergency.ts';
import type { Context, Provider } from './types.ts';
import { unseal } from './vault.ts';

function endpoint(raw: string, name: string) {
  const url = URL.parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid URL for ' + name);
  }
  return url;
}

export function createContext(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): Context {
  const site = endpoint(env.PUBLIC_URL || 'http://127.0.0.1:8080', 'PUBLIC_URL');
  if (site.pathname !== '/' || (site.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(site.hostname))) {
    throw new Error('PUBLIC_URL must be an HTTPS origin or an HTTP loopback origin.');
  }
  const providers = new Map<string, Provider>();
  const names = new Set(['LOCAL']);
  for (const key of Object.keys(env)) {
    const match = /^UPSTREAM_([A-Z][A-Z0-9_]*)_URL$/.exec(key);
    if (match) names.add(match[1]);
  }
  for (const id of names) {
    const name = 'UPSTREAM_' + id;
    const raw = env[name + '_URL'] ?? 'http://127.0.0.1:30000/v1';
    const url = endpoint(raw, name + '_URL');
    if (url.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
      throw new Error('Use TLS or a loopback tunnel for ' + name + '.');
    }
    providers.set(id.toLowerCase(), { url: url.href.replace(/\/+$/, ''), key: env[name + '_KEY'] || undefined });
  }
  const dbPath = env.DB_PATH || (env.STATE_DIRECTORY ? join(env.STATE_DIRECTORY, 'router.sqlite') : 'data/router.sqlite');
  const db = openDatabase(dbPath);
  const globalLimits = loadGlobalLimits(db, env);
  const ctx: Context = { env, fetch: fetcher, origin: site.origin, providers, db, globalLimits };
  for (const row of db.prepare('SELECT * FROM providers').all()) {
    const id = String(row.id);
    if (providers.has(id)) throw new Error('Duplicate provider ID in environment and web settings: ' + id);
    providers.set(id, { url: String(row.url), key: row.credential ? unseal(ctx, id + ':' + row.url, String(row.credential)) : undefined });
  }
  return ctx;
}
