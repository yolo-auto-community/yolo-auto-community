import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createContext } from '../src/context.ts';
import { HttpError } from '../src/http.ts';
import { infer } from '../src/inference.ts';
import type { Model, Usage } from '../src/types.ts';

const model: Model = { id: 'public', provider: 'local', upstream: 'private-route', profile: 'qwen', context: 4096, plans: ['free'], enabled: true };
const prompt = { model: model.id, messages: [{ role: 'user', content: 'Hello' }] };
const usage = { prompt_tokens: 22, prompt_tokens_details: { cached_tokens: 13 }, completion_tokens: 7, total_tokens: 29 };
const actual = { inputTokens: 9, cacheHitTokens: 13, outputTokens: 7, totalTokens: 29 };
const reply = { choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] };
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
const text = new TextEncoder();

function scenario(t: TestContext, fetcher: typeof fetch, env: NodeJS.ProcessEnv = {}) {
  const ctx = createContext({ DB_PATH: ':memory:', UPSTREAM_LOCAL_KEY: 'server-key', UPSTREAM_LOCAL_URL: 'https://provider.invalid/v1/', ...env }, fetcher);
  t.after(() => ctx.db.close());
  const controller = new AbortController();
  const req = new Request('https://client.invalid/v1/chat/completions', {
    method: 'POST', signal: controller.signal,
    headers: { authorization: 'Bearer client-key', cookie: 'client-session', 'x-request-id': 'client-id', 'x-forwarded-for': 'client-ip' },
  });
  const finished: [Usage | null, number][] = [];
  const run = (options: Record<string, unknown> = {}, profile = model.profile, limit = 2048) =>
    infer(ctx, req, { ...prompt, ...options }, { ...model, profile }, limit, (u, status) => finished.push([u, status]));
  return { run, finished, controller };
}

test('only the selected route and server credentials reach the provider; output metadata is private', async t => {
  let outbound!: Request;
  const { run, finished } = scenario(t, async (url, options) => {
    outbound = new Request(url, options);
    return Response.json({ ...reply, model: 'private-route', id: 'private-id', system_fingerprint: 'private-host',
      usage: { ...usage, internal: 'private-account' } }, { headers: { 'set-cookie': 'private-session' } });
  });
  const response = await run({ user: 'client-user', metadata: { uid: 'client-id' }, prompt_cache_key: 'client-cache',
    max_tokens: 8192, effort: 'high', verbosity: 'low' });
  assert.equal(outbound.url, 'https://provider.invalid/v1/chat/completions');
  assert.equal(outbound.redirect, 'error');
  assert.equal(outbound.headers.get('authorization'), 'Bearer server-key');
  assert.doesNotMatch(JSON.stringify([...outbound.headers]), /client-/);
  const payload = JSON.parse(await outbound.text());
  assert.doesNotMatch(JSON.stringify(payload), /client-|priority|verbosity/);
  assert.equal(payload.model, 'private-route');
  assert.equal(payload.reasoning_effort, 'xhigh');
  assert.equal(payload.stream_options.include_usage, true);
  assert.ok(payload.max_tokens > 0 && payload.max_tokens < 2048);
  assert.equal(response.headers.has('set-cookie'), false);
  const json = JSON.parse(await response.text());
  assert.doesNotMatch(JSON.stringify(json), /private-/);
  assert.equal(json.model, 'public');
  assert.equal(json.choices[0].message.content, 'Hello');
  assert.deepEqual(json.usage, usage);
  assert.deepEqual(finished, [[actual, 200]]);
});

