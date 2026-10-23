# Hub security: secrets, tokens, public-repo hygiene

This repo is public. Treat everything ever committed as published: the fix for a committed
secret is rotation, not a history rewrite. Secrets live in env (Hostinger panel, read only by
code) or on the hub data disk (`~/.asoldi-website-data`, which survives git deploys). No
change here needs a new Hostinger env variable.

## Secrets on the data disk

| File (under the data dir) | Holds | Made by |
|---|---|---|
| `secrets/admin-secret` | token signing secret, used when `ADMIN_SECRET` is unset, shorter than 16 characters or a known public default | `lib/auth-hardening.js` `resolveHubSecret` |
| `secrets/maker-callback-token` | Maker callback token when no env token is set | `server.js` `getMakerCallbackToken` |
| `secrets/initial-admin-password` | first admin password on an empty install | `ensureAdminExists` |
| `secrets/webhooks.json` | Fireflies webhook signing secret and URL token | `data/webhook-secrets.js` |
| `security-settings.json` | max token age, `revokedBefore` per class | `data/security-settings.js` |
| `token-revocations.json` | per-user token versions ("log out everywhere") | `data/security-settings.js` |

Files are created in one step (temp file + hard link or rename), mode 0600, so two processes
booting together end with the same secret. Status pages report the source of a secret, never
the value.

## Login tokens

- Signed with HMAC-SHA256, compared in constant time.
- Max age: `AUTH_TOKEN_MAX_AGE_DAYS` env if set, else `security-settings.json`, else 30 days.
- Each token carries the user's token version (`tv`). A password change, role change,
  deactivation, deletion or "Logg ut overalt" (client portal → Innstillinger → Konto) bumps it,
  so every older token for that user is refused.
- Admin → Manage clients → Security can log out all clients, all staff, all admins (the admin
  pressing it gets a fresh token) or everyone.

Routes (admin token): `GET /api/admin/system/security`, `PUT /api/admin/security/token-settings`,
`POST /api/admin/security/revoke-tokens` (`{scope}` or `{userId}`). Client token:
`POST /api/client/account/logout-everywhere`.

## Fireflies webhook

The old `FIREFLIES_WEBHOOK_SECRET(S)` and `FIREFLIES_WEBHOOK_TOKEN` env values are retired: a
request signed with them, or carrying the old token, gets 401 and is counted. The trusted
secret and token are generated in `secrets/webhooks.json`.

Transcripts do not depend on the webhook: the pull ingest asks the Fireflies API every 60
seconds with `FIREFLIES_API_KEY` (or `FIREFLIES_API`, the same key under the name used in
hPanel).

To switch the push webhook to the new secret, whenever convenient:
1. Admin → Manage clients → Security → **Show secret for Fireflies**.
2. In Fireflies: Settings → Developer settings → Webhooks. URL `https://asoldi.com/api/webhooks/fireflies`
   (no `?token=`), secret from step 1.
3. The card shows "Last accepted webhook: data-signature" after the next meeting.
4. Optional: **Turn off ?token= URLs**.

**Make a new secret** rotates it (the previous disk secret stops at once).

## Secret and client-data scan

`scripts/security/secret-scan.mjs` blocks:

- credential patterns (private keys, Anthropic/OpenAI/DeepSeek, Google, GitHub, Brevo, Stripe,
  Resend, Slack, AWS, Supabase keys, service-role JWTs, passwords in URLs);
- any secret-like value from the local `.env` files (this clone, the sibling Maker and CMS
  repos, `~/.asoldi-website-data/production.env`), compared in memory;
- retired secrets: salted hashes in `~/.asoldi-secrets/retired.json` (never in a repo);
- client personal data: e-mail addresses outside `asoldi.com`/`example.*`/test domains, `+47`
  numbers, fødselsnummer, card numbers;
- paths for secrets and client data (`.env`, keys, data JSON, transcripts, `docs/daily-logs/`,
  `tmp/`, private fixtures).

Output names the path, line, rule and env key or retired label, never the value.

```bash
npm run hooks:install       # once per clone: core.hooksPath=.githooks
npm run scan:secrets        # tracked files, secrets only
npm run scan:public         # tracked files, secrets + client data, counts per rule
node scripts/security/secret-scan.mjs --history --secrets-only   # every commit
```

- `pre-commit` scans the staged lines.
- `pre-push` scans every commit being pushed (a secret added and removed again is still
  caught), then runs `npm test`. A push to main deploys asoldi.com, so a failing test blocks it.

Test fixtures use `example.com` addresses and values that look fake (`fake`, `test`,
`0000` …). A fixture that must match a secret pattern goes in `.secret-scan-allowlist.json`
with a reason; the scan still reports an allowlisted hit whose value looks real.

After rotating a secret, record the old value so the scan keeps catching it:

```bash
node scripts/security/retire-secret.mjs --label "what it was" --stdin    # value on stdin
node scripts/security/retire-secret.mjs --label "…" --env-file <path> --key NAME
```

## Read-only probe

`scripts/security/probe-hub.mjs` checks a running hub with GET requests only: health (and
`safeMode` off with `--expect-prod`), a token signed with an old public default secret gets 401,
`/api/hub/site-config?domain=` holds no admin fields, recordings need a login, the Fireflies API
key is present, and (with an admin token) no spike in rejected Maker callbacks, leaked-credential
webhook attempts or throttled logins. The host is resolved over DNS-over-HTTPS and the
connection pinned to that address, so a filtering resolver cannot hide it.

On failure it writes `~/.asoldi-probes/alerts/<time>-<host>.json`, e-mails `--email-to` through
Resend when `RESEND_API_KEY` is set, and exits 1.

```bash
node scripts/security/probe-hub.mjs --target https://asoldi.com --expect-prod   --site-domain <a client domain> --admin-token-file ~/.asoldi-secrets/probe-admin-token --email-to <ops address>
```

Run it from the operator PC every 15 minutes (Task Scheduler or cron), for example:
`schtasks /Create /SC MINUTE /MO 15 /TN "Asoldi probe-hub" /TR "node <repo>scriptssecurityprobe-hub.mjs --target https://asoldi.com --expect-prod"`.

## Client data that is not code

Lists with client contact data load from the data disk, for example
`<dataDir>/sales-contact-corrections.json` (see `data/sales-contact-corrections.js`).
