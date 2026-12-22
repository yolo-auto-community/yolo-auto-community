import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { authRoute, currentSession, currentUser, invalidateSessions, issueInviteCode, issueLoginCode, issueRegistrationInvite, oauthProviders, settingsRoute, signupsEnabled } from '../src/auth.ts';
import { createContext } from '../src/context.ts';
import type { Context, User } from '../src/types.ts';
import { createUser } from '../src/users.ts';

const google = 'https://openidconnect.googleapis.com/v1/userinfo';
const github = 'https://api.github.com/user';
const discord = 'https://discord.com/api/users/@me';
const emails = `${github}/emails`;

function fixture(t: TestContext) {
  const calls: Request[] = [];
  const replies: Record<string, unknown> = {
    'https://oauth2.googleapis.com/token': { access_token: 'example' },
    'https://github.com/login/oauth/access_token': { access_token: 'example' },
    'https://discord.com/api/oauth2/token': { access_token: 'example' },
    [google]: { sub: '42', email: 'User@Example.org', email_verified: true },
    [discord]: { id: '42', email: 'user@example.org', verified: true },
    [github]: { id: 42, email: 'public@example.org' },
    [emails]: [
      { primary: false, verified: true, email: 'other@example.org' },
      { primary: true, verified: true, email: 'user@example.org' },
    ],
  };
  const ctx = createContext({
    PUBLIC_URL: 'https://site.example', DB_PATH: ':memory:', SIGNUPS_ENABLED: 'true',
    GOOGLE_CLIENT_ID: 'google-id', GOOGLE_CLIENT_SECRET: 'google-secret',
    GITHUB_CLIENT_ID: 'github-id', GITHUB_CLIENT_SECRET: 'github-secret',
    DISCORD_CLIENT_ID: 'discord-id', DISCORD_CLIENT_SECRET: 'discord-secret',
  }, async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    const reply = replies[request.url];
    if (!reply) throw new Error('Unexpected outbound request');
    return reply instanceof Response ? reply : Response.json(reply);
  });
  t.after(() => ctx.db.close());
  return { ctx, calls, replies };
}

function cookie(response: Response) {
  const header = response.headers.get('set-cookie');
  assert.ok(header);
  assert.match(header, /; HttpOnly/);
  assert.match(header, /; SameSite=Lax/);
  assert.match(header, /; Secure/);
  assert.match(header, /^__Host-/);
  assert.match(header, /; Path=\//);
  assert.doesNotMatch(header, /Domain=/i);
  return header.split(';')[0];
}

function browser(ctx: Context, cookies: string) {
  return new Request(ctx.origin, { headers: { Cookie: cookies } });
}

async function start(ctx: Context, provider = 'google') {
  const path = `/auth/user/${provider}`;
  const result = await authRoute(ctx, new Request(`https://untrusted.example${path}/start?returnTo=//untrusted.example`));
  assert.equal(result.status, 302);
  const authorize = new URL(result.headers.get('location')!);
  const params = authorize.searchParams;
  const callback = ctx.origin + path + '/callback';
  assert.equal(params.get('redirect_uri'), callback);
  assert.equal(params.get('client_id'), `${provider}-id`);
  assert.equal(params.has('client_secret'), false);
  const state = params.get('state');
  assert.ok(state);
  const verifier = cookie(result);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('code_challenge'), createHash('sha256').update(verifier.split('=')[1]).digest('base64url'));
  const url = `${callback}?state=${state}&code=grant&returnTo=//untrusted.example`;
  return { verifier, url, finish: (cookies = verifier, target = url) =>
    authRoute(ctx, new Request(target, { headers: { Cookie: cookies } })) };
}

function rejected(response: Response, error: string) {
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `/login?error=${error}`);
  assert.equal(response.headers.get('set-cookie'), null);
}

