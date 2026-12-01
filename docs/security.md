# Hub security: secrets, tokens, public-repo hygiene

This repo is public. Treat everything ever committed as published: the fix for a committed
secret is rotation, not a history rewrite. Secrets live in env (Hostinger panel, read only by
code) or on the hub data disk (`~/.asoldi-website-data`, which survives git deploys). No
change here needs a new Hostinger env variable.

## Secrets on the data disk

| File (under the data dir) | Holds | Made by |
|---|---|---|
| `secrets/admin-secret` | token signing secret, used when `ADMIN_SECRET` is unset, shorter than 16 characters or a known public default; rotatable from the Security card | `lib/auth-hardening.js` `createHubSecretHolder` |
| `secrets/maker-callback-token` | Maker callback token when no env token is set; rotatable from the Security card | `server.js` `getMakerCallbackToken` |
| `secrets/initial-admin-password` | first admin password on an empty install | `ensureAdminExists` |
| `secrets/webhooks.json` | Fireflies webhook signing secret and URL token | `data/webhook-secrets.js` |
| `secrets/email-unsub-key`, `secrets/email-webhook-token` | unsubscribe link key and e-mail webhook token | `data/email-store.js` |
| `secrets/email-secrets.json` | a pasted e-mail provider key and per-site keys (written only by a paste, never made by the store) | `data/email-store.js` |
| `security-settings.json` | max token age, `revokedBefore` per class, one-time `migrations`, `loginTrustedHops`, persisted `counters` (Maker refusals) | `data/security-settings.js` |
| `maker-hosts.json` | one row per Maker host: label, scopes, the sha256 of its token (never the token), `lastSeenAt`, `revokedAt`, heartbeat fields | `data/maker-hosts.js` |
| `site-credentials/` | `credentials.json` (per site id the sha256 of its site credential, never the value), `nonces.json` (used enrollment nonces), `audit.json`, `settings.json` (the enrollment switch, off by default) | `lib/site-credentials.js` |
| `token-revocations.json` | per-user token versions ("log out everywhere") | `data/security-settings.js` |

The generated secrets under `secrets/` (`admin-secret`, `maker-callback-token`,
`initial-admin-password`, the e-mail keys, `webhooks.json`) are read and made through one store, `data/secret-store.js`. `data/email-store.js`
writes `email-secrets.json` and its suppressions marker itself, and a rotation replaces its file
under the file's lock. The store reads a secret from where it is (a caller can name older
locations too) and makes a new one only when no file exists: written to a temp file and hard-linked into place (or created with `wx`), mode 0600,
so two processes booting together end with the same secret. A file that exists but cannot be read,
or holds no usable value, is never replaced or moved: the store refuses (`ESECRET_UNUSABLE`), a
signing secret holder then signs with a value kept in memory until the file is usable again or an
admin rotates it (the Security status lists it under `secretsMemoryOnly` meanwhile), and a damaged
`webhooks.json` waits for a rotation (the webhook status says `damaged: true`, and reveal answers
503 with "rotate to replace it" instead of "not writable"). Making a secret is logged
(path only). Permissions are best effort and never stop the hub: `icacls` on Windows, `chmod`
elsewhere. The other files in this table are created in one step too (temp file + hard link or
rename). The `secrets/` folder is 0700 on Linux; on Windows
(PC2 LAN hub, local dev) its ACL is reset to the account running the hub, with no inherited
entries, and every file inside inherits that one entry (`data/private-dir.js`). Changes to
`webhooks.json`, `security-settings.json` and `token-revocations.json` are a read-modify-write
on a fresh read under a short lock file (`<file>.lock`), so a change made by another hub
process a moment earlier is never lost (for example a rotation undone by a stale cache).
Status pages report the source of a secret, never the value.

## Rotating the disk secrets (no FTP, no deploy)

Admin → Manage clients → Security → **Rotate secrets** makes a new value on the data disk:

| Action | Route (admin token) | Effect |
|---|---|---|
| Make a new signing secret | `POST /api/admin/security/signing-secret/rotate` | `secrets/admin-secret` is replaced. Every admin, staff and client portal token, and any Google sign-in that is half-way (OAuth state), is refused at once. The admin who pressed it gets a fresh token. |
| Make a new Maker token | `POST /api/admin/security/maker-callback-token/rotate` | `secrets/maker-callback-token` is replaced and shown on the card (`callbackToken`, no-store); an admin can read the current token again with `GET /api/admin/system/maker-callback-token`. Paste it into the Maker `.env` as `WEBSITE_MAKER_STATUS_CALLBACK_TOKEN` and `SALES_MAKER_STATUS_CALLBACK_TOKEN`. Callbacks and preview pushes with the old token get 401, also from runs that were started with it. |

- Both need the admin's current password (`currentPassword`; wrong passwords count toward the
  login limits, and the right one clears the count for that address, as a sign-in does) and the
  typed word `ROTER` (`confirm`).
- Only the hub admin (`admin.json`) can rotate. Any other admin token (one that carries a
  `users.json` user id, or names another username) gets 403 with code `hub-admin-only` and a
  Norwegian message, before any password check, and the refusal counts toward no login limit.
  Such a user cannot confirm with their own password: the rotation answer signs a fresh hub
  admin token for the caller, and the hub admin's password is the one that guards the secrets.
- When the env value wins (`ADMIN_SECRET` of 16+ characters that is not a known default, or
  `WEBSITE_MAKER_STATUS_CALLBACK_TOKEN` / `SALES_MAKER_STATUS_CALLBACK_TOKEN`), the route answers
  409 with a Norwegian explanation and changes nothing: rotate the env value where it is set.
- The new value is written to a temp file and renamed over the old one under the file's lock.
  This process uses it at once; other hub processes re-read the file at most a second later
  (`lib/auth-hardening.js` `createHubSecretHolder`), so old tokens stop everywhere within about
  a second. A token or callback that does not match makes a process re-read the file once
  (`checkWithFreshSecret`, at most ten reads a second), so the fresh admin token and the new
  Maker token work in every process at once. Sign-ins and Google sign-in starts re-read the file
  before they sign (same limit), so no process signs with a replaced secret. A damaged or
  missing file never replaces a good value in memory. `HUB_SECRET_REFRESH_MS` changes the
  one-second interval; only tests set it. The interval runs on a monotonic clock, so a step of
  the server's wall clock (an NTP correction, for example) never delays a re-read.
