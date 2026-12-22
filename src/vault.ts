import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Context } from './types.ts';

const keys = new WeakMap<Context, Buffer>();

function parseMasterKey(raw: string): Buffer {
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9_-]{43}=?$/.test(value)) {
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.length === 32) return decoded;
  }
  throw new Error('VAULT_MASTER_KEY must be a 32-byte hex (64 chars) or base64url (43 chars) key.');
}

function readKeyFile(path: string): Buffer {
  const raw = readFileSync(path);
  if (raw.length === 32) return raw;
  const text = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text) || /^[A-Za-z0-9_-]{43}=?$/.test(text)) {
    return parseMasterKey(text);
  }
  throw new Error('Invalid vault key file: expected 32 raw bytes, 64 hex chars, or 43 base64url chars.');
}

function credentialPath(ctx: Context): string | null {
  const dir = ctx.env.CREDENTIALS_DIRECTORY?.trim();
  if (!dir) return null;
  const candidate = join(dir, 'vault_master_key');
  return existsSync(candidate) ? candidate : null;
}

export function vaultStatus(ctx: Context): { source: 'env' | 'credential' | 'external_file' | 'adjacent_file' | 'memory'; adjacentWarning: boolean } {
  if (ctx.env.VAULT_MASTER_KEY?.trim()) return { source: 'env', adjacentWarning: false };
  if (credentialPath(ctx)) return { source: 'credential', adjacentWarning: false };
  const database = ctx.env.DB_PATH || (ctx.env.STATE_DIRECTORY ? join(ctx.env.STATE_DIRECTORY, 'router.sqlite') : 'data/router.sqlite');
  if (database === ':memory:' && !ctx.env.VAULT_KEY_FILE) return { source: 'memory', adjacentWarning: false };
  const path = ctx.env.VAULT_KEY_FILE || database + '.key';
  const adjacent = resolve(dirname(path)) === resolve(dirname(database));
  return { source: adjacent ? 'adjacent_file' : 'external_file', adjacentWarning: adjacent };
}

function masterKey(ctx: Context) {
  const cached = keys.get(ctx);
  if (cached) return cached;
  let key: Buffer;
  const cred = credentialPath(ctx);
  if (ctx.env.VAULT_MASTER_KEY?.trim()) {
    key = parseMasterKey(ctx.env.VAULT_MASTER_KEY);
  } else if (cred) {
    key = readKeyFile(cred);
  } else {
    const database = ctx.env.DB_PATH || (ctx.env.STATE_DIRECTORY ? join(ctx.env.STATE_DIRECTORY, 'router.sqlite') : 'data/router.sqlite');
    const path = ctx.env.VAULT_KEY_FILE || database + '.key';
    if (database === ':memory:' && !ctx.env.VAULT_KEY_FILE) {
      key = randomBytes(32);
    } else if (existsSync(path)) {
      key = readKeyFile(path);
    } else {
      if (ctx.db.prepare('SELECT 1 FROM vault_metadata').get()) {
        throw new Error('Restore the matching vault key file before using this database.');
      }
      key = randomBytes(32);
      writeFileSync(path, key, { flag: 'wx', mode: 0o600 });
    }
  }
  ctx.db.exec('INSERT OR IGNORE INTO vault_metadata VALUES(1)');
  keys.set(ctx, key);
  return key;
}

export function seal(ctx: Context, purpose: string, plaintext: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(ctx), nonce);
  cipher.setAAD(Buffer.from(purpose));
  const body = cipher.update(plaintext, 'utf8');
  return Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

export function unseal(ctx: Context, purpose: string, ciphertext: string) {
  const raw = Buffer.from(ciphertext, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', masterKey(ctx), raw.subarray(0, 12));
  cipher.setAAD(Buffer.from(purpose));
  cipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]).toString('utf8');
}
