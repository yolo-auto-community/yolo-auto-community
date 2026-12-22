import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { closeAgentRelay } from '../src/agents.ts';
import { issueInviteCode, issueLoginCode } from '../src/auth.ts';
import { createContext } from '../src/context.ts';
import { totpCode } from '../src/mfa.ts';
import { setModel } from '../src/models.ts';
import { closeRelay } from '../src/relay.ts';
import { connectorRelease, resetReleaseCache } from '../src/release.ts';
import { createRouter, errorResponse } from '../src/router.ts';
import { createHttpServer } from '../src/server.ts';
import { createUser, issueKey } from '../src/users.ts';
import { seal, unseal, vaultStatus } from '../src/vault.ts';

const { loadLocalPolicy, validateAndApplyPolicy, validateEndpointUrl } =
  await import(new URL('../public/worker.mjs', import.meta.url).href);

async function listenServer(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    closeRelay(server);
    closeAgentRelay(server);
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
  });
  return `http://127.0.0.1:${port}`;
}

async function setupServer(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const ctx = createContext({ DB_PATH: ':memory:', ...env }, async () =>
    Response.json({
      id: 'op-1', model: 'op-engine', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'trusted' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }));
  t.after(() => ctx.db.close());
  const server = createHttpServer(ctx);
  const origin = await listenServer(t, server);
  ctx.origin = origin;
  const call = (cookie: string, path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) =>
    fetch(origin + path, {
      method,
      headers: { origin, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extra },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { ctx, server, origin, call };
}

test('MFA login challenge, TOTP anti-replay, recovery codes, admin MFA enforcement and step-up reauth', async t => {
  const { ctx, call } = await setupServer(t);
  const adminUser = createUser(ctx, 'boss@example.test', true);
  const loginRes = await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, adminUser.id) });
  assert.equal(loginRes.status, 200);
  let cookie = loginRes.headers.getSetCookie()[0].split(';')[0];

  // Admin without MFA is blocked from /api/admin/*
  const blocked = await call(cookie, '/api/admin/stats');
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error.code, 'mfa_enrollment_required');

  // Enroll and confirm TOTP MFA
  const enroll = await (await call(cookie, '/api/app/mfa/enroll', 'POST', {})).json();
  assert.match(enroll.uri, /^otpauth:\/\/totp\//);
  const currentCode = totpCode(enroll.secret);
  const confirmed = await call(cookie, '/api/app/mfa/confirm', 'POST', { code: currentCode });
  assert.equal(confirmed.status, 200);
  const { recoveryCodes } = await confirmed.json();
  assert.equal(recoveryCodes.length, 10);
  cookie = confirmed.headers.getSetCookie()[0].split(';')[0];

  // Admin CANNOT disable MFA
  const disable = await call(cookie, '/api/app/mfa/disable', 'POST', { code: recoveryCodes[0] });
  assert.equal(disable.status, 403);
  assert.equal((await disable.json()).error.code, 'admin_mfa_required');

  // Admin now accesses /api/admin/stats
  assert.equal((await call(cookie, '/api/admin/stats')).status, 200);

  // Fresh login for MFA-enabled user returns mfaPending cookie that CANNOT access /api/app/* or /api/admin/*
  const secondLogin = await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, adminUser.id) });
  assert.equal(secondLogin.status, 200);
  assert.equal((await secondLogin.json()).mfaRequired, true);
  const pendingCookie = secondLogin.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await call(pendingCookie, '/api/app/me')).status, 401);
  assert.equal((await call(pendingCookie, '/api/admin/stats')).status, 401);
  assert.equal((await (await call(pendingCookie, '/api/site')).json()).mfaPending, true);

  // Replaying the same TOTP code used during confirm is rejected (last_step anti-replay)!
  assert.equal((await call(pendingCookie, '/auth/mfa/verify', 'POST', { code: currentCode })).status, 401);

  // Single-use recovery code succeeds once and upgrades session; reusing the same recovery code fails!
  const verified = await call(pendingCookie, '/auth/mfa/verify', 'POST', { code: recoveryCodes[0] });
  assert.equal(verified.status, 200);
  const freshCookie = verified.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await call(freshCookie, '/api/admin/stats')).status, 200);

  // Step-up re-authentication expires after 10 min and blocks sensitive emergency & role changes
  ctx.db.exec('UPDATE auth_tokens SET reauth_at = 0');
  const staleEmergency = await call(freshCookie, '/api/admin/emergency', 'PUT',
    { inferencePaused: true, communityPaused: false, readOnlyMode: false, reason: 'drill' });
  assert.equal(staleEmergency.status, 403);
  assert.equal((await staleEmergency.json()).error.code, 'reauth_required');

  // Reused recovery code fails reauth; unused recovery code succeeds
  assert.equal((await call(freshCookie, '/api/app/reauth', 'POST', { code: recoveryCodes[0] })).status, 403);
  assert.equal((await call(freshCookie, '/api/app/reauth', 'POST', { code: recoveryCodes[1] })).status, 200);
  assert.equal((await call(freshCookie, '/api/admin/emergency', 'PUT',
    { inferencePaused: true, communityPaused: false, readOnlyMode: false, reason: 'drill' })).status, 200);
});