- Audit: `security-settings.json` `secretRotations.<name>` = `{ at, by }` (the latest, shown on
  the card) and `secretRotationHistory` (the last 50 rotations of either, newest first, as
  `{ name, at, by }`), the counters `admin-secret-rotated` / `maker-callback-token-rotated`
  (in memory), and a `[security]` log line. No value is ever logged or stored outside
  `secrets/`. If the record cannot be written, the rotation still answers 200 with the new token
  and `auditSaved: false`, and the error is logged.

## Maker hosts (per-host tokens)

Every Website Maker install can get its own token, so one Maker can be revoked or limited to some
scopes without touching the others (`lib/maker-auth.js`, `data/maker-hosts.js`). Superadmin →
System safety → **Maker hosts** lists, creates and revokes them:

| Route (admin token) | Effect |
|---|---|
| `GET /api/admin/maker-hosts` | hosts without hashes, `hostsFile` (`missing`, `ok` or `unreadable`), the scopes, the legacy token source, refusal counters |
| `POST /api/admin/maker-hosts` `{ label, scopes? }` | 201 `{ hostId, token }`, no-store. The token (`mkr_<hex>_<43 chars>`) is shown only in this answer; the file keeps its sha256 |
| `DELETE /api/admin/maker-hosts/:hostId` | revoke: that token gets 401 from now on, even when the request also carries the legacy token (in other hub processes within a second) |
| `GET /api/admin/maker-hosts/access-log` | Maker access log rows (ids only) |

Scopes: `callback` (`maker-status-callback`, including the run spend event `run.ai.spend` and the
Maker delivery events), `preview-push` (`maker-preview-push`), `client-bundle`
(`/api/internal/maker/client-bundle`), `jobs` (`/api/maker/*`, and Maker access to
`/api/hub/sites/:id/cms-spec` once `cmsSpec.makerAccess` is on, docs/cms-feature-tree.md) and
`sales-read` (read only: `GET /api/admin/sales`, which then answers with the client rows alone, and
`GET /api/admin/sales/:id/preview-files`; every other admin route refuses the token, and the legacy
token never passes there). A host created before `sales-read` existed lacks it and gets 403
`maker-scope` on those two routes until a new host is created. A new host gets all five unless the
admin picks fewer. Only hosts created after `sales-read` exists have it: the owner creates a new host and replaces the Maker's host token to use the two reads, and a rollback to a build without the scope drops it on the next hosts-file write. With no host configured the two routes answer staff and anonymous callers as before; a caller that sends a host-shaped token header is still refused with 401, but that refusal now carries `Cache-Control: no-store` and is counted in the Maker rejection counters. A client bundle sent through the status callback
(`run.client-bundle.updated`) is the same portal write as the client-bundle route, so a host token
needs both `callback` and `client-bundle` for it (403 `maker-scope` otherwise); the legacy token
carries no scopes.

How a Maker request is checked (`verifyMakerRequest`, never open when nothing is configured):

1. A host token in `x-maker-host-token` (or in the legacy headers): sha256 match (constant-time),
   not revoked, scope allowed. A known host whose token is revoked or lacks the scope is refused
   here, whatever else the request carries: the legacy token and the API key never stand in for
   it. Every Maker with a host token also sends the legacy run token, so without this rule a
   revoke or a narrower scope would change nothing for it. A host id the hub does not know (for
   example after `maker-hosts.json` was restored from an older backup) or a wrong secret is not
   final: the next steps still apply.
2. `x-sales-callback-token` / `x-maker-callback-token` equal to the legacy Maker token
   (`WEBSITE_MAKER_STATUS_CALLBACK_TOKEN` / `SALES_MAKER_STATUS_CALLBACK_TOKEN`, else
   `secrets/maker-callback-token`). Runs started by the hub carry this token, so it keeps working
   beside host tokens.
3. Preview push only: `x-api-key` equal to `WEBSITE_MAKER_API_KEY`.

The legacy token is not tied to a host: a request that carries only the legacy token is still
accepted, whoever sends it, until the token is rotated (Security card). After revoking a host
you no longer use, rotate the legacy token as well; Makers with a valid host token keep working
through the rotation, because their host token is checked first.

`makerAuth.checkMakerRequest(req, { scope })` (`lib/maker-auth.js`) is the same check as a yes/no,
with the same counters, for code that answers the refusal itself.

A missing or wrong credential gets 401, a valid host token without the scope 403. A request
from a host stamps `lastSeenAt` at most every 5 minutes. Refusals are counted in memory
(`maker-callback-rejected`, `maker-callback-missing-token`) and in `security-settings.json`
`counters.makerRejected` by reason (written at most every 30 seconds; never a token). A host
token that keeps failing (more than 20 times in 10 minutes, keyed on a hash of its first
characters, because `req.ip` is the hosting proxy) gets 429 instead of 401. A legacy token or API
key that keeps failing (for example the old run token of runs created before a rotation) keeps
getting 401, which the Maker's own fallbacks act on; a request without any credential always gets
a plain 401, and a valid credential is never refused because another one fails. More than 30
refusals in 10 minutes across all requests counts one `maker-auth-failure-alert` (and
`counters.makerFailureAlerts`) per window.

Anyone can send refused requests, so the failure limiter does a fixed amount of work per request
and holds bounded memory: only host-shaped tokens get per-key state, at most 2000 keys (the key
that failed longest ago is dropped first) with at most 21 time stamps each, and the window-wide
count lives in ten fixed one-minute slices. The cleaned host rows are kept per version of
`maker-hosts.json`, so checking an unknown host token does not rebuild them.

