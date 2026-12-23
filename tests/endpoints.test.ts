import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { enableSetup, setupOpen } from '../src/auth.ts';
import { createContext } from '../src/context.ts';
import { totpCode } from '../src/mfa.ts';
import { createRouter, errorResponse } from '../src/router.ts';
import { seal, unseal } from '../src/vault.ts';

const base = '/api/fleet/endpoints';
const worker = '/api/fleet/workers';
const local = 'http://127.0.0.1:8080';
const spec = { model: 'lab/chat', upstream: 'test/tiny', profile: 'openai', context: 8192, enabled: true, visibility: 'private' };

function fixture(t: TestContext, preview = false) {
  const ctx = createContext({ DB_PATH: ':memory:', DISABLE_SIGNUP_RATE_LIMIT: 'true' },
    async () => { throw new Error('unexpected external network request'); });
  t.after(() => ctx.db.close());
  const route = createRouter(ctx, preview);
  function call(cookie: string, path: string, method = 'GET', body?: object, extra?: Record<string, string>) {
    return route(new Request(local + path, { method, body: JSON.stringify(body), headers: {
      host: '127.0.0.1:8080', origin: local, cookie, 'content-type': 'application/json', ...extra,
    } }), '127.0.0.1').catch(errorResponse);
  }
  async function signup(handle: string) {
    const result = await call('', '/auth/signup', 'POST', { handle, password: 'fixture-long-passphrase' });
    assert.equal(result.status, 200);
    return result.headers.getSetCookie()[0].split(';')[0];
  }
  async function list(key: string) {
    const response = await call('', '/v1/models', 'GET', undefined, { authorization: 'Bearer ' + key });
    assert.equal(response.status, 200);
    return (await response.json()).data.map((m: { id: string }) => m.id);
  }
  function complete(key: string) {
    return call('', '/v1/chat/completions', 'POST', { model: spec.model, messages: [{ role: 'user', content: 'Hi' }] },
      { authorization: 'Bearer ' + key });
  }
  return { ctx, signup, call, list, complete };
}

