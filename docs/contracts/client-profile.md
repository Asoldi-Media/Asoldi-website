# Client profile contract: `asoldi.brief.profile/1`

Spec of the `profile` block of the delivery-brief (`asoldi.delivery-brief/1`, `lib/delivery-brief/*`, `scripts/schemas/delivery-brief.schema.json`). Docs only in phase P0: no runtime code reads this yet. Like the brief it is append-only: later versions add optional fields and never remove or retype one, and every field is optional for a reader.

Decided by the owner: J-124 (goal category list, approved as written) and J-125 (precedence per data set, see Merge precedence).

## Three data sets

| Set | What | Where it lives | Goes to the client? | Goes to the Maker? |
| --- | --- | --- | --- | --- |
| BUSINESS | What Kundedata (the client platform) shows: company, contact info, hours, socials, positioning | Kundedata stays the client's own store. `lib/client-data-points.js` is the read lens. `profile.business` holds references only, never copies | Yes (it is theirs) | Yes, through facts |
| WEBSITE | What we need to build: goal/CTA, domain, sections, pages, routing, edits, out of scope | `brief.profile.website` | Yes, as the agreed scope | Yes |
| CLIENT-INTERNAL | Who we call, phone, owner name, contact persons, `salesRead` (the sales rep's private read of the client) | Hub only, own store `internal-profiles/<clientId>.json`, a separate record OUTSIDE the brief and NOT a key on the sales client record (see Shape) | Never. Kept out of every client-facing view, portal, email and export | The internal values are never written into the brief. `speaker` and follow-up owners are roles, and known names in meeting text are replaced (see Attendee names in meeting data) |

Field paths below are `<set>.<field>`: `website.*`, `business.*`, `internal.*`.

## Field list

This table is the source of truth for `lib/workshop-guide/question-bank.json` and the fixtures (`scripts/client-profile-spec.test.mjs` parses the first backticked cell of each row).

| Field path | Type | Maps from / to (current fields) |
| --- | --- | --- |
| `website.goal.category` | enum, see below | new. Seeds from nothing today (CTA is free text only). Maps to Maker `tier-policy.json` primaryCtaIntent |
| `website.goal.text` | string | client-data-points `main-cta` (`bank.websiteCreatorQuestions.mainCtaText`, `primaryAction`); QuickFill `mainCtaText`; also `website-goal` (`bank.businessCard.websiteGoal`) as free-text seed |
| `website.goal.url` | string (url, tel:, mailto: or path) | client-data-points `main-cta-url` (`mainCtaUrl`); QuickFill `mainCtaUrl` |
| `website.domain.name` | string | `domainSetup.domain` first, then `websiteCreatorQuestions.websiteDomain` (as `BusinessCardSection.tsx:20`); `kundedataDomain` in `lib/workshop-needs.js`. Disagreement between the two is a conflict. Not in client-data-points on purpose |
| `website.domain.ownership` | enum `owned` \| `buy` | `lib/domain-setup.js` `normalizeDomainSetup` ownership |
| `website.domain.setup` | enum `''` \| `help-requested` \| `waiting-purchase` \| `nameservers-submitted` | `domainSetup` state (DomainSetupOverlay.tsx, server.js:11672). `''` means "ikke startet" and counts as filled once an admin confirms it with an explicit `value: ''` |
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
| `business.address` | reference, or an object of several references | `address`, `town`; facts `contact.address`, `contact.town`, `contact.addressVisibility`, `contact.serviceArea` |
| `business.onlineOnly` | reference | facts `contact.onlineOnly` (boolean fact, one path) |
| `business.openingHours` | reference | `opening-hours`; facts `contact.openingHours` |
| `business.socials` | reference, or an object of several references | `instagram`, `facebook`, `social-links`; facts `socials.*` |
| `business.businessWhat` | reference | `business-what`; facts `positioning.businessWhat`; seeds from `client.clientBrief` |
| `business.audience` | reference | `target-audience`; facts `positioning.audience` |
| `business.tone` | reference | `tone`; facts `positioning.toneOfVoice` |
| `business.language` | reference | `{ref: "facts.language"}` where facts carry it; Kundedata `language` otherwise |
| `internal.callNumber` | string | sales card (`sales-clients.json`) phone; MyPhoner number. Never enters `business.*` from a card, MyPhoner or booker source (see Exclusion) |
| `internal.ownerName` | string | sales card contact name; `client.contactPerson` (falls back to `client.contactName`) |
| `internal.contactPersons` | list of `{name, role, phone?, email?}` | sales card; Ansatte are public staff and are NOT the same list |
| `internal.salesRead` | string | sales card `notes` only (`lib/sales-kundekort.js`). NOT `client.clientBrief`: that is the business summary, it feeds the client offer email (`lib/offer-ai.js`), and it seeds `business.businessWhat` instead |

The enum fields (`website.goal.category`, `website.domain.ownership`, `website.domain.setup`) take only the schema's values, and `website.domain.name` only a valid domain name (checked in its ASCII form, so "frisør-kari.no" is valid and stays as written): a meeting value outside the list (or free text, a bare name) is no candidate, and a field without a listed value stays open, so the brief always validates.

A `business.*` value is a reference `{ref: "facts.contact.email"}` or `{kundedata: "company-email"}`. The value is read live, never copied, so Kundedata stays the single store. A field that spans several facts (`business.address`, `business.socials`) may hold an object of several refs, for example `business.address` = `{address: {ref: "facts.contact.address"}, town: {ref: "facts.contact.town"}, addressVisibility: {ref: "facts.contact.addressVisibility"}, serviceArea: {ref: "facts.contact.serviceArea"}}`.

Who can resolve what: refs the Maker must resolve are `facts.*` refs only. `{kundedata: "<id>"}` refs are hub-only: the Maker treats them as unresolved. Where facts carry the value, prefer the `facts.*` ref (for example `business.language` -> `{ref: "facts.language"}`).

Exclusion: `business.*` refs do NOT use the `client.*` card fallbacks of the Kundedata lens (`lib/client-data-points.js` lines 10-11: `client.contactPhone`, `client.contactEmail`, `client.clientEmail`). Those hold the owner's or sales number and are treated as source `card`, ranked below every meeting.

Source-based rule: phone values from the sales card, MyPhoner and the booker call never enter `business.*` or `facts.contact.*`, and a `tel:` or `mailto:` `website.goal.url` from a booker meeting is never a goal link or a conflict candidate. A meeting phone, a `tel:`/`sms:`/WhatsApp goal or important link, and any other link fact (socials, email, domain) is blocked when any of its phone-like digit runs ("000 00 123 eller 22 00 00 00") has a blocked 8-digit key or a blocked key is inside its digits; a `tel:`/`mailto:`/`sms:`/WhatsApp link from a booker meeting is always dropped. An unreadable internal store stops the build (see Attendee names). A value equal to `callNumber` is allowed there only when its factSource kind is `client` (Kundedata) or an admin review has set it. P1 test: build a brief where the `callNumber` exists ONLY on the sales card (`client.contactPhone`) and assert no string in the brief equals it.

### Domain mapping

| Profile field | From | Note |
| --- | --- | --- |
| `domain.name` | `domainSetup.domain` first, then `websiteCreatorQuestions.websiteDomain` (as `BusinessCardSection.tsx:20`) | `kundedataDomain` lives in `lib/workshop-needs.js:267` and ignores `domainSetup.domain`, so P1 must read both. Disagreement is a conflict |
| `domain.ownership` | `domainSetup.ownership` | `owned` or `buy` |
| `domain.setup` | `domainSetup` state | own field, never merged into ownership |

## Shape

### (a) The brief's `profile`

```json
{
  "profile": {
    "schema": "asoldi.brief.profile/1",
    "website": {
      "goal": { "category": "call", "text": "Ring oss", "url": "tel:+4700000000" },
      "domain": { "name": "example.example", "ownership": "owned", "setup": "" },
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

`domain.connected` is not in the brief: the hub never writes it. Only the Maker's go-live DNS check knows whether the domain is connected.

In `profile`, the keys of `fieldStatus`, `setBy`, `factSources` and `openQuestions[].path` must match `^(website|business)\.`. A test must prove that `profile` holds no `internal` key anywhere.

### (b) The hub-only internal profile record

Stored in its own store `internal-profiles/<clientId>.json`, NOT as a key on the sales client record, because `server.js` `jsonSalesClient` spreads the whole client into its response. It is never part of the brief, a client view, a portal view, an email or an export.

```json
{
  "schema": "asoldi.internal.profile/1",
  "internal": { "ownerName": "...", "callNumber": "...", "contactPersons": [], "salesRead": "" },
  "fieldStatus": { "internal.salesRead": "filled" },
  "setBy": { "internal.salesRead": "admin:anna" },
  "conflicts": []
}
```

Internal conflicts live in `conflicts` here only and never in the brief's `openQuestions`, because the Maker gets the brief verbatim (`lib/routes/brief-routes.js`).

### Attendee names in meeting data

speaker-to-role redaction maps `speaker` and `followUps[].who` to the roles `client` | `sales` | `developer` | `unknown`. Names are compared without case; a first name alone that one staff member has is that staff role, unless a client-side person has the same first name (then `unknown`).

Known person names (staff roster, `contactPerson`, `contactName`, meeting guests, internal `contactPersons` and the stored `internal.ownerName`) are replaced with a role word in the meeting text the brief carries: quotes, asks, areas, the text of follow-ups, promises, requests, notes, directives, iterations and open questions, follow-up channels and due texts (`followUps[].dueAt` is LLM free text, not a timestamp), stat labels and units, a fact's `parent` (and a fact `route` that holds a name is made again from the redacted label, like a directive route), the LLM-given route, `sectionKind` and `pageKind`, the project document's todos, open decisions and out-of-scope rows, the offer view (title, includes, contract summary, client intent), free-text fact values from meetings, important-link labels, profile candidate quotes and page titles. Text and names are compared in Unicode NFC.

- A full name (two or more parts, and first + last of a longer name) is replaced without regard to case or accents, with any spacing and with a dash between letters read as a space ("Andre Kundesen" for a stored "André Kundesen", "Anne-Kari Berg" for "Anne Kari Berg" and the other way round), also in the genitive ("Per Fiktivsens" -> "kundens") and also when joined to other text ("Kari Fiktivsen/Ola", "Kari Fiktivsen-salongen"). The per-field pass and the backstop share this matcher (`createFullNameReplacer` in `redact.js`); accents are ignored for full names only, never for a single part, and letters without a combining mark are read as their plain form (ø -> o, æ -> ae, å -> a, đ -> d, ł -> l, ß -> ss), and "aa" reads as "a" and "oe" as "o" ("Haakon Aasen" / "Håkon Åsen", "Bjoern" / "Bjørn"), so "Marit Bjornstad" and "Marit Bjørnstad" match both ways. A comma before a capitalised word reads as a space ("Fiktivsen,Kari", "Fiktivsen, Kari"; not "sand, stein og grus"), unless the word after it is an address ("Kari, fiktivsen.no").
- Never inside an address: neither name pass changes a name inside an e-mail address, URL or domain. The span is the address itself, never the whole word around it: an e-mail is its local part (letters, digits, `. _ % + -`; it stops at `/ : – , ;`, a space or quotes) through a dotted domain; a URL starts at a scheme (`https://`) or `www.`; a bare domain counts only when its last label is a known top-level domain written in lower case (no, com, net, org, se, dk, fi, de, uk, eu, io, app, dev, info, biz, me, co, example, test, invalid, as, nu, shop, online, store, site, studio, salon, hair, beauty, design, art, tech, tv, xyz, cloud, page, blog, fr, es, nl, pl, us, ca, ch, xn--...; not is/at/be/it, which are Norwegian words, and not ai, an Illustrator file), with an optional path. A capital after a dot is a new sentence: "Ring Kari Fiktivsen.De vil ha ny logo" becomes "Ring kunden.De vil ha ny logo". A full-name hit is kept only when it lies wholly inside an address ("Kari Fiktivsen.se på saken" becomes "kunden.se på saken"); a single part is kept when it touches one. "kari-fiktivsen.example", "kari-fiktivsen@mail.example" and ".../kari-fiktivsen" stay, so no domain, mailbox or profile points somewhere else; "Kontaktlinje: Kari Fiktivsen/kari@fiktivsen.example" becomes "Kontaktlinje: kunden/kari@fiktivsen.example", and "Kari Fiktivsen.hun", ".og", ".er", ".side", "f.eks.Kari Fiktivsen", "Kari Fiktivsen@salongen" and file names ("kari-fiktivsen.jpg") are text. The number pass still applies inside addresses.
- A folded match never ends on a company form written in capitals ("Tor AS" is no "Tor Ås"; "Tor Ås ringer" and "TOR ÅS ringer" are), unless the stored name itself ends on that word ("Per DA" for "Per Da").
- Brand protection is built on folded text in both passes (case, accents, ø/æ, a dash read as a space), so "Bjørnstad Bil AS" is kept when the brand is stored as "Bjornstad Bil AS"; a brand inside an address (a brand domain "eksempel-salong.no") is no brand mask, so the address rule keeps the whole address. It is built after a dash is read as a space: a brand or legal name of 2 or more words, with and without its company form (AS, ASA, ENK, DA, ANS, SA, ...), is kept as written, so "Velkommen til Kari-Fiktivsen" stays when the brand is "Kari-Fiktivsen AS".
- A single name part (also each part of a hyphenated name) is replaced only when it is written Capitalised as in the name (or in capitals), has at least 3 letters, is not a common word that is also a name (per, dag, hans, tom, max, live, lykke, strand, weekdays, months, ...) or a lower-case particle of the name (van, der, den, de, ...), is not joined to `@ . / : _ -` (emails, URLs, handles and file names stay, though a name used as a folder in free text, as in "bilder/Kari/logo.png", is replaced; but a letter on either side of `/` or a lower-case word after `-` makes a compound, which is replaced: "Kari/Ola" -> "kunden/Ola", "v/Kari" -> "v/kunden", "Fiktivsen-familien" -> "kunden-familien"; a capitalised word after `-` is a double name as before), is not a word of the brand name, legal name or domain, and is not part of a street name. The street check is narrow because the hard rule comes first: it never applies to a full name, and a single part counts as a street name only when it carries a plain genitive -s itself right before `gate`/`gata`/`gaten`/`allé`/`alléen`/`torg`/`torget` ("Olavs gate"; not "Kari's gate code"), or when the next Capitalised word ends in -s and one of those words or `plass`/`plassen` follows ("Karl Johans gate", "Olav Kyrres plass"). When that next word is itself a known name part, it must be a street name on its own ("Kristine Holts plass" with Holt known is replaced). "alle", "vei" and "sti" never count ("Gi Torleif alle passordene", "Karis plass i teamet", "Kari Nordmanns vei til suksess" are replaced), and a hyphen after the street word makes a compound, not a street ("Karis gate-kjøkken"). A name stored in capitals or in lower case ("KARI FIKTIVSEN", "Kari fiktivsen") is matched as written in text ("Kari", "Fiktivsen"); only real particles (van, der, de, la, ...) are skipped. A name stored surname first with a comma ("Holt, Kristine", "Holt,Kristine") is also matched as "Kristine Holt"; a two-or-more-part name is also matched as "Last First". A title or description after the name (", daglig leder", " - salgssjef", "fra regnskap", "og mannen") is no part of the name: lower-case words count only in a name of 2-3 words with no separator. A brand or legal name written in full stays.
- Role words: `kunden`/`kundens` (client side), `selgeren`/`selgerens`, `utvikleren`/`utviklerens`. A part shared by a client-side name and a staff name becomes `personen`. Repeated role words are merged ("kunden kunden" -> "kunden").
- Routes and kinds: a route with a name segment ("/om-kari") is made again from the redacted title without the role words, with a short hash so it never lands on an existing page ("/om-1a2b3c", never "/om"); a route made from a page title that lost a name gets the same hash; a `sectionKind`/`pageKind` loses its name segments ("kari-portrett" -> "portrett"). A page title the name pass changed never gives a route made from the role word.
- Fact values by path: `contact.email`, `contact.phone`, `socials.*`, the goal link, domains and enum-like values stay as they are (blocked numbers drop the whole fact); `identity.*` and the logo text from meetings get full names and the number pass, except a value whose words stand, in that order, in the card or Kundedata brand or legal name ("Kari Fiktivsen" for "Kari Fiktivsen Frisør"), which gets the number pass only; important links get names replaced in the label only (the URL is protected by the joiner rule; a link with a blocked number is dropped); addresses get full names only.
- Numbers: a phone-like digit run (digits joined by any Unicode space, tabs, dots, commas, slashes, parentheses and any dash; a newline ends a run, so "1. 490\n2. 990\n3. 000 00 123" keeps its first lines) that holds a blocked 8-digit key loses only the key's own digits, the separators between them, digits glued to them and a country code that is all the run holds before the key ("+47 000 00 123" -> "[nummer]"); every other digit group and character stays ("kl. 10.00 - 16.00 / [nummer]", "Man-fre 09-17 ([nummer])", "22 33 44 55, [nummer]", "000 00 123, 000, 00, 123" -> "[nummer], [nummer]"). A number split by a newline is left to the backstop. A quote can be cut inside a number written in groups, so the quote check refuses a quote that starts or ends inside a run of 8 or more digits joined by at most 4 spaces, dashes (also the minus sign), slashes, brackets, commas, colons, middle dots, zero-width characters or a newline within the turn (a dot followed by a space never joins; a cut right after a leading 47, 0047 or +47 that leaves the whole 8-digit number passes). Commas join on purpose, so a quote cut inside a list of numbers adding up to 8 digits or more ("2019" out of "2019, 2023 ...") is refused too, and so are "Ring 40 00 01 23" cut before a following "2 ganger" and a number followed by " / 22 00 00 00": a trailing group cannot be told from the rest of the number. As a second line, a run of at least 4 digits at the very start or end of a text that is the end or the start of a blocked key (a leading 47 or 0047 not counted) is replaced; when another digit sits within 4 characters of the run it is left to the backstop, which sees the whole number and, for a piece cut at the very start or end of a string, applies its own edge-piece rule (below). A placeholder (one digit repeated, "000 00 000", "11111111") never gives a block key. Kundedata and admin values are not changed.
- An internal profile store that exists but cannot be read or parsed stops the build (code `internal-profile-unreadable`, retryable): no new brief version is written and the last brief stays. The loop step backs off per client in memory (5 minutes, doubling, at most 1 hour, reset on success; a backoff answer carries `keepDirty`, so the loop keeps the client's dirty mark and a client that is only in scope while dirty is tried again); each try that fails again logs one line (client id and code) and shows in the loop health `lastErrors` as `{step, clientId, error}` with the code and no values. Board writes answer 503 with that code; a directive review checks the store before it saves, so a 503 means nothing was saved. The `*` block list stays in the phone and link blocking as a second guard.
- Both brief writers (the delivery loop and the iteration recording) take the staff roster, phone block keys and known names from one helper, `briefRedactionInputs` in `lib/delivery-brief/sources.js`, read through the strict internal store reader. In the iteration recording an unreadable store writes no brief (one log line); its change requests and Maker job still run.
- When the brief is too large, the profile's list tails are trimmed right after superseded items, before notes, media and directives, which the Maker reads today. The lists go in this order: edits, sections, menu items, new pages, out-of-scope rows, important pages. Each list keeps its first rows in order, as many as make the brief fit (at least one); a list with one row or none is left alone. When a later cut (notes, media or directives) frees room, the rows come back, the most important list first (important pages, out-of-scope rows, new pages, menu items, sections, edits), as many as fit. The step is recorded as `profile` in `stats.trimmed`, and each list that stays cut is named in `stats.trimmedLists` as `{ "website.pages.new": { kept, total } }` (stats are outside the brief hash). A menu row is never restored while the new page it names is still cut, and menu rows that name such a page are dropped, from the first such row on, even when that leaves the menu empty. `stats.trimmed` can list `profile` even when the restore gave every row back; `stats.trimmedLists` says what stays cut. Directives are cut only when the brief still does not fit after that.

Brief-wide backstop (`lib/delivery-brief/backstop.js`). The per-field pass above is heuristic, so after the brief is assembled (before it is checked and stored) every string in it is checked once more, whatever field it ended up in:

- Numbers: digits are grouped when at most 4 characters that are not letters or digits stand between them (`GAP_MAX`: any space, newline, dash, dot, comma, slash, colon, parenthesis); this gap is the real limit, and the 40-character `WINDOW` only caps how far one key may spread. A blocked 8-digit key found in a group becomes `[nummer]`, together with digits glued to it ("Kr 400 001 230" -> "Kr [nummer]"); the rest of the group stays ("3. [nummer]"). With `*` every group of 8 or more digits in meeting-derived sections does. A number value that holds a blocked key (a stat of 40000123) is dropped with its list entry (its `factSources` keys follow the entries that stay); sizes and counts (`bytes`, `chars`, `pages`, ...) are not checked. The same edge rule as in the per-field pass (4 or more digits at the very start or end of a string that begin or end a blocked key) applies to strings only; in addition, a string that starts with the last 4 to 7 digits of a blocked key, or ends with the first 4 to 7 (whole digit words only; a glued 47 or 0047 counts, and a leading + goes with it), loses that piece, whatever the separators and also when the number was cut at a turn border; a piece of zeros only is skipped. A number value (a stat of 4500) is dropped only when it holds the whole key.
- Names: with NFKC, case folding, accents stripped, all whitespace collapsed and a dash between letters read as a space, a known full name (the name, "Last First", first + last, both orders of "Holt, Kristine") becomes its role word, also in the genitive; the replacement covers the whole original span (combining marks included). A brand or legal name from the card or Kundedata written in full stays, and so do identity and logo values whose words stand in it.
- Published fields never carry a role word or `[nummer]`: an `seo.agreedKeywords` entry whose keyword the backstop would change is dropped, and a media `credit` it would change becomes `''`. A media `fileName` and a `changeRequests` title (not published) keep the role word.
- Number pass only: a one-token value (no whitespace; zero-width characters count as spaces) at a URL, e-mail or socials key (`url`, `email`, `productionDomain`, `socials`, ...; a plain `domain` key such as `claims.regulated.domain` is none) or a per-field as-is path (`AS_IS_FACT_PATHS` in `redact.js`), when it holds `@`, `://` or a domain, or has no capital letter (a handle). "Kari-Fiktivsen", "Kari<ZWSP>Fiktivsen" and "Fiktivsen,Kari" there are names, and free text at those keys ("Kari Fiktivsen sin jobbmail", a bare "Kari Fiktivsen") gets the name pass too, which still never changes an address inside it.
- Exempt: facts values from Kundedata (or the card fallback) or an admin review value (their factSources kind is `admin`, without the meeting's quote, speaker, meeting, purpose, confidence and quote check; `factId` stays; an admin logo text also sets `logo.wordmarkSpec.source` to `{kind: 'admin'}`), profile values whose profile factSource is Kundedata or admin, and conflict candidates of kind client or admin; ids, hashes, kinds and ISO timestamps (a key ending in `At` is no exemption: `followUps[].dueAt` is free text). `website.outOfScope` comes from the workshop project document, so its profile factSource is kind `plan` (meeting text, never Kundedata) and it is checked like any meeting text.
- A string nothing is replaced in is returned exactly as it was (no Unicode rewrite) and is not counted. `stats.backstopRedactions` counts the strings it changed and the entries it dropped (a number only). Single name parts stay with the per-field pass (precision trade-off).

Accepted limits (owner's decision):

- A brand or legal name that contains the owner's name (an ENK named after the owner) is kept as written. It is already public, in `identity.legalName`.
- A third-party business sharing the client's surname becomes "kunden <word>" ("Fiktivsen Bakeri" -> "kunden Bakeri"): awkward text, but nothing is revealed.

Regression corpus: `scripts/client-profile-redaction-corpus.test.mjs` (in `test:brief`) is one table of adversarial inputs (every case found so far) and of the inputs that must stay unchanged. Each row puts one input into one field, runs `assembleBrief` (both passes), checks the field's exact output or a pattern, validates the brief against the schema and, unless the row is a must-stay row or a documented limit (it says which), scans the whole brief as JSON and as rendered markdown for every stored name part (case- and accent-folded, 3 or more letters, not a common word or particle) and for the call-number key in digit-collapsed text, after taking e-mail addresses, URLs and domains out. Nav-fact rows check the per-field item pass, since the brief does not carry nav facts yet. Every new case gets a row there.

Known limits of both layers:

- Numbers written as words ("null null null ... en to tre"), in fullwidth digits ("０００ ００ １２３") or with the letter O for zero ("000o00o123") are not read as numbers.
- A middle name or initial inserted inside a name whose parts are common words ("Per M. Strand", "Per Olav Strand", "Dag Erik Lie" for a stored "Per Strand" / "Dag Lie") is not a full-name match, and its single parts are stop words, so it stays.

Not touched by the per-field pass (not meeting text, or written by the client for the site): Kundedata (portal) and admin review values; `seo.agreedKeywords` (keyword and quote come from the sales-card SEO record); media `credit` and `fileName`; `changeRequests` titles (client-authored). The backstop still covers all of them except Kundedata and admin values: blocked numbers and known full names are replaced there too (a keyword entry is dropped and a credit emptied instead, see above). Free text can still hold names we do not know, single name parts that are common words or joined to other text stay as written, and a lower-case first name alone ("kari") stays (precision first: the brief is also the Maker's build instruction).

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

Order follows `compareByPrecedence` in `reduce.js`: purpose rank, then meeting time, then confidence, then id. Ranks: iteration 4 > workshop 3 > demo 2 > sales 1 > booker 0.5 > unknown/`card`/`template` 0. Admin review sits above all. Portal/Kundedata (kind `client`) ranks above meetings ONLY for BUSINESS fields. For WEBSITE fields the portal value ranks 0.25: below booker (0.5) and every meeting, above `card`/`template` seeds (0). The business card's goal (`bank.businessCard.websiteGoal`) is a portal seed for `website.goal.text`: it ranks 0.2 (under the CTA question), has its own candidate id and never raises a conflict. A website disagreement between portal and a meeting is still a conflict (J-125).

- The losing value is kept with status `superseded`.
- If the values disagree materially, the field becomes `fieldStatus=conflict` and an `openQuestion{path, candidates}` is added, always, also when a winner is picked (owner decision J-125, below). An admin review closes the question. An accept without a value confirms the current winner: the hub stores the sha256 of that winner's normalized value (`confirmedHash`), and the field stays closed (`setBy admin:<id>`) only while the winner still has that hash; a new, different winner re-opens the conflict. A confirm right after a reject keeps the rejected value out and never turns it into the value; every value rejected on a path is kept in the review's `rejected[]` list (at most 20), so a second reject never brings the first rejected value back; a value accepted later leaves the list.
- `template` and `card` seeds rank below `booker`. They are replaced and do not raise a conflict.
- Disagreement is judged per field with the existing word-Jaccard 0.7 rule for text, and by exact match for enums, urls and domains. Two exceptions. (1) On the free-text fields `business.businessWhat`, `business.audience`, `business.tone` and `website.goal.text`, two candidates from the same call (the same non-empty `meetingId` and purpose) never disagree with each other. Candidates from different calls, and any call against the portal (Kundedata) value, are still compared. An admin value, or a value-less confirm that still holds, closes the field, so nothing is compared. The conflict question lists the winner first, then, in rank order, every other candidate whose value differs from all values already listed (a candidate that says the same as a listed one is skipped). If no two listed candidates disagree by the decision's own rule (two phrasings of one call do not), the first pair the decision found in disagreement is added, so the question always names the calls that conflict and holds at least two different values; that pair can repeat a listed value once, from the other call. (2) On `business.socials` two values are the same account, not the same text. The account is read only in these forms, and any other link names no account (handle empty, which is never the same as anything). The platform is the base domain of the host, with any subdomain (`no.linkedin.com`, `m.`, `web.`, `business.`): `instagram.com`, `facebook.com` (also `fb.com` and `fb.me`), `linkedin.com`, `tiktok.com`, `youtube.com` (also `youtu.be`, where `youtu.be/<id>` is a video and names no account), `instagr.am` (is `instagram.com`) and `x.com` (also `twitter.com`; one platform, `x.com`, on the hosts `x.com`, `www.`, `mobile.` and `m.` only, so `help.x.com` names no account). Instagram: `/<handle>`, where the handle is not a reserved word (`p`, `reel`, `reels`, `stories`, `explore`, `tv`, `accounts` and so on), and `/<handle>/reels`, `/tagged`, `/guide` or `/guides` (a tab of the same account). Facebook: `/<handle>` (not reserved, not ending in `.php`), `profile.php?id=<digits>`, `/people/<name>/<digits>`, `/pages/<name>/<digits>`, `/p/<Name-digits>` (the trailing id of five or more digits) and `/pg/<handle>`; the id is the account, so the forms with an id are the same account. A Facebook handle (also under `/pg/`) may be followed by one tab: `about`, `photos`, `videos`, `posts`, `reviews`, `events`, `community`, `services`, `mentions`, `followers`, `following`, `reels` or `live`, and `profile.php?id=<digits>&sk=about` is the id. LinkedIn: `/company/<x>`, `/in/<x>`, `/school/<x>`, `/showcase/<x>`; a company, school or showcase may be followed by one tab (`about`, `posts`, `people`, `jobs`, `life`, `mycompany`), and `/in/<x>` by `details/...` or `recent-activity/...` (at most two more segments after those; any longer path is no account). On `youtu.be`, `/@<x>`, `/c/<x>` and the other account forms are read as the YouTube account like on `youtube.com`; `youtu.be/<id>` stays a video. YouTube: `/@<x>`, `/c/<x>`, `/channel/<x>`, `/user/<x>`, each followed by at most one section tab (`videos`, `shorts`, `streams`, `playlists`, `community`, `featured`, `about`, `live`, `podcasts`) that does not change the account or its section. TikTok: `/@<x>` (a `/video/<id>` link is a post and names no account). X: `/<handle>` and `/<handle>/with_replies`, `/media`, `/likes`, `/highlights` or `/articles`, case-insensitive; `/<handle>/status/<id>` is a post and names no account, and neither does a first segment that is a page of the site (`i`, `home`, `explore`, `search`, `intent`, `share`, `hashtag`, `settings`, `messages`, `notifications`, `login`, `signup`, `tos`, `privacy`, `compose`, `status` and a few more). A tab form whose query carries a post (`lb`, `v`, `fbid`, `story_fbid` or `set`, as in `/<handle>/photos?fbid=1`) names no account either. A first segment that is a page of the site (`latest` and `me` on Facebook, so Meta Business Suite links such as `business.facebook.com/latest/posts?asset_id=111` name no account, and `web` on Instagram) is checked before a tab is accepted, so `facebook.com/me/about` names no account. A post-like second segment on any platform (`status`, `p`, `reel`, `video`, `posts/<id>`, `photo.php`) is still no account. On LinkedIn and YouTube the section is part of the account (`in/x`, `company/x`, `showcase/x`, `school/x` are four accounts; on YouTube `@x`, `c/x`, `user/x` and `channel/x` are four accounts): two values are the same only with the same section and the same slug. A false conflict costs one click; a hidden one is never seen. On any other host two links are the same when their host (lower-case, without `www.`), path (case kept, without trailing slash) and query are equal, so `bit.ly/AbC` and `bit.ly/abc` differ, and so do `?cid=1` and `?cid=2`. Handles on the known platforms compare case-insensitively, except a YouTube channel id, which is case-sensitive. A leading `@` and trailing dots are removed. A leading platform label (`Instagram: @kari.frisor`; `Twitter:` and `X:` name `x.com`) is removed, and when it names a known platform it is the platform of that handle (`Facebook: kari.frisor` kept under `socials.instagram` is not the instagram account). On YouTube a bare handle is the `@` handle. A bare handle has no platform of its own: it equals a link only when the link is on the platform of the candidate's own fact path (`socials.instagram` is `instagram.com`; `socials.twitter` and `socials.x` are both `x.com`; the facts spec has no such path yet and the extractor does not produce one, so this mapping applies once those paths exist), and with no known platform it equals only an equal bare handle. Equal text is always the same value. The winner never changes. The reject filter compares wording (word-Jaccard), so rejecting a bare handle drops only values worded like it, not that handle on every platform. The portal check in `businessRef` needs both: a call fact stands in for the Kundedata value only if it is worded like it and names the same account (a bare handle takes the platform of its fact path), so a call handle with the same words but another account (`kari_frisor` for `kari.frisor`) never replaces the Kundedata value, and the conflict, a value-less confirm and a reject all show the Kundedata value. A link with a user name or password before the host names no account, and on other hosts the fragment (`#!/kari`) is part of the compared value. The parse cache lives for one `buildProfile` call and is cleared when it ends. Helpers: `socialAccount` and `sameSocialAccount` in `lib/delivery-brief/profile.js`.

### Precedence per data set (owner decision J-125)

| Data set | Winner on disagreement |
| --- | --- |
| WEBSITE (goal, sections, pages, routing, edits) | The workshop wins; iteration (4) is above workshop (3). Order: iteration > workshop > demo > sales > booker > portal (0.25) > card/template (0) |
| BUSINESS contact facts (email, phone, address, opening hours, socials, company data) | The portal / Kundedata wins over any meeting source (iteration, workshop, demo, sales, booker) |
| CLIENT-INTERNAL | Staff entries only. No portal source exists. Conflicts stay in `internalProfile` |

The one exception is the free-text fields `business.businessWhat`, `business.audience`, `business.tone` and `website.goal.text`: two phrasings from the same call (same non-empty `meetingId` and purpose) never disagree with each other, so one call cannot make a conflict alone; calls against each other, and a call against the portal value, still do (see Disagreement above). On `business.socials` values are compared by account, not by text.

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

- Test: build a brief where the `callNumber` exists ONLY on the sales card (`client.contactPhone`); no string in the brief equals it (guards the card fallback, source-based rule).
- Test: the brief has no `internalProfile` key, no `internal` key in `profile`, and no internal path in `openQuestions`.
- Test: no string leaf of the internal profile (`callNumber`, `ownerName`, every `contactPersons` name, phone and email, `salesRead`) appears anywhere in the brief JSON.
- speaker-to-role redaction of `speaker` and `followUps[].who`, and known names in meeting text replaced (see Attendee names in meeting data).
- `kundedataDomain` (`lib/workshop-needs.js`) ignores `domainSetup.domain`; read both.

## Unsure / open in this spec

- `business.*` as references versus a flat read-only mirror.
- Where the internal profile is persisted: decided as its own store `internal-profiles/<clientId>.json`; the exact directory is a P1 detail.
- Booker rank 0.5 and the `setBy` pattern are proposals.
