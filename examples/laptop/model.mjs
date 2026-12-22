import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const model = 'laptop-random';
const pick = words => words[Math.floor(Math.random() * words.length)];

function sentence() {
  const subject = pick(['A pocket radio', 'A tiny laptop', 'The night train', 'A paper plane', 'The lighthouse', 'A weather balloon']);
  const action = pick(['discovered', 'delivered', 'sketched', 'invented', 'collected', 'decoded']);
  const object = pick(['a secret melody', 'a map of the stars', 'a perfect circle', 'a message from tomorrow', 'a new shade of blue']);
  const when = pick(['just before sunrise', 'in the rain', 'on a quiet afternoon', 'at midnight', 'during a power cut']);
  return `${subject} ${action} ${object} ${when}.`;
}

function error(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message, type: 'invalid_request_error' } }));
}

async function serve(req, res) {
  const { method, url } = req;
  res.setHeader('cache-control', 'no-store');
  if (method === 'GET' && url === '/') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(`Laptop Random | Local text generator\n\n${sentence()}\n\nRefresh for another sentence.\n`);
  }
  if (method === 'GET' && url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model', created: 0, owned_by: 'local' }] }));
  }
  if (method !== 'POST' || url !== '/v1/chat/completions') return error(res, 404, 'Unknown route.');

  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 65536) {
      res.setHeader('connection', 'close');
      return error(res, 413, 'This example accepts up to 64 KiB of text.');
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks, bytes).toString());
  } catch {
    return error(res, 400, 'Expected JSON.');
  }
  if (body?.model !== model) return error(res, 404, 'Unknown model.');
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.some(m => typeof m?.content !== 'string')) {
    return error(res, 400, 'Expected text messages.');
  }
  const words = sentence().split(' ');
  const limit = body.max_completion_tokens ?? body.max_tokens ?? words.length;
  if (!Number.isSafeInteger(limit) || limit < 1) return error(res, 400, 'Expected a positive token limit.');
  const reason = limit < words.length ? 'length' : 'stop';
  words.length = Math.min(limit, words.length);
  // This generator's tokenizer is exactly one token per whitespace-separated word.
  let prompt = 0;
  for (const message of body.messages) prompt += message.content.match(/\S+/g)?.length ?? 0;
  const usage = { prompt_tokens: prompt, completion_tokens: words.length, total_tokens: prompt + words.length };
  const meta = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model };
  if (body.stream !== true) {
    const message = { role: 'assistant', content: words.join(' ') };
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...meta, object: 'chat.completion', usage,
      choices: [{ index: 0, message, finish_reason: reason }] }));
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform' });
  function emit(delta, finish = null) {
    const choices = [{ index: 0, delta, finish_reason: finish }];
    res.write('data: ' + JSON.stringify({ ...meta, object: 'chat.completion.chunk', choices }) + '\n\n');
  }
  emit({ role: 'assistant' });
  for (const [i, word] of words.entries()) emit({ content: (i ? ' ' : '') + word });
  emit({}, reason);
  if (body.stream_options?.include_usage) {
    res.write('data: ' + JSON.stringify({ ...meta, object: 'chat.completion.chunk', choices: [], usage }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}

export async function startModel(port = Number(process.env.MODEL_PORT ?? 8000)) {
  const server = createServer({ requestTimeout: 15000 }, (req, res) => {
    serve(req, res).catch(() => res.destroy());
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  console.log('Laptop Random: ' + origin);
  return { server, origin };
}

if (import.meta.main) await startModel();
