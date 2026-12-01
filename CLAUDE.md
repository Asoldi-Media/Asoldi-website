# Asoldi website (hub)

asoldi.com: marketing site, client portal (`/kunde`), sales board, developer board, admin, offers, calendar, inbox, Infokort. Superadmin holds CMS **flags only**. CRM JSON and media live on Hostinger disk (`~/.asoldi-website-data`), not in Git.

Sibling repos:

- `../website-maker` — Website Creator (pipeline, publish, CMS hookup)
- `../website-cms` — client CMS source (`server/` + `client/`)

---

## Constraints

**Deploy** is `git push` to `main` on `Asoldi-Media/Asoldi-website`. No zip or archive-upload. No Maker `scripts/hostinger-asoldi-archive-deploy.mjs` on the hub. [DEPLOYMENT.md](DEPLOYMENT.md), [docs/deployment-split.md](docs/deployment-split.md).

**Suite** source is [packages/suite](packages/suite). Sync to Maker with `node scripts/sync-suite.mjs`. [docs/tool-suite.md](docs/tool-suite.md).

**CMS software** is `website-cms`. Fleet roll: Admin → Clients → Maker `POST /api/cms-fleet` (replaces `vendor/client-cms` only).

**`server.js`** is large. Search; do not load the whole file.

**`.env`** is local secrets. Do not commit or print values.

---

## Docs

| Topic | File |
|---|---|
| Disk vs Git | [docs/deployment-split.md](docs/deployment-split.md), [docs/runtime-data.md](docs/runtime-data.md) |
| Sales / offer | [docs/sales-offer-flow.md](docs/sales-offer-flow.md) |
| Inbox bot (stage gate, booking, contracts) | [docs/inbox-bot.md](docs/inbox-bot.md) |
| Client data | [docs/client-data-gathering.md](docs/client-data-gathering.md) |
| Suite | [docs/tool-suite.md](docs/tool-suite.md) |
| Client sites | [docs/CLIENT-SITE-DEPLOYMENT.md](docs/CLIENT-SITE-DEPLOYMENT.md), [docs/cms-contract.md](docs/cms-contract.md) |
| Backlog (30 Sep map, may be stale) | [.cursor-tasks.md](.cursor-tasks.md) |