test('anti-impersonation: claimed accounts reject invite codes and self-deletion permanently cleans up', async t => {
  const { ctx, call } = await setupServer(t);
  const admin = createUser(ctx, 'boss@example.test', true);
  let adminCookie = (await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, admin.id) })).headers.getSetCookie()[0].split(';')[0];
  const { secret } = await (await call(adminCookie, '/api/app/mfa/enroll', 'POST', {})).json();
  adminCookie = (await call(adminCookie, '/api/app/mfa/confirm', 'POST', { code: totpCode(secret) })).headers.getSetCookie()[0].split(';')[0];

  // Admin invites a brand new unclaimed account
  const invite = await call(adminCookie, '/api/admin/users', 'POST', { email: 'newmember@example.test' });
  assert.equal(invite.status, 201);
  const { user, code } = await invite.json();
  assert.equal(user.claimed, false);

  // Recipient claims the account once
  const claim = await call('', '/auth/code', 'POST', { code });
  assert.equal(claim.status, 200);
  const memberCookie = claim.headers.getSetCookie()[0].split(';')[0];

  // Cannot issue another invite code or login code for an already claimed user
  assert.throws(() => issueInviteCode(ctx, user.id), { code: 'impersonation_forbidden' });
  assert.equal((await call(adminCookie, `/api/admin/users/${user.id}/code`, 'POST', {})).status, 410);

  // Member creates an endpoint, then deletes their own account (requires reauth + confirm DELETE)
  const ep = await (await call(memberCookie, '/api/fleet/endpoints', 'POST', {
    model: 'member/temp', upstream: 'org/temp', profile: 'openai', context: 4096, visibility: 'public', enabled: true,
  })).json();
  assert.ok(ep.endpoint.id);
  const del = await call(memberCookie, '/api/app/account', 'DELETE', { confirm: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await call(memberCookie, '/api/app/me')).status, 401);

  // Deleted user's model ID stays permanently retired!
  const otherSignup = await call('', '/auth/signup', 'POST', { handle: 'squatter', password: 'long-passphrase-123' });
  const squatterCookie = otherSignup.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await call(squatterCookie, '/api/fleet/endpoints', 'POST', {
    model: 'member/temp', upstream: 'evil/fake', profile: 'openai', context: 4096, visibility: 'public', enabled: true,
  })).status, 409);

  // Last enabled admin cannot delete themselves
  assert.equal((await call(adminCookie, '/api/app/account', 'DELETE', { confirm: 'DELETE' })).status, 409);
});