test('reasoning aliases and disabled thinking map to provider options without inventing usage', async t => {
  const sent: Record<string, unknown>[] = [];
  const { run, finished } = scenario(t, async (_, options) => {
    sent.push(JSON.parse(String(options?.body)));
    return Response.json(reply);
  });
  await run({ reasoning_level: 'xhigh', max_completion_tokens: 12 }, 'deepseek');
  await run({ thinking: { type: 'disabled' }, reasoning_effort: 'high' }, 'deepseek');
  await run({ chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'max' } });
  assert.deepEqual(sent[0].chat_template_kwargs, { thinking: true, reasoning_effort: 'max' });
  assert.equal(sent[0].max_completion_tokens, 12);
  assert.deepEqual(sent[1].chat_template_kwargs, { thinking: false, enable_thinking: false });
  assert.deepEqual(sent[2].chat_template_kwargs, { preserve_thinking: true, enable_thinking: false });
  assert.equal(sent[2].reasoning_effort, undefined);
  assert.deepEqual(finished, [[null, 200], [null, 200], [null, 200]]);
});

test('rejects conflicting limits, scheduling and alternate routes before dispatch, including nested controls', async t => {
  let dispatched = 0;
  const { run } = scenario(t, async () => { dispatched++; return Response.json(reply); });
  for (const options of [
    { messages: [] }, { messages: [{ role: 'tool', content: 'unlinked' }] }, { n: 3 }, { max_tokens: 1.5 },
    { max_completion_tokens: 1, max_tokens: 9999 }, { priority: 10 }, { service_tier: 'priority' }, { best_of: 10 },
    { extra_body: { model: 'other' } }, { chat_template_kwargs: { priority: 1 } }, { max_new_tokens: 99999 },
    { top_logprobs: 1000 }, { stop: { priority: 1 } }, { temperature: '1' },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://internal.invalid' } }] }] },
  ]) await assert.rejects(run(options), { status: 400 });
  await assert.rejects(run({ tools: [{ type: 'function', function: { name: 'big', description: 'x'.repeat(10_000) } }] }), { status: 413 });
  assert.equal(dispatched, 0);
});

test('assembles SSE across UTF-8 and CRLF boundaries, preserving reasoning, logprobs, and interleaved tool calls', async t => {
  const chunks = [
    { delta: { role: 'assistant', reasoning_content: 'plan', provider_specific_fields: { reasoning: 'duplicate' } } },
    { delta: { content: 'caf\u00e9' }, logprobs: { content: [{ token: 'caf', logprob: -1 }] } },
    { delta: { tool_calls: [{ index: 1, id: 'b', function: { name: 'second', arguments: '{' } },
      { index: 0, id: 'a', function: { name: 'first', arguments: '{"k":' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }, { index: 1, function: { arguments: '}' } }] }, finish_reason: 'tool_calls' },
  ];
  const bytes = text.encode(chunks.map(choice => `data: {"choices":\r\ndata: [${JSON.stringify(choice)}]}\r\n\r\n`).join('')
    + `data: ${JSON.stringify({ choices: [], usage })}\r\n\r\ndata: [DONE]`);
  let i = 0;
  const { run, finished } = scenario(t, async () => new Response(new ReadableStream({
    pull(controller) {
      if (i === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(i, ++i));
    },
  }), { headers }));
  const json = JSON.parse(await (await run()).text());
  assert.equal(json.object, 'chat.completion');
  assert.deepEqual(json.choices[0].message, { role: 'assistant', content: 'caf\u00e9', reasoning_content: 'plan', tool_calls: [
    { id: 'a', type: 'function', function: { name: 'first', arguments: '{"k":1}' } },
    { id: 'b', type: 'function', function: { name: 'second', arguments: '{}' } },
  ] });
  assert.equal(json.choices[0].logprobs.content[0].token, 'caf');
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(finished, [[actual, 200]]);
});

test('settles actual stream counts before DONE and cancels a provider that leaves the connection open', async t => {
  let cancelled = false;
  const { run, finished } = scenario(t, async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(text.encode(': private-comment\n\nid: private-id\ndata: {"model":"private-route","choices":[{"delta":{"content":"ok"}}]}\n\n'
        + 'data: {"choices":[],"usage":{"input_tokens":6,"cache_creation_input_tokens":3,"cache_read_input_tokens":13,"output_tokens":7}}\n\n'
        + 'data: [DONE]\n\ndata: {"error":"private-trailer"}\n\n'));
    },
    cancel() { cancelled = true; },
  }), { headers }));
  const response = await run({ stream: true, stream_options: { include_usage: false } });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = decoder.decode((await reader.read()).value);
  assert.doesNotMatch(first, /private-/);
  assert.match(first, /"model":"public"/);
  assert.deepEqual(JSON.parse(decoder.decode((await reader.read()).value).slice(6)).usage, usage);
  assert.equal(decoder.decode((await reader.read()).value), 'data: [DONE]\n\n');
  assert.deepEqual(finished, [[actual, 200]]);
  assert.equal(cancelled, true);
  assert.equal((await reader.read()).done, true);
});

