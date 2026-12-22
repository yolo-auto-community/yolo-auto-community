import { recordAudit } from './audit.ts';
import { HttpError } from './http.ts';
import { Completion } from './inference/completion.ts';
import { checkSize, readEvents } from './inference/events.ts';
import { upstreamRequestDetails } from './inference/request.ts';
import { boundCommunityUsage, publicUsage } from './inference/usage.ts';
import type { Context, Model, Usage } from './types.ts';

const encoder = new TextEncoder();
const done = 'data: [DONE]\n\n';

function timeout(value: string | undefined, fallback: number) {
  const ms = Number(value);
  return Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : fallback;
}

function failure(status: number) {
  if (status === 499) return new HttpError(499, 'request_cancelled', 'Request cancelled.');
  if (status === 504 || status === 408) return new HttpError(504, 'upstream_timeout', 'Inference timed out.');
  if (status === 429) return new HttpError(429, 'upstream_busy', 'The inference service is busy.');
  if ([400, 413, 422].includes(status)) return new HttpError(status, 'upstream_rejected', 'The inference service rejected the request.');
  return new HttpError(502, 'upstream_error', 'The inference service did not return a valid completion.');
}

export async function infer(ctx: Context, request: Request, body: Record<string, unknown>, model: Model,
  contextLimit: number, finish: (usage: Usage | null, status: number) => void,
  relay?: (init: RequestInit) => Promise<Response>): Promise<Response> {
  if (request.signal.aborted) throw failure(499);
  const { payload, promptEstimate, maxTokens, contextLimit: effectiveContext } = upstreamRequestDetails(body, model, contextLimit);
  const isCommunity = !!relay;
  const expectedUpstream = isCommunity ? model.upstream : undefined;
  const network = new AbortController();
  const completion = new Completion();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let client: ReadableStreamDefaultController<Uint8Array> | undefined;
  let interrupted: HttpError | undefined;
  let settled = false;
  const idleMs = isCommunity
    ? timeout(ctx.env.COMMUNITY_IDLE_TIMEOUT_MS ?? ctx.env.UPSTREAM_IDLE_TIMEOUT_MS, 30_000)
    : timeout(ctx.env.UPSTREAM_IDLE_TIMEOUT_MS, 120_000);
  const totalMs = isCommunity
    ? timeout(ctx.env.COMMUNITY_TIMEOUT_MS ?? ctx.env.UPSTREAM_TIMEOUT_MS, 180_000)
    : timeout(ctx.env.UPSTREAM_TIMEOUT_MS, 900_000);
  const total = setTimeout(expire, totalMs);
  let idle = setTimeout(expire, idleMs);
  request.signal.addEventListener('abort', disconnect, { once: true });

  function verifiedUsage(): Usage | null {
    if (!isCommunity) return completion.usage;
    const result = boundCommunityUsage(completion.usage, promptEstimate, completion.outputBytes, maxTokens, effectiveContext);
    if (result.anomaly && completion.usage) {
      recordAudit(ctx, null, 'Worker usage anomaly clamped', model.id, {
        reportedTotal: completion.usage.totalTokens,
        clampedTotal: result.usage?.totalTokens ?? 0,
        outputBytes: completion.outputBytes,
      });
    }
    return result.usage;
  }

  function dispose() {
    settled = true;
    clearTimeout(total);
    clearTimeout(idle);
    request.signal.removeEventListener('abort', disconnect);
    // [DONE] may arrive long before the provider closes the HTTP connection.
    void reader?.cancel().catch(() => {});
    network.abort();
  }

  function endStream(error?: HttpError) {
    if (settled) return;
    dispose();
    finish(verifiedUsage(), error?.status ?? 200);
    if (error?.status === 499) {
      client!.error(error);
      return;
    }
    const line = error ? `data: ${JSON.stringify({ error: { type: 'server_error', code: error.code, message: error.message } })}\n\n` : '';
    client!.enqueue(encoder.encode(line + done));
    client!.close();
  }

  function interrupt(status: number) {
    if (settled) return;
    interrupted = failure(status);
    if (client) endStream(interrupted);
    else dispose();
  }

  function expire() {
    interrupt(504);
  }

  function disconnect() {
    interrupt(499);
  }

  async function read() {
    if (interrupted) throw interrupted;
    idle = setTimeout(expire, idleMs);
    const part = await reader!.read();
    clearTimeout(idle);
    if (interrupted) throw interrupted;
    return part;
  }

  try {
    const headers = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream, application/json' });
    const init: RequestInit = {
      method: 'POST', headers, body: payload, signal: network.signal, redirect: 'error', credentials: 'omit',
    };
    let response: Response;
    if (relay) {
      response = await relay(init);
    } else {
      const provider = ctx.providers.get(model.provider)!;
      if (provider.key) headers.set('authorization', `Bearer ${provider.key}`);
      response = await ctx.fetch(`${provider.url.replace(/\/+$/, '')}/chat/completions`, init);
    }
    clearTimeout(idle);
    reader = response.body?.getReader();
    if (interrupted) {
      void reader?.cancel().catch(() => {});
      throw interrupted;
    }
    if (!response.ok || !reader) throw failure(response.status);
    const sse = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
    if (!sse) checkSize(Number(response.headers.get('content-length')));
    const events = readEvents(read, sse);
    if (body.stream !== true) {
      for await (const event of events) {
        completion.collect(completion.chunk(event, model.id, expectedUpstream).choices);
      }
      if (interrupted) throw interrupted;
      if (!completion.seenChoice) throw failure(502);
      const settledUsage = verifiedUsage();
      const result = completion.response(model.id, settledUsage);
      dispose();
      finish(settledUsage, 200);
      return result;
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) { client = controller; },
      async pull(controller) {
        try {
          const next = await events.next();
          if (settled) return;
          if (next.done) {
            endStream(completion.seenChoice ? undefined : failure(502));
            return;
          }
          const chunk = completion.chunk(next.value, model.id, expectedUpstream);
          if (isCommunity && chunk.usage && completion.usage) {
            const bounded = boundCommunityUsage(completion.usage, promptEstimate, completion.outputBytes, maxTokens, effectiveContext);
            if (bounded.anomaly && bounded.usage) {
              chunk.usage = publicUsage(bounded.usage, completion.rawUsage);
            }
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        } catch (error) {
          endStream(error instanceof HttpError ? error : failure(502));
        }
      },
      cancel() {
        if (settled) return;
        dispose();
        finish(verifiedUsage(), 499);
      },
    });
    return new Response(stream, { headers: {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no',
    } });
  } catch (error) {
    if (!settled) dispose();
    // The caller releases admission for errors before any response is returned.
    throw interrupted ?? (error instanceof HttpError ? error : failure(502));
  }
}
