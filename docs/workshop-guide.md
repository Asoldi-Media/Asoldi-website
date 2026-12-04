# Workshop guide

The human, non-autonomous way to gather the client profile (`docs/contracts/client-profile.md`). The AI assistant (`docs/client-data-gathering.md`) is the autonomous way to gather the same information. The guide covers ALL profile fields, also those the portal or assistant could collect. Phase P0 specifies it; no runtime code exists yet.

## Inputs

- The profile: `brief.profile` plus `fieldStatus`, `factSources`, `setBy`; and the hub-only internal profile record (`internal-profiles/<clientId>.json`, staff view only).
- `evaluateWorkshopNeeds()` (`lib/workshop-needs.js`): what material the client has sent, to show next to the lines.
- The assistant state (`lib/ai-assistant/service.js`, INTAKE_STEPS) and the Nettsidebygger v2 answers: used as sources for "we already have".
- Kundedata (`lib/client-data-points.js`) for the `business.*` values.
- `lib/workshop-guide/question-bank.json`: one entry per field: `id`, `fieldPath`, `dataSet`, `stage`, `question`, `confirm`, `followUps`.

## Line selection

For every field in the bank, in the spoken stage order (Mål og CTA, Sider og ruting, Seksjoner, Endringsliste, Domene og tilgang, Bedrift og kontakt, Utenfor scope). Entries of the internal data set (stage Internt) are not part of that order: they go in a separate collapsed staff-only box. An open internal field may carry a spoken question with no value (`internal.ownerName`, `internal.contactPersons`: `spoken: true`); `internal.callNumber` and `internal.salesRead` are `spoken: false` and never asked aloud. A filled internal field shows its `staffLine` only:

| fieldStatus | Line |
| --- | --- |
| open | `quote` = the question, as spoken. `text` = a short stage direction. `status: open` |
| filled | `quote` = the confirm phrasing with `{value}` and `{source}` filled in (this is what is spoken). `text` = the staff-facing line (the value and where it came from). Enum values are shown through `valueLabels` (never a raw «lead-capture»), and sources through `sourceLabels` (mapping below). The confirm phrasing varies per field on purpose. `status: filled`. Shown collapsed as a "bekreft" line, never skipped |
| conflict | `quote` = both candidates with their sources, as spoken: «Bookersamtalen sa X, salgsmøtet sa Y. Hva er riktig?». `text` = the staff-facing line naming the winner. `status: conflict`, `items` = one item per candidate |

Convention of the sales script (`MeetingNotesModal.tsx` lines 82 and 91): `text` is the stage direction for the developer (staff-facing), `quote` is the line spoken to the client, in every status, and `items` are `{lead, text, quote}` (the follow-ups become items, `lead` = a short label). Internal entries have no confirm line: a filled one shows its `staffLine` only, and an open one may carry a `quote` (the question) only for `internal.ownerName` and `internal.contactPersons`. `internal.callNumber` and `internal.salesRead` are never read aloud. `internal.*` lines are built from the internal profile record for staff views only and are never serialised into anything the client or Maker sees.

Which value is the winner on a conflict line (owner decision J-125): for website fields (goal, sections, pages, routing, edits) the workshop wins (iteration above it); for business contact facts the portal/Kundedata wins, not the meeting. The line still shows both values with their sources, marks the winner as "brukes nå", and stays until staff settle it.

### Source labels

`sourceLabels` in the question bank map a factSource `kind` to the spoken label: transcript -> by meeting purpose (booker "bookersamtalen", sales "salgsmøtet", demo "demoen", workshop "workshopen", iteration "iterasjonen"); client -> "Kundedata"; admin -> "admin"; scrape -> "nettsiden deres"; offer -> "tilbudet"; plan -> "sideplanen". The kinds `card` and `template` have staff-only labels (`staffOnlySourceKinds`) and are never spoken.

## Shape and mount

The line list uses the shape of the "Spørsmål til møte" aside in `app/pages/sales/MeetingNotesModal.tsx` (SALES_MEETING_SCRIPT, rendered at about 501-545), extracted as a shared `MeetingScriptAside`:

```
{ title, goal, lines: [{ text, quote, items: [{ lead, text, quote }], fieldPath, status }] }
```

One section per stage (`title` = stage, `goal` = "N felt åpne"). It mounts in `AdminBoardSection.tsx` beside `WorkshopNeedsPanel`.

## After the workshop

