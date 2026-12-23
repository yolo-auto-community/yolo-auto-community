import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { attachAgentRelay, closeAgentRelay } from './agents.ts';
import { enableSetup } from './auth.ts';
import { closeCommunityStreams } from './community.ts';
import { createContext } from './context.ts';
import { recoverDeployments } from './deploy.ts';
import { restoreGateway } from './gateway.ts';
import { HttpError } from './http.ts';
import { attachRelay, closeRelay } from './relay.ts';
import { createRouter, errorResponse } from './router.ts';
import type { Context } from './types.ts';

export function createHttpServer(ctx: Context, preview = false) {
  const route = createRouter(ctx, preview);
  const maxGlobalBodyBytes = Math.max(20_000_000, Number(ctx.env.MAX_GLOBAL_BODY_BYTES) || 128_000_000);
  let bufferedBytes = 0;

  async function readBody(req: IncomingMessage, limit: number) {
    if (limit <= 0 || req.method === 'GET' || req.method === 'HEAD') return { body: undefined, reserved: 0 };
    const tooLarge = () => new HttpError(413, 'body_too_large', 'Request body too large.');
    const busy = () => new HttpError(503, 'server_busy', 'Server memory limit reached. Try again shortly.', 1);
    const timedOut = () => new HttpError(408, 'request_timeout', 'Request body timed out.');
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) throw tooLarge();
    if (Number.isFinite(declared) && declared > 0 && bufferedBytes + declared > maxGlobalBodyBytes) throw busy();
    const bodyTimeoutMs = Math.max(1000, Number(ctx.env.BODY_READ_TIMEOUT_MS) || 30_000);
    const chunks: Buffer[] = [];
    let size = 0;
    const { promise, resolve, reject } = Promise.withResolvers<{ body: Uint8Array<ArrayBuffer>; reserved: number }>();
    let done = false;
    function cleanup() {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAbort);
    }
    function fail(err: Error) {
      if (done) return;
      done = true;
      cleanup();
      req.pause();
      bufferedBytes -= size;
      reject(err);
    }
    function onData(chunk: Buffer) {
      if (done) return;
      if (size + chunk.length > limit) return fail(tooLarge());
      if (bufferedBytes + chunk.length > maxGlobalBodyBytes) return fail(busy());
      size += chunk.length;
      bufferedBytes += chunk.length;
      chunks.push(chunk);
    }
    function onEnd() {
      if (done) return;
      done = true;
      cleanup();
      resolve({ body: Buffer.concat(chunks, size), reserved: size });
    }
    function onError(err: Error) { fail(err); }
    function onAbort() { fail(new HttpError(499, 'request_cancelled', 'Request cancelled.')); }
    const timer = setTimeout(() => fail(timedOut()), bodyTimeoutMs).unref();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAbort);
    return promise;
  }

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 15_000 }, async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    let response: Response;
    let reserved = 0;
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
        throw new HttpError(400, 'bad_url', 'Invalid request path.');
      }
      const url = new URL(ctx.origin + req.url);
      const loopback = req.headers.host === '127.0.0.1:' + req.socket.localPort;
      if (req.headers.host !== url.host && !(loopback && ['/metrics', '/health'].includes(url.pathname))) {
        throw new HttpError(421, 'wrong_host', 'Use the configured site host.');
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const ip = (ctx.env.TRUST_PROXY === 'true' && headers.get('x-real-ip')) || req.socket.remoteAddress || 'local';
      // Authenticate, validate Origin and check IP limits BEFORE reading request body bytes.
      const head = new Request(url, { method: req.method, headers });
      const bodyLimit = route.precheck(head, ip);
      const read = await readBody(req, bodyLimit);
      reserved = read.reserved;
      const request = new Request(url, { method: req.method, body: read.body, headers, signal: controller.signal });
      response = await route(request, ip);
    } catch (error) {
      if (controller.signal.aborted) return;
      response = errorResponse(error);
      if (!req.complete) res.setHeader('Connection', 'close');
    } finally {
      if (reserved) bufferedBytes -= reserved;
    }
    res.statusCode = response.status;
    for (const [key, value] of response.headers) {
      if (key !== 'set-cookie') res.setHeader(key, value);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('Set-Cookie', cookies);
    res.setHeader('X-Request-Id', randomUUID());
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
    if (!response.body) return res.end();
    try {
      await pipeline(response.body, res, { signal: controller.signal });
    } catch {
      // Headers or stream bytes may already be on the wire. Never append an error document to SSE.
      res.destroy();
    }
  });
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/connect' && req.url !== '/connect-agent') socket.destroy();
  });
  attachRelay(ctx, server);
  attachAgentRelay(ctx, server);
  server.once('close', () => closeCommunityStreams(ctx));
  return server;
}

if (import.meta.main) {
  process.umask(0o077);
  const preview = process.argv.includes('--local-admin');
  const port = Number(process.env.PORT || 8080);
  const host = preview ? '127.0.0.1' : (process.env.HOST?.trim() || '127.0.0.1');
  if (preview && (process.env.TRUST_PROXY === 'true' || process.env.NODE_ENV === 'production'
    || (process.env.HOST && process.env.HOST.trim() !== '127.0.0.1')
    || (process.env.PUBLIC_URL && process.env.PUBLIC_URL !== 'http://127.0.0.1:' + port))) {
    throw new Error('Local operator mode requires an unproxied loopback preview.');
  }
  const ctx = createContext(preview ? {
    PUBLIC_URL: 'http://127.0.0.1:' + port, DB_PATH: 'data/local-preview.sqlite',
  } : process.env);
  if (!preview) enableSetup(ctx);
  recoverDeployments(ctx);
  await restoreGateway(ctx);
  const server = createHttpServer(ctx, preview);
  const prune = () => {
    ctx.db.prepare('DELETE FROM requests WHERE created_at < ?').run(Date.now() - 30 * 86_400_000);
    ctx.db.prepare('DELETE FROM security_events WHERE time < ?').run(Date.now() - 90 * 86_400_000);
    ctx.db.prepare('DELETE FROM chat_messages WHERE created_at < ?').run(Date.now() - 90 * 86_400_000);
  };
  prune();
  const timer = setInterval(prune, 86_400_000).unref();
  server.listen(port, host, () => console.log('Listening for ' + ctx.origin + (preview ? '/local' : '') + ' on ' + host + ':' + port));
  function shutdown() {
    clearInterval(timer);
    closeRelay(server);
    closeAgentRelay(server);
    server.close(() => ctx.db.close());
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
