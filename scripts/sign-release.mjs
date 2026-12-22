#!/usr/bin/env node
// Offline Ed25519 release signing tool for worker.mjs and agent.mjs.
// Keep the private signing key completely off the web server.
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const workerUrl = new URL('../public/worker.mjs', import.meta.url);
const agentUrl = new URL('../public/agent.mjs', import.meta.url);
const manifestUrl = new URL('../public/connector-manifest.json', import.meta.url);

function sha256(url) {
  return createHash('sha256').update(readFileSync(url)).digest('hex');
}

function version() {
  const text = readFileSync(workerUrl, 'utf8');
  return text.match(/CONNECTOR_VERSION\s*=\s*'([^']+)'/)?.[1] ?? '1.0.0';
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'keygen') {
  const [privPath = 'release-signing.key', pubPath = 'release-signing.pub'] = rest;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });
  console.log(`Generated offline signing keypair: ${privPath} (keep offline!) and ${pubPath}`);
} else if (cmd === 'sign') {
  const [privPath, pubPath] = rest;
  if (!privPath || !pubPath) {
    console.error('Usage: node scripts/sign-release.mjs sign <private.pem> <public.pem>');
    process.exit(1);
  }
  const priv = readFileSync(privPath, 'utf8');
  const pub = readFileSync(pubPath, 'utf8');
  const ver = version();
  const workerSha = sha256(workerUrl);
  const agentSha = sha256(agentUrl);
  const signedAt = new Date().toISOString();
  const payload = Buffer.from(JSON.stringify({ version: ver, worker: workerSha, agent: agentSha, signedAt }), 'utf8');
  const signature = sign(null, payload, priv).toString('base64');
  const manifest = { version: ver, worker: workerSha, agent: agentSha, signedAt, publicKeyPem: pub, signature };
  writeFileSync(manifestUrl, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
  console.log(`Signed connector manifest v${ver}: worker=${workerSha} agent=${agentSha}`);
} else if (cmd === 'verify') {
  const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'));
  const pub = rest[0] ? readFileSync(rest[0], 'utf8') : manifest.publicKeyPem;
  const workerSha = sha256(workerUrl);
  const agentSha = sha256(agentUrl);
  if (workerSha !== manifest.worker || agentSha !== manifest.agent) {
    console.error('Checksum mismatch against manifest.');
    process.exit(1);
  }
  const payload = Buffer.from(JSON.stringify({
    version: manifest.version, worker: workerSha, agent: agentSha, signedAt: manifest.signedAt,
  }), 'utf8');
  if (!verify(null, payload, pub, Buffer.from(manifest.signature, 'base64'))) {
    console.error('Invalid Ed25519 signature.');
    process.exit(1);
  }
  console.log(`Verified connector release v${manifest.version} successfully.`);
} else {
  console.log('Usage: node scripts/sign-release.mjs <keygen|sign|verify> ...');
}