test('private grants require consent, affect inference and key discovery immediately, and deleted model IDs retire permanently', async t => {
  const { call, signup, list, complete } = fixture(t);
  const owner = await signup('owner');
  const guest = await signup('guest');
  const guestUser = (await (await call(guest, '/api/site')).json()).user;
  assert.equal(guestUser.admin, false);
  const { endpoint } = await (await call(owner, base, 'POST', spec)).json();
  const path = base + '/' + endpoint.id;
  assert.equal((await call(guest, base, 'POST', spec)).status, 409);
  assert.equal((await call(guest, path, 'PATCH', { visibility: 'public' })).status, 404);
  assert.equal((await call(guest, path + '/access')).status, 404);
  assert.deepEqual((await (await call('', '/api/site')).json()).models, []);
  const keyBody = { name: 'test', endpointId: endpoint.id };
  assert.equal((await call(guest, '/api/app/keys', 'POST', keyBody)).status, 400);
  assert.equal((await call(owner, path + '/access', 'POST', { account: '@guest' })).status, 200);
  // Third-party community key and inference require explicit consent.
  assert.equal((await call(guest, '/api/app/keys', 'POST', keyBody)).status, 403);
  assert.equal((await call(guest, '/api/app/playground', 'POST', { model: spec.model, messages: [{ role: 'user', content: 'Hello' }] })).status, 403);
  assert.equal((await call(guest, '/api/app/consent', 'POST', { accepted: true })).status, 200);
  const { secret, key } = await (await call(guest, '/api/app/keys', 'POST', keyBody)).json();
  const play = (model: string, withKey: boolean) => call(guest, '/api/app/playground', 'POST',
    { model, messages: [{ role: 'user', content: 'Hello' }] }, withKey ? { 'x-playground-key-id': key.id } : {});
  assert.equal((await play(spec.model, false)).status, 503);
  assert.deepEqual(await list(secret), [spec.model]);
  assert.equal((await complete(secret)).status, 503);
  assert.equal((await call(guest, path, 'DELETE')).status, 404);
  assert.equal((await call(guest, worker, 'POST', { endpointId: endpoint.id, name: 'alien', capacity: 1 })).status, 404);
  assert.equal((await call(owner, path + '/access/' + guestUser.id, 'DELETE')).status, 200);
  assert.equal((await play(spec.model, false)).status, 404);
  assert.equal((await play(spec.model, true)).status, 404);
  assert.deepEqual(await list(secret), []);
  assert.equal((await complete(secret)).status, 404);
  await call(owner, path, 'PATCH', { visibility: 'public' });
  await call(owner, base, 'POST', { ...spec, model: 'second', visibility: 'public' });
  assert.equal((await play('second', true)).status, 404);
  // Unscoped key defaults to operator-only trust tier; must opt into 'all' to reach community endpoints.
  const opKey = (await (await call(guest, '/api/app/keys', 'POST', { name: 'op-only' })).json()).secret;
  assert.equal((await call('', '/v1/chat/completions', 'POST', { model: 'second', messages: [{ role: 'user', content: 'other' }] },
    { authorization: 'Bearer ' + opKey })).status, 403);
  const otherKey = (await (await call(guest, '/api/app/keys', 'POST', { name: 'other', trustScope: 'all' })).json()).secret;
  const other = await call('', '/v1/chat/completions', 'POST', { model: 'second', messages: [{ role: 'user', content: 'other' }] },
    { authorization: 'Bearer ' + otherKey });
  assert.equal(other.status, 503);
  const scoped = await (await call('', '/v1/usage', 'GET', undefined, { authorization: 'Bearer ' + secret })).json();
  assert.equal(scoped.usage.day.requests, 1);
  assert.equal(scoped.usage.recent.length, 1);
  assert.equal(scoped.usage.recent[0].model, spec.model);
  assert.ok(!JSON.stringify(scoped).includes('second'));
  const publicSite = await (await call('', '/api/site')).json();
  assert.deepEqual(publicSite.models, [spec.model, 'second']);
  assert.ok(!JSON.stringify(publicSite).includes('accounts.invalid'));
  assert.equal(publicSite.catalog[0].upstream, undefined);
  assert.deepEqual(await list(secret), [spec.model]);
  await call(owner, path, 'PATCH', { enabled: false });
  assert.deepEqual(await list(secret), []);
  assert.equal((await call(owner, path, 'DELETE')).status, 200);
  assert.equal((await complete(secret)).status, 401);
  // Deleted model ID is permanently retired and cannot be reclaimed by anyone.
  assert.equal((await call(guest, base, 'POST', spec)).status, 409);
  assert.equal((await call(owner, base, 'POST', spec)).status, 409);
});

