# Security Policy

## Scope & Disclaimer

This repository is published as free, unmaintained, **"AS IS"** source code under the [MIT No Attribution (MIT-0)](LICENSE) license with **no warranty, no support SLA, and zero liability**.

The authors and contributors do not operate any public instance of this software. If you discover a security issue on a live hosted site, contact the operator of that site directly.

## Security Architecture Highlights

For operators auditing or deploying their own instance, see [docs/SECURITY_OPERATIONS.md](docs/SECURITY_OPERATIONS.md) for:

- External vault key injection (`VAULT_MASTER_KEY` / systemd `LoadCredential`)
- Offline Ed25519 release signing for `public/worker.mjs` and `public/agent.mjs`
- Mandatory administrator TOTP MFA and step-up re-authentication
- Emergency inference pause, community worker kill-switch, and read-only mode
- Online SQLite backup and incident audit log review

## Reporting Code Issues

If you want to report a vulnerability in the source code, open an issue or pull request on the repository hosting the fork you use. There is no bug bounty program and no guaranteed response timeline.
