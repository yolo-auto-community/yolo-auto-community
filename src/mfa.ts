import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const stepSeconds = 30;

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 secret.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpUri(secret: string, label: string, issuer = 'Yolo Auto Community'): string {
  const safeIssuer = encodeURIComponent(issuer);
  const safeLabel = encodeURIComponent(`${issuer}:${label}`);
  return `otpauth://totp/${safeLabel}?secret=${secret}&issuer=${safeIssuer}&algorithm=SHA1&digits=6&period=${stepSeconds}`;
}

function hotp(key: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function totpCode(secret: string, timeMs = Date.now()): string {
  const step = Math.floor(timeMs / (stepSeconds * 1000));
  return hotp(base32Decode(secret), step);
}

export function verifyTotp(secret: string, input: unknown, lastUsedStep = 0, timeMs = Date.now()): { valid: boolean; step: number } {
  const normalized = typeof input === 'string' ? input.replace(/[\s-]+/g, '') : '';
  if (!/^\d{6}$/.test(normalized)) return { valid: false, step: 0 };
  const key = base32Decode(secret);
  const current = Math.floor(timeMs / (stepSeconds * 1000));
  const supplied = Buffer.from(normalized, 'ascii');
  for (const offset of [-1, 0, 1]) {
    const step = current + offset;
    if (step <= lastUsedStep || step < 0) continue;
    const expected = Buffer.from(hotp(key, step), 'ascii');
    if (timingSafeEqual(supplied, expected)) return { valid: true, step };
  }
  return { valid: false, step: 0 };
}

export function generateRecoveryCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = base32Encode(randomBytes(10));
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`);
  }
  return codes;
}

export function hashRecoveryCode(input: string): string {
  const normalized = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  return createHash('sha256').update('yolo-recovery:' + normalized).digest('hex');
}