When `maker-hosts.json` exists but cannot be read (not JSON, no `hosts` list, or a row that does
not validate), the hub treats it as holding no hosts for checks and refuses every write to it
(create, revoke, `lastSeenAt`, heartbeat fields) with `maker-hosts-unreadable`, so no row is lost.
The admin list shows `hostsFile: 'unreadable'`. Until the file is fixed or restored, host tokens
are not accepted, and a Maker that also sends the legacy token (a revoked one included) gets in
through that token; rotate it if that matters.

The Maker side puts the token in its `.env`: `MAKER_HUB_TOKEN` for this hub on asoldi.com,
`MAKER_LOCAL_HUB_TOKEN` for a local hub (website-maker `scripts/security/provision-maker-host.mjs`
creates the host through this API and writes the variable without printing it). The Maker
container must then be recreated, not only restarted, to read the new value.

Host heartbeat (`POST /api/maker/hosts/heartbeat`, a host token with the `jobs` scope; the
legacy token gets 403 because it names no host): stores `runIds`, `capabilities.handlers` (known
job kinds only), `version` and `makerPort` in `maker-hosts.json` only when a value changed, and
the heartbeat time and count in `delivery-hot/host-heartbeats.json` (at most one write a
minute). The answer is `{ pollAfterMs, hubCapabilities, hubLoopLastTickAt }`.

Client data for a Maker (`lib/maker-host-meta.js` `makerClientAccess`, for the
`/api/maker/clients/:id/*` routes): a host may read a client's data only when a live job for that
client is routed to it or one of the run ids it reports is the client's run. Everything else,
unknown clients included, gets the same 403. Every decision is appended to
`maker-access-log/<YYYY-MM>.jsonl` with ids only; month files older than 12 months are dropped.
Those client routes (brief, transcripts, link-run) are not mounted yet: whoever adds them mounts
`requireMakerHost('jobs', { hostOnly: true })` and then `makerClientAccess` on each of them.
Until then `hubCapabilities` is empty and `hubLoopLastTickAt` stays null (nothing writes
`delivery-hot/loop-health.json` yet).

## Client CMS admin password (set from the hub)

`PUT /api/hub/sites/:id/client-admin` refuses a new password that is shorter than 8 characters
(spaces at the ends do not count), longer than 1024 (the longest the CMS sign-in accepts) or a
known default (`changeme`, `admin`, `password`, `passord`, `12345678` …), with a Norwegian
400 message that the admin dialog shows. The rule is `lib/client-admin-password.js` (the same as
the CMS); `data/hub.js` only re-exports it. `PUT /api/hub/sites/:id` never sets the password
hash or the sync flag.

## Login tokens

- Signed with HMAC-SHA256, compared in constant time.
- Max age: `AUTH_TOKEN_MAX_AGE_DAYS` env if set, else `security-settings.json`, else 30 days.
- Each token carries the user's token version (`tv`). A password change, role change,
  deactivation, deletion or "Logg ut overalt" (client portal → Innstillinger → Konto) bumps it,
  so every older token for that user is refused.
- The hub admin (`admin.json`) works the same way: changing the admin password logs the admin
  out on every device (old and new username); the browser that changed it gets a fresh token.
- One-time boot migration `adminSessionReset2026_10`, a reset of admin and staff sessions:
  the first boot of this code sets `revokedBefore.admin` and `revokedBefore.staff` to the boot
  time and records the migration. Admin and staff sign in again once (the Maker re-logs in on
  its own); client portal sessions are not touched. It runs exactly once per data dir, also when
  several processes boot together, and never moves a later cutoff backwards.
- Admin → Manage clients → Security can log out all clients, all staff, all admins (the admin
  pressing it gets a fresh token) or everyone.
- Sign-in attempts (admin, staff and client portal sign-ins, the password re-check of a
  rotation, and the current password of an admin password change) are counted per 15 minutes
  under three keys (`lib/auth-hardening.js` `createLoginLimiter`, the same structure as the
  client CMS 2.2):

  | Key | Counts | Limit |
  |---|---|---|
  | `p:` | one account from one client address | 10 |
  | `a:` | one account from every address | 100 |
  | `i:` | one client address, every account | 50 |

  A sign-in is refused with 429 while any of its three keys is full. So the right password from
  an address that is not blocked by its own `p:` or `i:` key gets in while the account's `a:` key
  is under 100: failures from other addresses cannot keep an account out on their own.
- An attempt is counted when it starts, before the password check (`beginLogin`, no await in
  between), so requests sent at the same moment cannot all pass a limit before the first wrong
  password lands. At most 2 password checks run at once per account and per address; another
  attempt meanwhile gets 429 with `Retry-After: 1`. So a burst of sign-in attempts against one
  account can delay that account's right password by about a second: it gets 429 with
  `Retry-After: 1`, and the retry gets in. A wrong password keeps the attempt counted.
  The right one takes it back and clears the `p:` key of that account and address; the `a:`
  and `i:` keys keep their other attempts. A request that ends without a verdict (an error, a
  closed connection) counts as a wrong password, and a check still running after 10 seconds
  stops holding its place.
- Accounts are kept as short hashes and the table holds at most 10 000 keys; when it is full,
  keys of accounts that do not exist in `admin.json` / `users.json` go first, then address keys,
  and keys of real accounts stay for their whole window (`lib/login-limits.js`). The counts live
  in memory per hub process: a restart clears them, and with several hub processes each one
  counts on its own (the limits are then per process).
- The address is the right-most `X-Forwarded-For` entry that is not an internal proxy address
  (`lib/auth-hardening.js` `readClientAddress`): the left entries come from the client, so
  changing them does not reset the count.
- Which source the limits use is logged once per process for each kind of source
  (`[security] login limits count each client by X-Forwarded-For entry 1 from the right …`,
  never an address). `GET /api/admin/system/security` adds `loginAddressMode` (the most common
  source of the last hour: `forwarded`, `forwarded-internal`, `socket`, or `none`) and
  `loginAddresses` (`distinctLastHour`, `attemptsLastHour`, `modesLastHour`, and `hopFromRight`
  and `peer` of the latest attempt, `trustedHops`, and `processId` / `processStartedAt`); the
  Security card shows it in one line. These figures belong to the hub process that answered the
  request, like the counts. Addresses are kept only as short hashes, for an hour. Many attempts
  with `distinctLastHour` 1 mean every client reaches the hub through one public proxy (a CDN in
  front of the hosting proxy, for example), so all of them share one per-address count.
