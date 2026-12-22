import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { cloudRoute } from '../src/cloud.ts';
import { createContext } from '../src/context.ts';
import { createUser } from '../src/users.ts';

test('server-side DigitalOcean token custody is removed and legacy tokens are purged on open', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'yolo-legacy-cloud-'));
  const file = join(dir, 'router.sqlite');

  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE cloud_accounts (owner TEXT PRIMARY KEY, account TEXT, label TEXT, revision TEXT, token TEXT);
    INSERT INTO cloud_accounts VALUES ('u1','team:1','Team','r1','SEALED-DO-TOKEN');
  `);
  old.close();

  const ctx = createContext({ DB_PATH: file, PUBLIC_URL: 'https://cloud.test' });
  t.after(() => { ctx.db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM cloud_accounts').get()!.n, 0);

  const owner = createUser(ctx, 'owner@example.test');
  const req = (path = '', method = 'GET', body?: object) =>
    cloudRoute(ctx, owner, new Request(ctx.origin + '/api/fleet/cloud' + path, {
      method, ...(method !== 'GET' && body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));

  const info = await (await req()).json();
  assert.equal(info.custodyRemoved, true);
  assert.equal(info.recommendedSafeguards.maxHours, 8);
  assert.equal(info.recommendedSafeguards.maxHourlyUsd, 5);

  for (const [method, path] of [
    ['PUT', '/token'],
    ['DELETE', '/token'],
    ['GET', '/catalog'],
    ['POST', '/droplets'],
    ['DELETE', '/droplets/00000000-0000-0000-0000-000000000000'],
  ]) {
    await assert.rejects(req(path, method, {}), { status: 410, code: 'central_custody_removed' });
  }
});
