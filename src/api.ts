import { getEmergencyControls } from './emergency.ts';
import { accessibleWithQuota, hasPublisherConsent } from './endpoints.ts';
import { HttpError, json, readJson } from './http.ts';
import { infer } from './inference.ts';
import { accessibleModels } from './models.ts';
import { relayFetch } from './relay.ts';
import type { Context, EffectiveQuota, TrustScope, User } from './types.ts';
import type { Accounting } from './usage.ts';
import { authenticateKey } from './users.ts';

function allowsCommunity(trustScope: TrustScope) {
  return trustScope === 'community' || trustScope === 'all';
}

function allowsOperator(trustScope: TrustScope) {
  return trustScope === 'operator' || trustScope === 'all';
}

function serializeQuota(quota: EffectiveQuota) {
  return {
    name: quota.name,
    visibility: quota.visibility,
    daily_tokens: quota.dailyTokens,
    requests_per_minute: quota.requestsPerMinute,
    concurrency: quota.concurrency,
    context: quota.context,
  };
}

async function chat(
  ctx: Context,
  accounting: Accounting,
  request: Request,
  user: User,
  keyId: string | null,
  scope: string | null,
  trustScope: TrustScope,
) {
  const emergency = getEmergencyControls(ctx);
  if (emergency.inferencePaused) {
    throw new HttpError(503, 'service_paused', emergency.reason || 'Inference is temporarily paused by the site operator.');
  }
  const body = await readJson(request);
  if (typeof body.model !== 'string' || !body.model.trim()) throw new HttpError(400, 'missing_model', 'Specify a model.');
  const endpointHit = accessibleWithQuota(ctx, user, body.model, scope)[0];
  const operatorHit = scope ? undefined : accessibleModels(ctx, user, body.model)[0];
  if (endpointHit) {
    const { endpoint } = endpointHit;
    if (!allowsCommunity(trustScope)) {
      throw new HttpError(403, 'key_trust_scope',
        'This API key is restricted to operator-hosted models. Create a key scoped to community models after reviewing privacy disclosures.');
    }
    if (emergency.communityPaused) {
      throw new HttpError(503, 'community_paused', emergency.reason || 'Community inference is temporarily paused by the site operator.');
    }
    // Sending prompts to another member's GPU requires explicit per-publisher or global informed consent.
    if (endpoint.ownerId !== user.id) {
      const headerConsent = request.headers.get('x-yolo-community-consent')?.trim().toLowerCase() === 'accept';
      if (!hasPublisherConsent(ctx, user, endpoint.ownerId) && !headerConsent) {
        throw new HttpError(403, 'community_consent_required',
          `Model ${endpoint.model} is operated by ${endpoint.owner ?? 'a community host'}, who receives your prompts, images, code and tool definitions. Allow this host in Playground or Account, or send header X-Yolo-Community-Consent: accept.`);
      }
    }
  } else if (operatorHit) {
    if (!allowsOperator(trustScope)) {
      throw new HttpError(403, 'key_trust_scope', 'This API key is restricted to community models.');
    }
  }
  const model = endpointHit
    ? { ...endpointHit.endpoint, id: endpointHit.endpoint.model, provider: 'community' }
    : operatorHit?.model;
  const quota = endpointHit?.quota ?? operatorHit?.quota;
  if (!model || !quota) throw new HttpError(404, 'model_not_found', 'Unknown or inaccessible model. See /v1/models.');
  const finish = accounting.admit(user.id, keyId, model.id, quota, ctx.globalLimits);
  try {
    return await infer(ctx, request, body, model, quota.context, finish,
      endpointHit ? init => relayFetch(ctx, endpointHit.endpoint.id, init) : undefined);
  } catch (error) {
    finish(null, request.signal.aborted ? 499 : error instanceof HttpError ? error.status : 500);
    throw error;
  }
}