- After a deploy, expect `loginAddressMode` `forwarded` with `peer` `internal`: the hosting proxy
  connects from an internal address and appends the client's address. `peer` `public` with
  `forwarded` means the hub is reached from a public address that sends `X-Forwarded-For`, so the
  counted entry may be written by the client; the Security card then warns, and the proxy in
  front of the hub needs checking.
- Then `PUT /api/admin/security/login-address` with `{ "trustedHops": 2 }` (1 to 5; `null` is
  the default, 1) and the hub admin's `currentPassword` (see the Security card bullet below)
  makes the limits count the second public entry from the right. Raise it only
  when every request passes that many public proxies: a request that skips one decides which
  entry it is counted by. The value is `security-settings.json` `loginTrustedHops`, and every
  hub process reads it within a second.
- The same setting decides the address for every address-keyed limit on a public route: visitor
  forms, analytics collect and commerce, heartbeats, site credential enrollment and the CMS
  sign-in redeem (`lib/client-address.js`, the same rule as above). So with a CDN in front of the
  hosting proxy, `{ "trustedHops": 2 }` also stops those limits from counting every visitor
  behind the CDN as one address. The value comes from the same cache of `security-settings.json`
  as the sign-in limits: each hub process checks the file (one stat) at most once a second and
  reads it again only when it has changed.
- The Security card sets it with **Set trusted proxy hops**. Like a rotation, it needs the hub
  admin's current password (`currentPassword`): any other admin token gets 403 `hub-admin-only`
  before any password check and counts toward no login limit, and a wrong or missing password
  gets 401 and counts toward the login limits like a failed sign-in. A value that is not 1 to 5
  or `null` gets 400 before the password check.
- Tokens are stamped with the user's token version from a fresh read of
  `token-revocations.json`, so a login served by one hub process right after a "log out
  everywhere" in another is not refused a second later.
- A data folder that refuses the lock file (no write access) makes a locked write fail within
  a fraction of a second; the boot migration then logs a warning and the hub starts.

Routes (admin token): `GET /api/admin/system/security`, `PUT /api/admin/security/token-settings`,
`PUT /api/admin/security/login-address` (`{trustedHops, currentPassword}`, hub admin only),
`POST /api/admin/security/revoke-tokens` (`{scope}` or `{userId}`). Client token:
`POST /api/client/account/logout-everywhere`.

## Open CMS as Asoldi

`POST /api/hub/sites/:id/cms-sso` (admin token) returns a one-time sign-in link into a client
CMS (`lib/cms-sso.js`). The format follows the CMS version from the site's heartbeats: the newer
of the trusted version (from a heartbeat with the site credential) and the version the last
heartbeat without it reported. The format only decides whether the link works on that CMS:

- CMS 2.2.1 and later, and sites with no reported version: a random 32-byte token. The hub stores
  only its sha256 with the site id, who asked and the expiry (60 s) in
  `<dataDir>/cms-sso/tokens.json` (private folder, locked writes). The CMS checks it with
  `POST /api/cms/sso/redeem` (site key in the `x-site-key` header or the body, `{ token }`
  in the body) before it opens a session. The hub answers `{ ok: true, by }` once, for that
  site only, before expiry; anything else gets the same 401. The site key is compared with
  every site's key, as sha256 digests in constant time and without stopping at a match
  (`findSiteByKeyConstantTime`), so the answer time says nothing about the keys. Calls without a known site key
  are limited per address (30 per 15 minutes), and a known key with a live token of another
  site per site and address (10), with 429 and Retry-After above that. A known key with an
  unknown, used or expired token is not limited: a CMS passes on all its visitors' links from
  one server address, and the tokens cannot be guessed.
- CMS 2.0.0 up to 2.2.0: the earlier token signed with the site key, which those versions
  check themselves.
- CMS 1.x has no Asoldi sign-in: 409.

The link always goes to the site's stored domain over https. The address a CMS reports in its
heartbeat only picks the www or bare spelling of that host; a report for any other host is
ignored and noted in the audit (a loopback domain keeps http, for local runs). A site without a
domain gets 409.

Every link, every successful check and every refusal of a real token (another site's, used or
expired) is recorded in `<dataDir>/cms-sso/audit.json` (last 500 rows: site id, who, format, CMS
version, link origin, result), never the token. Calls without a known key and tokens that were
never issued are only counted in memory and logged at most once a minute.

The client admin password set from the hub follows the same rule as the CMS (see
"Client CMS admin password" above), so a synced admin is never replaced at the CMS's next start.

## Site credential (client CMS → hub)

The site key is a public identifier: the Maker writes it into each site's form HTML
(`/api/client-forms/<siteKey>`). A client CMS proves that a call comes from its own server with a
second value, its site credential (`lib/site-credentials.js`): 32 random bytes the CMS makes once
on its data disk and sends only to its configured hub, in the `x-site-credential` header. The hub
keeps `sha256` of it per site id in `<dataDir>/site-credentials/credentials.json` (private
folder, locked atomic writes), never the value.

**Enrollment** (`POST /api/hub/site-credential/enroll`, `{ siteKey, credential, nonce }`,
client CMS 2.2.2 and 1.7.2):

- Off until a superadmin switches it on (Manage clients → Security → Site credentials), because the
  proof is an outgoing call: 503 `enrollment-off` until then. In safe mode the proof call goes
  through the egress guard like any other.
- The site needs a public domain in the hub (409 `no-domain`; loopback, private and single-label
  hosts do not count).
