# Security Operations Runbook

> **Note**: This software is provided "AS IS" under MIT-0 with no warranty or liability. Operators who host a public instance are solely responsible for infrastructure security, moderation, privacy disclosures, and legal compliance on their deployment.

This runbook covers production hardening, backups, credential rotation, connector signing, and incident recovery for a self-hosted Yolo Auto Community community router.

## 1. Trust Boundaries

- **Zero member infrastructure custody**: The central router never accepts, stores, or transmits member SSH private keys or DigitalOcean API tokens. Members run `agent.mjs` and `worker.mjs` locally in their own environment.
- **Strict tenant privacy**: Private endpoints are accessible only to the owner and explicitly invited accounts. Super administrators cannot query, list, attach workers to, or run inference against another user's private endpoint.
- **No admin impersonation**: Super administrators cannot mint login codes for existing claimed accounts. Admin invitations create unclaimed accounts with single-use onboarding codes.
- **Mandatory administrator MFA**: All super administrators must enroll TOTP MFA before any `/api/admin/*` route succeeds. Sensitive operations additionally require step-up re-authentication within 10 minutes.
- **Operator vault scope**: The vault encrypts only operator-owned credentials (OAuth client secrets, trusted upstream keys, gateway credentials) and user TOTP secrets.

## 2. Vault Key Management & Backups

1. **Inject `VAULT_MASTER_KEY` externally** (recommended over an adjacent `.key` file):
   - Generate a 32-byte random hex key offline: `openssl rand -hex 32`.
   - On bare-metal systemd, pass it via `LoadCredential=vault_master_key:/etc/yolo-auto-community/vault.key` (chmod `0600`, `root:root`) or a root-only environment file stored outside `/var/lib/yolo-auto-community/`.
   - On Docker Compose, `./setup.sh` stores `VAULT_MASTER_KEY` in a `0600` `.env` file outside the `app_data` SQLite volume. Back up `.env` separately from database backups.
2. **SQLite Online Backups**:
   - Never copy a live WAL-mode SQLite file directly. On bare-metal Linux, use SQLite online backup:
     ```sh
     sqlite3 /var/lib/yolo-auto-community/router.sqlite ".backup '/var/backups/yolo-auto-community/router-$(date -u +%Y%m%dT%H%M%SZ).sqlite'"
     ```
   - On Docker Compose, snapshot inside the container via `scripts/backup.mjs` (uses SQLite `VACUUM INTO`), copy out, and remove the temp file:
     ```sh
     docker compose exec -T app node scripts/backup.mjs /var/lib/yolo-auto-community/backup.sqlite
     docker compose cp app:/var/lib/yolo-auto-community/backup.sqlite "./router-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
     docker compose exec -T app rm -f /var/lib/yolo-auto-community/backup.sqlite
     ```
   - Store encrypted backups separately from the vault master key. Test restores on a staging VM regularly.

## 3. Signing Connector Releases Offline

To protect GPU hosts against website compromise (supply-chain attacks), sign `public/worker.mjs` and `public/agent.mjs` offline with an Ed25519 key kept completely off the production web server:

```sh
# One-time offline key generation (store release-signing.key offline in a hardware vault)
node scripts/sign-release.mjs keygen release-signing.key release-signing.pub

# Sign current worker.mjs and agent.mjs into public/connector-manifest.json
node scripts/sign-release.mjs sign release-signing.key release-signing.pub

# Verify locally or on a GPU host
node scripts/sign-release.mjs verify release-signing.pub
```

Publish `release-signing.pub` and tagged releases via your signed Git repository so GPU owners can verify binaries independently of the hosted website.

## 4. Credential Rotation Procedures

- **OAuth client secrets**: Rotate in Google/GitHub/Discord console, then update in **Admin > Sign-in** (requires MFA + step-up re-auth). Pending OAuth states are automatically invalidated.
- **Operator SGLang gateway keys**: Update via **Admin > SGLang router > Gateway settings** during a maintenance window after draining workers.
- **Worker & local agent tokens**: Owners rotate tokens individually in **Fleet** or **Local agent**; rotation immediately disconnects active sockets.
- **Lost admin authenticator device (break-glass)**:
  - Bare-metal systemd:
    ```sh
    sudo -u yolo-auto-community env $(cat /etc/yolo-auto-community/app.env | xargs) node /opt/yolo-auto-community/src/account.ts <handle-or-email> --reset-mfa
    ```
  - Docker Compose:
    ```sh
    docker compose exec app node src/account.ts <handle-or-email> --reset-mfa
    ```
  Sign in with the printed 15-minute code, then immediately enroll a new TOTP authenticator in **Account**.

## 5. Incident Response & Emergency Controls

1. **Suspected abusive community endpoint**: Open **Admin > Moderation**, review open abuse reports, and click **Suspend** with a clear reason. Workers are disconnected immediately and the event is logged in `security_events`.
2. **Active abuse wave or vulnerability**: Open **Admin > Settings > Emergency shutdown controls** (requires MFA + step-up re-auth):
   - Toggle **Pause community inference** to immediately halt all community traffic and disconnect all community workers while keeping trusted operator models online.
   - Toggle **Emergency pause: halt all inference** to stop all completions across the site.
   - Toggle **Read-only mode** to freeze new endpoints, keys, and workers.
   - Close public registration or switch to OAuth-only signup in **Admin > Sign-in**.
3. **Community chat & comments moderation**: Reports filed on chat messages or model comments appear in **Admin > Moderation**. MFA-verified super administrators can delete abusive public comments or chat messages directly (every removal is recorded in `security_events`). Chat messages are automatically pruned after 90 days.
4. **Post-incident audit**: Review and export **Admin > Events** (`security_events` table, pruned after 90 days) covering failed auth attempts, signup throttles, worker model mismatches, usage anomalies, and admin actions.