export function playground(ctx: Context, accounting: Accounting, request: Request, user: User) {
  if (request.headers.has('authorization')) {
    throw new HttpError(400, 'unexpected_bearer', 'Use /v1/chat/completions to authenticate with a bearer key.');
  }
  const id = request.headers.get('x-playground-key-id');
  if (id === null) return chat(ctx, accounting, request, user, null, null, 'all');
  const key = ctx.db.prepare(`SELECT endpoint_id, trust_scope FROM api_keys
    WHERE user_id=? AND id=? AND kind='bearer' AND revoked_at IS NULL`).get(user.id, id);
  if (!key) throw new HttpError(403, 'key_unavailable', 'This key is no longer available.');
  return chat(ctx, accounting, request, user, id, key.endpoint_id as string | null,
    (key.trust_scope as TrustScope) || 'all');
}

export function userModelQuotas(
  ctx: Context,
  accounting: Accounting,
  user: User,
  scope: string | null = null,
  trustScope: TrustScope = 'all',
) {
  const used = accounting.usedTodayByModel(user.id);
  const items: {
    model: string;
    source: 'operator' | 'community';
    publisher: string;
    usedToday: number;
    quota: EffectiveQuota;
  }[] = [];
  if (!scope && allowsOperator(trustScope)) {
    for (const { model: m, quota } of accessibleModels(ctx, user)) {
      items.push({
        model: m.id, source: 'operator', publisher: 'Site operator',
        usedToday: used.get(m.id) ?? 0, quota,
      });
    }
  }
  if (allowsCommunity(trustScope)) {
    for (const { endpoint: ep, quota } of accessibleWithQuota(ctx, user, undefined, scope)) {
      items.push({
        model: ep.model, source: 'community', publisher: ep.owner ?? 'Community member',
        usedToday: used.get(ep.model) ?? 0, quota,
      });
    }
  }
  return items;
}

export async function openai(ctx: Context, accounting: Accounting, request: Request, path: string) {
  const { user, key } = authenticateKey(ctx, request);
  if (path === '/v1/models' && request.method === 'GET') {
    const data: Record<string, unknown>[] = [];
    if (!key.endpointId && allowsOperator(key.trustScope)) {
      for (const { model: m, quota } of accessibleModels(ctx, user)) {
        data.push({
          id: m.id, object: 'model', created: 0, owned_by: 'operator',
          trust_tier: 'operator', publisher: 'Site operator', verified_publisher: true,
          endpoint_id: null, model_revision: null, routing_version: 1,
          privacy_notice: 'Processed on site operator infrastructure.',
          context_length: quota.context, max_model_len: quota.context,
          quota: serializeQuota(quota),
          thinking: m.profile === 'openai' ? undefined : ['minimal', 'low', 'medium', 'high', 'xhigh'],
        });
      }
    }
    if (allowsCommunity(key.trustScope)) {
      for (const { endpoint: m, quota } of accessibleWithQuota(ctx, user, undefined, key.endpointId)) {
        data.push({
          id: m.model, object: 'model', created: Math.floor(m.createdAt / 1000), owned_by: 'community',
          trust_tier: 'community', publisher: m.owner ?? 'Community member',
          publisher_id: m.ownerId, verified_publisher: !!m.verifiedPublisher,
          endpoint_id: m.id, model_revision: m.revision, routing_version: m.routingVersion,
          privacy_notice: 'Third-party community host receives your prompts, images, code and tool definitions.',
          context_length: quota.context, max_model_len: quota.context,
          quota: serializeQuota(quota),
          thinking: m.profile === 'openai' ? undefined : ['minimal', 'low', 'medium', 'high', 'xhigh'],
        });
      }
    }
    return json({ object: 'list', data });
  }
  if (path === '/v1/usage' && request.method === 'GET') {
    return json({
      object: 'usage',
      project: { id: user.id },
      key,
      quotas: userModelQuotas(ctx, accounting, user, key.endpointId, key.trustScope),
      usage: accounting.summary(user.id, key.id, !!key.endpointId),
    });
  }
  if (path === '/v1/chat/completions' && request.method === 'POST') {
    return chat(ctx, accounting, request, user, key.id, key.endpointId, key.trustScope);
  }
  throw new HttpError(404, 'not_found', 'Unknown API route.');
}