- The hub asks `https://<stored domain>/api/cms/hub-enroll-proof?nonce=<nonce>` (5 s for the whole
  call, at most two redirects and only to https on the same host or its www twin, same port, path
  and nonce, 4 KB answer cap) and expects `HMAC-SHA256(credential, nonce)`. The CMS answers only
  for a nonce it sent itself in the last two minutes, so a site key holder elsewhere cannot enroll
  a credential of their own.
- Each nonce is accepted once (409 `nonce-used`). Attempts are limited per (site, address) (6 per
  15 minutes; an IPv6 address counts by its /64) and, for unknown site keys, per address (30 per
  15 minutes). An address whose proof for the site failed in the last hour also needs a share of
  20 retries an hour per site; an address without a failed proof never waits for that share, so
  callers who cannot prove anything cannot use up the enrollment of the site's own CMS.
- Proof calls for one site run one at a time. Later callers wait their turn (up to 10 s, then 429
  `enroll-busy` with Retry-After) instead of being turned away.
- A match stores the hash and is audited in `<dataDir>/site-credentials/audit.json` (site id,
  origin, address; never the credential or nonce). A new proof replaces an older credential
  (re-enrollment), which is audited and counted on the Security card, as are refusals and revokes.

**What needs it:**

| Route | Site key alone | With a valid credential |
|---|---|---|
| `/api/hub/shop/*` that move money, change a payee or read payment details (Stripe/PayPal connect, checkout, order, capture, session, invoice, subscription, cancel, refund, disconnect) | 401 `site-credential-required` | allowed |
| `GET /api/hub/shop/status`, `POST /api/hub/shop/document`, `GET /api/hub/analytics`, `POST /api/hub/analytics/commerce` | allowed only for a site that has never enrolled and whose trusted CMS version is 2.0.0 up to 2.2.1 (the versions that call these without a credential); otherwise 401. `/api/hub/shop/status` and `/api/hub/shop/document` also need the shop feature on. The dashboard and its shop summary (`/api/hub/analytics/commerce`) do not, because the dashboard shows the summary for its analytics level whatever the shop feature says. A revoked site stays closed until it enrolls again | allowed |
| `GET /api/hub/analytics?refresh=1` (paid maps refresh) | stored ranking only, with `mapsRefreshSkipped: 'site-credential-required'` | refresh runs |
| `GET /api/hub/analytics/spend` | 401 | allowed |
| `GET /api/hub/site-config` (site key in `x-site-key` or `?site_key=`) | public fields only (with the feature tree switched on, also `featureTree` and `featureEnforcement`) | adds `pendingAdmin`, the client admin contact and, with the feature tree on, `pendingSettings` (docs/cms-feature-tree.md) |
| `GET /api/cms/config` (site key from `CMS_SITE_KEY` or the Host header) | public fields only | – (never admin data) |
| `POST /api/hub/heartbeat` | 30 a minute per (site, address); marks a site that has never enrolled as seen; version, admin address and name kept as `cms.unverified` (shown, not used; the same report within a minute is not written again); `adminApplied` ignored. An enrolled or revoked site is marked as seen only with its credential | acted on (`cms.packageVersion`, `cms.adminUrl`, `cms.lastVerifiedAt`), and the CMS report fields of docs/cms-feature-tree.md (`settingsRevApplied`, feature revs, block counts, migrations) are stored |

A wrong credential on site config or the heartbeat still gets the public answer. Every answer
carries `x-site-credential-status` (`valid`, `missing`, `invalid`, `not-enrolled`,
`unavailable`; a revoked site reads `not-enrolled`), so the CMS knows when to make a new
credential and enroll again. The shop's server notices go to the stored domain over https, like
sign-in links. In the data layer, `getSiteConfig` adds the admin fields and `recordHeartbeat` acts
on a report only when the caller asks for it (`includeAdmin`, `verified`); both are off by default.

A credentials file that exists but cannot be read is never taken as "nobody enrolled": every check
answers `unavailable` (503 where a credential is needed), enrollment and revoke refuse, the event is
counted (`site-credential-store-unreadable`) and logged, and the Security card offers to set the
file aside (`credentials.json.unreadable-<time>`, kept for repair) and start an empty store, after
which enrolled sites enroll again on their own.

