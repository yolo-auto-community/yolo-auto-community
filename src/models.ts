import { transaction } from './db.ts';
import { HttpError } from './http.ts';
import { createInitialQuota, DEFAULT_QUOTA, hasPublicQuota, listQuotaProfiles, resolveEffectiveQuota } from './quotas.ts';
import type { Context, EffectiveQuota, Model, User } from './types.ts';

function isName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.:_/-]{0,199}$/.test(value);
}

const allowedModelFields = new Set([
  'id', 'provider', 'upstream', 'profile', 'context', 'enabled',
  'visibility', 'quotaName', 'dailyTokens', 'requestsPerMinute', 'concurrency', 'quotaContext',
]);

export function setModel(ctx: Context, body: Record<string, unknown>) {
  const keys = Object.keys(body);
  const { id, provider, upstream, profile, context, enabled } = body;
  if (!keys.length || keys.some(k => !allowedModelFields.has(k))
    || !isName(id) || !isName(upstream) || typeof provider !== 'string' || !ctx.providers.has(provider)
    || (profile !== 'openai' && profile !== 'qwen' && profile !== 'deepseek') || typeof enabled !== 'boolean'
    || typeof context !== 'number' || !Number.isSafeInteger(context) || context < 128 || context > 16_777_216) {
    throw new HttpError(400, 'invalid_model', 'Check the model names, provider, profile and context.');
  }
  if (ctx.db.prepare('SELECT 1 FROM endpoints WHERE model=?').get(id)) {
    throw new HttpError(409, 'model_conflict', 'An endpoint already uses this ID.');
  }
  const existing = ctx.db.prepare('SELECT kind, retired_at FROM model_registry WHERE model=?').get(id);
  if (existing && (existing.kind !== 'operator' || existing.retired_at != null)) {
    throw new HttpError(409, 'model_conflict', 'This model ID is permanently reserved or retired.');
  }
  const visibility: 'public' | 'private' = body.visibility === 'private' ? 'private' : 'public';
  if (body.visibility !== undefined && body.visibility !== 'private' && body.visibility !== 'public') {
    throw new HttpError(400, 'invalid_model', 'Visibility must be private or public.');
  }
  transaction(ctx.db, () => {
    const isNew = !ctx.db.prepare('SELECT 1 FROM models WHERE id=?').get(id);
    ctx.db.prepare(`INSERT INTO models VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      provider=excluded.provider,upstream=excluded.upstream,profile=excluded.profile,context=excluded.context,
      enabled=excluded.enabled`).run(id, provider, upstream, profile, context, '[]', +enabled);
    ctx.db.prepare(`INSERT OR IGNORE INTO model_registry(model,kind,endpoint_id,owner_id,upstream,created_at,retired_at)
      VALUES(?, 'operator', NULL, 'operator', ?, ?, NULL)`).run(id, upstream, Date.now());
    if (isNew || !listQuotaProfiles(ctx.db, 'operator', id).length) {
      createInitialQuota(ctx.db, 'operator', id, {
        name: typeof body.quotaName === 'string' && body.quotaName.trim() ? body.quotaName.trim() : DEFAULT_QUOTA.name,
        visibility,
        dailyTokens: typeof body.dailyTokens === 'number' ? body.dailyTokens : DEFAULT_QUOTA.dailyTokens,
        requestsPerMinute: typeof body.requestsPerMinute === 'number' ? body.requestsPerMinute : DEFAULT_QUOTA.requestsPerMinute,
        concurrency: typeof body.concurrency === 'number' ? body.concurrency : DEFAULT_QUOTA.concurrency,
        context: typeof body.quotaContext === 'number' ? body.quotaContext : context,
      });
    }
  });
  const quotas = listQuotaProfiles(ctx.db, 'operator', id);
  const effectiveVis: 'public' | 'private' = quotas.some(q => q.visibility === 'public') ? 'public' : 'private';
  return { id, provider, upstream, profile, context, enabled, visibility: effectiveVis, quotas } satisfies Model;
}

export function models(ctx: Context, id?: string): Model[] {
  const rows = id === undefined ? ctx.db.prepare('SELECT * FROM models ORDER BY id').all()
    : ctx.db.prepare('SELECT * FROM models WHERE id=?').all(id);
  return rows.map(row => {
    const modelId = String(row.id);
    const quotas = listQuotaProfiles(ctx.db, 'operator', modelId);
    const visibility: 'public' | 'private' = hasPublicQuota(ctx.db, 'operator', modelId) ? 'public' : 'private';
    return {
      id: modelId,
      provider: String(row.provider),
      upstream: String(row.upstream),
      profile: row.profile as Model['profile'],
      context: Number(row.context),
      enabled: !!row.enabled,
      visibility,
      quotas,
    };
  });
}

export function accessibleModels(ctx: Context, user: User | null, id?: string): { model: Model; quota: EffectiveQuota }[] {
  const rows = id === undefined ? ctx.db.prepare('SELECT * FROM models WHERE enabled=1 ORDER BY id').all()
    : ctx.db.prepare('SELECT * FROM models WHERE enabled=1 AND id=?').all(id);
  const out: { model: Model; quota: EffectiveQuota }[] = [];
  for (const row of rows) {
    const provider = String(row.provider);
    if (!ctx.providers.has(provider)) continue;
    const modelId = String(row.id);
    const context = Number(row.context);
    const quota = resolveEffectiveQuota(ctx.db, 'operator', modelId, context, user, !!user?.admin);
    if (!quota) continue;
    const visibility: 'public' | 'private' = hasPublicQuota(ctx.db, 'operator', modelId) ? 'public' : 'private';
    out.push({
      model: {
        id: modelId, provider, upstream: String(row.upstream),
        profile: row.profile as Model['profile'], context, enabled: true, visibility,
      },
      quota,
    });
  }
  return out;
}