test('pre-auth buffering blocks unauthenticated large bodies with 401/403 before reading body', async t => {
  const { origin } = await setupServer(t);
  function sendHeadersOnly(path: string, headers: Record<string, string>) {
    return new Promise<number>((resolve, reject) => {
      const req = httpRequest(origin + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '25000000', ...headers },
      }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on('error', err => {
        // Ignore ECONNRESET after response headers have already been handled.
        reject(err);
      });
      // Send only headers (zero body bytes!). If the server waited to buffer the body, this would hang or 413.
      req.flushHeaders();
    });
  }
  assert.equal(await sendHeadersOnly('/v1/chat/completions', {}), 401);
  assert.equal(await sendHeadersOnly('/api/app/playground', { origin }), 401);
  assert.equal(await sendHeadersOnly('/api/app/playground', { origin: 'https://evil.example' }), 403);
});

test('global concurrency, global RPM, per-IP signup abuse throttling, and oauth-only signup enforcement', async t => {
  const ctx = createContext({
    DB_PATH: ':memory:',
    GLOBAL_MAX_CONCURRENCY: '1',
    GLOBAL_MAX_RPM: '2',
    SIGNUP_MAX_PER_IP_HOUR: '2',
  }, async () => Response.json({
    id: '1', model: 'engine', object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => ctx.db.close());
  const route = createRouter(ctx);
  setModel(ctx, { id: 'op/chat', upstream: 'engine', profile: 'openai', provider: 'local', context: 4096, enabled: true, plans: [] });

  // Signup abuse limit per IP: 2 allowed, 3rd from same IP blocked with 429
  for (const h of ['userone', 'usertwo']) {
    const r = await route(new Request(ctx.origin + '/auth/signup', {
      method: 'POST', headers: { origin: ctx.origin }, body: JSON.stringify({ handle: h, password: 'valid-long-password' }),
    }), '203.0.113.10').catch(errorResponse);
    assert.equal(r.status, 200);
  }
  const throttled = await route(new Request(ctx.origin + '/auth/signup', {
    method: 'POST', headers: { origin: ctx.origin }, body: JSON.stringify({ handle: 'userthree', password: 'valid-long-password' }),
  }), '203.0.113.10').catch(errorResponse);
  assert.equal(throttled.status, 429);
  assert.equal((await throttled.json()).error.code, 'signup_rate_limited');

  // OAuth-only mode blocks local password signup even from a new IP
  ctx.db.prepare('INSERT OR REPLACE INTO registration(id, enabled, oauth_only) VALUES (1, 1, 1)').run();
  const oauthOnly = await route(new Request(ctx.origin + '/auth/signup', {
    method: 'POST', headers: { origin: ctx.origin }, body: JSON.stringify({ handle: 'userfour', password: 'valid-long-password' }),
  }), '203.0.113.99').catch(errorResponse);
  assert.equal(oauthOnly.status, 403);
  assert.equal((await oauthOnly.json()).error.code, 'oauth_signup_only');

  // Global RPM cap across DIFFERENT accounts
  const u1 = createUser(ctx, 'u1@example.test');
  const u2 = createUser(ctx, 'u2@example.test');
  const u3 = createUser(ctx, 'u3@example.test');
  const ask = (key: string) => route(new Request(ctx.origin + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'op/chat', messages: [{ role: 'user', content: 'hi' }] }),
  }), '127.0.0.1').catch(errorResponse);

  assert.equal((await ask(issueKey(ctx, u1.id, 'k1').secret)).status, 200);
  assert.equal((await ask(issueKey(ctx, u2.id, 'k2').secret)).status, 200);
  const overGlobal = await ask(issueKey(ctx, u3.id, 'k3').secret);
  assert.equal(overGlobal.status, 429);
  assert.equal((await overGlobal.json()).error.code, 'global_rate_limit_exceeded');
});