Public endpoints stay on the site key, with payload checks and limits per site and address
(`lib/site-public-guards.js`; an IPv6 address counts by its /64). The address is the one the
sign-in limits use, with the same trusted-hop setting (`PUT /api/admin/security/login-address`,
see [Login tokens](#login-tokens); `lib/client-address.js`). A call with the site's valid
credential (the CMS passing on its visitors) is limited per site only, in a bucket of its own that
calls without the credential cannot use up:

- `POST /api/client-forms/:siteKey`: 8 per (site, address) in 10 minutes. Past 120 forms for one
  site in 10 minutes they are still delivered, counted (`client-form-site-busy`) and logged once,
  so callers from many addresses cannot switch a site's form off; 1000 is the hard ceiling that
  protects the owner's inbox and the hub's mail sender. The site's server with its credential has
  600. At most 40 fields, 100 characters per name, 5000 per value, 20 000 in all (413 above).
- `POST /api/hub/analytics/collect`: 120 per (site, address) and 1200 per site a minute (the site's
  server with its credential: 1200 of its own, so others cannot crowd out an enrolled site); at most
  100 events per call, only the fields the CMS stores, with its lengths, and times in the last 35 days.
- `POST /api/hub/analytics/commerce`: the shop summary for the dashboard. Only the CMS server sends
  it (client CMS 2.0.0 and later, from its admin analytics page, through the request helper that adds
  the credential; no browser code calls it), so it also needs the site credential, as in the table
  above: the site key alone works only for a never-enrolled site on a trusted 2.0.0 to 2.2.1.
  20 per (site, address) and 60 per site a minute; only the known summary fields, with bounded
  depth, list length, string length and finite numbers; 64 KB at most (413 above).

**Admin** (admin token): `GET /api/hub/site-credentials` (per site: enrolled or revoked, enrolled
at, proof domain and whether it still matches the stored domain, counts, whether the site key alone
still opens shop status, documents or the dashboard and its shop summary; never a hash; and whether the store can be
read), `PUT /api/hub/site-credentials/settings` (`{ enrollment: 'on' | 'off' }`),
`POST /api/hub/sites/:id/site-credential/revoke` (the site stays closed until its CMS makes a new
credential and enrolls again, which 2.2.2 and 1.7.2 do on their own),
`POST /api/hub/sites/:id/site-credential/reset` (for a site whose CMS went back to a version
without a credential: the row is forgotten, and a 2.0.0–2.2.1 version from the last heartbeat
without a credential becomes the trusted version; money routes still need a credential) and
`POST /api/hub/site-credentials/set-aside-unreadable`. Manage clients shows the state per site,
with Revoke and Reset buttons. Every action is audited and counted.

To correct a site's trusted CMS version by hand (for example right after a deploy, when the last
heartbeat before it left a wrong one): `PUT /api/hub/sites/:id` with
`{"cms":{"packageVersion":"x.y.z"}}` (admin token). The other `cms` fields are kept. The hub has
only `PUT` and `DELETE` on that path; a `PATCH` gets 404.

**Older client CMS versions** send no credential. They keep their public config and liveness. A
never-enrolled shop on 2.0.0 up to 2.2.1 keeps its shop status, documents, dashboard and shop
summary on the site key alone; CMS 1.x never calls those routes. None of them gets a client admin password from the hub
or can use the money routes until it runs 1.7.2 or 2.2.2 and has enrolled. Switch enrollment on
together with the first rollout of 2.2.2 or 1.7.2.

## Fireflies webhook

The old `FIREFLIES_WEBHOOK_SECRET(S)` and `FIREFLIES_WEBHOOK_TOKEN` env values are retired: a
request signed with them, or carrying the old token, gets 401 and is counted. The trusted
secret and token are generated in `secrets/webhooks.json`.

Nothing depends on the webhook: the pull ingest asks the Fireflies API every 60 seconds with
`FIREFLIES_API_KEY` (or `FIREFLIES_API`, the same key under the name used in hPanel), stores
transcripts and links them to clients (see "Fireflies transcript intake" in
[sales-offer-flow.md](sales-offer-flow.md)). For meetings it brings in (started in the last 2
days, with a transcript or summary), `lib/fireflies-pull-followup.js` then does what only the
webhook did: the "recording ready" e-mail, once per meeting through the same
`fireflies-notified.json` claim (a webhook after the paste never sends a second one), and the
copy of video and audio to the data dir before the signed URLs expire. The e-mail waits until
Fireflies has finished the meeting (or 20 minutes), and a failed send is tried again up to five
times, ten minutes apart; downloads are retried with fresh links for two days.

`fireflies-meetings.json` and `fireflies-notified.json` are written with a lock and temp file +
rename (`lib/fireflies-store.js`). A file that does not parse is never replaced by an empty one:
reads use the newest readable backup, the next write rebuilds the file from it and keeps the
unreadable copy as `backups/<file>.unreadable-<time>`, and with no readable backup the write is
refused, the meet-link backfill stops (an empty archive would unlink every recording) and the
owner is e-mailed (`FIREFLIES_ALERT_EMAIL`, default `damian@asoldi.com`, at most every 12 hours).
`fireflies-ingest-state.json` says where the pull left off and holds the owner-alert stamps
(`lastHealthAlertAt`, `lastLiveJoinAlertAt` and one per live-join reason, `archiveEmptyAlertAt`).
It is derived state, so an unreadable one starts over (one 14-day scan, and an owner alert may go out once more) and keeps the
bad copy the same way.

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
  numbers, 8-digit mobile numbers without `+47` (grouped like `9xx xx xxx`, or unbroken when
  quoted on their own or on a line about a phone), fødselsnummer, card numbers. Numbers that look
  like fixtures (`1234`, `0000`, `99887766`) are skipped;
- client names listed one per line in `~/.asoldi-secrets/scan-names.txt` (or `--names <file>`,
  or `SECRET_SCAN_NAMES`), matched as whole words in any case; the file stays outside the repo
  (a tracked names file is an error) and a finding names its line, never the name;
- internal planning words: task and area ids (two capital letters and a number), planning batch
  and branch names, the planning documents' file names. Code, comments, tests, docs and commit
  messages describe the behaviour instead;
- paths for secrets and client data (`.env`, keys, data JSON, transcripts, `docs/daily-logs/`,
  `tmp/`, private fixtures, `*.bak-redact`).

Output names the path, line, rule and env key, retired label or names-file line, never the
value. Lines of any length are scanned (a JSON dump or a minified bundle is one line); every
rule is linear in the line length.

The same scanner runs in website-maker and website-cms. `scripts/security/scan-profile.json`
picks the rules: `public` (this repo and the CMS) uses all of them; `private` (the Maker, whose
fixtures hold real client data by design) checks secrets and secret paths only.

```bash
npm run hooks:install       # once per clone: core.hooksPath=.githooks
npm run scan:secrets        # tracked files, secrets only
npm run scan:public         # tracked files, every rule, counts per rule
npm run scan:ratchet        # tracked files against the offender lists (see below)
node scripts/security/secret-scan.mjs --history --secrets-only   # every commit
node scripts/security/secret-scan.mjs --commits origin/main..HEAD # every message about to ship, merges included
node scripts/security/secret-scan.mjs --workspace <dir>           # a folder without git (exports, copies)
```

- `pre-commit` scans the staged lines; `commit-msg` scans the message (commit messages are
  public too; the e-mail of a `Co-authored-by:` style trailer is skipped). While the committed
  `scripts/security/scan-profile.json` says `public`, `pre-commit` uses the public rules and the
  staged `.secret-scan-allowlist.json` whatever the working tree says, and refuses a staged
  profile that names a weaker one.
- `pre-push` takes the profile and the allowlist from each pushed commit, never from the working
  tree. When the commit the push starts from has the public profile, the public rules apply and
  a pushed profile that names a weaker one is refused.
- Both refuse an allowlist change that lets more than one exact value through: a new `'*'` rule,
  a new glob path, a new entry for a client-data or planning rule (it hides every such finding in
  its file) or a new allowed e-mail domain. `SECRET_SCAN_ALLOWLIST_WIDEN=1` lets such a change
  through on purpose and lists it. An exact value (`emails`, `phones`, `fixtureValues`) or a
  one-file entry for a secret rule (whose hits must still look fake) is not broader. The commit that adds the allowlist file, or a push
  from a commit without one, has nothing to compare with.
- `pre-push` scans every commit being pushed (a secret or a planning word added and removed
  again is still caught, because every pushed commit is published), the lines written while
  resolving a merge (`--cc`), the message of every pushed commit, merge commits included (the
  same check as `--commits` over the pushed range), and the message of a pushed annotated tag,
  then runs `npm test`. A tag or a new branch at a commit that is already on a remote adds no
  commits, so only its tag message is new. `SECRET_SCAN_PLAN_NET_DIFF=1` (or
  `--plan-net-diff`) checks planning words in file lines on the pushed result instead (the diff
  from the remote to the pushed tip); set it only when the planning words of earlier commits in
  the push may become public, because the scan then lets them through and lists each one.
  A push to main deploys asoldi.com, so a failing test blocks it. When the remote
  sha is not in this clone, it scans everything that is on no remote-tracking branch.
  `npm test` runs with a throwaway `APP_DATA_DIR` (removed afterwards) and
  `PERSIST_PRODUCTION_ENV=0`: some older tests fall back to `~/.asoldi-website-data`, which on
  the operator PC is the local hub data. Run `npm test` by hand the same way.
- The diffs are read with `--no-renames` (a file moved into `secrets/` is a new file),
  fixed `a/` `b/` prefixes and `--text`, so `diff.noprefix`, `diff.mnemonicPrefix`,
  `diff.renames` or `diff.relative` in a user's git config cannot change what is scanned.

Test fixtures use `example.com` addresses and values that look fake (`fake`, `test`,
`0000` …). A fixture that must match a secret pattern goes in `.secret-scan-allowlist.json`
with a reason; the scan still reports an allowlisted hit whose value looks real. An entry with
rule `'*'` covers the secret and path rules only: client data and planning words need an entry
that names the rule, on one file (`--ratchet` fails on such an entry with a glob path), or an
exact value. A contact that only some files may hold goes in `fixtureValues` by the sha256 of
the lowercase address or of the 8 national digits, with the path of the one file that needs it;
tests import the value from that file.

After rotating a secret, record the old value so the scan keeps catching it:

```bash
node scripts/security/retire-secret.mjs --label "what it was" --stdin    # value on stdin
node scripts/security/retire-secret.mjs --label "…" --env-file <path> --key NAME
```

### Offender lists

Older files still carry planning words and client data in test fixtures. Two lists hold today's
count per file: `scripts/security/plan-id-offenders.json` and
`scripts/security/client-data-offenders.json`. `scripts/project-docs.test.mjs` (part of
`npm test`) fails when a file that is not listed gets a finding or a listed count grows, and when
a secret or a blocked path is tracked. A lower count passes. Lower the lists after a cleanup:

```bash
node scripts/security/secret-scan.mjs --tracked --ratchet --shrink
```

Never add a file to a list or raise a count; reword the line or move the fixture to an
`example.com` address or a fixture number instead.

### Cleanup scripts

Two deterministic scripts bring the counts down. Both have `--check` (exit 1 when a file would
change) and `--write`, take `--root <dir>` for another checkout or an exported tree, lower their
offender list after `--write`, and change nothing on a second run. Commit their output on its
own, after the merges it applies to.

- `scripts/security/neutralize-plan-ids.mjs` rewords planning words into area words in comments,
  Markdown prose and test titles only. This public script holds only the area words; a more
  precise word per task comes from a JSON file kept outside the public repos (`--words <file>`,
  `PLAN_WORDS_FILE` or `~/.asoldi-secrets/plan-words.json`; a tracked words file is refused,
  and the output depends on the words file used). An id whose words already follow it is dropped
  rather than doubled. It parses JavaScript and TypeScript with the TypeScript
  compiler and refuses a file whose code (names, values, structure) would change. It prints what
  it leaves: values in code, JSON and Markdown code spans (task `owner` fields, assertion
  messages) and ids quoted in comments, which stand for such values, for a separate reviewed
  commit, because those values reach ledger rows, prompts and copies in other repos. It skips the copies of client CMS files listed under `codemodSkip`
  (their sha256 is pinned in `data/cms-feature-tree.meta.json`): reword them in website-cms and
  copy them again with `scripts/sync-cms-feature-tree.mjs`. When it changes files under
  `packages/suite`, restamp the suite manifest with `scripts/sync-suite.mjs` and copy the suite
  to the Maker again.
- `scripts/security/scrub-client-data.mjs` replaces flagged e-mail addresses and phone numbers in
  tests, fixtures, scripts and Markdown with reserved ones. A company domain becomes a neutral
  word on the reserved `.test` domain (a plant name such as `maple.test`); in a file with a
  flagged address on that domain, the domain also changes in URLs, host names and regular
  expressions, and the company name taken from the domain changes to the same word inside
  strings, comments and docs, so a website, its contact address and its business name still
  match. Platform addresses become `<local>@example.com`; local parts keep a role word (`post`,
  `hei`, `booking`) and anything else becomes `person-<hash>`; numbers keep their first digit and
  layout with `0000` fixture digits. Production code, names in code, the scan tools and this doc
  are never changed, and addresses the allowlist keeps (Asoldi's own contacts and placeholders)
  keep their domain. A word that is already used on a `.test` domain in the tree (from an
  earlier cleanup) is never given to another company, so a second run after more merges keeps
  two businesses apart. Files under `scrubExclude` keep their findings on the list. The scrub knows
  only addresses and numbers: it lists by path and line the company names, replaced domains used
  elsewhere and name parts it leaves, and those fixtures still need a synthetic business written
  by hand (org numbers, street addresses and people's names are not touched).
  Run `npm test` on the result before committing it.

### Redacting copies outside the repos

`--redact <dir>` replaces every secret the scan finds under a folder with `<redacted:KEY>`
(the env key name, the retired label or the rule id; a private key goes whole). It is a dry run
that lists what it would replace unless `--apply` is given. `--apply` keeps each changed file's
original once (never overwritten) outside the folder, as
`<backup dir>/<folder>-<hash>/<path>.bak-redact` with the backup dir from `--backup-dir`,
`ASOLDI_REDACT_BACKUPS` or `~/.asoldi-secrets/redact-backups`, so a `git add` in the folder
cannot pick them up. Check the result, then delete the backups, which still hold the values. A
folder that holds one of the env files the known values come from (a repo root or a parent
folder), or the backup dir, is refused; any other env file (`.env`, `.env.*`, `production.env`) is listed
and never changed. Client data and planning words are not touched.

```bash
node scripts/security/secret-scan.mjs --redact <dir>            # dry run
node scripts/security/secret-scan.mjs --redact <dir> --apply    # write; originals go to the backup dir
```

`--workspace` and `--redact` read UTF-8 and UTF-16 text (PowerShell's `>` writes UTF-16 with a
byte-order mark; a redacted UTF-16 file is written back as UTF-16). Other text without NUL bytes,
such as a Windows-1252 or Latin-1 export, is read byte for byte, so a redaction changes only the
values it replaces and every `æ`, `ø` and `å` stays as it was (the cleanup scripts above read and
write files the same way). They print every file or folder they did not read as
`<path>  not scanned: <reason>`: binary files or other encodings, files over the size limit
(64 MiB, `--max-file-bytes N`), symbolic links and junctions (never followed; scan the target
on its own), `.git` (run `--history` in that checkout and look at its `.git/config`),
`node_modules`, folders that cannot be read, and for `--redact` env files and old `.bak-redact`
copies left in the folder. When something was not read and nothing was found, the
exit status is 3, not 0: the folder is not proven clean. Check the listed paths by hand, then
pass `--allow-skipped` to accept them. A folder that does not exist is an error.

## Read-only probe

`scripts/security/probe-hub.mjs` checks a running hub with GET requests only:

| Check | Passes when |
|---|---|
| `dns` | the host resolves over DNS-over-HTTPS (1.1.1.1, then 8.8.8.8); skipped with `--no-doh` |
| `admin-token` | the `--admin-token-file` can be read (only when the flag is given) |
| `health` | `/api/health` answers; with `--expect-prod`, `safeMode` is not on |
| `default-secret-token:*` | a token signed with an old built-in default secret gets 401 |
| `site-config` | `/api/hub/site-config?domain=<--site-domain>` answers 200 with no `passwordHash` / `pendingAdmin` / `clientAdmin`. A 404 fails (it would hide what the body contains), and `--site-domain` is required with `--expect-prod` |
| `recordings` | `/myphoner-recordings/…` without a login gets exactly 401 (a 404 means the staff gate is gone) |
| `fireflies` | the Fireflies API key is present, so the pull ingest runs |
| `counters` | with an admin token: per-hour counts stay under the limits below |

Counter limits per hour: `maker-callback-rejected` 20, `maker-callback-missing-token` 50,
`login-throttled` 50, `fireflies-webhook-retired-credential` 200. The last one is high on
purpose: Fireflies keeps delivering with the retired secret until someone pastes the new one,
so normal meetings show up there.

The connection is pinned to the DoH address, so a filtering resolver cannot hide or redirect
the host; TLS still checks the real host name. When DoH fails, the HTTP checks still run with
the system resolver and the `dns` check fails.

Any failed check (DNS, an unreadable token file, a crash of the probe itself included) writes
`~/.asoldi-probes/alerts/<time>-<host>.json`, e-mails `--email-to` through Resend when
`RESEND_API_KEY` is set, and exits 1. Exit 2 means bad arguments.

```bash
node scripts/security/probe-hub.mjs --target https://asoldi.com --expect-prod \
  --site-domain <a live client domain> \
  --admin-token-file ~/.asoldi-secrets/probe-admin-token --email-to <ops address>
```

Run it from the operator PC every 15 minutes. Task Scheduler (one line, `cmd`):

```bat
schtasks /Create /SC MINUTE /MO 15 /TN "Asoldi probe-hub" /TR "node \"C:\Asoldi\asoldi code\asoldi-website\scripts\security\probe-hub.mjs\" --target https://asoldi.com --expect-prod --site-domain <a live client domain> --admin-token-file %USERPROFILE%\.asoldi-secrets\probe-admin-token --email-to <ops address>"
```

The task needs `RESEND_API_KEY` in its environment for the e-mail. The admin token expires
after the max token age (30 days by default) and on admin revocations; the `counters` check
then fails with HTTP 401, which is the signal to put a fresh token in the file.

## Client data that is not code

Lists with client contact data load from the data disk, for example
`<dataDir>/sales-contact-corrections.json` (see `data/sales-contact-corrections.js`).

The list that used to be bundled in the repo can be restored to a data disk with
`node scripts/export-sales-contact-corrections.mjs [--out <file>]` (default
`~/.asoldi-website-data/sales-contact-corrections.json`). It reads the old module from Git
history (commit `c3c22cf`), refuses any output path inside the repo and prints only the row
count. For asoldi.com, copy the file to the hub data dir by hand. Never commit the output.

## Tests that boot the hub

`scripts/security-boot.test.mjs` starts the real `server.js` and is part of `npm test`, so it
also runs in the `pre-push` hook from the main checkout, where `.env` holds live keys. It is
safe there because the child runs in an empty temp working directory (dotenv reads
`<cwd>/.env`, so it finds nothing), every credential-like env key is set to an empty string
(dotenv never overrides a key that is set), Myphoner reconcile and SSU sync are off, and
`scripts/security/loopback-only-egress.mjs` is preloaded so any connection to a non-loopback
host fails. The test fails if the hub even tries one. A new test that boots the hub must do
the same.