for (const provider of ['google', 'github', 'discord']) {
  test(`${provider} signs up with a verified primary email, then signs in with signups closed`, async t => {
    const { ctx, calls } = fixture(t);
    const flow = await start(ctx, provider);
    const [response, replay] = await Promise.all([flow.finish(), flow.finish()]);
    rejected(replay, 'invalid_state');
    assert.equal(response.headers.get('location'), '/app');
    const user = currentUser(ctx, browser(ctx, cookie(response)));
    assert.equal(user?.email, 'user@example.org');
    assert.equal(user?.admin, false);
    assert.equal(calls.filter(req => req.method === 'POST').length, 1);
    const form = await calls[0].formData();
    assert.equal(form.get('code_verifier'), flow.verifier.split('=')[1]);
    assert.equal(form.get('redirect_uri'), `${ctx.origin}/auth/user/${provider}/callback`);
    assert.equal(form.get('client_secret'), `${provider}-secret`);
    for (const call of calls.slice(1)) assert.equal(call.headers.get('authorization'), 'Bearer example');
    for (const call of calls) assert.equal(call.redirect, 'error');
    ctx.env.SIGNUPS_ENABLED = 'false';
    const returning = await (await start(ctx, provider)).finish();
    assert.deepEqual(currentUser(ctx, browser(ctx, cookie(returning))), user);
  });
}

test('OAuth rejects missing, swapped, expired, repeated and wrong-provider state before exchange', async t => {
  const { ctx, calls } = fixture(t);
  const flow = await start(ctx);
  const other = await start(ctx);
  rejected(await flow.finish(''), 'invalid_state');
  rejected(await flow.finish(other.verifier), 'invalid_state');
  rejected(await flow.finish(flow.verifier, flow.url.replace('/google/', '/discord/')), 'invalid_state');
  rejected(await flow.finish(flow.verifier, `${flow.url}&state=extra`), 'invalid_state');
  rejected(await flow.finish(flow.verifier, `${flow.url}&error=denied`), 'oauth_failed');
  rejected(await flow.finish(), 'invalid_state');
  ctx.db.exec('UPDATE oauth_states SET expires_at = 0');
  rejected(await other.finish(), 'invalid_state');
  assert.equal(calls.length, 0);
});

test('unverified, malformed and non-primary emails cannot register or sign in', async t => {
  const { ctx, replies } = fixture(t);
  replies[discord] = { id: '42', verified: false, email: 'user@example.org' };
  replies[emails] = [
    { primary: true, verified: false, email: 'user@example.org' },
    { primary: false, verified: true, email: 'secondary@example.org' },
  ];
  replies[google] = { sub: '42', email: 'no-domain', email_verified: true };
  for (const name of oauthProviders(ctx)) rejected(await (await start(ctx, name)).finish(), 'email_unverified');
  assert.equal(ctx.db.prepare('SELECT 1 FROM users').get(), undefined);
  replies[google] = { sub: '42', email: 'user@example.org', email_verified: true };
  assert.equal((await (await start(ctx)).finish()).headers.get('location'), '/app');
  replies[google] = { sub: '42', email: 'user@example.org', email_verified: 'true' };
  rejected(await (await start(ctx)).finish(), 'email_unverified');
});

test('provider failures consume state and never disclose errors or accept a failed email lookup', async t => {
  const { ctx, replies } = fixture(t);
  replies[emails] = Response.json(replies[emails], { status: 503 });
  const flow = await start(ctx, 'github');
  rejected(await flow.finish(), 'oauth_failed');
  rejected(await flow.finish(), 'invalid_state');
  replies[google] = new Response('provider error details');
  rejected(await (await start(ctx)).finish(), 'oauth_failed');
  assert.equal(ctx.db.prepare('SELECT 1 FROM users').get(), undefined);
});

test('OAuth never claims local admins, links by email or crosses provider subject namespaces', async t => {
  const { ctx, replies } = fixture(t);
  const admin = createUser(ctx, 'admin@example.org', true);
  replies[google] = { sub: '42', email: 'ADMIN@example.org', email_verified: true };
  rejected(await (await start(ctx)).finish(), 'email_in_use');
  const first = await (await start(ctx, 'discord')).finish();
  const user = currentUser(ctx, browser(ctx, cookie(first)));
  assert.ok(user && user.id !== admin.id && !user.admin);
  rejected(await (await start(ctx, 'github')).finish(), 'email_in_use');
  replies[discord] = { id: '43', email: user.email, verified: true };
  rejected(await (await start(ctx, 'discord')).finish(), 'email_in_use');
  ctx.db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(user.id);
  replies[discord] = { id: '42', email: user.email, verified: true };
  rejected(await (await start(ctx, 'discord')).finish(), 'account_disabled');
});

