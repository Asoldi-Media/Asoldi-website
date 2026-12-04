# Client profile contract: `asoldi.brief.profile/1`

Spec of the `profile` block of the delivery-brief (`asoldi.delivery-brief/1`, `lib/delivery-brief/*`, `scripts/schemas/delivery-brief.schema.json`). Docs only in phase P0: no runtime code reads this yet. Like the brief it is append-only: later versions add optional fields and never remove or retype one, and every field is optional for a reader.

Decided by the owner: J-124 (goal category list, approved as written) and J-125 (precedence per data set, see Merge precedence).

## Three data sets

| Set | What | Where it lives | Goes to the client? | Goes to the Maker? |
| --- | --- | --- | --- | --- |
| BUSINESS | What Kundedata (the client platform) shows: company, contact info, hours, socials, positioning | Kundedata stays the client's own store. `lib/client-data-points.js` is the read lens. `profile.business` holds references only, never copies | Yes (it is theirs) | Yes, through facts |
| WEBSITE | What we need to build: goal/CTA, domain, sections, pages, routing, edits, out of scope | `brief.profile.website` | Yes, as the agreed scope | Yes |
| CLIENT-INTERNAL | Who we call, phone, owner name, contact persons, `salesRead` (the sales rep's private read of the client) | Hub only, `client.internalProfile`, a separate record OUTSIDE the brief (see Shape) | Never. Kept out of every client-facing view, portal, email and export | The values `salesRead`, `callNumber` and `contactPersons` never reach the Maker. The owner's name can still appear in meeting speaker names (see Known leak) |

Field paths below are `<set>.<field>`: `website.*`, `business.*`, `internal.*`.

## Field list

This table is the source of truth for `lib/workshop-guide/question-bank.json` and the fixtures (`scripts/client-profile-spec.test.mjs` parses the first backticked cell of each row).

| Field path | Type | Maps from / to (current fields) |
| --- | --- | --- |
| `website.goal.category` | enum, see below | new. Seeds from nothing today (CTA is free text only). Maps to Maker `tier-policy.json` primaryCtaIntent |
| `website.goal.text` | string | client-data-points `main-cta` (`bank.websiteCreatorQuestions.mainCtaText`, `primaryAction`); QuickFill `mainCtaText`; also `website-goal` (`bank.businessCard.websiteGoal`) as free-text seed |
| `website.goal.url` | string (url, tel:, mailto: or path) | client-data-points `main-cta-url` (`mainCtaUrl`); QuickFill `mainCtaUrl` |
| `website.domain.name` | string | `lib/domain-setup.js` (kundedataDomain); the developer card. Not in client-data-points on purpose |
| `website.domain.ownership` | enum `owned` \| `buy` | `lib/domain-setup.js` `normalizeDomainSetup` ownership |
| `website.domain.setup` | enum `''` \| `help-requested` \| `waiting-purchase` \| `nameservers-submitted` | `domainSetup` state (DomainSetupOverlay.tsx, server.js:11672) |
| `website.sections` | list of `{route, sectionKind, action keep\|drop\|custom, note}` | to QuickFill `customSections` (action custom); from brief directives scope=section (assemble.js) |
| `website.pages.important` | list of route strings | from directives scope=page kind=keep/change; seeds client-data-points `wanted-pages` |
| `website.pages.new` | list of `{title, route, cloneFrom}` | to QuickFill `wantedPages`; from directives scope=page kind=add |
| `website.routing.nav` | list of `{label, route, parent?}` | from directives scope=site about navigation; to dev-agent `setNav` |
| `website.edits` | list of `{kind media\|text\|link\|product, target, ask, mediaId?}` | from directives scope=element; to dev-agent `setText`, `setMedia`, `setLink` |
| `website.outOfScope` | list of strings | brief `outOfScope[]` (projectItem); dev-agent `needs-human` |
| `business.companyName` | reference to facts | client-data-points `business-name`; facts `identity.brandName` |
| `business.industry` | reference | Kundedata `industry` (no facts path); QuickFill `industry` |
| `business.orgNumber` | reference | `org-number`; facts `identity.orgNumber` |
| `business.email` | reference | `company-email`; facts `contact.email` |
| `business.phone` | reference | `phone`; facts `contact.phone` |
| `business.address` | reference | `address`, `town`; facts `contact.address`, `contact.town`, `contact.addressVisibility`, `contact.serviceArea` |
| `business.openingHours` | reference | `opening-hours`; facts `contact.openingHours` |
| `business.socials` | reference | `instagram`, `facebook`, `social-links`; facts `socials.*` |
| `business.businessWhat` | reference | `business-what`; facts `positioning.businessWhat`; seeds from `client.clientBrief` |
| `business.audience` | reference | `target-audience`; facts `positioning.audience` |
| `business.tone` | reference | `tone`; facts `positioning.toneOfVoice` |
| `business.language` | reference | `language` |
| `internal.callNumber` | string | sales card (`sales-clients.json`) phone; MyPhoner number. Never appears in `business.phone` |
| `internal.ownerName` | string | sales card contact name; `client.contactName` |
| `internal.contactPersons` | list of `{name, role, phone?, email?}` | sales card; Ansatte are public staff and are NOT the same list |
| `internal.salesRead` | string | sales card `notes` only (`lib/sales-kundekort.js`). NOT `client.clientBrief`: that is the business summary, it feeds the client offer email (`lib/offer-ai.js`), and it seeds `business.businessWhat` instead |

A `business.*` value is a reference `{ref: "facts.contact.email"}` or `{kundedata: "company-email"}`. The value is read live, never copied, so Kundedata stays the single store.

Exclusion: `business.*` refs do NOT use the `client.*` card fallbacks of the Kundedata lens (`lib/client-data-points.js` lines 10-11: `client.contactPhone`, `client.contactEmail`, `client.clientEmail`). Those hold the owner's or sales number and are treated as source `card`, ranked below every meeting. P1 test: no string in the brief equals `internal.callNumber`.

### Domain mapping

| Profile field | From | Note |
| --- | --- | --- |
| `domain.name` | Kundedata domain (`kundedataDomain`, `workshop-needs.js:267`) | Note: `kundedataDomain` ignores `domainSetup.domain`, so P1 must read both |
| `domain.ownership` | `domainSetup.ownership` | `owned` or `buy` |
| `domain.setup` | `domainSetup` state | own field, never merged into ownership |
| `domain.connected` | Maker go-live DNS check only | boolean, never set by a meeting or admin |

## Shape

```json
{
  "profile": {
    "schema": "asoldi.brief.profile/1",
    "website": {
      "goal": { "category": "call", "text": "Ring oss", "url": "tel:+4700000000" },
      "domain": { "name": "example.no", "ownership": "owned", "setup": "", "connected": false },
      "sections": [{ "route": "/", "sectionKind": "reviews", "action": "keep", "note": "" }],
      "pages": { "important": ["/", "/tjenester"], "new": [{ "title": "Priser", "route": "/priser", "cloneFrom": "/tjenester" }] },
      "routing": { "nav": [{ "label": "Tjenester", "route": "/tjenester" }] },
      "edits": [{ "kind": "text", "target": "/ hero", "ask": "Ny overskrift" }],
      "outOfScope": []
    },
    "business": { "email": { "ref": "facts.contact.email" } },
    "fieldStatus": { "website.goal.category": "filled" },
    "setBy": { "website.goal.category": "admin:anna" }
  },
  "internalProfile": {
    "schema": "asoldi.internal.profile/1",
    "internal": { "ownerName": "...", "callNumber": "...", "contactPersons": [], "salesRead": "" },
    "fieldStatus": { "internal.salesRead": "filled" },
    "setBy": { "internal.salesRead": "admin:anna" },
    "conflicts": []
  }
}
```

`profile` is the only part that enters the brief. In `profile`, the keys of `fieldStatus`, `setBy`, `factSources` and `openQuestions[].path` must match `^(website|business)\.`. `internalProfile` is a separate hub record. Internal conflicts live in `internalProfile.conflicts` only and never in the brief's `openQuestions`, because the Maker gets the brief verbatim (`lib/routes/brief-routes.js`). A test must prove that `profile` holds no `internal` key anywhere.

### Known leak (not solved by P0)

Fireflies speaker names already flow into `factSources`, directives and quotes (`assemble.js`), so the owner's name can reach the Maker through meeting speakers. Planned: P1 speaker-to-role redaction in the brief (speaker becomes `client` / `sales` / `developer`).

## fieldStatus

`fieldStatus[fieldPath]` is one of:

- `filled`: a value exists and no unresolved disagreement.
- `open`: no value yet. The workshop guide asks it.
- `conflict`: two or more sources disagree (see merge). An `openQuestion{path, candidates}` exists for it.

Every field in the table has a status; a missing key means `open`. Status is derived at build time by assemble.js, never edited by hand. Lists are `filled` when non-empty, or when an admin or workshop review marked them "none" (`[]` plus `filled`).

## Provenance

- `factSources[<profile path>]` reuses the existing `factSource` (kind, quote, meetingId, purpose, speaker, confidence, status, quoteVerified, reviewedBy). Quotes go through `verify-quotes.js`.
- New `setBy[fieldPath]` says who wrote the current value: `ai:<task>@<promptHash>` (for example `ai:extract-workshop@1a2b3c4d`), an admin id (`admin:<id>`), or `client`.

## Enum additions to the brief schema

| Enum | Today | Adds |
| --- | --- | --- |
| `purpose` | sales, demo, workshop, iteration | `booker` (the booker call) |
| `directive.source` (schema line 470; `assemble.js` sets `source: item.purpose`) | sales, demo, workshop, iteration, admin | `booker` |
| `source.kind` and `factSource.kind` | transcript, client, admin, scrape, offer, plan | `card` (sales card) and `template` (Template Maker ClientAnalysis seed, confidence at most 0.3, no contact data) |
| new field `setBy` | none | string pattern `^(ai:[a-z0-9-]+@[0-9a-f]{4,64}\|admin:.+\|client)$` |
| `profile.fieldStatus` values | none | filled, open, conflict |

`PURPOSE_RANK` in `reduce.js` today is iteration 4, workshop 3, demo 2, sales 1, and unknown purposes fall back to 0 (`|| 0`). `booker` must not tie with those, so it gets an explicit rank of 0.5, below sales and above unknown/`card`/`template`.

## Merge precedence

Order follows `compareByPrecedence` in `reduce.js`: purpose rank, then meeting time, then confidence, then id. Ranks: iteration 4 > workshop 3 > demo 2 > sales 1 > booker 0.5 > unknown/`card`/`template` 0. Admin review or client confirmation sits above all.

- The losing value is kept with status `superseded`.
- If the values disagree materially, the field becomes `fieldStatus=conflict` and an `openQuestion{path, candidates}` is added, always, also when a winner is picked (owner decision J-125, below). An admin review closes the question.
- `template` and `card` seeds rank below `booker`. They are replaced and do not raise a conflict.
- Disagreement is judged per field with the existing word-Jaccard 0.7 rule for text, and by exact match for enums, urls and domains.

### Precedence per data set (owner decision J-125)

| Data set | Winner on disagreement |
| --- | --- |
| WEBSITE (goal, sections, pages, routing, edits) | The workshop wins; iteration (4) is above workshop (3). Order: iteration > workshop > demo > sales > booker |
| BUSINESS contact facts (email, phone, address, opening hours, socials, company data) | The portal / Kundedata wins over any meeting source (iteration, workshop, demo, sales, booker) |
| CLIENT-INTERNAL | Staff entries only. No portal source exists. Conflicts stay in `internalProfile` |

Every disagreement still becomes an `openQuestion{path, candidates}` with `fieldStatus=conflict`, even when a winner is picked. The guide shows it as a conflict line with both values and their sources; the winner is the value used until staff settle it.

## Goal category (owner decision J-124)

Enum: `contact | call | book | quote | buy | visit | lead-capture | portal | learn | other`.

| goal.category | Tier 1-2 primaryCtaIntent | Tier 3 (allows only buy, shop, order, primary) |
| --- | --- | --- |
| contact | contact | primary |
| call | call | primary |
| book | book | primary |
| quote | quote | primary |
| buy | needs-human (`buy` is not allowed on tiers 1-2) | buy |
| visit | contact (no own intent today) | primary |
| lead-capture | contact (no own intent today) | primary |
| portal | primary | primary |
| learn | learn | primary |
| other | primary (needs a human) | primary |

Source: website-maker `lib/dev-agent/tier-policy.json`.

The enum is approved as written (J-124), with free text `goal.text` and `goal.url`. `visit` and `lead-capture` map to the `contact` intent because the Maker has no own intent for them. The workshop guide asks or confirms every field; the portal is an extra channel, never a reason to skip.

## P1 notes

- Test: no string anywhere in the brief equals `internal.callNumber` (guards the `client.contactPhone` fallback).
- Test: `profile` holds no `internal` key; brief `openQuestions` hold no internal path.
- P1: speaker-to-role redaction in the brief (see Known leak).
- `kundedataDomain` ignores `domainSetup.domain`; read both.

## Unsure / open in this spec

- `business.*` as references versus a flat read-only mirror.
- Where `internalProfile` is persisted (assumed `client.internalProfile` in the hub).
- Booker rank 0.5 and the `setBy` pattern are proposals.
