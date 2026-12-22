import type { DatabaseSync } from 'node:sqlite';
import { image, nodeImage, recipe } from './deploy/recipe.ts';
import { owned } from './endpoints.ts';
import { HttpError, json, readJson } from './http.ts';
import { connectorRelease } from './release.ts';
import type { Context, User } from './types.ts';

// Forward-only migration: permanently purge any legacy server-side SSH private keys
// stored by earlier versions. The central router must never hold member infrastructure keys.
export function initDeploy(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deployment_servers'").get()) {
    db.exec('DELETE FROM deployment_servers');
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deployment_keys'").get()) {
    db.exec('DELETE FROM deployment_keys');
  }
}

export function recoverDeployments(_ctx: Context) {
  // No server-side SSH deployments exist; deployments are executed exclusively
  // by the model owner's local management agent.
}

function removed(): never {
  throw new HttpError(410, 'central_custody_removed',
    'Server-side SSH private key storage and remote execution have been permanently removed. Use the local management agent (agent.mjs) on your own machine so SSH keys never leave your control.');
}

export async function deployRoute(ctx: Context, user: User, request: Request): Promise<Response> {
  const path = new URL(request.url).pathname.slice('/api/fleet/deploy'.length);
  const method = request.method;
  if (!path && method === 'GET') {
    return json({
      custodyRemoved: true,
      origin: ctx.origin,
      image,
      nodeImage,
      release: connectorRelease(),
      message: 'Deployments run exclusively from your own machine using agent.mjs with local SSH keys.',
    });
  }
  if (path === '/recipe' && method === 'POST') {
    const body = await readJson(request);
    const endpointId = typeof body.endpointId === 'string' ? body.endpointId : '';
    const ep = owned(ctx, user, endpointId);
    const revision = typeof body.revision === 'string' && body.revision.trim() ? body.revision.trim() : ep.revision;
    const gpu = typeof body.gpu === 'number' ? body.gpu : 0;
    const tp = typeof body.tp === 'number' ? body.tp : 1;
    const memory = typeof body.memory === 'number' ? body.memory : 85;
    const memoryGb = typeof body.memoryGb === 'number' ? body.memoryGb : 64;
    const capacity = typeof body.capacity === 'number' ? body.capacity : 4;
    const maxRequestBytes = typeof body.maxRequestBytes === 'number' ? body.maxRequestBytes : 4 * 1024 * 1024;
    const maxRpm = typeof body.maxRpm === 'number' ? body.maxRpm : 120;
    const maxTokens = typeof body.maxTokens === 'number' ? body.maxTokens : null;
    const allowTools = body.allowTools !== false;
    const allowImages = body.allowImages !== false;
    const deploymentId = ep.id.slice(0, 12);
    const deployScript = recipe(deploymentId, {
      gpu, tp, memory, memoryGb, capacity, context: ep.context, upstream: ep.upstream,
      revision: revision ?? '', site: ctx.origin, maxRequestBytes, maxRpm, maxTokens, allowTools, allowImages,
    });
    const undeployScript = recipe(deploymentId);
    return json({
      deploymentId,
      model: ep.model,
      upstream: ep.upstream,
      revision,
      image,
      nodeImage,
      deployScript,
      undeployScript,
    });
  }
  removed();
}
