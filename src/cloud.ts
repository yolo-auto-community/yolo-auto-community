import type { DatabaseSync } from 'node:sqlite';
import { HttpError, json } from './http.ts';
import { connectorRelease } from './release.ts';
import type { Context, User } from './types.ts';

// Forward-only migration: permanently purge any legacy server-side DigitalOcean tokens.
// The central router must never hold member cloud credentials.
export function initCloud(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cloud_accounts'").get()) {
    db.exec('DELETE FROM cloud_accounts');
  }
}

function removed(): never {
  throw new HttpError(410, 'central_custody_removed',
    'Server-side DigitalOcean API token storage and cloud provisioning have been permanently removed. Run the local management agent (agent.mjs cloud) on your own machine with local spending caps and maximum rental duration.');
}

export async function cloudRoute(_ctx: Context, _user: User, request: Request): Promise<Response> {
  const path = new URL(request.url).pathname.slice('/api/fleet/cloud'.length);
  if (!path && request.method === 'GET') {
    return json({
      custodyRemoved: true,
      recommendedSafeguards: {
        maxHourlyUsd: 5,
        maxTotalUsd: 50,
        maxHours: 8,
        maxAllowedHours: 168,
      },
      release: connectorRelease(),
      message: 'Cloud GPU provisioning runs exclusively on your own machine using agent.mjs cloud so DigitalOcean API tokens never leave your environment.',
    });
  }
  removed();
}
