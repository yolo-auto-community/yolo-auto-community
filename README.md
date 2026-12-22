# Yolo Auto Community (Self-Hosted Community Inference Router)

> **DISCLAIMER (NO WARRANTY, NO LIABILITY, USE AT YOUR OWN RISK)**
>
> This software is provided **"AS IS"**, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED. All original source code is released under the **MIT No Attribution (`MIT-0`)** license ([LICENSE](LICENSE)): anyone may copy, modify, rebrand, redistribute, or sell it without restriction or attribution.
>
> The authors and contributors **do not operate any hosted instance**, provide **no support, maintenance, or security guarantee**, and **accept zero liability** for any damages, cloud charges, hardware wear, data exposure, security breaches, user-generated content, or legal claims arising from running, modifying, or using this software. Anyone who chooses to host an instance is solely responsible for their own server, Terms of Service, Privacy Policy, moderation, and compliance with applicable laws.

Run a self-hosted community inference router for OpenAI-compatible models on one Linux VM. Super administrators host and configure the instance (identity providers, trusted operator models, global limits, moderation, and emergency pause controls). Members can sign up, host models from their own GPUs through outbound connectors, manage SSH or DigitalOcean GPU deployments strictly from their own machines, and interact through community chat, model comments, and likes/dislikes.

## Features & Security Architecture

- **Zero centralized infrastructure custody**: The central website never accepts, stores, or transmits member SSH private keys or DigitalOcean API tokens. Members run standalone, zero-dependency `worker.mjs` and `agent.mjs` locally in their own environment. `agent.mjs deploy` builds hardened container recipes locally (never executing website-served bash scripts over SSH), and `agent.mjs cloud` enforces local hard hourly, total spend, and duration ceilings with live Droplet reconciliation and automatic expiry reaping.
- **No administrator impersonation & mandatory admin MFA**: Administrators cannot mint login codes for existing claimed accounts. All super administrators must enroll TOTP MFA before accessing `/api/admin/*`, sensitive operations require step-up re-authentication within 10 minutes (supporting TOTP, password, and OAuth step-up re-auth), and MFA verification enforces per-session revocation and exponential per-account brute-force lockout.
- **Strict private endpoints & owner-only worker management**: Private endpoints are accessible only to the owner and explicitly invited accounts (shared by public `@handle` or account ID, never raw email lookup). Site administrators cannot discover, read comments on, run inference against, or attach workers to another member's private endpoints.
- **Privacy-preserving handles & per-host community consent**: OAuth personal emails are never exposed publicly; members appear under non-PII `@handle` identifiers. Model IDs are permanently registered and retired on deletion so names cannot be hijacked. Operator (trusted) and community (third-party) tiers are strictly separated, and explicit per-host consent is required before sending prompts to another member's community GPU.
- **Community chat, comments, and voting**: Built-in live SSE community chat (`#lounge`, `#gpu-share`, `#benchmarks`) with clickable public model tags, model discussions/comments, and like/dislike voting on models, comments, and chat messages, backed by per-user rate limits, reporting into Admin > Moderation, and MFA-gated moderation controls.
- **Bounded accounting & pre-auth DoS protection**: Origin validation, per-IP rate limits, and authentication run before buffering large request bodies, with a 15s body-read timeout and global in-flight body memory ceiling. Community worker usage reports are independently bounded by the router.
- **Hardened GPU containers**: Local recipes pin SGLang `v1.0.1` (fixing CVE-2026-15978) and Node.js `24.22.3-bookworm-slim` (November 2026 security updates), require an explicit 40-character Hugging Face commit SHA, isolate SGLang on an `--internal` offline Docker network, mount secrets readonly under `/run/secrets/` (never in container argv or env), and run the outbound worker non-root and read-only.

## Local operator preview

Use Node.js 24.12+ (Node.js 24.22.3+ recommended for production) and npm.

```sh
npm ci
npm run dev
```

