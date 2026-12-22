import { createHash } from 'node:crypto';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { HttpError } from '../http.ts';

// Pure address and host-key validation helpers only.
// The central router never stores member SSH private keys or executes SSH commands.
const blocked = new BlockList();
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '168.63.129.16/32']) {
  const [base, bits] = cidr.split('/');
  blocked.addSubnet(base, Number(bits));
}

export function publicHost(value: unknown, origin: string, excluded = '') {
  if (typeof value !== 'string' || !isIPv4(value) || blocked.check(value) || new URL(origin).hostname === value ||
      excluded.split(',').some(ip => ip.trim() === value) ||
      Object.values(networkInterfaces()).some(items => items?.some(item => item.address === value))) {
    throw new HttpError(400, 'invalid_host', 'Enter a single public IPv4 address outside the router network.');
  }
  return value;
}

export function pin(value: unknown) {
  const match = typeof value === 'string' && value.trim().match(/^ssh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t]+[^\r\n]*)?$/);
  if (!match || !match[1].startsWith('AAAAC3NzaC1lZDI1NTE5AAAAI')) {
    throw new HttpError(400, 'invalid_host_key', 'Paste one ssh-ed25519 public key from the server console.');
  }
  const raw = Buffer.from(match[1], 'base64');
  if (raw.readUInt32BE(15) !== 32) throw new HttpError(400, 'invalid_host_key', 'Invalid Ed25519 key size.');
  return { publicKey: 'ssh-ed25519 ' + match[1], fingerprint: 'SHA256:' + createHash('sha256').update(raw).digest('base64').replace(/=+$/, '') };
}