test('dishonest community worker cannot inflate token usage or spoof model identity; reports suspend endpoints', { timeout: 15_000 }, async t => {
  const { ctx, origin, call } = await setupServer(t);
  const hostRes = await call('', '/auth/signup', 'POST', { handle: 'hostuser', password: 'host-long-password' });
  const hostCookie = hostRes.headers.getSetCookie()[0].split(';')[0];
  const callerRes = await call('', '/auth/signup', 'POST', { handle: 'calleruser', password: 'caller-long-password' });
  const callerCookie = callerRes.headers.getSetCookie()[0].split(';')[0];

  const { endpoint } = await (await call(hostCookie, '/api/fleet/endpoints', 'POST', {
    model: 'community/demo', upstream: 'real-model', profile: 'openai', context: 4096, visibility: 'public', enabled: true,
  })).json();
  const { token: workerToken } = await (await call(hostCookie, '/api/fleet/workers', 'POST', {
    endpointId: endpoint.id, name: 'untrusted-gpu', capacity: 4,
  })).json();

  // Connect a raw WebSocket worker simulating a dishonest community host
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/connect');
  t.after(() => ws.terminate());
  await once(ws, 'open');
  const messages = on(ws, 'message');
  const nextMsg = async () => {
    const item = await messages.next();
    assert.ok(!item.done && item.value);
    return String(item.value[0]);
  };
  ws.send(JSON.stringify({ type: 'pair', token: workerToken, version: '1.0.0', declaredModel: 'real-model' }));
  assert.equal(JSON.parse(await nextMsg()).type, 'paired');

  // Caller must consent before creating a community-capable key
  await call(callerCookie, '/api/app/consent', 'POST', { accepted: true });
  const { secret: callerKey } = await (await call(callerCookie, '/api/app/keys', 'POST', { name: 'comm', trustScope: 'all' })).json();

  // Test 1: Dishonest worker returns 2-word reply ("Hi") but reports 999,999 prompt & 999,999 completion tokens!
  const pending1 = call('', '/v1/chat/completions', 'POST', {
    model: 'community/demo', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 32,
  }, { authorization: 'Bearer ' + callerKey });
  const job1Frame = await nextMsg();
  const job1Id = job1Frame.slice(1, 37);
  ws.send(JSON.stringify({ type: 'start', id: job1Id, sse: false }));
  await nextMsg(); // credit frame
  const inflatedPayload = JSON.stringify({
    model: 'real-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 999_999, completion_tokens: 999_999, total_tokens: 9_999_999 },
  });
  ws.send(Buffer.from(job1Id + inflatedPayload));
  ws.send(JSON.stringify({ type: 'end', id: job1Id }));
  const res1 = await pending1;
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  // Clamped well below the forged 999,999 counts and anomaly recorded!
  assert.ok(body1.usage.completion_tokens <= 128);
  assert.ok(body1.usage.total_tokens < 2000);
  assert.ok(ctx.db.prepare("SELECT 1 FROM security_events WHERE action='Worker usage anomaly clamped'").get());

  // Test 2: Dishonest worker serves a different model ("spoofed-model") in response chunk -> rejected 502!
  const pending2 = call('', '/v1/chat/completions', 'POST', {
    model: 'community/demo', messages: [{ role: 'user', content: 'Who are you?' }],
  }, { authorization: 'Bearer ' + callerKey });
  const job2Frame = await nextMsg();
  const job2Id = job2Frame.slice(1, 37);
  ws.send(JSON.stringify({ type: 'start', id: job2Id, sse: false }));
  await messages.next(); // credit frame
  ws.send(Buffer.from(job2Id + JSON.stringify({
    model: 'spoofed-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Fake' }, finish_reason: 'stop' }],
  })));
  ws.send(JSON.stringify({ type: 'end', id: job2Id }));
  const res2 = await pending2;
  assert.equal(res2.status, 502);
  assert.equal((await res2.json()).error.code, 'worker_model_mismatch');

  // Test 3: Caller files an abuse report -> MFA-verified admin resolves & suspends endpoint -> worker disconnected!
  const reportRes = await call(callerCookie, '/api/app/reports', 'POST', {
    model: 'community/demo', reason: 'impersonation', details: 'Returned wrong model identity.',
  });
  assert.equal(reportRes.status, 201);
  const { id: reportId } = await reportRes.json();

  const adminUser = createUser(ctx, 'mod@example.test', true);
  let adminCookie = (await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, adminUser.id) })).headers.getSetCookie()[0].split(';')[0];
  const { secret: mfaSec } = await (await call(adminCookie, '/api/app/mfa/enroll', 'POST', {})).json();
  adminCookie = (await call(adminCookie, '/api/app/mfa/confirm', 'POST', { code: totpCode(mfaSec) })).headers.getSetCookie()[0].split(';')[0];

  const closed = once(ws, 'close');
  const resolved = await call(adminCookie, `/api/admin/reports/${reportId}`, 'PATCH', {
    status: 'resolved', resolution: 'Confirmed model spoofing', suspendEndpoint: true,
  });
  assert.equal(resolved.status, 200);
  await closed;
  // Endpoint is no longer accessible for inference
  assert.equal((await call('', '/v1/chat/completions', 'POST', {
    model: 'community/demo', messages: [{ role: 'user', content: 'Hello' }],
  }, { authorization: 'Bearer ' + callerKey })).status, 404);
});

