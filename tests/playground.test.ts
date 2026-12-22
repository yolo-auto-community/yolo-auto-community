import assert from 'node:assert/strict';
import test from 'node:test';

// Run the same response reader served to browsers against real web streams.
const { readCompletion } = await import(new URL('../public/playground.js', import.meta.url).href);

function sse(text: string) {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (i === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(i, ++i));
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

test('browser receives split UTF-8, CRLF and the last usage report without rendering DONE', async () => {
  const content = 'caf\u00e9';
  const reply = 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\r\n\r\n'
    + 'data: {"choices":[],"usage":{"total_tokens":12}}\n\ndata: [DONE]\n\n';
  let raw = '';
  const events: unknown[] = [];
  await readCompletion(sse(reply), (event: unknown) => events.push(event), (part: string) => raw += part);
  assert.deepEqual(events, [{ choices: [{ delta: { content } }] }, { choices: [], usage: { total_tokens: 12 } }]);
  assert.equal(raw, reply);
});

test('browser does not report success for truncated responses, stream errors or HTTP rate limits', async () => {
  const read = (response: Response) => readCompletion(response, () => {}, () => {});
  await assert.rejects(read(sse('data: {"choices":[]}\n\n')), /closed before/);
  await assert.rejects(read(sse('data: {"error":{"message":"Timeout"}}\n\ndata: [DONE]\n\n')), /Timeout/);
  await assert.rejects(read(Response.json({ error: { message: 'Rate limited.' } }, {
    status: 429, headers: { 'retry-after': '13' },
  })), /429: Rate limited\. Retry in 13s/);
});