`workshop-transcript-eval` gates the transcript, the extractor (workshop prompt) fills the profile, the brief rebuilds, and the lines tick: a ticked line shows the verified quote and `setBy`. The panel header shows "N felt åpne". A website field settled in the workshop wins the merge (iteration > workshop > demo > sales > booker; the portal value ranks 0.25, below booker). A business contact fact does not: there the portal/Kundedata value wins, so a workshop disagreement stays as a conflict line until staff settle it.

## Optional rephrase-only LLM pass

Deterministic by default. An optional cheap pass may reword the `text` of lines only, and runs on unfilled templates only (never with client values filled in): the lines it sees still hold `{value}` and `{source}` placeholders. It never adds, removes or reorders lines, never touches values, `fieldPath` or `status`, and never sees `internal.*`. Output is checked: same line count, same `fieldPath`s, any `{value}` unchanged, otherwise the deterministic text is used.

Prompt:

```
Du omformulerer spørsmål for en utvikler som holder et workshop-møte med en kunde. Skriv hver linje kort og naturlig, slik man sier det høyt, på norsk bokmål. Ikke legg til nye spørsmål, ikke fjern noen, og ikke endre rekkefølgen. Behold alle verdier i anførselstegn eller {klammer} ordrett. Returner nøyaktig samme JSON-liste med bare feltet "text" omskrevet.
```

## Redacted values, unreadable store and list cuts

- The delivery brief replaces known names in meeting text with role words (kunden, kundens, selgeren, selgerens, utvikleren, utviklerens, personen, personens) and blocked numbers with `[nummer]`. These are placeholders, never data. `isRedacted(value)` is true when a VALUE holds a role word as a whole word (any case) or `[nummer]`; templates are never tested ("kundene" does not match).
- A filled scalar whose value is redacted keeps its status `filled`, but the `quote` is the bank question (asked as if open) and `text` is the value plus " (redigert, ikke les opp)".
- A list drops its redacted items from the spoken join; when none are left the quote is the question. `text` keeps every item.
- A redacted conflict candidate is unspeakable, like a staff-only one. With fewer than two speakable candidates left, the quote is the question; the staff text lists all candidates.
- A spoken list that is longer than 120 characters is cut at an item boundary and ends "og N til". A single long value is cut at a word boundary.
- Kundedata is a source, not a speaker: «I Kundedata står det A, workshopen sa B».
- A single `{kundedata: 'address'}` slot joins address and town, as the Kundedata lens does.
- Unreadable internal store: besides the lenient loader, the adapter calls `readInternalProfileStoreStrict`. On failure it logs the error code once (no values) and the response carries `staffBox.unreadable: true` and `staffBox.notice` "Interne data kunne ikke leses". Filled or conflicting staff lines are marked `unverified` with a note, because a stored override may be missing from the card-only values. The panel shows the notice in the staff box.

### Kundedata is not redacted, redacted lines are marked, hashed routes are dropped

- The redaction check is skipped for Kundedata (bank values and facts of kind client), because P1 never redacts them. Admin values are still checked: an accepted review can copy redacted derived lists. A conflict candidate of kind client is never redacted.
- A redacted filled line carries `redacted: true`, and a redacted conflict candidate carries `redacted: true`. The panel summary reads "Spør (verdien er redigert)" without the value, and the conflict list shows "verdien er redigert" in place of the value.
- A hashed route from P1 (for example `/side-1711e1`) is dropped from spoken route lists; when nothing is left the line says "en ny side". Section and edit routes speak "en ny side".
- The unreadable-store notice is shown in the staff box summary, so it is visible while the box is collapsed.

- A fact of kind client counts as Kundedata when its value equals the Kundedata value for that field (P1 cuts it to 500 characters after trimming, and lower-cases emails, so the guide compares the same way, case-insensitive), whoever reviewed it. When there is no Kundedata value to compare to, an unreviewed client fact stands. An admin value that differs is checked for redaction and is not labelled Kundedata. The same holds for conflict candidates of kind client.
- A hashed route is a route ending in `-` plus six hex characters that P1 made from a directive id. Dropped hashed routes are counted: "kontaktsiden og 2 nye sider", or "2 nye sider" alone, and "en ny side" for one.
- A partly redacted list sets `redactedPart`; the panel summary then reads "Bekreft (noe er redigert…)" instead of "Spør (verdien er redigert…)".

- The route handler passes `routeHashes` (sha256 of each directive id, first six characters) on the builder input. A suffix with a hex letter a-f counts as hashed on its own, because P1 can cut directives after the profile is built; the set is needed only for all-digit hashes, so `/julesalg-241224` is spoken when a set is given. Without a set, any six hex characters count.
- "admin" is never a spoken source: an admin-set field (setBy admin, or a fact of kind admin) is confirmed without a source, and a status-only review of a card fallback has none either.
