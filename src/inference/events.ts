import { HttpError, isObject } from '../http.ts';

export const responseLimit = 5_000_000;
type Read = () => Promise<ReadableStreamReadResult<Uint8Array>>;

export function checkSize(bytes: number) {
  if (bytes > responseLimit) throw new HttpError(502, 'upstream_response_too_large', 'The inference response exceeded the size limit.');
}

function event(data: string) {
  const value: unknown = JSON.parse(data);
  if (!isObject(value) || value.error != null) throw new Error('Invalid inference event');
  return value;
}

// Split on bytes so a partial UTF-8 character, CRLF or large line can span
// reads without repeatedly rescanning the already buffered part of the event.
export async function* readEvents(read: Read, sse: boolean) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  if (!sse) {
    while (true) {
      const { done, value } = await read();
      if (done) break;
      bytes += value.byteLength;
      checkSize(bytes);
      text += decoder.decode(value, { stream: true });
    }
    yield event(text + decoder.decode());
    return;
  }

  let afterCR = false;
  let data = '';
  let hasFinish = false;
  while (true) {
    const { done, value } = await read();
    // A final line or record need not have a trailing newline.
    const chunk = done ? Uint8Array.of(10, 10, 10) : value;
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (afterCR && byte === 10) {
        afterCR = false;
        start = i + 1;
        continue;
      }
      afterCR = byte === 13;
      if (byte !== 10 && !afterCR) continue;
      bytes += i - start + 1;
      checkSize(bytes);
      text += decoder.decode(chunk.subarray(start, i));
      start = i + 1;
      if (text === '') {
        bytes = 0;
        const payload = data.trim();
        data = '';
        if (!payload) continue;
        if (payload === '[DONE]') return;
        const parsed = event(payload);
        if (Array.isArray(parsed.choices) && parsed.choices.some(choice => isObject(choice) && choice.finish_reason != null)) {
          hasFinish = true;
        }
        yield parsed;
      } else if (text.startsWith('data:')) {
        data += text.slice(text[5] === ' ' ? 6 : 5) + '\n';
      } else if (text.startsWith('event:') && text.slice(6).trim() === 'error') {
        throw new Error('Inference stream failed');
      }
      text = '';
    }
    if (done) break;
    if (start < chunk.length) {
      bytes += chunk.length - start;
      checkSize(bytes);
      text += decoder.decode(chunk.subarray(start), { stream: true });
    }
  }
  if (!hasFinish) throw new Error('Truncated inference stream');
}
