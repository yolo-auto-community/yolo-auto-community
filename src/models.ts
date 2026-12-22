import { HttpError } from './http.ts';
import type { Context, Model } from './types.ts';

function isName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.:_/-]{0,199}$/.test(value);
}

export function setModel(ctx: Context, body: Record<string, unknown>) {
  const { id, provider, upstream, profile, context, plans, enabled } = body;
  if (!isName(id) || !isName(upstream) || typeof provider !== 'string' || !ctx.providers.has(provider)
    || (profile !== 'openai' && profile !== 'qwen' && profile !== 'deepseek') || typeof enabled !== 'boolean'
    || typeof context !== 'number' || !Number.isSafeInteger(context) || context <= 0 || Object.keys(body).length !== 7
    || !Array.isArray(plans) || plans.some(p => !ctx.plans.some(x => x.id === p))) {
    throw new HttpError(400, 'invalid_model', 'Check the model names, provider, profile, context and plans.');
  }
  if (ctx.db.prepare('SELECT 1 FROM endpoints WHERE model=?').get(id)) {
    throw new HttpError(409, 'model_conflict', 'An endpoint already uses this ID.');
  }
  const existing = ctx.db.prepare('SELECT kind, retired_at FROM model_registry WHERE model=?').get(id);
  if (existing && (existing.kind !== 'operator' || existing.retired_at != null)) {
    throw new HttpError(409, 'model_conflict', 'This model ID is permanently reserved or retired.');
  }
  ctx.db.prepare(`INSERT INTO models VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    provider=excluded.provider,upstream=excluded.upstream,profile=excluded.profile,context=excluded.context,
    plans=excluded.plans,enabled=excluded.enabled`).run(id, provider, upstream, profile, context, JSON.stringify(plans), +enabled);
  ctx.db.prepare(`INSERT OR IGNORE INTO model_registry(model,kind,endpoint_id,owner_id,upstream,created_at,retired_at)
    VALUES(?, 'operator', NULL, 'operator', ?, ?, NULL)`).run(id, upstream, Date.now());
  return { id, provider, upstream, profile, context, plans, enabled } satisfies Model;
}

export function models(ctx: Context, plan?: string, id?: string): Model[] {
  const rows = id === undefined ? ctx.db.prepare('SELECT * FROM models ORDER BY id').all()
    : ctx.db.prepare('SELECT * FROM models WHERE id=?').all(id);
  const list: Model[] = [];
  for (const row of rows) {
    const plans = JSON.parse(String(row.plans)) as string[];
    const provider = String(row.provider);
    if (plan !== undefined && (!row.enabled || !ctx.providers.has(provider) || (plans.length && !plans.includes(plan)))) continue;
    list.push({ id: String(row.id), provider, upstream: String(row.upstream), profile: row.profile as Model['profile'],
      context: Number(row.context), plans, enabled: !!row.enabled });
  }
  return list;
}
