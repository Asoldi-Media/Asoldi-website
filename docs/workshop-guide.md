# Workshop guide

The human, non-autonomous way to gather the client profile (`docs/contracts/client-profile.md`). The AI assistant (`docs/client-data-gathering.md`) is the autonomous way to gather the same information. The guide covers ALL profile fields, also those the portal or assistant could collect. Phase P0 specifies it; no runtime code exists yet.

## Inputs

- The profile: `brief.profile` plus `fieldStatus`, `factSources`, `setBy`; and the hub-only `internal.*` block (staff view only).
- `evaluateWorkshopNeeds()` (`lib/workshop-needs.js`): what material the client has sent, to show next to the lines.
- The assistant state (`lib/ai-assistant/service.js`, INTAKE_STEPS) and the Nettsidebygger v2 answers: used as sources for "we already have".
- Kundedata (`lib/client-data-points.js`) for the `business.*` values.
- `lib/workshop-guide/question-bank.json`: one entry per field: `id`, `fieldPath`, `dataSet`, `stage`, `question`, `confirm`, `followUps`.

## Line selection

For every field in the bank, in the spoken stage order (Mål og CTA, Sider og ruting, Seksjoner, Endringsliste, Domene og tilgang, Bedrift og kontakt, Utenfor scope). Entries with `spoken: false` (the internal data set, stage Internt) are not part of that order: they go in a separate collapsed staff-only box:

| fieldStatus | Line |
| --- | --- |
| open | `quote` = the question, as spoken. `text` = a short stage direction. `status: open` |
| filled | `text` = the confirm phrasing with `{value}` and `{source}` filled in. Enum values are shown through `valueLabels` (never a raw «lead-capture»), and sources through `sourceLabels`: assistenten, kundeportalen, booker-samtalen, salgsmøtet, workshopen. The confirm phrasing varies per field on purpose. `status: filled`. Shown collapsed as a "bekreft" line, never skipped |
| conflict | `text` = both candidates with their sources: «Booker-samtalen sa X, salgsmøtet sa Y. Hva er riktig?». `status: conflict`, `items` = one item per candidate |

Convention of the sales script (`MeetingNotesModal.tsx` lines 82 and 91): `text` is the stage direction for the developer, `quote` is the line spoken to the client, and `items` are `{lead, text, quote}` (the follow-ups become items, `lead` = a short label). Internal entries have no confirm line, only a `staffLine`, and no `quote`: they are never read aloud. `internal.*` lines are built from `internalProfile` for staff views only and are never serialised into anything the client or Maker sees.

Which value is the winner on a conflict line (owner decision J-125): for website fields (goal, sections, pages, routing, edits) the workshop wins (iteration above it); for business contact facts the portal/Kundedata wins, not the meeting. The line still shows both values with their sources, marks the winner as "brukes nå", and stays until staff settle it.

## Shape and mount

The line list uses the shape of the "Spørsmål til møte" aside in `app/pages/sales/MeetingNotesModal.tsx` (SALES_MEETING_SCRIPT, rendered at about 501-545), extracted as a shared `MeetingScriptAside`:

```
{ title, goal, lines: [{ text, quote, items: [{ lead, text, quote }], fieldPath, status }] }
```

One section per stage (`title` = stage, `goal` = "N felt åpne"). It mounts in `AdminBoardSection.tsx` beside `WorkshopNeedsPanel`.

## After the workshop

`workshop-transcript-eval` gates the transcript, the extractor (workshop prompt) fills the profile, the brief rebuilds, and the lines tick: a ticked line shows the verified quote and `setBy`. The panel header shows "N felt åpne". A website field settled in the workshop wins the merge (iteration > workshop > demo > sales > booker). A business contact fact does not: there the portal/Kundedata value wins, so a workshop disagreement stays as a conflict line until staff settle it.

## Optional rephrase-only LLM pass

Deterministic by default. An optional cheap pass may reword the `text` of lines only. It never adds, removes or reorders lines, never touches values, `fieldPath` or `status`, and never sees `internal.*`. Output is checked: same line count, same `fieldPath`s, any `{value}` unchanged, otherwise the deterministic text is used.

Prompt:

```
Du omformulerer spørsmål for en utvikler som holder et workshop-møte med en kunde. Skriv hver linje kort og naturlig, slik man sier det høyt, på norsk bokmål. Ikke legg til nye spørsmål, ikke fjern noen, og ikke endre rekkefølgen. Behold alle verdier i anførselstegn eller {klammer} ordrett. Returner nøyaktig samme JSON-liste med bare feltet "text" omskrevet.
```
