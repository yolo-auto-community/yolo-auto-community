import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Exercise the same standalone entrypoint that ships in the ZIP, with no server packages.
test('laptop model reports word usage, honors output limits and streams a complete sentence', { timeout: 10000 }, async t => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../examples/laptop/model.mjs', import.meta.url))], {
    env: { MODEL_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout });
  const [ready] = await Promise.race([once(lines, 'line'), closed]);
  const origin = String(ready).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(origin);
  const { data } = await (await fetch(origin + '/v1/models')).json();
  const request = (options: object) => fetch(origin + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: data[0].id, messages: [{ role: 'user', content: 'two   words' }], ...options }),
  });
  const short = await (await request({ max_tokens: 1 })).json();
  assert.equal(short.choices[0].finish_reason, 'length');
  assert.match(short.choices[0].message.content, /^\S+$/);
  assert.deepEqual(short.usage, { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 });
  const stream = await request({ stream: true, stream_options: { include_usage: true } });
  assert.match(stream.headers.get('content-type')!, /^text\/event-stream/);
  const frames = (await stream.text()).trim().split('\n\n');
  assert.equal(frames.pop(), 'data: [DONE]');
  const chunks = frames.map(line => JSON.parse(line.slice(6)));
  const usage = chunks.pop().usage;
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
  const text = chunks.map(c => c.choices[0].delta.content).join('');
  assert.match(text, /^\S+ .+\.$/);
  assert.equal(usage.completion_tokens, text.split(' ').length);
  assert.equal(usage.total_tokens, 2 + usage.completion_tokens);
  assert.equal((await request({ model: 'unknown' })).status, 404);
  assert.equal((await request({ max_completion_tokens: 0 })).status, 400);
  assert.equal((await request({ messages: [] })).status, 400);
  assert.equal((await request({ messages: [{ content: 'a'.repeat(65536) }] })).status, 413);
});