test('local preview works for operator while admins cannot hijack member endpoints or private models', async t => {
  const normal = fixture(t);
  assert.equal((await normal.call('', '/local')).status, 404);
  const { ctx, call, signup } = fixture(t, true);
  const refusals: Record<string, string>[] = [{ 'x-forwarded-for': '127.0.0.1' }, { 'x-real-ip': '127.0.0.1' },
    { host: 'elsewhere.example' }, { 'sec-fetch-site': 'cross-site' }, { forwarded: 'for=127.0.0.1' }];
  for (const headers of refusals) {
    assert.equal((await call('', '/local', 'GET', undefined, headers)).status, 403);
  }
  const login = await call('', '/local');
  assert.equal(login.status, 303);
  const admin = login.headers.getSetCookie()[0].split(';')[0];
  const tenant = await signup('member');
  const { user } = await (await call(tenant, '/api/site')).json();
  assert.equal(user.admin, false);
  assert.equal((await call(tenant, '/api/admin/gateway')).status, 403);
  assert.equal((await call(tenant, '/api/admin/providers')).status, 403);
  const provider = { id: 'server', url: 'https://example.test/v1', key: 'private-test-credential' };
  assert.equal((await call(admin, '/api/admin/providers', 'PUT', provider)).status, 200);
  const providerSettings = await (await call(admin, '/api/admin/providers')).json();
  assert.ok(!JSON.stringify(providerSettings).includes(provider.key));
  assert.equal(ctx.providers.get('server')?.key, provider.key);
  assert.equal((await call(admin, '/api/admin/providers', 'PUT', { ...provider, url: 'https://different.test' })).status, 409);
  const limits = { id: 'free', context: 4096, requestsPerMinute: 100, concurrency: 8, dailyTokens: 500 };
  assert.equal((await call(tenant, '/api/admin/limits', 'PUT', limits)).status, 403);
  // Global site-wide quota plans are removed; quotas belong to each model provider.
  assert.equal((await call(admin, '/api/admin/limits', 'PUT', limits)).status, 404);
  assert.equal((await call(admin, '/api/admin/users/' + user.id, 'PATCH', { plan: 'pro' })).status, 400);
  assert.equal((await call(tenant, '/api/admin/identity', 'PATCH', { signups: false })).status, 403);
  assert.equal((await call(admin, '/api/admin/users', 'POST', { email: 'member@accounts.invalid' })).status, 400);

  // Tenant creates a private endpoint and a public endpoint.
  const { endpoint: privEp } = await (await call(tenant, base, 'POST', { ...spec, model: 'secret/private', visibility: 'private' })).json();
  const { endpoint: pubEp } = await (await call(tenant, base, 'POST', { ...spec, visibility: 'public' })).json();

  // Admin CANNOT see or manage tenant's endpoints/workers via Fleet, nor see private endpoint in catalog or moderation!
  assert.deepEqual((await (await call(admin, base)).json()).endpoints, []);
  assert.equal((await call(admin, base + '/' + privEp.id, 'DELETE')).status, 404);
  assert.equal((await call(admin, worker, 'POST', { endpointId: pubEp.id, name: 'hijack', capacity: 1 })).status, 404);
  const adminSite = await (await call(admin, '/api/site')).json();
  assert.ok(!adminSite.models.includes('secret/private'));
  assert.ok(adminSite.models.includes(spec.model));

  // Admin CAN suspend public endpoint via audited moderation, and disable abusive accounts.
  const modList = await (await call(admin, '/api/admin/moderation/endpoints')).json();
  assert.deepEqual(modList.endpoints.map((e: { model: string }) => e.model), [spec.model]);
  assert.equal((await call(admin, `/api/admin/moderation/endpoints/${pubEp.id}/suspend`, 'POST',
    { suspended: true, reason: 'Policy violation test' })).status, 200);
  assert.deepEqual((await (await call('', '/api/site')).json()).models, []);

  await call(admin, '/api/admin/users/' + user.id, 'PATCH', { enabled: false });
  assert.equal((await call(tenant, base)).status, 401);
  ctx.env.TRUST_PROXY = 'true';
  assert.equal((await call('', '/local')).status, 403);
});

test('web setup needs the VM code, closes permanently, and requires MFA before admin access', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'yolo-first-run-'));
  const file = join(dir, 'site.sqlite');
  const ctx = createContext({ DB_PATH: file, SIGNUPS_ENABLED: 'false' });
  t.after(() => { ctx.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const route = createRouter(ctx);
  const enroll = (code: string, handle = 'operator') => route(new Request(local + '/auth/setup', {
    method: 'POST', headers: { origin: local }, body: JSON.stringify({ handle, password: 'setup-test-password', code }),
  }), '127.0.0.1').catch(errorResponse);
  enableSetup(ctx);
  const token = readFileSync(file + '.setup', 'utf8').trim();
  assert.equal((await enroll('incorrect')).status, 403);
  assert.equal(setupOpen(ctx), true);
  const response = await enroll(token);
  assert.equal(response.status, 200);
  let cookie = response.headers.getSetCookie()[0].split(';')[0];
  // Admin routes are blocked until TOTP MFA is enrolled and confirmed.
  const blocked = await route(new Request(local + '/api/admin/identity', { headers: { cookie } }), '127.0.0.1').catch(errorResponse);
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error.code, 'mfa_enrollment_required');
  const mfaInit = await (await route(new Request(local + '/api/app/mfa/enroll', {
    method: 'POST', headers: { origin: local, cookie },
  }), '127.0.0.1')).json();
  const confirm = await route(new Request(local + '/api/app/mfa/confirm', {
    method: 'POST', headers: { origin: local, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ code: totpCode(mfaInit.secret) }),
  }), '127.0.0.1');
  assert.equal(confirm.status, 200);
  cookie = confirm.headers.getSetCookie()[0].split(';')[0];
  const settings = await route(new Request(local + '/api/admin/identity', { headers: { cookie } }), '127.0.0.1');
  assert.equal(settings.status, 200);
  assert.equal(setupOpen(ctx), false);
  assert.equal((await enroll(token, 'another')).status, 403);
  enableSetup(ctx);
  assert.equal(existsSync(file + '.setup'), false);
});