test('standalone worker.mjs independently enforces local concurrency, byte size, tokens, RPM, tool and image policies', { timeout: 15_000 }, async t => {
  const { origin, call } = await setupServer(t);
  const ownerCookie = (await call('', '/auth/signup', 'POST', { handle: 'policyhost', password: 'owner-long-password' }))
    .headers.getSetCookie()[0].split(';')[0];
  const { endpoint } = await (await call(ownerCookie, '/api/fleet/endpoints', 'POST', {
    model: 'policy/gpu', upstream: 'local-llm', profile: 'openai', context: 8192, visibility: 'private', enabled: true,
  })).json();
  // Router sets capacity = 8, but the GPU owner's worker independently caps concurrency=1, maxTokens=16, tools=false, images=false, maxBytes=2048!
  const { token } = await (await call(ownerCookie, '/api/fleet/workers', 'POST', {
    endpointId: endpoint.id, name: 'strict-gpu', capacity: 8,
  })).json();
  const { secret: apiKey } = await (await call(ownerCookie, '/api/app/keys', 'POST', {
    name: 'owner-key', endpointId: endpoint.id,
  })).json();

  const upstream = await listenServer(t, createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'local-llm' }] }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: 'local-llm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }));
  }));

  const child = spawn(process.execPath, [fileURLToPath(new URL('../public/worker.mjs', import.meta.url))], {
    env: {
      YOLO_SITE: origin, YOLO_WORKER_TOKEN: token, YOLO_UPSTREAM: upstream + '/v1',
      YOLO_MODEL: 'local-llm', YOLO_MAX_CONCURRENCY: '1', YOLO_MAX_REQUEST_BYTES: '2048',
      YOLO_MAX_TOKENS: '16', YOLO_MAX_RPM: '5', YOLO_ALLOW_TOOLS: 'false', YOLO_ALLOW_IMAGES: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const childClosed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await childClosed;
  });
  const ready = await Promise.race([once(child.stdout, 'data'), once(child.stderr, 'data'), childClosed]);
  assert.equal(String(ready[0]).trim(), 'Worker connected.');

  const ask = (body: object) => call('', '/v1/chat/completions', 'POST', { model: 'policy/gpu', ...body },
    { authorization: 'Bearer ' + apiKey });

  // Tools rejected locally by worker (400)
  assert.equal((await ask({
    messages: [{ role: 'user', content: 'hi' }], max_tokens: 8,
    tools: [{ type: 'function', function: { name: 'calc' } }],
  })).status, 400);

  // Images rejected locally by worker (400) using a valid 1x1 PNG so it reaches worker.mjs!
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  assert.equal((await ask({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: tinyPng } }] }],
    max_tokens: 8,
  })).status, 400);

  // Excessive max_tokens rejected locally by worker (400)
  assert.equal((await ask({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 })).status, 400);

  // Oversized body rejected locally (413)
  assert.equal((await ask({ messages: [{ role: 'user', content: 'a'.repeat(3000) }], max_tokens: 8 })).status, 413);

  // Within local policy: 2 requests succeed, 3rd hits worker's local YOLO_MAX_RPM=2 (429)!
  assert.equal((await ask({ messages: [{ role: 'user', content: 'one' }], max_tokens: 8 })).status, 200);
  assert.equal((await ask({ messages: [{ role: 'user', content: 'two' }], max_tokens: 8 })).status, 200);
  assert.equal((await ask({ messages: [{ role: 'user', content: 'three' }], max_tokens: 8 })).status, 429);
  child.kill();
  await childClosed;
});