test('honors backpressure and aborts network exactly once on body cancellation or client disconnect', async t => {
  for (const abort of [false, true]) {
    let pulls = 0;
    let cancelled = 0;
    let signal!: AbortSignal;
    const { run, finished, controller } = scenario(t, async (_, options) => {
      signal = options!.signal!;
      return new Response(new ReadableStream({
        pull(stream) {
          pulls++;
          stream.enqueue(text.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'));
        },
        cancel() { cancelled++; },
      }, { highWaterMark: 0 }), { headers });
    });
    const reader = (await run({ stream: true })).body!.getReader();
    await reader.read();
    await setImmediate();
    assert.ok(pulls <= 2);
    if (abort) {
      controller.abort('private-client-reason');
      await assert.rejects(reader.read(), { status: 499 });
    } else {
      await reader.cancel();
      controller.abort();
    }
    assert.equal(cancelled, 1);
    assert.equal(signal.aborted, true);
    assert.deepEqual(finished, [[null, 499]]);
  }
});

test('untrusted status bodies, malformed events and oversized JSON never disclose provider details', async t => {
  for (const source of [
    () => new Response('private-key', { status: 401 }),
    () => new Response('private-host', { status: 302, headers: { location: 'https://private.invalid' } }),
    () => new Response('private-broken-json'),
    () => new Response('data: {"error":{"message":"private-key"}}\n\n', { headers }),
    () => new Response('data: {"choices":[{"delta":{"content":"private-partial"}}]}\n\n', { headers }),
    () => new Response('x'.repeat(5_000_001)),
    () => { throw new Error('private-host'); },
  ]) {
    const { run } = scenario(t, async () => source());
    await assert.rejects(run(), error => error instanceof HttpError && error.status === 502 && !error.message.includes('private'));
  }
});

test('a header timeout or caller abort stops a pending fetch before any response is returned', async t => {
  for (const cancelled of [true, false]) {
    const pending = Promise.withResolvers<Response>();
    let signal!: AbortSignal;
    const { run, controller } = scenario(t, (_, options) => {
      signal = options!.signal!;
      signal.addEventListener('abort', () => pending.reject(new Error('private-reason')), { once: true });
      return pending.promise;
    }, { UPSTREAM_TIMEOUT_MS: '10' });
    const result = run();
    if (cancelled) controller.abort();
    await assert.rejects(result, { status: cancelled ? 499 : 504 });
    assert.equal(signal.aborted, true);
  }
});
test('mid-stream errors and idle timeouts produce a sanitized terminal event and release admission', async t => {
  for (const status of [502, 504]) {
    const { run, finished } = scenario(t, async () => new Response(new ReadableStream({
      start(controller) {
        if (status === 502) controller.enqueue(text.encode('data: private-broken-event\n\n'));
      },
    }), { headers }), { UPSTREAM_IDLE_TIMEOUT_MS: '10' });
    const result = await (await run({ stream: true })).text();
    assert.doesNotMatch(result, /private/);
    assert.match(result, /"error":/);
    assert.ok(result.endsWith('data: [DONE]\n\n'));
    assert.deepEqual(finished, [[null, status]]);
  }
});