test('vault ciphertext binds to the owner and service, survives restart, and cannot silently replace a missing key', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-vault-'));
  const file = join(dir, 'site.sqlite');
  const ctx = createContext({ DB_PATH: file });
  const encrypted = seal(ctx, 'first:oauth', 'fixture-value');
  assert.ok(!encrypted.includes('fixture-value'));
  ctx.db.close();
  const other = createContext({ DB_PATH: file });
  assert.equal(unseal(other, 'first:oauth', encrypted), 'fixture-value');
  assert.throws(() => unseal(other, 'second:oauth', encrypted));
  assert.throws(() => unseal(other, 'first:gateway', encrypted));
  other.db.close();
  unlinkSync(file + '.key');
  const lost = createContext({ DB_PATH: file });
  t.after(() => { lost.db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.throws(() => seal(lost, 'first:oauth', 'new'), /Restore the matching vault key/);
});

test('providers define 1 or more public/private quota profiles, grant tiers, and enforce owner isolation', async t => {
  const { call, signup } = fixture(t, true);
  const provider = await signup('gpuhost');
  const friend = await signup('friend');
  const stranger = await signup('stranger');
  const login = await call('', '/local');
  const admin = login.headers.getSetCookie()[0].split(';')[0];

  // Accept global community consent for friend and stranger so key/discovery/inference checks focus on quota profiles.
  assert.equal((await call(friend, '/api/app/consent', 'POST', { accepted: true })).status, 200);
  assert.equal((await call(stranger, '/api/app/consent', 'POST', { accepted: true })).status, 200);

  // Provider creates a private endpoint with an initial custom quota profile ("Friends").
  const created = await call(provider, base, 'POST', {
    ...spec, model: 'host/tiered', visibility: 'private',
    quotaName: 'Friends', dailyTokens: 500, requestsPerMinute: 5, concurrency: 2, quotaContext: 4096,
  });
  assert.equal(created.status, 201);
  const { endpoint } = await created.json();
  assert.equal(endpoint.visibility, 'private');
  assert.equal(endpoint.quotas.length, 1);
  assert.equal(endpoint.quotas[0].name, 'Friends');
  const friendsQuota = endpoint.quotas[0];

  // Cannot delete the last remaining quota profile.
  assert.equal((await call(provider, `${base}/${endpoint.id}/quotas/${friendsQuota.id}`, 'DELETE')).status, 409);

  // Neither stranger nor site admin can inspect or mutate provider's quota profiles.
  assert.equal((await call(stranger, `${base}/${endpoint.id}/quotas`)).status, 404);
  assert.equal((await call(admin, `${base}/${endpoint.id}/quotas`)).status, 404);
  assert.equal((await call(admin, `${base}/${endpoint.id}/quotas`, 'POST', {
    name: 'Hijack', visibility: 'public', dailyTokens: 999, requestsPerMinute: 10, concurrency: 1, context: 2048,
  })).status, 404);

  // Provider adds a second PUBLIC quota profile and a third PRIVATE VIP quota profile.
  const pubResp = await call(provider, `${base}/${endpoint.id}/quotas`, 'POST', {
    name: 'Public', visibility: 'public', dailyTokens: 100, requestsPerMinute: 2, concurrency: 1, context: 2048,
  });
  assert.equal(pubResp.status, 201);
  const { quota: pubQuota } = await pubResp.json();

  const vipResp = await call(provider, `${base}/${endpoint.id}/quotas`, 'POST', {
    name: 'VIP', visibility: 'private', dailyTokens: 5000, requestsPerMinute: 30, concurrency: 4, context: 8192,
  });
  assert.equal(vipResp.status, 201);
  const { quota: vipQuota } = await vipResp.json();

  // Grant @friend the "Friends" profile; @stranger has no grant (falls back to "Public").
  assert.equal((await call(provider, `${base}/${endpoint.id}/access`, 'POST', {
    account: '@friend', quotaId: friendsQuota.id,
  })).status, 200);

  const strangerKey = (await (await call(stranger, '/api/app/keys', 'POST', { name: 's', trustScope: 'all' })).json()).secret;
  const friendKey = (await (await call(friend, '/api/app/keys', 'POST', { name: 'f', trustScope: 'all' })).json()).secret;
  const ownerKey = (await (await call(provider, '/api/app/keys', 'POST', { name: 'o', endpointId: endpoint.id })).json()).secret;

  const listModels = async (secret: string) => (await (await call('', '/v1/models', 'GET', undefined, {
    authorization: 'Bearer ' + secret,
  })).json()).data;

  const [strangerModel] = await listModels(strangerKey);
  assert.equal(strangerModel.id, 'host/tiered');
  assert.equal(strangerModel.quota.name, 'Public');
  assert.equal(strangerModel.quota.daily_tokens, 100);
  assert.equal(strangerModel.context_length, 2048);

  const [friendModel] = await listModels(friendKey);
  assert.equal(friendModel.quota.name, 'Friends');
  assert.equal(friendModel.quota.daily_tokens, 500);
  assert.equal(friendModel.context_length, 4096);

  const [ownerModel] = await listModels(ownerKey);
  assert.equal(ownerModel.quota.name, 'Owner');
  assert.equal(ownerModel.quota.daily_tokens, null);
  assert.equal(ownerModel.context_length, 8192);

  // Re-granting @friend to VIP cleanly moves their tier without creating duplicates.
  assert.equal((await call(provider, `${base}/${endpoint.id}/access`, 'POST', {
    account: '@friend', quotaId: vipQuota.id,
  })).status, 200);
  const { grants } = await (await call(provider, `${base}/${endpoint.id}/quotas`)).json();
  assert.equal(grants.length, 1);
  assert.equal(grants[0].quotaName, 'VIP');
  const [friendVip] = await listModels(friendKey);
  assert.equal(friendVip.quota.name, 'VIP');
  assert.equal(friendVip.quota.daily_tokens, 5000);
  assert.equal(friendVip.context_length, 8192);

  // Deleting the Public quota profile automatically switches the endpoint back to strictly private!
  assert.equal((await call(provider, `${base}/${endpoint.id}/quotas/${pubQuota.id}`, 'DELETE')).status, 200);
  assert.deepEqual(await listModels(strangerKey), []);
  assert.equal((await listModels(friendKey)).length, 1);
  // Admin moderation does not expose private un-reported endpoints.
  const mod = await (await call(admin, '/api/admin/moderation/endpoints')).json();
  assert.deepEqual(mod.endpoints, []);

  // Operator models also support multiple private/public quota profiles and per-account grants.
  assert.equal((await call(admin, '/api/admin/models', 'PUT', {
    id: 'op/private-tier', provider: 'local', upstream: 'engine', profile: 'openai',
    context: 16384, enabled: true, visibility: 'private', quotaName: 'Beta',
    dailyTokens: 2000, requestsPerMinute: 15, concurrency: 3, quotaContext: 8192,
  })).status, 200);
  const opQuotasRes = await (await call(admin, '/api/admin/models/' + encodeURIComponent('op/private-tier') + '/quotas')).json();
  assert.equal(opQuotasRes.quotas.length, 1);
  assert.equal(opQuotasRes.quotas[0].visibility, 'private');
  assert.deepEqual(await listModels(strangerKey), []);
  assert.equal((await call(admin, '/api/admin/models/' + encodeURIComponent('op/private-tier') + '/access', 'POST', {
    account: '@stranger', quotaId: opQuotasRes.quotas[0].id,
  })).status, 200);
  const [strangerOp] = await listModels(strangerKey);
  assert.equal(strangerOp.id, 'op/private-tier');
  assert.equal(strangerOp.quota.name, 'Beta');
  assert.equal(strangerOp.context_length, 8192);
});
