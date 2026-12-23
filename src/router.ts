import { readdirSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { agentRoute } from './agents.ts';
import { openai, playground } from './api.ts';
import {
  authRoute, currentSession, oauthOnlySignup, oauthProviders, pendingMfaSession,
  requireAdminMfa, requireReauth, settingsRoute, setupOpen, signupsEnabled, startSession,
} from './auth.ts';
import { cloudRoute } from './cloud.ts';
import { communityRoute } from './community.ts';
import { consoleRoute } from './console.ts';
import { deployRoute } from './deploy.ts';
import { getEmergencyControls } from './emergency.ts';
import { catalog, endpointRoute, moderationRoute, reportRoute } from './endpoints.ts';
import { gatewayRoute } from './gateway.ts';
import { HttpError, json } from './http.ts';
import { relayRoute } from './relay.ts';
import { connectorRelease } from './release.ts';
import type { Context } from './types.ts';
import { Accounting } from './usage.ts';
import { authenticateKey, createUser } from './users.ts';

const pages = ['/', '/login', '/signup', '/setup', '/docs', '/terms', '/privacy', '/app', '/admin'];
const contentTypes: Record<string, string> = {
  '.mjs': 'text/javascript',
  '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
};
const assets = new Map<string, { data: Uint8Array<ArrayBuffer>; type: string }>();
const dir = new URL('../public/', import.meta.url);
assets.set('/license', { data: readFileSync(new URL('../LICENSE', import.meta.url)), type: 'text/plain' });
for (const file of readdirSync(dir)) {
  const type = contentTypes[extname(file)];
  if (type) assets.set('/' + file, { data: readFileSync(new URL(file, dir)), type });
}

export function errorResponse(error: unknown) {
  if (!(error instanceof HttpError)) {
    console.error('Internal request failure:', error instanceof Error ? error.name : 'Unknown');
    return json({ error: { type: 'server_error', code: 'internal_error', message: 'Internal server error.' } }, 500);
  }
  const { status, code, message, retryAfter } = error;
  const type = status >= 500 ? 'server_error' : status === 401 ? 'authentication_error'
    : status === 429 ? (code === 'quota_exceeded' ? 'insufficient_quota' : 'rate_limit_error') : 'invalid_request_error';
  return json({ error: { type, code, message } }, status, retryAfter ? { 'Retry-After': String(retryAfter) } : undefined);
}

async function localOperator(ctx: Context, request: Request, ip: string) {
  const headers = request.headers;
  if (ip !== '127.0.0.1' || !/^http:\/\/127\.0\.0\.1(:\d+)?$/.test(ctx.origin) || ctx.env.TRUST_PROXY === 'true'
    || headers.get('host') !== new URL(ctx.origin).host || headers.has('forwarded') || headers.has('x-real-ip')
    || [...headers.keys()].some(k => k.startsWith('x-forwarded-'))
    || !['same-origin', 'none'].includes(headers.get('sec-fetch-site') ?? 'none')
    || (headers.has('origin') && headers.get('origin') !== ctx.origin)) {
    throw new HttpError(403, 'local_only', 'Local preview only.');
  }
  const email = 'local@operator.invalid';
  const operator = ctx.db.prepare('SELECT id,admin FROM users WHERE email=?').get(email) ?? createUser(ctx, email, true, true);
  if (!operator.admin) throw new HttpError(403, 'operator_required', 'Local operator unavailable.');
  const started = startSession(ctx, request, String(operator.id), { mfaVerified: true, reauth: true, forceDirect: true });
  return new Response(null, { status: 303, headers: { location: '/admin#fleet', 'set-cookie': started.cookie } });
}

export type Router = ((request: Request, ip: string) => Promise<Response>) & {
  precheck: (head: Request, ip: string) => number;
};

export function createRouter(ctx: Context, preview = false): Router {
  const accounting = new Accounting(ctx.db);
  const attempts = new Map<string, number>();
  let minute = 0;

  function throttle(bucket: string, ip: string, max = 60) {
    const now = Date.now();
    if (Math.floor(now / 60_000) !== minute) {
      minute = Math.floor(now / 60_000);
      attempts.clear();
    }
    const key = bucket + ip;
    const n = attempts.get(key) ?? 0;
    if (!attempts.has(key) && attempts.size >= 50_000) {
      throw new HttpError(429, 'rate_limit_exceeded', 'Too many attempts. Try again next minute.',
        Math.ceil((60_000 - now % 60_000) / 1000));
    }
    if (n >= max) throw new HttpError(429, 'rate_limit_exceeded', 'Too many attempts. Try again next minute.',
      Math.ceil((60_000 - now % 60_000) / 1000));
    attempts.set(key, n + 1);
  }

  // Run authentication, origin and rate checks BEFORE reading large HTTP request bodies.
  function precheck(head: Request, ip: string): number {
    const method = head.method;
    if (method === 'GET' || method === 'HEAD') return 0;
    const path = new URL(head.url).pathname;
    if (path.startsWith('/v1/')) {
      throttle('v1_ip:', ip, 240);
      try {
        authenticateKey(ctx, head);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) throttle('api:', ip);
        throw error;
      }
      return path === '/v1/chat/completions' ? 20_000_000 : 16_384;
    }
    if (head.headers.get('origin') !== ctx.origin) {
      throw new HttpError(403, 'origin_mismatch', 'Use the configured site origin.');
    }
    if (path.startsWith('/auth/')) {
      throttle('login_pre:', ip, 60);
      return 16_384;
    }
    if (path.startsWith('/api/')) {
      const session = currentSession(ctx, head);
      if (!session?.user.enabled) throw new HttpError(401, 'login_required', 'Sign in to continue.');
      if (path.startsWith('/api/admin/')) requireAdminMfa(ctx, head, preview);
      if (path === '/api/app/playground' && method === 'POST') return 20_000_000;
      if (path.startsWith('/api/community/')) return 8_192;
      return 131_072;
    }
    throw new HttpError(404, 'not_found', 'Not found.');
  }

  const route = (async (request: Request, ip: string) => {
    const url = new URL(request.url);
    const path = url.pathname;
    const get = request.method === 'GET';
    if (get) {
      if (path === '/health') return json({ ok: true });
      if (path === '/api/releases/connector') {
        throttle('release:', ip, 120);
        return json(connectorRelease());
      }
      if (preview && path === '/local') return localOperator(ctx, request, ip);
      if (path === '/metrics' && !request.headers.has('x-forwarded-for') && !request.headers.has('x-real-ip')) {
        return new Response(accounting.metrics(), { headers: { 'Content-Type': 'text/plain; version=0.0.4' } });
      }
      const asset = assets.get(pages.includes(path) ? '/index.html' : path);
      if (asset) return new Response(asset.data, { headers: { 'Content-Type': asset.type + '; charset=utf-8' } });
    }
    if (path.startsWith('/v1/')) {
      throttle('v1_req:', ip, 300);
      try {
        return await openai(ctx, accounting, request, path);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) throttle('api:', ip);
        throw error;
      }
    }
    if (!get && request.headers.get('origin') !== ctx.origin) {
      throw new HttpError(403, 'origin_mismatch', 'Use the configured site origin.');
    }
    if (path === '/local') throw new HttpError(404, 'not_found', 'Not found.');
    if (path.startsWith('/auth/')) {
      throttle('login:', ip);
      return authRoute(ctx, request, ip);
    }
    if (path.startsWith('/api/')) {
      const session = currentSession(ctx, request);
      const user = session?.user ?? null;
      if (get && path === '/api/site') {
        throttle('site:', ip, 180);
        const pending = user ? null : pendingMfaSession(ctx, request);
        const entries = catalog(ctx, user);
        const mfaSetupRequired = !!user?.admin && !user.mfaEnabled && !(preview && user.email === 'local@operator.invalid');
        const consentedPublishers = user
          ? ctx.db.prepare('SELECT publisher_id FROM community_consents WHERE user_id=?').all(user.id).map(r => String(r.publisher_id))
          : [];
        return json({
          user,
          consentedPublishers,
          mfaPending: !!pending,
          mfaSetupRequired,
          oauth: oauthProviders(ctx),
          signups: signupsEnabled(ctx),
          oauthOnly: oauthOnlySignup(ctx),
          emergency: getEmergencyControls(ctx),
          release: connectorRelease(),
          catalog: entries,
          models: entries.map(m => m.model),
          preview,
          setup: setupOpen(ctx),
        });
      }
      if (get && /^\/api\/community\/endpoints\/[^/]+\/comments$/.test(path)) {
        throttle('community_read:', ip, 180);
        return communityRoute(ctx, user, request, url, ip);
      }
      if (!user?.enabled) throw new HttpError(401, 'login_required', 'Sign in to continue.');
      if (path === '/api/app/playground' && request.method === 'POST') return playground(ctx, accounting, request, user);
      if (!get) throttle('changes:', ip);
      if (!get && (/^\/api\/fleet\/endpoints\/[^/]+\/access$/.test(path) || /^\/api\/admin\/models\/[^/]+\/access$/.test(path))) {
        throttle('access_share:', user.id, 15);
      }
      if (path.startsWith('/api/community/')) {
        if (get) throttle('community_read:', ip, 180);
        else if (path === '/api/community/chat') throttle('chat_post:', user.id, 20);
        else if (/^\/api\/community\/endpoints\/[^/]+\/comments$/.test(path)) throttle('comment_post:', user.id, 10);
        else if (path.endsWith('/vote')) throttle('vote_post:', user.id, 60);
        return communityRoute(ctx, user, request, url, ip);
      }
      if (path.startsWith('/api/admin/')) {
        requireAdminMfa(ctx, request, preview);
      }
      if (path === '/api/app/password' || path === '/api/app/password/set' || path === '/api/app/reauth' || path === '/api/app/sessions/revoke'
        || path.startsWith('/api/app/mfa') || /^\/api\/admin\/identity(?:\/|$)/.test(path)) {
        if (!get && /^\/api\/admin\/identity\/[a-z]+$/.test(path)) requireReauth(ctx, request, preview);
        return settingsRoute(ctx, user, request, ip, preview);
      }
      if (/^\/api\/admin\/gateway(?:\/|$)/.test(path)) {
        if (!get && (path.endsWith('/apply') || path.endsWith('/disconnect'))) requireReauth(ctx, request, preview);
        return gatewayRoute(ctx, user, request);
      }
      if (path === '/api/app/reports' && request.method === 'POST') return reportRoute(ctx, user, request, ip);
      if (/^\/api\/admin\/(moderation|reports)(?:\/|$)/.test(path)) return moderationRoute(ctx, user, request, ip);
      if (/^\/api\/fleet\/endpoints(?:\/|$)/.test(path)) return endpointRoute(ctx, user, request, ip);
      if (/^\/api\/fleet\/workers(?:\/|$)/.test(path)) return relayRoute(ctx, user, request);
      if (/^\/api\/fleet\/agents(?:\/|$)/.test(path)) return agentRoute(ctx, user, request, ip);
      if (/^\/api\/fleet\/deploy(?:\/|$)/.test(path)) return deployRoute(ctx, user, request);
      if (/^\/api\/fleet\/cloud(?:\/|$)/.test(path)) return cloudRoute(ctx, user, request);
      const response = await consoleRoute(ctx, accounting, request, url, user, ip, preview);
      if (response) return response;
    }
    throw new HttpError(404, 'not_found', 'Not found.');
  }) as Router;
  route.precheck = precheck;
  return route;
}