Open [the local operator console](http://127.0.0.1:8080/local). This signs you in as a super administrator on the isolated `data/local-preview.sqlite` database. Set `PORT` to choose another port. Preview does not load `.env`. Only use it on your own machine: **any local process or browser able to reach this listener can sign in as the local operator**. Never tunnel, proxy, or publish this port. Normal `npm start` has no auto-login route.

Open `/signup` in a signed-out browser to join with a handle and password (or a 24-hour admin registration invite when signups are closed). Google, GitHub, and Discord become available after configuration in **Admin > Sign-in**.

## Try it without a GPU

With `npm run dev` running, open a second terminal and run `npm run example`. Open `/local` on that preview, then select **demo/laptop > API key > Create API key > Test key**. This private example serves random sentences through the real outbound connector. Stop it with Ctrl+C.

## Bring a model (outbound worker)

1. In **Fleet**, enter the served model name, permanent API model ID, optional 40-character Hugging Face commit SHA, profile, context length, and visibility (Private by default).
2. Choose **Pair worker** to issue a one-time worker token (`yw_...`). Download `worker.mjs` from a tagged release and verify its Ed25519 signature offline (`node scripts/sign-release.mjs verify <release-signing.pub>`).
3. Configure independent worker-side limits via environment variables or `YOLO_POLICY_FILE`:
   - `YOLO_MODEL`: locally pinned served model ID (worker refuses to pair with a different model and verifies local `/v1/models`).
   - `YOLO_MAX_CONCURRENCY`: local concurrency cap (default `4`).
   - `YOLO_MAX_REQUEST_BYTES` & `YOLO_MAX_RESPONSE_BYTES`: local payload caps (defaults `4 MiB` / `5 MiB`).
   - `YOLO_MAX_TOKENS` & `YOLO_MAX_TOKENS_MODE=reject|clamp`: local output token ceiling (safe default `8192`).
   - `YOLO_MAX_RPM`, `YOLO_REQUEST_TIMEOUT_MS`, `YOLO_IDLE_TIMEOUT_MS`: local rate and timeout caps.
   - `YOLO_ALLOW_TOOLS=true|false` & `YOLO_ALLOW_IMAGES=true|false`: local capability gates.
   - `YOLO_WORKER_TOKEN_FILE` & `YOLO_UPSTREAM_KEY_FILE`: read secrets from readonly files instead of environment variables.
4. To share privately, open **Access** and grant an existing public `@handle` or account ID. Raw email lookup is disabled.

## Local management agent & GPU deployment (SSH and DigitalOcean)

The central server never stores SSH private keys or DigitalOcean API tokens.

1. Open **Local agent** (`#deploy`) to prepare parameters for your model (including an explicit 40-character Hugging Face commit SHA).
2. Run `node agent.mjs deploy --id ... --upstream ... --revision ... --site ... --host <ipv4> --host-key "<ssh-ed25519 ...>" --ssh-key ~/.ssh/id_ed25519` locally with `YOLO_WORKER_TOKEN` set in your shell. `agent.mjs` builds the hardened container recipe locally using your local `worker.mjs`.
3. For DigitalOcean GPU rentals, open **Cloud GPUs** (`#cloud`) and run `node agent.mjs cloud` locally with `DIGITALOCEAN_TOKEN` kept strictly in your local shell. Every rental enforces local policy-clamped ceilings (`--max-hourly-usd`, `--max-total-usd`, `--max-hours`), live `yolo-local-*` Droplet reconciliation, and automatic expiry reaping (`agent.mjs cloud reap` or automatically every 60s during `agent.mjs connect`).

## Install on a Linux VM

Use a dedicated x86-64 Linux host, systemd, Node.js 24.22.3+ at `/usr/bin/node`, npm, Caddy v2, DNS, and a TLS-capable domain. Permit public TCP 80/443 and restrict SSH to operators. See [docs/SECURITY_OPERATIONS.md](docs/SECURITY_OPERATIONS.md) for `VAULT_MASTER_KEY` injection, SQLite online backups, offline Ed25519 connector signing, credential rotation, and emergency incident controls.

```sh
sudo useradd --system --home-dir /var/lib/yolo-auto-community --shell /usr/sbin/nologin yolo-auto-community
sudo mkdir -p /opt/yolo-auto-community /etc/yolo-auto-community
sudo cp -a . /opt/yolo-auto-community/
(cd /opt/yolo-auto-community && sudo npm ci --omit=dev)
sudo cp deploy/app.env.example /etc/yolo-auto-community/app.env
# Edit /etc/yolo-auto-community/app.env (set PUBLIC_URL=https://your.domain, TRUST_PROXY=true)
sudo sh -c 'umask 077 && openssl rand -hex 32 > /etc/yolo-auto-community/vault.key'
sudo chown root:yolo-auto-community /etc/yolo-auto-community/app.env && sudo chmod 0640 /etc/yolo-auto-community/app.env
sudo cp deploy/systemd/yolo-auto-community-app.service /etc/systemd/system/
# Uncomment LoadCredential=vault_master_key:/etc/yolo-auto-community/vault.key in the unit file
sudo systemctl daemon-reload && sudo systemctl enable --now yolo-auto-community-app.service
# Copy deploy/Caddyfile to /etc/caddy/Caddyfile, set PUBLIC_URL in /etc/yolo-auto-community/caddy.env, and reload caddy
```

1. Read the one-time setup code from `/var/lib/yolo-auto-community/router.sqlite.setup` and visit `https://your.domain/setup`.
2. Immediately enroll authenticator TOTP MFA in **Account** (mandatory for all super administrators) and store recovery codes offline.
3. Configure OAuth providers in **Admin > Sign-in**, trusted upstreams/gateway in **Admin > SGLang router** and **Admin > Settings**, global DoS/signup caps in **Admin > Settings**, and monitor **Admin > Moderation** and **Admin > Events**.

## Development & License

Run `npm run cf:typecheck` and `npm run cf:test`. See [AGENTS.md](AGENTS.md), [SECURITY.md](SECURITY.md), and [docs/SECURITY_OPERATIONS.md](docs/SECURITY_OPERATIONS.md).

All original source code in this repository is licensed under [MIT-0 (MIT No Attribution)](LICENSE), provided strictly **AS IS** with no warranty and zero liability. See [NOTICE](NOTICE) for third-party component licenses (Lucide icons, `ws`, and the SGLang gateway patch).
