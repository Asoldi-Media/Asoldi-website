# Client profile contract: `asoldi.brief.profile/1`

Spec of the `profile` block of the delivery-brief (`asoldi.delivery-brief/1`, `lib/delivery-brief/*`, `scripts/schemas/delivery-brief.schema.json`). Docs only in phase P0: no runtime code reads this yet. Like the brief it is append-only: later versions add optional fields and never remove or retype one, and every field is optional for a reader.

Decided by the owner: J-124 (goal category list, approved as written) and J-125 (precedence per data set, see Merge precedence).

## Three data sets

| Set | What | Where it lives | Goes to the client? | Goes to the Maker? |
| --- | --- | --- | --- | --- |
| BUSINESS | What Kundedata (the client platform) shows: company, contact info, hours, socials, positioning | Kundedata stays the client's own store. `lib/client-data-points.js` is the read lens. `profile.business` holds references only, never copies | Yes (it is theirs) | Yes, through facts |
| WEBSITE | What we need to build: goal/CTA, domain, sections, pages, routing, edits, out of scope | `brief.profile.website` | Yes, as the agreed scope | Yes |
| CLIENT-INTERNAL | Who we call, phone, owner name, contact persons, `salesRead` (the sales rep's private read of the client) | Hub only, `client.internalProfile`. Never a part of the brief | Never. Kept out of every client-facing view, portal, email and export | Never. The brief builder strips it and a test must prove that |

Field paths below are `<set>.<field>`: `website.*`, `business.*`, `internal.*`.

## Field list

This table is the source of truth for `lib/workshop-guide/question-bank.json` and the fixtures (`scripts/client-profile-spec.test.mjs` parses the first backticked cell of each row).

| Field path | Type | Maps from / to (current fields) |
| --- | --- | --- |
| `website.goal.category` | enum, see below | new. Seeds from nothing today (CTA is free text only). Maps to Maker `tier-policy.json` primaryCtaIntent |
| `website.goal.text` | string | client-data-points `main-cta` (`bank.websiteCreatorQuestions.mainCtaText`, `primaryAction`); QuickFill `mainCtaText`; also `website-goal` (`bank.businessCard.websiteGoal`) as free-text seed |
| `website.goal.url` | string (url, tel:, mailto: or path) | client-data-points `main-cta-url` (`mainCtaUrl`); QuickFill `mainCtaUrl` |
| `website.domain.name` | string | `lib/domain-setup.js` (kundedataDomain); the developer card. Not in client-data-points on purpose |
| `website.domain.status` | enum `none` \| `own` \| `to-buy` \| `transfer` \| `connected` | `lib/domain-setup.js` status |
| `website.sections` | list of `{route, sectionKind, action keep\|drop\|custom, note}` | to QuickFill `customSections` (action custom); from brief directives scope=section (assemble.js) |
| `website.pages.important` | list of route strings | from directives scope=page kind=keep/change; seeds client-data-points `wanted-pages` |
| `website.pages.new` | list of `{title, route, cloneFrom}` | to QuickFill `wantedPages`; from directives scope=page kind=add |
| `website.routing.nav` | list of `{label, route, parent?}` | from directives scope=site about navigation; to dev-agent `setNav` |
| `website.edits` | list of `{kind media\|text\|link\|product, target, ask, mediaId?}` | from directives scope=element; to dev-agent `setText`, `setMedia`, `setLink` |
| `website.outOfScope` | list of strings | brief `outOfScope[]` (projectItem); dev-agent `needs-human` |
| `business.companyName` | reference to facts | client-data-points `business-name`; facts `identity.brandName` |
| `business.industry` | reference | `industry`; QuickFill `industry` |
| `business.orgNumber` | reference | `org-number`; facts `identity.orgNumber` |
| `business.email` | reference | `company-email`; facts `contact.email` |
| `business.phone` | reference | `phone`; facts `contact.phone` |
| `business.address` | reference | `address`, `town`; facts `contact.address`, `contact.town`, `contact.addressVisibility`, `contact.serviceArea` |
| `business.openingHours` | reference | `opening-hours`; facts `contact.openingHours` |
| `business.socials` | reference | `instagram`, `facebook`, `social-links`; facts `socials.*` |
| `business.businessWhat` | reference | `business-what`; facts `positioning.businessWhat` |
| `business.audience` | reference | `target-audience`; facts `positioning.audience` |
| `business.tone` | reference | `tone`; facts `positioning.toneOfVoice` |
| `business.language` | reference | `language` |
| `internal.callNumber` | string | sales card (`sales-clients.json`) phone; MyPhoner number |
| `internal.ownerName` | string | sales card contact name; `client.contactName` |
| `internal.contactPersons` | list of `{name, role, phone?, email?}` | sales card; Ansatte are public staff and are NOT the same list |
| `internal.salesRead` | string | sales card notes; `client.clientBrief` (Infokort) |

A `business.*` value is a reference `{ref: "facts.contact.email"}` or `{kundedata: "company-email"}`. The value is read live, never copied, so Kundedata stays the single store.

## Shape

```json
{
  "profile": {
    "schema": "asoldi.brief.profile/1",
    "website": {
      "goal": { "category": "call", "text": "Ring oss", "url": "tel:+4700000000" },
      "domain": { "name": "example.no", "status": "own" },
      "sections": [{ "route": "/", "sectionKind": "reviews", "action": "keep", "note": "" }],
      "pages": { "important": ["/", "/tjenester"], "new": [{ "title": "Priser", "route": "/priser", "cloneFrom": "/tjenester" }] },
      "routing": { "nav": [{ "label": "Tjenester", "route": "/tjenester" }] },
      "edits": [{ "kind": "text", "target": "/ hero", "ask": "Ny overskrift" }],
      "outOfScope": []
    },
    "business": { "email": { "ref": "facts.contact.email" } },
    "fieldStatus": { "website.goal.category": "filled" },
    "setBy": { "website.goal.category": "admin:anna" }
  }
}
```

`internal` is never inside `brief.profile` that leaves the hub.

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
| `source.kind` and `factSource.kind` | transcript, client, admin, scrape, offer, plan | `card` (sales card) and `template` (Template Maker ClientAnalysis seed, confidence at most 0.3, no contact data) |
| new field `setBy` | none | string pattern `^(ai:[a-z0-9-]+@[0-9a-f]{4,64}\|admin:.+\|client)$` |
| `profile.fieldStatus` values | none | filled, open, conflict |

`PURPOSE_RANK` in `reduce.js` today is iteration 4, workshop 3, demo 2, sales 1. `booker` gets 0.

## Merge precedence

workshop > sales > booker (and admin review or client confirmation above all). Order is by `PURPOSE_RANK`, then confidence, then time.

- The losing value is kept with status `superseded`.
- If the values disagree materially, the field becomes `fieldStatus=conflict` and an `openQuestion{path, candidates}` is added, unless the winner is a workshop source or an admin review. Then the winner stands, with no conflict.
- `template` and `card` seeds rank below `booker`. They never create a conflict; they are replaced.
- Disagreement is judged per field with the existing word-Jaccard 0.7 rule for text, and by exact match for enums, urls and domains.

### Precedence per data set (owner decision J-125)

| Data set | Winner on disagreement |
| --- | --- |
| WEBSITE (goal, sections, pages, routing, edits) | The workshop wins. Order stays workshop > sales > booker |
| BUSINESS contact facts (email, phone, address, opening hours, socials, company data) | The portal / Kundedata wins over any meeting source |
| CLIENT-INTERNAL | Staff entries only. No portal source exists |

Every disagreement still becomes an `openQuestion{path, candidates}` with `fieldStatus=conflict`, even when a winner is picked. The guide shows it as a conflict line with both values and their sources; the winner is the value used until staff settle it. This replaces the earlier "unless the winner is a workshop or admin review" exception for conflicts: an admin review closes the question, but the line is still shown once.

## Goal category (owner decision J-124)

Enum: `contact | call | book | quote | buy | visit | lead-capture | portal | learn | other`.

| goal.category | Maker primaryCtaIntent (`tier-policy.json`) |
| --- | --- |
| contact | contact |
| call | call |
| book | book |
| quote | quote |
| buy | buy (tier 3; tier 1-2 sites cannot use it) |
| visit | contact (route/map and opening hours; no own intent today) |
| lead-capture | contact (form or newsletter; no own intent today) |
| portal | primary (links out to the client's portal) |
| learn | learn |
| other | primary (needs a human) |

The enum is approved as written (J-124), with free text `goal.text` and `goal.url`. `visit` and `lead-capture` map to the `contact` intent because the Maker has no own intent for them. The workshop guide asks or confirms every field; the portal is an extra channel, never a reason to skip.

## Unsure / open in this spec

- Exact `domain.status` values (taken from the plan's wording, not from `domain-setup.js`; check in P1).
- `business.*` as references versus a flat read-only mirror.
- Where `internal` is persisted (assumed `client.internalProfile` in the hub).
