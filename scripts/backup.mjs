#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

process.umask(0o077);
const targetArg = process.argv[2];
if (!targetArg || targetArg.includes('\0')) {
  console.error('Usage: node scripts/backup.mjs <output-sqlite-path>');
  process.exit(1);
}
const source = process.env.DB_PATH || '/var/lib/yolo-auto-community/router.sqlite';
const dest = resolve(targetArg);
if (existsSync(dest)) {
  console.error('Refusing to overwrite existing file: ' + dest);
  process.exit(1);
}
const escaped = dest.replaceAll("'", "''");
const db = new DatabaseSync(source);
try {
  db.exec(`VACUUM INTO '${escaped}'`);
  console.log('Backup written to ' + dest);
} finally {
  db.close();
}