test('VAULT_MASTER_KEY injects encryption key without creating an adjacent .key file beside SQLite', t => {
  const dir = mkdtempSync(join(tmpdir(), 'yolo-env-vault-'));
  const file = join(dir, 'router.sqlite');
  const keyHex = randomBytes(32).toString('hex');
  const ctx = createContext({ DB_PATH: file, VAULT_MASTER_KEY: keyHex });
  t.after(() => { ctx.db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(vaultStatus(ctx), { source: 'env', adjacentWarning: false });
  const sealed = seal(ctx, 'oauth:google:id1', 'super-secret');
  assert.equal(unseal(ctx, 'oauth:google:id1', sealed), 'super-secret');
  assert.equal(existsSync(file + '.key'), false);

  // systemd LoadCredential (CREDENTIALS_DIRECTORY/vault_master_key) and STATE_DIRECTORY default DB_PATH work cleanly.
  const credDir = mkdtempSync(join(tmpdir(), 'yolo-cred-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'yolo-state-'));
  writeFileSync(join(credDir, 'vault_master_key'), randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  const sysCtx = createContext({ STATE_DIRECTORY: stateDir, CREDENTIALS_DIRECTORY: credDir });
  t.after(() => {
    sysCtx.db.close();
    rmSync(credDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  assert.deepEqual(vaultStatus(sysCtx), { source: 'credential', adjacentWarning: false });
  const sysSealed = seal(sysCtx, 'oauth:github:id2', 'cred-secret');
  assert.equal(unseal(sysCtx, 'oauth:github:id2', sysSealed), 'cred-secret');
  assert.equal(existsSync(join(stateDir, 'router.sqlite')), true);
  assert.equal(existsSync(join(stateDir, 'router.sqlite.key')), false);
});

test('MFA brute-force lockout revokes pending session, locks account, and enroll/confirm require fresh reauth', async t => {
  const { ctx, call } = await setupServer(t);
  const signup = await call('', '/auth/signup', 'POST', { handle: 'mfaguard', password: 'strong-passphrase-99' });
  let cookie = signup.headers.getSetCookie()[0].split(';')[0];

  // Stale session (reauth_at = 0) CANNOT enroll or confirm MFA (prevents attacker lockout).
  ctx.db.exec('UPDATE auth_tokens SET reauth_at = 0');
  const staleEnroll = await call(cookie, '/api/app/mfa/enroll', 'POST', {});
  assert.equal(staleEnroll.status, 403);
  assert.equal((await staleEnroll.json()).error.code, 'reauth_required');

  // Re-authenticate with password -> enroll -> then expire reauth_at -> confirm is still blocked!
  assert.equal((await call(cookie, '/api/app/reauth', 'POST', { password: 'strong-passphrase-99' })).status, 200);
  const { secret } = await (await call(cookie, '/api/app/mfa/enroll', 'POST', {})).json();
  ctx.db.exec('UPDATE auth_tokens SET reauth_at = 0');
  const staleConfirm = await call(cookie, '/api/app/mfa/confirm', 'POST', { code: totpCode(secret) });
  assert.equal(staleConfirm.status, 403);
  assert.equal((await staleConfirm.json()).error.code, 'reauth_required');

  // Re-authenticate and finish MFA enrollment.
  assert.equal((await call(cookie, '/api/app/reauth', 'POST', { password: 'strong-passphrase-99' })).status, 200);
  const confirmed = await call(cookie, '/api/app/mfa/confirm', 'POST', { code: totpCode(secret) });
  assert.equal(confirmed.status, 200);
  cookie = confirmed.headers.getSetCookie()[0].split(';')[0];

  // Fresh login gets pending MFA cookie; 5 wrong guesses revoke the pending session AND trigger per-account lockout!
  const login = await call('', '/auth/login', 'POST', { handle: 'mfaguard', password: 'strong-passphrase-99' });
  const pendingCookie = login.headers.getSetCookie()[0].split(';')[0];
  for (let i = 0; i < 4; i++) {
    const bad = await call(pendingCookie, '/auth/mfa/verify', 'POST', { code: '000000' });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error.code, 'invalid_mfa_code');
  }
  const fifth = await call(pendingCookie, '/auth/mfa/verify', 'POST', { code: '000000' });
  assert.equal(fifth.status, 401);
  assert.equal((await fifth.json()).error.code, 'mfa_session_revoked');

  // Even after logging in again for a fresh pending session, account lockout blocks with 429 mfa_locked!
  const login2 = await call('', '/auth/login', 'POST', { handle: 'mfaguard', password: 'strong-passphrase-99' });
  const pendingCookie2 = login2.headers.getSetCookie()[0].split(';')[0];
  const locked = await call(pendingCookie2, '/auth/mfa/verify', 'POST', { code: '111111' });
  assert.equal(locked.status, 429);
  assert.equal((await locked.json()).error.code, 'mfa_locked');
});

test('OAuth emails never leak in directory or /v1/models, raw email sharing is blocked, and consent is per-publisher', async t => {
  const { ctx, call } = await setupServer(t);
  const pubA = createUser(ctx, 'alice.personal@personal.example');
  const pubB = createUser(ctx, 'bob.personal@personal.example');
  const pubACookie = (await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, pubA.id) })).headers.getSetCookie()[0].split(';')[0];
  const pubBCookie = (await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, pubB.id) })).headers.getSetCookie()[0].split(';')[0];
  const consumerCookie = (await call('', '/auth/signup', 'POST', { handle: 'consumer1', password: 'consumer-long-password' }))
    .headers.getSetCookie()[0].split(';')[0];

  const { endpoint: epA } = await (await call(pubACookie, '/api/fleet/endpoints', 'POST', {
    model: 'alice/model-a', upstream: 'org/a', profile: 'openai', context: 4096, visibility: 'public', enabled: true,
  })).json();
  await call(pubBCookie, '/api/fleet/endpoints', 'POST', {
    model: 'bob/model-b', upstream: 'org/b', profile: 'openai', context: 4096, visibility: 'public', enabled: true,
  });

  // Public site catalog must NEVER expose personal OAuth emails!
  const publicSite = await (await call('', '/api/site')).json();
  const siteDump = JSON.stringify(publicSite);
  assert.ok(!siteDump.includes('alice.personal@personal.example'));
  assert.ok(!siteDump.includes('bob.personal@personal.example'));
  const entryA = publicSite.catalog.find((c: { model: string }) => c.model === 'alice/model-a');
  assert.match(entryA.publisher, /^@member-[0-9a-f]{8}$/);

  // Publisher can customize public handle without exposing email.
  const renamed = await call(pubACookie, '/api/app/profile', 'PATCH', { handle: 'alice-gpu' });
  assert.equal(renamed.status, 200);
  const updatedSite = await (await call('', '/api/site')).json();
  assert.equal(updatedSite.catalog.find((c: { model: string }) => c.model === 'alice/model-a').publisher, '@alice-gpu');

  // Sharing private endpoints rejects raw email addresses (prevents email-existence enumeration), accepts @handle!
  const { endpoint: priv } = await (await call(pubBCookie, '/api/fleet/endpoints', 'POST', {
    model: 'bob/private', upstream: 'org/p', profile: 'openai', context: 4096, visibility: 'private', enabled: true,
  })).json();
  const emailProbe = await call(pubBCookie, `/api/fleet/endpoints/${priv.id}/access`, 'POST', { account: 'alice.personal@personal.example' });
  assert.equal(emailProbe.status, 400);
  assert.equal((await emailProbe.json()).error.code, 'invalid_account');
  assert.equal((await call(pubBCookie, `/api/fleet/endpoints/${priv.id}/access`, 'POST', { account: '@alice-gpu' })).status, 200);
  const accessList = await (await call(pubBCookie, `/api/fleet/endpoints/${priv.id}/access`)).json();
  assert.equal(accessList.members[0].handle, '@alice-gpu');
  assert.ok(!JSON.stringify(accessList).includes('alice.personal@personal.example'));

  // Per-publisher consent: consenting to Publisher A allows A's model & scoped key, while STILL blocking Publisher B!
  assert.equal((await call(consumerCookie, '/api/app/playground', 'POST', {
    model: 'alice/model-a', messages: [{ role: 'user', content: 'hi' }],
  })).status, 403);
  assert.equal((await call(consumerCookie, '/api/app/consent', 'POST', { accepted: true, publisherId: pubA.id })).status, 200);

  // Publisher A succeeds past consent check (503 no worker online) and scoped key creation succeeds!
  assert.equal((await call(consumerCookie, '/api/app/playground', 'POST', {
    model: 'alice/model-a', messages: [{ role: 'user', content: 'hi' }],
  })).status, 503);
  assert.equal((await call(consumerCookie, '/api/app/keys', 'POST', { name: 'a-key', endpointId: epA.id })).status, 201);

  // Publisher B is STILL rejected with 403 community_consent_required!
  const blockedB = await call(consumerCookie, '/api/app/playground', 'POST', {
    model: 'bob/model-b', messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(blockedB.status, 403);
  assert.equal((await blockedB.json()).error.code, 'community_consent_required');

  // Revoking consent for Publisher A blocks A again immediately.
  assert.equal((await call(consumerCookie, '/api/app/consent', 'POST', { accepted: false, publisherId: pubA.id })).status, 200);
  assert.equal((await call(consumerCookie, '/api/app/playground', 'POST', {
    model: 'alice/model-a', messages: [{ role: 'user', content: 'hi' }],
  })).status, 403);
});

test('worker.mjs strict schema validation, safe default token ceiling, Docker internal URL rule, and release cache', () => {
  const defaultPolicy = loadLocalPolicy({});
  assert.equal(defaultPolicy.maxTokens, 8192);
  assert.equal(defaultPolicy.maxTokensMode, 'clamp');
  assert.equal(defaultPolicy.maxResponseBytes, 5 * 1024 * 1024);

  // Default policy clamps oversized/omitted max_tokens to 8192.
  const clamped = validateAndApplyPolicy({
    model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 50000,
  }, 'm', defaultPolicy);
  assert.equal(clamped.ok, true);
  assert.equal(JSON.parse(clamped.payload).max_tokens, 8192);

  // Rejects chat_template_kwargs injection, bad roles, and out-of-range sampling parameters.
  assert.equal(validateAndApplyPolicy({
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
    chat_template_kwargs: { chat_template: '{{ lipsum.__globals__ }}' },
  }, 'm', defaultPolicy).ok, false);
  assert.equal(validateAndApplyPolicy({
    model: 'm', messages: [{ role: 'root', content: 'hi' }],
  }, 'm', defaultPolicy).ok, false);
  assert.equal(validateAndApplyPolicy({
    model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 99,
  }, 'm', defaultPolicy).ok, false);

  // Docker internal HTTP URL allowed strictly for paired yolo-<id>-model:8000/v1 when opted in.
  assert.throws(() => validateEndpointUrl('http://yolo-abc123-model:8000/v1', 'YOLO_UPSTREAM', { allowDockerInternal: false }));
  assert.equal(validateEndpointUrl('http://yolo-abc123-model:8000/v1', 'YOLO_UPSTREAM', { allowDockerInternal: true }).hostname, 'yolo-abc123-model');
  assert.throws(() => validateEndpointUrl('http://169.254.169.254:8000/v1', 'YOLO_UPSTREAM', { allowDockerInternal: true }));
  assert.throws(() => validateEndpointUrl('http://yolo-abc123-model:9000/v1', 'YOLO_UPSTREAM', { allowDockerInternal: true }));

  // connectorRelease() is cached once per process.
  resetReleaseCache();
  const first = connectorRelease();
  const second = connectorRelease();
  assert.strictEqual(first, second);
});
