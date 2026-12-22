import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocket, WebSocketServer } from 'ws';
import { recordAudit } from './audit.ts';
import { assertNotReadOnly } from './emergency.ts';
import { HttpError, isObject, json, readJson } from './http.ts';
import type { Context, User } from './types.ts';

export type AgentPolicy = {
  allowRemoteDeploy: boolean;
  allowRemoteUndeploy: boolean;
  allowCloudStatus: boolean;
  allowCloudProvision: boolean;
  maxHourlyUsd: number;
  maxTotalUsd: number;
  maxHours: number;
};

type PendingAction = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: HttpError) => void;
  timer: NodeJS.Timeout;
};

type AgentPeer = {
  socket: WebSocket;
  id: string;
  ownerId: string;
  ip: string;
  version: string;
  policy: AgentPolicy;
  state: Record<string, unknown>;
  pending: Map<string, PendingAction>;
  disconnect: (code?: number) => void;
};

const agentPeers = new WeakMap<DatabaseSync, Map<string, AgentPeer>>();
const agentListeners = new WeakMap<Server, WebSocketServer>();
const maxGlobalAgents = 1024;
const maxAgentsPerIp = 32;
const maxPairingAgents = 64;

export function initAgents(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_agents (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      digest TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      last_seen INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS local_agents_owner ON local_agents(owner_id);
  `);
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function parsePolicy(raw: unknown): AgentPolicy {
  const obj = isObject(raw) ? raw : {};
  const num = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
  return {
    allowRemoteDeploy: obj.allowRemoteDeploy === true,
    allowRemoteUndeploy: obj.allowRemoteUndeploy === true,
    allowCloudStatus: obj.allowCloudStatus !== false,
    allowCloudProvision: obj.allowCloudProvision === true,
    maxHourlyUsd: num(obj.maxHourlyUsd, 5, 0.01, 500),
    maxTotalUsd: num(obj.maxTotalUsd, 50, 0.1, 10000),
    maxHours: Math.floor(num(obj.maxHours, 8, 1, 168)),
  };
}

function describe(ctx: Context, row: Record<string, unknown>) {
  const id = String(row.id);
  const peer = agentPeers.get(ctx.db)?.get(id);
  const online = peer?.socket.readyState === WebSocket.OPEN;
  return {
    id,
    name: String(row.name),
    createdAt: Number(row.created_at),
    lastSeen: row.last_seen == null ? null : Number(row.last_seen),
    online,
    version: online ? peer.version : null,
    policy: online ? peer.policy : null,
    state: online ? peer.state : null,
  };
}

export function disconnectOwnerAgents(ctx: Context, userId: string) {
  ctx.db.prepare('UPDATE local_agents SET digest=NULL WHERE owner_id=?').run(userId);
  const peers = agentPeers.get(ctx.db);
  if (peers) for (const peer of peers.values()) if (peer.ownerId === userId) peer.disconnect(4001);
}

export function attachAgentRelay(ctx: Context, server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  agentListeners.set(server, wss);
  const peers = agentPeers.get(ctx.db) ?? new Map<string, AgentPeer>();
  agentPeers.set(ctx.db, peers);
  let pairing = 0;
  let attemptMinute = 0;
  const connectAttempts = new Map<string, number>();

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/connect-agent') return;
    const host = new URL(ctx.origin).host;
    const origin = req.headers.origin;
    const ip = (ctx.env.TRUST_PROXY === 'true' && typeof req.headers['x-real-ip'] === 'string' && req.headers['x-real-ip'])
      || req.socket.remoteAddress || 'local';
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== attemptMinute) {
      attemptMinute = minute;
      connectAttempts.clear();
    }
    const count = connectAttempts.get(ip) ?? 0;
    if (!connectAttempts.has(ip) && connectAttempts.size >= 50_000) return socket.destroy();
    connectAttempts.set(ip, count + 1);
    let ipPeers = 0;
    for (const p of peers.values()) if (p.ip === ip) ipPeers++;
    if (req.headers.host !== host || (origin && origin !== 'null' && origin !== ctx.origin)
      || pairing >= maxPairingAgents || peers.size >= maxGlobalAgents || ipPeers >= maxAgentsPerIp
      || count >= 30 || !agentListeners.has(server)) return socket.destroy();

    wss.handleUpgrade(req, socket, head, ws => {
      pairing++;
      let peer: AgentPeer | undefined;
      let closed = false;
      let alive = true;
      const auth = setTimeout(disconnect, 5_000).unref();
      const heartbeat = setInterval(() => {
        if (!peer || !alive) return disconnect();
        alive = false;
        if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
      }, 25_000).unref();

      function disconnect(code?: number) {
        if (closed) return;
        closed = true;
        clearTimeout(auth);
        clearInterval(heartbeat);
        if (peer) {
          peers.delete(peer.id);
          for (const [, p] of peer.pending) {
            clearTimeout(p.timer);
            p.reject(new HttpError(502, 'agent_disconnected', 'Local management agent disconnected.'));
          }
          peer.pending.clear();
        } else pairing--;
        if (code && ws.readyState === WebSocket.OPEN) {
          ws.close(code);
          const force = setTimeout(() => ws.terminate(), 2_000).unref();
          ws.once('close', () => clearTimeout(force));
        } else ws.terminate();
      }

      ws.on('error', () => disconnect());
      ws.on('close', () => disconnect());
      ws.on('message', (data, binary) => {
        if (closed || binary || !Buffer.isBuffer(data) || data.length > 64 * 1024) return disconnect();
        let frame: unknown;
        try { frame = JSON.parse(data.toString('utf8')); } catch { return disconnect(); }
        if (!isObject(frame)) return disconnect();
        if (peer) {
          if (frame.type === 'pong') {
            alive = true;
          } else if (frame.type === 'state' && isObject(frame.state)) {
            peer.state = frame.state;
            if (isObject(frame.policy)) peer.policy = parsePolicy(frame.policy);
            ctx.db.prepare('UPDATE local_agents SET last_seen=? WHERE id=?').run(Date.now(), peer.id);
          } else if (frame.type === 'result' && typeof frame.id === 'string') {
            const pending = peer.pending.get(frame.id);
            if (!pending) return;
            peer.pending.delete(frame.id);
            clearTimeout(pending.timer);
            if (frame.ok === true) {
              pending.resolve(isObject(frame.data) ? frame.data : { ok: true });
            } else {
              const code = typeof frame.code === 'string' && /^[\w-]{1,40}$/.test(frame.code) ? frame.code : 'agent_denied';
              const msg = typeof frame.message === 'string' ? frame.message.slice(0, 240) : 'Local agent declined this action.';
              pending.reject(new HttpError(code === 'policy_denied' ? 403 : 400, code, msg));
            }
          }
          return;
        }
        if (frame.type !== 'agent_pair' || typeof frame.token !== 'string' || !/^yg_[\w-]{43}$/.test(frame.token)) {
          return disconnect(4001);
        }
        const row = ctx.db.prepare(`SELECT a.id,a.owner_id FROM local_agents a JOIN users u ON u.id=a.owner_id
          WHERE a.digest=? AND u.enabled=1 AND u.deleted_at IS NULL`).get(digest(frame.token));
        if (!row) return disconnect(4001);
        const id = String(row.id);
        if (peers.has(id)) return disconnect(4009);
        pairing--;
        clearTimeout(auth);
        const version = typeof frame.version === 'string' && /^[\w.-]{1,32}$/.test(frame.version) ? frame.version : '1.0.0';
        peer = {
          socket: ws, id, ownerId: String(row.owner_id), ip, version,
          policy: parsePolicy(frame.policy),
          state: isObject(frame.state) ? frame.state : {},
          pending: new Map(), disconnect,
        };
        peers.set(id, peer);
        ctx.db.prepare('UPDATE local_agents SET last_seen=? WHERE id=?').run(Date.now(), id);
        ws.send(JSON.stringify({ type: 'agent_paired', id }));
      });
    });
  });
}

export function closeAgentRelay(server: Server) {
  const wss = agentListeners.get(server);
  if (!wss) return;
  agentListeners.delete(server);
  for (const ws of wss.clients) ws.terminate();
  wss.close();
}

const allowedActions = new Set(['status', 'cloud_status', 'deploy', 'undeploy']);

export async function agentRoute(ctx: Context, user: User, request: Request, ip = ''): Promise<Response> {
  const path = new URL(request.url).pathname.slice('/api/fleet/agents'.length);
  const { method } = request;
  if (method !== 'GET') assertNotReadOnly(ctx, user.admin);

  if (!path && method === 'GET') {
    const rows = ctx.db.prepare('SELECT id,name,created_at,last_seen FROM local_agents WHERE owner_id=? ORDER BY created_at DESC').all(user.id);
    return json({ agents: rows.map(row => describe(ctx, row)) });
  }
  if (!path && method === 'POST') {
    const body = await readJson(request);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name) || Object.keys(body).length !== 1) {
      throw new HttpError(400, 'invalid_name', 'Enter an agent name of 1 to 80 characters.');
    }
    const count = Number(ctx.db.prepare('SELECT COUNT(*) AS n FROM local_agents WHERE owner_id=?').get(user.id)!.n);
    if (count >= 32) throw new HttpError(409, 'agent_limit', 'Revoke an existing local agent first.');
    const id = randomUUID();
    const token = 'yg_' + randomBytes(32).toString('base64url');
    const now = Date.now();
    ctx.db.prepare('INSERT INTO local_agents(id,owner_id,name,digest,created_at) VALUES(?,?,?,?,?)')
      .run(id, user.id, name, digest(token), now);
    recordAudit(ctx, user.id, 'Local agent created', id, { name }, ip);
    return json({ agent: describe(ctx, { id, name, created_at: now, last_seen: null }), token }, 201);
  }
  const match = /^\/([a-f0-9-]+)(?:\/(rotate|action))?$/.exec(path);
  if (!match) throw new HttpError(404, 'agent_not_found', 'Local agent not found.');
  const [, id, sub] = match;
  const row = ctx.db.prepare('SELECT id,name,created_at,last_seen FROM local_agents WHERE id=? AND owner_id=?').get(id, user.id);
  if (!row) throw new HttpError(404, 'agent_not_found', 'Local agent not found.');

  if (!sub && method === 'DELETE') {
    ctx.db.prepare('DELETE FROM local_agents WHERE id=? AND owner_id=?').run(id, user.id);
    agentPeers.get(ctx.db)?.get(id)?.disconnect(4001);
    recordAudit(ctx, user.id, 'Local agent revoked', id, undefined, ip);
    return json({ ok: true });
  }
  if (sub === 'rotate' && method === 'POST') {
    const token = 'yg_' + randomBytes(32).toString('base64url');
    ctx.db.prepare('UPDATE local_agents SET digest=? WHERE id=? AND owner_id=?').run(digest(token), id, user.id);
    agentPeers.get(ctx.db)?.get(id)?.disconnect(4001);
    recordAudit(ctx, user.id, 'Local agent token rotated', id, undefined, ip);
    return json({ agent: describe(ctx, row), token });
  }
  if (sub === 'action' && method === 'POST') {
    const peer = agentPeers.get(ctx.db)?.get(id);
    if (!peer || peer.socket.readyState !== WebSocket.OPEN) {
      throw new HttpError(503, 'agent_offline', 'This local management agent is not connected.');
    }
    const body = await readJson(request);
    const action = typeof body.action === 'string' ? body.action : '';
    if (!allowedActions.has(action)) {
      throw new HttpError(400, 'invalid_action', 'Unsupported agent action. Allowed: status, cloud_status, deploy, undeploy.');
    }
    const params = isObject(body.params) ? body.params : {};
    const requestId = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
    const timer = setTimeout(() => {
      peer.pending.delete(requestId);
      reject(new HttpError(504, 'agent_timeout', 'Local management agent did not respond in time.'));
    }, 30_000).unref();
    peer.pending.set(requestId, { resolve, reject, timer });
    peer.socket.send(JSON.stringify({ type: 'intent', id: requestId, action, params }));
    recordAudit(ctx, user.id, 'Local agent intent sent', id, { action }, ip);
    const result = await promise;
    return json({ ok: true, result });
  }
  throw new HttpError(404, 'agent_not_found', 'Local agent route not found.');
}
