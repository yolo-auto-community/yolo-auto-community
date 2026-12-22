import { createHash, verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isObject } from './http.ts';

export type ReleaseArtifact = {
  file: string;
  version: string;
  sha256: string;
  bytes: number;
};

export type ConnectorRelease = {
  version: string;
  artifacts: {
    worker: ReleaseArtifact;
    agent: ReleaseArtifact;
  };
  signed: boolean;
  signatureValid: boolean;
  signingKeyFingerprint: string | null;
  signedAt: string | null;
  manifestPath: string;
  verifyHint: string;
};

let cachedRelease: ConnectorRelease | null = null;

export function resetReleaseCache() {
  cachedRelease = null;
}

function fileArtifact(relPath: string, file: string): ReleaseArtifact {
  const url = new URL(relPath, import.meta.url);
  if (!existsSync(url)) {
    return { file, version: '1.0.0', sha256: '', bytes: 0 };
  }
  const bytes = readFileSync(url);
  const text = bytes.toString('utf8');
  const match = text.match(/export const (?:CONNECTOR_VERSION|AGENT_VERSION)\s*=\s*'([^']+)'/)
    ?? text.match(/const (?:CONNECTOR_VERSION|AGENT_VERSION)\s*=\s*'([^']+)'/);
  return {
    file,
    version: match ? match[1] : '1.0.0',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  };
}

export function canonicalPayload(version: string, workerSha: string, agentSha: string, signedAt: string): Buffer {
  return Buffer.from(JSON.stringify({ version, worker: workerSha, agent: agentSha, signedAt }), 'utf8');
}

export function verifyManifest(manifest: unknown, workerSha: string, agentSha: string): {
  signed: boolean;
  signatureValid: boolean;
  signingKeyFingerprint: string | null;
  signedAt: string | null;
} {
  if (!isObject(manifest) || typeof manifest.signature !== 'string' || typeof manifest.publicKeyPem !== 'string'
    || typeof manifest.version !== 'string' || typeof manifest.signedAt !== 'string') {
    return { signed: false, signatureValid: false, signingKeyFingerprint: null, signedAt: null };
  }
  const fingerprint = 'SHA256:' + createHash('sha256').update(manifest.publicKeyPem.trim()).digest('base64url').slice(0, 32);
  try {
    const payload = canonicalPayload(manifest.version, workerSha, agentSha, manifest.signedAt);
    const ok = verify(null, payload, manifest.publicKeyPem, Buffer.from(manifest.signature, 'base64'));
    return { signed: true, signatureValid: ok, signingKeyFingerprint: fingerprint, signedAt: manifest.signedAt };
  } catch {
    return { signed: true, signatureValid: false, signingKeyFingerprint: fingerprint, signedAt: manifest.signedAt };
  }
}

// Cached once per process so unauthenticated GET /api/site cannot trigger synchronous disk/crypto DoS.
export function connectorRelease(): ConnectorRelease {
  if (cachedRelease) return cachedRelease;
  const worker = fileArtifact('../public/worker.mjs', 'worker.mjs');
  const agent = fileArtifact('../public/agent.mjs', 'agent.mjs');
  const manifestUrl = new URL('../public/connector-manifest.json', import.meta.url);
  let sig = { signed: false, signatureValid: false, signingKeyFingerprint: null as string | null, signedAt: null as string | null };
  if (existsSync(manifestUrl)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestUrl, 'utf8'));
      sig = verifyManifest(parsed, worker.sha256, agent.sha256);
    } catch {
      sig = { signed: true, signatureValid: false, signingKeyFingerprint: null, signedAt: null };
    }
  }
  cachedRelease = {
    version: worker.version,
    artifacts: { worker, agent },
    ...sig,
    manifestPath: '/connector-manifest.json',
    verifyHint: 'Same-origin SHA-256 checks detect transfer corruption only. For supply-chain security, download connector releases from the signed Git repository release tag and verify connector-manifest.json against the pinned offline Ed25519 public key.',
  };
  return cachedRelease;
}