test('OAuth needs both credentials and defaults to free signup unless closed', async t => {
  const { ctx } = fixture(t);
  ctx.env.DISCORD_CLIENT_ID = ' ';
  delete ctx.env.GITHUB_CLIENT_SECRET;
  assert.deepEqual(oauthProviders(ctx), ['google']);
  rejected(await authRoute(ctx, new Request(ctx.origin + '/auth/user/github/start')), 'oauth_failed');
  ctx.env.SIGNUPS_ENABLED = 'false';
  rejected(await (await start(ctx)).finish(), 'signups_disabled');
  assert.equal(ctx.db.prepare('SELECT 1 FROM users').get(), undefined);
  delete ctx.env.SIGNUPS_ENABLED;
  const login = await (await start(ctx)).finish();
  assert.equal(currentUser(ctx, browser(ctx, cookie(login)))?.email, 'user@example.org');
});

function post(ctx: Context, path: string, cookies = '', code?: string) {
  return authRoute(ctx, new Request(ctx.origin + path, {
    method: 'POST', headers: { Origin: ctx.origin, Cookie: cookies, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  }));
}

test('codes are single-use, expire, and cannot substitute for session cookies or vice versa', async t => {
  const { ctx } = fixture(t);
  const user = createUser(ctx, 'local@example.org');
  const stale = issueLoginCode(ctx, user.id);
  ctx.db.exec('UPDATE auth_tokens SET expires_at = 0');
  await assert.rejects(post(ctx, '/auth/code', '', stale), { status: 401 });
  const code = issueLoginCode(ctx, user.id);
  assert.equal(ctx.db.prepare('SELECT 1 FROM auth_tokens WHERE hash = ?').get(code), undefined);
  const results = await Promise.allSettled([post(ctx, '/auth/code', '', code), post(ctx, '/auth/code', '', code)]);
  const ok = results.find(r => r.status === 'fulfilled');
  const failure = results.find(r => r.status === 'rejected');
  assert.ok(ok && failure);
  assert.equal(failure.reason.status, 401);
  const session = cookie(ok.value);
  const token = session.split('=')[1];
  assert.equal(ctx.db.prepare('SELECT 1 FROM auth_tokens WHERE hash = ?').get(token), undefined);
  assert.equal(currentUser(ctx, browser(ctx, session.replace(token, issueLoginCode(ctx, user.id)))), null);
  await assert.rejects(post(ctx, '/auth/code', '', token), { status: 401 });
  assert.deepEqual(currentUser(ctx, browser(ctx, session)), user);
  ctx.db.exec('UPDATE auth_tokens SET expires_at = 0');
  assert.equal(currentUser(ctx, browser(ctx, session)), null);
});

test('session rotation and POST logout revoke old cookies and pending OAuth state', async t => {
  const { ctx } = fixture(t);
  const user = createUser(ctx, 'local@example.org');
  const initial = cookie(await post(ctx, '/auth/code', '', issueLoginCode(ctx, user.id)));
  const rotated = cookie(await post(ctx, '/auth/code', initial, issueLoginCode(ctx, user.id)));
  assert.equal(currentUser(ctx, browser(ctx, initial)), null);
  await assert.rejects(authRoute(ctx, new Request(ctx.origin + '/auth/logout', { headers: { Cookie: rotated } })), { status: 404 });
  assert.deepEqual(currentUser(ctx, browser(ctx, rotated)), user);
  const pending = await start(ctx);
  const logout = await post(ctx, '/auth/logout', `${rotated}; ${pending.verifier}`);
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
  assert.equal(currentUser(ctx, browser(ctx, rotated)), null);
  rejected(await pending.finish(), 'invalid_state');
});

test('disabled accounts cannot mint codes and re-enabling never restores revoked access', async t => {
  const { ctx } = fixture(t);
  const user = createUser(ctx, 'local@example.org');
  const cookies = await Promise.all([1, 2].map(async () =>
    cookie(await post(ctx, '/auth/code', '', issueLoginCode(ctx, user.id)))));
  const code = issueLoginCode(ctx, user.id);
  const other = issueLoginCode(ctx, createUser(ctx, 'other@example.org').id);
  ctx.db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(user.id);
  assert.equal(currentUser(ctx, browser(ctx, cookies[0])), null);
  assert.throws(() => issueLoginCode(ctx, user.id), { status: 403 });
  invalidateSessions(ctx, user.id);
  ctx.db.prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(user.id);
  for (const session of cookies) assert.equal(currentUser(ctx, browser(ctx, session)), null);
  await assert.rejects(post(ctx, '/auth/code', '', code), { status: 401 });
  assert.equal((await post(ctx, '/auth/code', '', other)).status, 200);
});

function request(ctx: Context, path: string, method: string, data?: unknown, session = '') {
  return new Request(ctx.origin + path, { method, body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json', Origin: ctx.origin, Cookie: session } });
}

const passphrase = 'keep this private';
const updated = 'replacement password';
const root = '/api/admin/identity';

function local(ctx: Context, mode: 'signup' | 'login', handle: string, password = passphrase, session = '') {
  return authRoute(ctx, request(ctx, `/auth/${mode}`, 'POST', { handle, password }, session));
}

function change(ctx: Context, user: User, session: string, currentPassword = passphrase, newPassword = updated) {
  return settingsRoute(ctx, user, request(ctx, '/api/app/password', 'POST', { currentPassword, newPassword }, session));
}

test('handles never accept email addresses, Unicode aliases, extra fields or invalid passwords', async t => {
  const { ctx } = fixture(t);
  for (const name of ['a', '-bad', 'admin@example.org', 'u@accounts.invalid', '@@abc', 'a b', '\u212Aevin', 'x'.repeat(33)]) {
    await assert.rejects(local(ctx, 'signup', name), { code: 'invalid_handle' });
  }
  for (const password of ['too short', ' '.repeat(12), 'a'.repeat(129), 'malformed string\ud800']) {
    await assert.rejects(local(ctx, 'signup', 'member', password), { code: 'invalid_password' });
  }
  await assert.rejects(authRoute(ctx, request(ctx, '/auth/signup', 'POST', {
    handle: 'member', password: passphrase, admin: true
  })), { status: 400 });
  assert.equal(ctx.db.prepare('SELECT 1 FROM users').get(), undefined);
});

test('concurrent case variants create one free account and excess scrypt work is rejected', async t => {
  const { ctx } = fixture(t);
  delete ctx.env.SIGNUPS_ENABLED;
  const results = await Promise.allSettled(['@ALIce-1', 'alice-1', 'ALICE-1'].map(name => local(ctx, 'signup', name)));
  const success = results.find(result => result.status === 'fulfilled');
  assert.ok(success);
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason.status).sort(), [409, 429]);
  const user = currentUser(ctx, browser(ctx, cookie(success.value)));
  assert.ok(user && user.enabled && !user.admin);
  assert.equal(user.email, 'alice-1@accounts.invalid');
  assert.deepEqual(await success.value.json(), { ok: true });
  await local(ctx, 'signup', 'another');
  const [first, second] = ctx.db.prepare('SELECT salt, digest FROM passwords').all();
  assert.notEqual(first.salt, second.salt);
  assert.notDeepEqual(first.digest, second.digest);
  assert.ok(first.digest instanceof Uint8Array && !Buffer.from(first.digest).includes(passphrase));
});

test('password authentication cannot claim invited accounts and does not distinguish disabled or unknown handles', async t => {
  const { ctx } = fixture(t);
  const admin = createUser(ctx, 'admin@example.org', true);
  const adminSession = cookie(await post(ctx, '/auth/code', '', issueLoginCode(ctx, admin.id)));
  await assert.rejects(change(ctx, admin, adminSession), { status: 403 });
  await assert.rejects(local(ctx, 'login', 'admin'), { status: 401, code: 'invalid_credentials' });
  const member = cookie(await local(ctx, 'signup', 'admin', passphrase, adminSession));
  assert.equal(currentUser(ctx, browser(ctx, adminSession)), null);
  const user = currentUser(ctx, browser(ctx, member));
  assert.ok(user && !user.admin && user.id !== admin.id);
  await assert.rejects(local(ctx, 'login', 'admin', updated), { status: 401, code: 'invalid_credentials' });
  ctx.db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(user.id);
  await assert.rejects(local(ctx, 'login', 'admin'), { status: 401, code: 'invalid_credentials' });
  assert.equal(currentUser(ctx, browser(ctx, member)), null);
});

test('password rotation requires current password and a live session, revoking all other sessions and codes', async t => {
  const { ctx } = fixture(t);
  const session = cookie(await local(ctx, 'signup', 'Example'));
  const user = currentUser(ctx, browser(ctx, session));
  assert.ok(user);
  ctx.env.SIGNUPS_ENABLED = 'false';
  const second = cookie(await local(ctx, 'login', '@example'));
  const pending = issueLoginCode(ctx, user.id);
  await assert.rejects(change(ctx, user, session, updated), { status: 403 });
  assert.deepEqual(currentUser(ctx, browser(ctx, second)), user);
  const rotated = cookie(await change(ctx, user, session));
  assert.deepEqual(currentUser(ctx, browser(ctx, rotated)), user);
  assert.equal(currentUser(ctx, browser(ctx, session)), null);
  assert.equal(currentUser(ctx, browser(ctx, second)), null);
  await assert.rejects(post(ctx, '/auth/code', '', pending), { status: 401 });
  await assert.rejects(local(ctx, 'login', 'example'), { status: 401 });
  await assert.rejects(change(ctx, user, second, updated, passphrase), { status: 401 });
  const fresh = cookie(await local(ctx, 'login', 'Example', updated, rotated));
  assert.equal(currentUser(ctx, browser(ctx, rotated)), null);
  assert.deepEqual(currentUser(ctx, browser(ctx, fresh)), user);
});

test('registration settings override the environment for both local and OAuth signup and require admin access', async t => {
  const { ctx } = fixture(t);
  const member = createUser(ctx, 'member@example.org');
  const admin = createUser(ctx, 'admin@example.org', true);
  for (const req of [request(ctx, root, 'GET'), request(ctx, root, 'PATCH', { signups: false }),
    request(ctx, `${root}/github`, 'PUT', {}), request(ctx, `${root}/google`, 'DELETE')]) {
    await assert.rejects(settingsRoute(ctx, member, req), { status: 403 });
  }
  await assert.rejects(settingsRoute(ctx, admin, request(ctx, root, 'PATCH', { signups: 'true' })), { status: 400 });
  const flow = await start(ctx);
  await settingsRoute(ctx, admin, request(ctx, root, 'PATCH', { signups: false }));
  assert.equal(signupsEnabled(ctx), false);
  rejected(await flow.finish(), 'signups_disabled');
  await assert.rejects(local(ctx, 'signup', 'member'), { code: 'signups_disabled' });
  ctx.env.SIGNUPS_ENABLED = 'false';
  await settingsRoute(ctx, admin, request(ctx, root, 'PATCH', { signups: true }));
  assert.equal(signupsEnabled(ctx), true);
  const login = await (await start(ctx)).finish();
  assert.equal(currentUser(ctx, browser(ctx, cookie(login)))?.email, 'user@example.org');
});

test('verified providers cannot register reserved handles or operator identities', async t => {
  const { ctx, replies } = fixture(t);
  replies[google] = { sub: '42', email: 'alice@ACCOUNTS.INVALID', email_verified: true };
  replies[discord] = { id: '42', email: 'autoadmin@operator.invalid', verified: true };
  replies[emails] = [{ primary: true, verified: true, email: 'alias@accounts.invalid.' }];
  for (const provider of oauthProviders(ctx)) rejected(await (await start(ctx, provider)).finish(), 'email_unverified');
  assert.equal(ctx.db.prepare('SELECT 1 FROM users').get(), undefined);
});

for (const provider of ['google', 'github', 'discord']) {
  test(`${provider} admin credentials are write-only, encrypted, usable, rotatable and removable`, async t => {
    const { ctx, calls } = fixture(t);
    const admin = createUser(ctx, 'admin@example.org', true);
    const path = `${root}/${provider}`;
    const clientId = `${provider}-id`;
    const put = (data: unknown) => settingsRoute(ctx, admin, request(ctx, path, 'PUT', data));
    delete ctx.env[`${provider.toUpperCase()}_CLIENT_SECRET`];
    assert.ok(!oauthProviders(ctx).includes(provider));
    await assert.rejects(put({ enabled: true, clientId }), { status: 400 });
    await assert.rejects(put({ enabled: 'true', clientId, clientSecret: 'invalid' }), { status: 400 });
    const write = await put({ enabled: true, clientId, clientSecret: 'first-secret' });
    assert.deepEqual(await write.json(), { ok: true });
    const settings = await settingsRoute(ctx, admin, request(ctx, root, 'GET'));
    assert.equal(settings.headers.get('cache-control'), 'no-store');
    const text = await settings.text();
    assert.ok(text.includes(`${ctx.origin}/auth/user/${provider}/callback`));
    assert.doesNotMatch(text, /secret/i);
    const stored = ctx.db.prepare('SELECT * FROM oauth_clients').get();
    assert.ok(stored?.sealed_secret);
    assert.ok(!text.includes(String(stored.sealed_secret)));
    assert.doesNotMatch(JSON.stringify([stored, ctx.db.prepare('SELECT * FROM audit').all()]), /first-secret/);
    await assert.rejects(put({ enabled: true, clientId: 'other-id' }), { code: 'secret_required' });
    const pending = await start(ctx, provider);
    await put({ enabled: false, clientId });
    assert.ok(!oauthProviders(ctx).includes(provider));
    await put({ enabled: true, clientId });
    rejected(await pending.finish(), 'invalid_state');
    const login = await (await start(ctx, provider)).finish();
    assert.equal(currentUser(ctx, browser(ctx, cookie(login)))?.email, 'user@example.org');
    assert.equal((await calls[0].formData()).get('client_secret'), 'first-secret');
    const count = calls.length;
    await put({ enabled: true, clientId, clientSecret: 'next-secret' });
    const next = await (await start(ctx, provider)).finish();
    assert.equal(next.headers.get('location'), '/app');
    assert.equal((await calls[count].formData()).get('client_secret'), 'next-secret');
    ctx.env[`${provider.toUpperCase()}_CLIENT_SECRET`] = 'server-secret';
    await settingsRoute(ctx, admin, request(ctx, path, 'DELETE'));
    assert.equal(ctx.db.prepare('SELECT sealed_secret FROM oauth_clients').get()?.sealed_secret, null);
    rejected(await authRoute(ctx, new Request(`${ctx.origin}/auth/user/${provider}/start`)), 'oauth_failed');
    await put({ enabled: true, clientId });
    assert.ok(oauthProviders(ctx).includes(provider));
    assert.doesNotMatch(JSON.stringify(ctx.db.prepare('SELECT * FROM oauth_clients').all()), /server-secret/);
  });
}

test('vault corruption and a provider disabled during exchange cannot authorize an account', async t => {
  const { ctx, calls } = fixture(t);
  const admin = createUser(ctx, 'admin@example.org', true);
  const save = (enabled: boolean) => settingsRoute(ctx, admin, request(ctx, `${root}/google`, 'PUT', {
    enabled, clientId: 'google-id', clientSecret: 'web-secret'
  }));
  await save(true);
  ctx.db.exec("UPDATE oauth_clients SET sealed_secret = 'corrupt'");
  rejected(await (await start(ctx)).finish(), 'oauth_failed');
  assert.equal(calls.length, 0);
  await save(true);
  const fetcher = ctx.fetch;
  ctx.fetch = async (input, init) => {
    if (init?.method === 'POST') await save(false);
    return fetcher(input, init);
  };
  rejected(await (await start(ctx)).finish(), 'oauth_failed');
  assert.ok(calls.some(call => call.url === google));
  assert.equal(ctx.db.prepare('SELECT 1 FROM oauth_identities').get(), undefined);
});

test('closed signups accept single-use registration invites, invited users can set permanent passwords, and OAuth supports step-up reauth', async t => {
  const { ctx, replies } = fixture(t);
  const admin = createUser(ctx, 'boss@example.org', true);
  ctx.env.SIGNUPS_ENABLED = 'false';

  // Closed signup fails without invite, succeeds once with registration invite, and rejects replay.
  const { token: invite } = issueRegistrationInvite(ctx, admin.id, 'friend');
  await assert.rejects(local(ctx, 'signup', 'friend1'), { code: 'signups_disabled' });
  const invitedSignup = await authRoute(ctx, request(ctx, '/auth/signup', 'POST', {
    handle: 'friend1', password: passphrase, invite,
  }));
  assert.equal(invitedSignup.status, 200);
  await assert.rejects(authRoute(ctx, request(ctx, '/auth/signup', 'POST', {
    handle: 'friend2', password: passphrase, invite,
  })), { code: 'invalid_invite' });

  // Unclaimed email-invited user can claim once and set permanent handle + password (no 7-day lockout).
  const invited = createUser(ctx, 'guest@example.org', false, false);
  const claimedRes = await post(ctx, '/auth/code', '', issueInviteCode(ctx, invited.id));
  const claimedCookie = cookie(claimedRes);
  const claimedUser = currentUser(ctx, browser(ctx, claimedCookie))!;
  assert.equal(claimedUser.hasPassword, false);
  const setPass = await settingsRoute(ctx, claimedUser, request(ctx, '/api/app/password/set', 'POST', {
    handle: 'permanent-guest', password: passphrase,
  }, claimedCookie));
  assert.equal(setPass.status, 200);
  const loginAfter = await local(ctx, 'login', 'permanent-guest', passphrase);
  assert.equal(loginAfter.status, 200);

  // OAuth user can refresh step-up reauth via /auth/user/google/reauth; mismatched provider subject is rejected.
  ctx.env.SIGNUPS_ENABLED = 'true';
  const oauthSignup = await (await start(ctx, 'google')).finish();
  const oauthCookie = cookie(oauthSignup);
  ctx.db.exec('UPDATE auth_tokens SET reauth_at = 0');
  assert.equal(currentSession(ctx, browser(ctx, oauthCookie))?.reauthAt, 0);

  const reauthStart = await authRoute(ctx, new Request(ctx.origin + '/auth/user/google/reauth', {
    headers: { Cookie: oauthCookie },
  }));
  assert.equal(reauthStart.status, 302);
  const authUrl = new URL(reauthStart.headers.get('location')!);
  const reauthState = authUrl.searchParams.get('state')!;
  const verifier = cookie(reauthStart);

  // Wrong subject fails reauth without updating reauth_at.
  replies[google] = { sub: '999', email: 'other@example.org', email_verified: true };
  const badCallback = await authRoute(ctx, new Request(`${ctx.origin}/auth/user/google/callback?state=${reauthState}&code=grant`, {
    headers: { Cookie: `${oauthCookie}; ${verifier}` },
  }));
  assert.equal(badCallback.status, 302);
  assert.equal(badCallback.headers.get('location'), '/app#account?reauth=failed');
  assert.equal(currentSession(ctx, browser(ctx, oauthCookie))?.reauthAt, 0);

  // Matching subject refreshes reauth_at cleanly.
  replies[google] = { sub: '42', email: 'user@example.org', email_verified: true };
  const reauthStart2 = await authRoute(ctx, new Request(ctx.origin + '/auth/user/google/reauth', {
    headers: { Cookie: oauthCookie },
  }));
  const state2 = new URL(reauthStart2.headers.get('location')!).searchParams.get('state')!;
  const verifier2 = cookie(reauthStart2);
  const okCallback = await authRoute(ctx, new Request(`${ctx.origin}/auth/user/google/callback?state=${state2}&code=grant`, {
    headers: { Cookie: `${oauthCookie}; ${verifier2}` },
  }));
  assert.equal(okCallback.status, 302);
  assert.equal(okCallback.headers.get('location'), '/app#account?reauth=ok');
  assert.ok((currentSession(ctx, browser(ctx, oauthCookie))?.reauthAt ?? 0) > 0);
});
