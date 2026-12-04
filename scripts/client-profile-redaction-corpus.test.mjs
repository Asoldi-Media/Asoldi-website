// Cumulative regression corpus for the owner's hard rule (client-internal data never in the delivery
// brief) and for the build text it must not damage. One table of the adversarial inputs from the review
// rounds 2-10 (their probes and findings) and of the inputs that must stay unchanged; every future
// finding gets a row here. Each row puts one input into one field, runs the full pipeline
// (assembleBrief: the per-field pass and the brief-wide backstop), and checks
//   - the field's output: exact (`expect`), a pattern (`match`), or both with `absent`;
//   - the whole brief, as JSON and as rendered markdown: no stored name part (case- and accent-folded,
//     3 or more letters, not a common word or particle) and no call-number key in digit-collapsed text.
//     E-mail addresses, URLs and domains are taken out first (names inside them stay by design). A row
//     with `keep` skips this scan and says why (a must-stay-unchanged row or a documented limit);
//   - that the brief validates against the schema.
// Nav-fact rows (route, parent: P3 fields the brief does not carry yet) check the per-field item pass
// (redactMeetingItems) and still build and scan a full brief. Names from the internal profile store are
// given as known names, the way gatherBriefSources passes them. Fictional data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleBrief, redactMeetingItems } from '../lib/delivery-brief/assemble.js';
import { validateDeliveryBrief } from '../lib/delivery-brief/facts-contract.js';
import { renderBriefMarkdown } from '../lib/delivery-brief/render-md.js';
import { isCommonNameWord, nameForms, phoneDigitsKey } from '../lib/delivery-brief/redact.js';

const NOW = new Date('2026-12-04T03:00:00Z');
const CLIENT = 'Kari Fiktivsen';
const SELLER = 'Torleif Selgersen';
const PHONE = '+47 400 00 123'; // block key 40000123
const BRAND = 'Eksempel Salong AS';
const BASE = { meetingId: 'm-ws', purpose: 'workshop', startedAt: '2026-11-20T09:00:00Z', status: 'active', confidence: 0.9, speaker: 'Kunde' };

// field: where the input goes in and where the output is read.
//   ask | dueAt | channel           a directive ask, a follow-up due text or channel
//   fact:<path>                     a meeting fact (website.* is read from the profile; importantLinks
//                                   reads the label, importantLinks.url the URL)
//   todo | outOfScope               the project document (outOfScope is checked in the brief and the profile)
//   changeRequest | keyword | credit | fileName | productionDomain | offerTitle
//   stat                            a stat with this number (output: the number of stats left)
//   kundedata:<generalInfo key>:<facts path>, admin:<facts path>
//   navFact:<route|parent|value>    a website.routing.nav fact { value, route, parent } after the item pass
//   linkCount                       an important-link fact (output: the number of links left)
//   area | route | sectionKind | pageKind   a page directive's target
//   promise | request | openQuestion | approvalSignal   the item's text
//   intentHeadline | intentWant | include   the offer's client intent and includes
// expect: the exact output (null: the entry is dropped; undefined: the field stays open); match: a
// pattern; absent: strings the output must not contain. names: stored client names (first is the
// contact person); staff: extra staff names; internal: names only the internal profile store holds.
const ROWS = [
  // Full names in any form (rounds 2-8).
  { id: 'full name', field: 'ask', input: 'Kari Fiktivsen vil ha blå knapp', expect: 'kunden vil ha blå knapp' },
  { id: 'capitals', field: 'ask', input: 'KARI FIKTIVSEN ringer', expect: 'kunden ringer' },
  { id: 'lower case', field: 'ask', input: 'kari fiktivsen ringer', expect: 'kunden ringer' },
  { id: 'last first', field: 'ask', input: 'Fiktivsen Kari ringer', expect: 'kunden ringer' },
  { id: 'last, first', field: 'ask', input: 'Fiktivsen, Kari ringer', expect: 'kunden ringer' },
  { id: 'last,first without a space', field: 'ask', input: 'Fiktivsen,Kari ringer', expect: 'kunden ringer' },
  { id: 'genitive', field: 'ask', input: 'Kari Fiktivsens salong', expect: 'kundens salong' },
  { id: 'apostrophe genitive', field: 'ask', input: "Kari Fiktivsen's salong", expect: 'kundens salong' },
  { id: 'double space', field: 'ask', input: 'Kari  Fiktivsen ringer', expect: 'kunden ringer' },
  { id: 'newline inside', field: 'ask', input: 'Kari\nFiktivsen ringer', expect: 'kunden ringer' },
  { id: 'zero-width space', field: 'ask', input: 'Kari​Fiktivsen ringer', expect: 'kunden ringer' },
  { id: 'fullwidth letters', field: 'ask', input: 'Ｋａｒｉ Ｆｉｋｔｉｖｓｅｎ ringer', expect: 'kunden ringer' },
  { id: 'hyphen for space', field: 'ask', input: 'Kari-Fiktivsen ringer', expect: 'kunden ringer' },
  { id: 'joined by slash', field: 'ask', input: 'Kari Fiktivsen/Ola', expect: 'kunden/Ola' },
  { id: 'joined compound', field: 'ask', input: 'Kari Fiktivsen-salongen', expect: 'kunden-salongen' },
  { id: 'sentence end', field: 'ask', input: 'mvh Kari Fiktivsen.\nNeste linje', expect: 'mvh kunden.\nNeste linje' },
  { id: 'seller', field: 'ask', input: 'Torleif Selgersen ringer tilbake', expect: 'selgeren ringer tilbake' },
  { id: 'seller genitive', field: 'ask', input: 'Torleif Selgersens notat', expect: 'selgerens notat' },
  { id: 'first name alone', field: 'ask', input: 'Kari sier ja', expect: 'kunden sier ja' },
  { id: 'surname alone', field: 'ask', input: 'Fiktivsen sier ja', expect: 'kunden sier ja' },
  { id: 'two first names one surname', field: 'ask', input: 'Kari og Ola Fiktivsen', expect: 'kunden og Ola kunden' },
  { id: 'lower-case first name stays (accepted limit)', field: 'ask', input: 'kari sier ja', expect: 'kari sier ja' , keep: 'limit: a lower-case first name alone stays' },
  { id: 'stored with hyphen, written with space', names: ['Anne-Kari Berg'], field: 'ask', input: 'Anne Kari Berg ringer', expect: 'kunden ringer' },
  { id: 'stored with space, written with hyphen', names: ['Anne Kari Berg'], field: 'ask', input: 'Anne-Kari Berg ringer', expect: 'kunden ringer' },
  { id: 'accent dropped', names: ['André Kundesen'], field: 'ask', input: 'Andre Kundesen skal stå i heroen', expect: 'kunden skal stå i heroen' },
  { id: 'accent added', names: ['Andre Kundesen'], field: 'ask', input: 'André Kundesen ringer', expect: 'kunden ringer' },
  { id: 'combining accent', names: ['André Kundesen'], field: 'ask', input: 'André Kundesen ringer', expect: 'kunden ringer' },
  { id: 'ø written as o', names: ['Marit Bjørnstad'], field: 'ask', input: 'Marit Bjornstad ringer', expect: 'kunden ringer' },
  { id: 'o written as ø', names: ['Marit Bjornstad'], field: 'ask', input: 'Marit Bjørnstad ringer', expect: 'kunden ringer' },
  { id: 'æ written as ae', names: ['Søren Kjær'], field: 'ask', input: 'Soren Kjaer ringer', expect: 'kunden ringer' },
  { id: 'stored surname first', names: ['Holt, Kristine'], field: 'ask', input: 'Kristine Holt ringer', expect: 'kunden ringer' },
  { id: 'stored surname first, no space', names: ['Holt,Kristine'], field: 'ask', input: 'Holt Kristine ringer', expect: 'kunden ringer' },
  { id: 'three-part name as first + last', names: ['Kari Marie Fiktivsen'], field: 'ask', input: 'Kari Fiktivsen ringer', expect: 'kunden ringer' },
  { id: 'three-part name as last first', names: ['Kari Marie Fiktivsen'], field: 'ask', input: 'Fiktivsen Kari ringer', expect: 'kunden ringer' },
  { id: 'stored in capitals', names: ['KARI FIKTIVSEN'], field: 'ask', input: 'Kari ringer', expect: 'kunden ringer' },
  { id: 'title after the stored name', names: ['Kari Fiktivsen, daglig leder'], field: 'ask', input: 'Daglig leder Kari Fiktivsen ringer', expect: 'Daglig leder kunden ringer' },

  // Words, streets and build text that must stay (rounds 3-6).
  { id: 'per måned', names: ['Per Strand'], field: 'ask', input: 'Det koster 500 kr per måned', expect: 'Det koster 500 kr per måned' },
  { id: 'hver dag', names: ['Dag Lie'], field: 'ask', input: 'Åpent hver dag', expect: 'Åpent hver dag' },
  { id: 'Karl Johans gate', names: ['Karl Fiktivsen'], field: 'ask', input: 'Vi holder til i Karl Johans gate', expect: 'Vi holder til i Karl Johans gate' , keep: 'must stay: a street name' },
  { id: 'Olav Kyrres plass', names: ['Olav Fiktivsen'], field: 'ask', input: 'Kontoret er på Olav Kyrres plass', expect: 'Kontoret er på Olav Kyrres plass' , keep: 'must stay: a street name' },
  { id: 'Olavs gate', names: ['Olav Fiktivsen'], field: 'ask', input: 'Salongen ligger i Olavs gate 3', expect: 'Salongen ligger i Olavs gate 3' , keep: 'must stay: a street name' },
  { id: 'alle is no street', field: 'ask', input: 'Gi Kari alle passordene', expect: 'Gi kunden alle passordene' },
  { id: 'plass in a team is no street', field: 'ask', input: 'Karis plass i teamet', expect: 'kundens plass i teamet' },
  { id: 'known name as the next genitive word', names: ['Kristine Holt'], field: 'ask', input: 'Kristine Holts plass', expect: 'kundens plass' },
  { id: 'vei is no street', field: 'ask', input: 'Kari Nordmanns vei til suksess', expect: 'kunden Nordmanns vei til suksess' },
  { id: 'brand name', field: 'ask', input: 'Eksempel Salong holder åpent', expect: 'Eksempel Salong holder åpent' },
  { id: 'hyphenated brand', brand: 'Kari-Fiktivsen AS', field: 'ask', input: 'Velkommen til Kari-Fiktivsen', expect: 'Velkommen til Kari-Fiktivsen' , keep: 'must stay: the brand name holds the owner\'s name (accepted limit)' },
  { id: 'hyphenated brand with company form', brand: 'Kari-Fiktivsen AS', field: 'ask', input: 'Kari-Fiktivsen AS leverer', expect: 'Kari-Fiktivsen AS leverer' , keep: 'must stay: the brand name holds the owner\'s name (accepted limit)' },
  { id: 'brand stored without ø, written with ø', names: ['Marit Bjørnstad'], brand: 'Bjornstad Bil AS', field: 'ask', input: 'Marit Bjørnstad eier Bjørnstad Bil AS', expect: 'kunden eier Bjørnstad Bil AS' , keep: 'must stay: a surname inside the brand name (accepted limit)' },
  { id: 'brand stored with ø, written without ø', names: ['Marit Bjornstad'], brand: 'Bjørnstad Bil AS', field: 'ask', input: 'Marit Bjornstad eier Bjornstad Bil AS', expect: 'kunden eier Bjornstad Bil AS' , keep: 'must stay: a surname inside the brand name (accepted limit)' },
  // A company form in capitals is no folded surname: "Tor AS" is no "Tor Ås" (the first name alone
  // still follows the single-part rule).
  { id: 'company form is no folded surname', names: ['Tor Ås'], field: 'ask', input: 'Tor AS leverer rør', expect: 'kunden AS leverer rør', absent: ['kunden leverer'] },
  { id: 'company form at the end', names: ['Tor Ås'], field: 'ask', input: 'Vi kjøper fra Tor AS', expect: 'Vi kjøper fra kunden AS' },
  { id: 'the surname itself', names: ['Tor Ås'], field: 'ask', input: 'Tor Ås ringer', expect: 'kunden ringer' },
  { id: 'the surname in capitals', names: ['Tor Ås'], field: 'ask', input: 'TOR ÅS ringer', expect: 'kunden ringer' },
  { id: 'a surname that is a company form', names: ['Per Da'], field: 'ask', input: 'Per DA ringer', expect: 'kunden ringer' },

  // Call numbers (rounds 2-8).
  { id: 'number', field: 'ask', input: 'Ring 400 00 123', expect: 'Ring [nummer]' },
  { id: 'country code', field: 'ask', input: 'Ring +47 400 00 123', expect: 'Ring [nummer]' },
  { id: 'country code glued', field: 'ask', input: 'Ring 4740000123', expect: 'Ring [nummer]' },
  { id: '0047', field: 'ask', input: 'Ring 0047 400 00 123', expect: 'Ring [nummer]' },
  { id: 'dots', field: 'ask', input: 'Ring 400.00.123', expect: 'Ring [nummer]' },
  { id: 'en dashes', field: 'ask', input: 'Ring 400–00–123', expect: 'Ring [nummer]' },
  { id: 'thin spaces', field: 'ask', input: 'Ring 400 00 123', expect: 'Ring [nummer]' },
  { id: 'newline inside the number', field: 'ask', input: 'Ring 400 00\n123 i dag', expect: 'Ring [nummer] i dag' },
  { id: 'colons', field: 'ask', input: 'Ring 400:00:123', expect: 'Ring [nummer]' },
  { id: 'middle dots', field: 'ask', input: 'Ring 400·00·123', expect: 'Ring [nummer]' },
  { id: 'digit by digit', field: 'ask', input: 'Ring 4 0 0 0 0 1 2 3', expect: 'Ring [nummer]' },
  { id: 'comma copy', field: 'ask', input: 'Tlf 400 00 123, 400, 00, 123', expect: 'Tlf [nummer], [nummer]' },
  { id: 'opening hours before', field: 'ask', input: 'kl. 10.00 - 16.00 / 400 00 123', expect: 'kl. 10.00 - 16.00 / [nummer]' },
  { id: 'opening hours in brackets', field: 'ask', input: 'Man-fre 09-17 (400 00 123)', expect: 'Man-fre 09-17 ([nummer])' },
  { id: 'other number after', field: 'ask', input: '400 00 123 eller 22 00 00 00', expect: '[nummer] eller 22 00 00 00' },
  { id: 'numbered list', field: 'ask', input: '1. 490\n2. 990\n3. 400 00 123', expect: '1. 490\n2. 990\n3. [nummer]' },
  { id: 'hours line above', field: 'ask', input: 'Åpent 10-16\n400 00 123', expect: 'Åpent 10-16\n[nummer]' },
  { id: 'comma list', field: 'ask', input: '22 33 44 55, 400 00 123', expect: '22 33 44 55, [nummer]' },
  { id: 'digits glued to the key', field: 'ask', input: 'Kr 400 001 230', expect: 'Kr [nummer]' },
  { id: 'price stays', field: 'ask', input: 'Pris 4 990,- per måned', expect: 'Pris 4 990,- per måned' },
  { id: 'hours stay', field: 'ask', input: 'Åpent 10-16, man-fre', expect: 'Åpent 10-16, man-fre' },
  { id: 'org number stays', field: 'ask', input: 'Org.nr 912 345 678', expect: 'Org.nr 912 345 678' },
  { id: 'placeholder phone blocks nothing', phone: '000 00 000', field: 'ask', input: 'Kr 4 000 000 000 i året', expect: 'Kr 4 000 000 000 i året' },
  { id: 'number inside a URL', field: 'ask', input: 'Chat på https://wa.example/4740000123', expect: 'Chat på https://wa.example/[nummer]' },
  { id: 'stat with the number', field: 'stat', input: 40000123, expect: 0 },
  { id: 'stat without the number', field: 'stat', input: 25, expect: 1 },

  // Every kind of field (rounds 3-8).
  { id: 'due text with a name', field: 'dueAt', input: 'etter Kari Fiktivsen er tilbake', expect: 'etter kunden er tilbake' },
  { id: 'due text with a number', field: 'dueAt', input: 'fredag, ring 400 00 123', expect: 'fredag, ring [nummer]' },
  { id: 'channel', field: 'channel', input: 'sms 400 00 123', expect: 'sms [nummer]' },
  { id: 'todo', field: 'todo', input: 'Om-side for Kari Fiktivsen', expect: 'Om-side for kunden' },
  { id: 'out of scope number', field: 'outOfScope', input: 'Ingen SMS-varsling til 400·00·123', expect: 'Ingen SMS-varsling til [nummer]' },
  { id: 'out of scope fullwidth name', field: 'outOfScope', input: 'Ikke egen side for Ｋａｒｉ Ｆｉｋｔｉｖｓｅｎ', expect: 'Ikke egen side for kunden' },
  { id: 'change request', field: 'changeRequest', input: 'Bytt navn til Kari Fiktivsen på om-siden', expect: 'Bytt navn til kunden på om-siden' },
  { id: 'change request with an address', field: 'changeRequest', input: 'Kontaktlinje: Kari Fiktivsen/kari@fiktivsen.example', expect: 'Kontaktlinje: kunden/kari@fiktivsen.example' },
  { id: 'keyword with a name is dropped', field: 'keyword', input: 'fotograf kari fiktivsen', expect: null },
  { id: 'keyword with a number is dropped', field: 'keyword', input: 'ring 400 00 123', expect: null },
  { id: 'keyword stays', field: 'keyword', input: 'portrett oslo', expect: 'portrett oslo' },
  { id: 'credit with a name is emptied', field: 'credit', input: 'Foto: Kari Fiktivsen', expect: '' },
  { id: 'credit stays', field: 'credit', input: 'Foto: Eksempel Studio', expect: 'Foto: Eksempel Studio' },
  { id: 'file name gets the role word', field: 'fileName', input: 'Kari Fiktivsen portrett.jpg', expect: 'kunden portrett.jpg' },
  { id: 'offer title', field: 'offerTitle', input: 'Nettside for Kari Fiktivsen', expect: 'Nettside for kunden' },
  { id: 'story fact', field: 'fact:positioning.story', input: 'Kari Fiktivsen startet i 1999', expect: 'kunden startet i 1999' },
  { id: 'link label', field: 'fact:importantLinks', input: 'Bestill hos Kari Fiktivsen https://booking.example/x', expect: 'Bestill hos kunden' },

  // E-mail addresses, URLs and domains (rounds 8-9).
  { id: 'meeting e-mail with a hyphenated name', field: 'fact:contact.email', input: 'kari-fiktivsen@mail.example', expect: 'kari-fiktivsen@mail.example' },
  { id: 'social URL', field: 'fact:socials.instagram', input: 'https://instagram.example/kari-fiktivsen', expect: 'https://instagram.example/kari-fiktivsen' },
  { id: 'social handle', field: 'fact:socials.instagram', input: 'kari-fiktivsen', expect: 'kari-fiktivsen' , keep: 'must stay: a handle' },
  { id: 'link URL', field: 'fact:importantLinks.url', input: 'https://kari-fiktivsen.example/booking', expect: 'https://kari-fiktivsen.example/booking' },
  { id: 'production domain', field: 'productionDomain', input: 'kari-fiktivsen.example', expect: 'kari-fiktivsen.example' },
  { id: 'name and domain in one text', field: 'fact:positioning.story', input: 'Kari Fiktivsen ringer, se kari-fiktivsen.example', expect: 'kunden ringer, se kari-fiktivsen.example' },
  { id: 'address in brackets', field: 'ask', input: 'Kari Fiktivsen (kari@fiktivsen.example) ringer', expect: 'kunden (kari@fiktivsen.example) ringer' },
  { id: 'address after a slash', field: 'ask', input: 'Footer: Kari Fiktivsen/kari@fiktivsen.example', expect: 'Footer: kunden/kari@fiktivsen.example' },
  { id: 'address after a colon', field: 'ask', input: 'Kari Fiktivsen:kari@x.example', expect: 'kunden:kari@x.example' },
  { id: 'address after an en dash', field: 'ask', input: 'Kari Fiktivsen–kari@x.example', expect: 'kunden–kari@x.example' },
  { id: 'address after a comma', field: 'ask', input: 'Kari Fiktivsen,kari@x.example', expect: 'kunden,kari@x.example' },
  { id: 'at without a domain', field: 'ask', input: 'Kari Fiktivsen@salongen', expect: 'kunden@salongen' },
  { id: 'dotted local part', field: 'ask', input: 'Ring Kari Fiktivsen på kari.fiktivsen@post.example i morgen', expect: 'Ring kunden på kari.fiktivsen@post.example i morgen' },
  { id: 'missing space: .hun', field: 'ask', input: 'Snakk med Kari Fiktivsen.hun vet', expect: 'Snakk med kunden.hun vet' },
  { id: 'missing space: .og', field: 'ask', input: 'Kari Fiktivsen.og hun sa ja', expect: 'kunden.og hun sa ja' },
  { id: 'missing space: .er', field: 'ask', input: 'Kari Fiktivsen.er her', expect: 'kunden.er her' },
  { id: 'missing space: .side', field: 'ask', input: 'Kari Fiktivsens.side', expect: 'kundens.side' },
  { id: 'f.eks. glued', field: 'ask', input: 'f.eks.Kari Fiktivsen', expect: 'f.eks.kunden' },
  { id: 'www domain in text', field: 'ask', input: 'Kari Fiktivsen sin side www.kari.example', expect: 'kunden sin side www.kari.example' },
  { id: 'file name in text', field: 'ask', input: 'Bilde: kari-fiktivsen.jpg', expect: 'Bilde: kunden.jpg' },

  // Free text at address fields (round 9).
  { id: 'free text at contact.email', field: 'fact:contact.email', input: 'Kari Fiktivsen sin jobbmail', expect: 'kunden sin jobbmail' },
  { id: 'free text at socials', field: 'fact:socials.facebook', input: 'Kari Fiktivsen sin private side', expect: 'kunden sin private side' },
  { id: 'bare name at socials', field: 'fact:socials.facebook', input: 'Kari Fiktivsen', expect: 'kunden' },
  { id: 'free text at goal.url', field: 'fact:website.goal.url', input: 'Ring Kari Fiktivsen', expect: 'Ring kunden' },
  { id: 'free text at domain.name', field: 'fact:website.domain.name', input: 'Kari Fiktivsen sitt eget domene', expect: undefined },
  { id: 'a bare name at domain.name', field: 'fact:website.domain.name', input: 'Kari-Fiktivsen', expect: undefined },
  { id: 'a real domain at domain.name', field: 'fact:website.domain.name', input: 'kari-fiktivsen.example', expect: 'kari-fiktivsen.example' },
  { id: 'hyphenated name at contact.email', field: 'fact:contact.email', input: 'Kari-Fiktivsen', expect: 'kunden' },
  { id: 'zero-width name at socials', field: 'fact:socials.facebook', input: 'Kari\u200BFiktivsen', expect: 'kunden' },
  { id: 'surname,first at socials', field: 'fact:socials.facebook', input: 'Fiktivsen,Kari', expect: 'kunden' },
  // Enum fields take only the schema's values: free text there is no candidate and the field stays open.
  { id: 'free text at goal.category', field: 'fact:website.goal.category', input: 'booking hos Kari Fiktivsen', expect: undefined },
  { id: 'off-list goal.category', field: 'fact:website.goal.category', input: 'bestilling', expect: undefined },
  { id: 'listed goal.category stays', field: 'fact:website.goal.category', input: 'book', expect: 'book' },
  { id: 'off-list domain.ownership', field: 'fact:website.domain.ownership', input: 'Kari Fiktivsen eier domenet', expect: undefined },
  { id: 'listed domain.ownership stays', field: 'fact:website.domain.ownership', input: 'owned', expect: 'owned' },
  { id: 'off-list domain.setup', field: 'fact:website.domain.setup', input: 'venter på Kari', expect: undefined },

  // Fact routes and parents (P3 nav facts; round 10).
  { id: 'nav fact route with a name is made again', field: 'navFact:route', input: { value: 'Om Kari', route: '/om-kari', parent: 'Kari sine tjenester' }, match: /^\/om-[0-9a-f]{6}$/ },
  { id: 'nav fact route from a full name', field: 'navFact:route', input: { value: 'Om Kari Fiktivsen', route: '/kari-fiktivsen', parent: 'Om oss' }, match: /^\/om-[0-9a-f]{6}$/ },
  { id: 'nav fact parent with a name', field: 'navFact:parent', input: { value: 'Om Kari', route: '/om-kari', parent: 'Kari sine tjenester' }, expect: 'kunden sine tjenester' },
  { id: 'nav fact label with a name', field: 'navFact:value', input: { value: 'Om Kari', route: '/om-kari', parent: 'Kari sine tjenester' }, expect: 'Om kunden' },
  { id: 'nav fact route without a name stays', field: 'navFact:route', input: { value: 'Priser', route: '/priser', parent: 'Tjenester' }, expect: '/priser' },
  { id: 'nav fact parent without a name stays', field: 'navFact:parent', input: { value: 'Priser', route: '/priser', parent: 'Tjenester' }, expect: 'Tjenester' },

  // Round 10: capital letters after a dot are a new sentence, not a domain; aa/oe spellings.
  { id: 'sentence after a name: .De', field: 'ask', input: 'Ring Kari Fiktivsen.De vil ha ny logo', expect: 'Ring kunden.De vil ha ny logo' },
  { id: 'sentence after a name: .Se', field: 'ask', input: 'Snakk med Kari Fiktivsen.Se forslaget', expect: 'Snakk med kunden.Se forslaget' },
  { id: 'lower-case .se after a name', field: 'ask', input: 'Kari Fiktivsen.se på saken', expect: 'kunden.se på saken' },
  { id: 'sentence after a name in a change request', field: 'changeRequest', input: 'Ring Kari Fiktivsen.De vil ha ny logo', expect: 'Ring kunden.De vil ha ny logo' },
  { id: 'sentence after a name at contact.email', field: 'fact:contact.email', input: 'Ring Kari Fiktivsen.De vil ha ny logo', expect: 'Ring kunden.De vil ha ny logo' },
  { id: 'new TLD .salon', field: 'ask', input: 'Se kari-fiktivsen.salon', expect: 'Se kari-fiktivsen.salon' },
  { id: 'new TLD .as', field: 'ask', input: 'Se fiktivsen-kari.as', expect: 'Se fiktivsen-kari.as' },
  { id: 'brand domain e-mail keeps its local part', field: 'ask', input: 'Send til kari-fiktivsen@eksempel-salong.example', expect: 'Send til kari-fiktivsen@eksempel-salong.example' },
  { id: 'brand domain keeps its path', field: 'ask', input: 'Se eksempel-salong.example/kari-fiktivsen', expect: 'Se eksempel-salong.example/kari-fiktivsen' },
  { id: 'aa written as å', names: ['Haakon Aasen'], field: 'ask', input: 'Håkon Åsen ringer', expect: 'kunden ringer' },
  { id: 'å written as aa', names: ['Håkon Åsen'], field: 'ask', input: 'Haakon Aasen ringer', expect: 'kunden ringer' },
  { id: 'ø written as oe', names: ['Bjørn Sørensen'], field: 'ask', input: 'Bjoern Soerensen ringer', expect: 'kunden ringer' },

  // Links that call or message the number (rounds 3-4).
  { id: 'tel: link', field: 'linkCount', input: 'Ring oss tel:+4740000123', expect: 0 },
  { id: 'sms: link', field: 'linkCount', input: 'Send SMS sms:+4740000123', expect: 0 },
  { id: 'wa.me link', field: 'linkCount', input: 'WhatsApp https://wa.me/4740000123', expect: 0 },
  { id: 'a booking link stays', field: 'linkCount', input: 'Bestill https://booking.example/x', expect: 1 },
  { id: 'tel: goal link', field: 'fact:website.goal.url', input: 'tel:+4740000123', expect: undefined },

  // Directive targets (rounds 3-4).
  { id: 'page area with a name', field: 'area', input: 'page:om-kari', expect: 'page:om-kunden' },
  { id: 'route with a name', field: 'route', input: '/om-kari', match: /^\/om-[0-9a-f]{6}$/ },
  { id: 'route without a name stays', field: 'route', input: '/priser', expect: '/priser' },
  { id: 'sectionKind with a name', field: 'sectionKind', input: 'kari-portrett', expect: 'portrett' },
  { id: 'pageKind with a name', field: 'pageKind', input: 'kari-side', expect: 'side' },

  // Offer text (round 3).
  { id: 'offer intent headline', field: 'intentHeadline', input: 'Kari Fiktivsen vil ha booking', expect: 'kunden vil ha booking' },
  { id: 'offer intent want', field: 'intentWant', input: 'Ring 400 00 123', expect: 'Ring [nummer]' },
  { id: 'offer includes', field: 'include', input: 'Opplæring for Kari Fiktivsen', expect: 'Opplæring for kunden' },

  // Meeting notes (round 2).
  { id: 'promise', field: 'promise', input: 'Vi ringer Kari Fiktivsen på 400 00 123', expect: 'Vi ringer kunden på [nummer]' },
  { id: 'request', field: 'request', input: 'Kari Fiktivsen ønsker nettbutikk', expect: 'kunden ønsker nettbutikk' },
  { id: 'open question', field: 'openQuestion', input: 'Har Kari Fiktivsen egne bilder?', expect: 'Har kunden egne bilder?' },
  { id: 'approval signal', field: 'approvalSignal', input: 'Kari Fiktivsen sa ja', expect: 'kunden sa ja' },

  // Identity and address values (rounds 3-6).
  { id: 'brand name from a meeting', field: 'fact:identity.brandName', input: 'Salong Kari Fiktivsen', expect: 'Salong kunden' },
  { id: 'address with c/o', field: 'fact:contact.address', input: 'c/o Kari Fiktivsen, Storgata 1', expect: 'c/o kunden, Storgata 1' },

  // Particles and common-word names (rounds 4-6).
  { id: 'name with particles', names: ['Anna van der Berg'], field: 'ask', input: 'Anna van der Berg ringer', expect: 'kunden ringer' },
  { id: 'first name of a name with particles', names: ['Anna van der Berg'], field: 'ask', input: 'Snakk med Anna', expect: 'Snakk med kunden' },
  { id: 'particles and a common surname stay', names: ['Anna van der Berg'], field: 'ask', input: 'Hos van der Berg', expect: 'Hos van der Berg' },
  { id: 'Tom as a word', names: ['Tom Fiktivsen'], field: 'ask', input: 'Rommet står tom', expect: 'Rommet står tom' },
  { id: 'Tom alone stays', names: ['Tom Fiktivsen'], field: 'ask', input: 'Tom ringer', expect: 'Tom ringer' },
  { id: 'Tom in a full name', names: ['Tom Fiktivsen'], field: 'ask', input: 'Tom Fiktivsen ringer', expect: 'kunden ringer' },
  { id: 'Live as a word', names: ['Live Fiktivsen'], field: 'ask', input: 'Live-sending på fredag', expect: 'Live-sending på fredag' },
  { id: 'Max as a word', names: ['Max Fiktivsen'], field: 'ask', input: 'Max 20 bilder', expect: 'Max 20 bilder' },

  // Other name sources (rounds 1-5).
  { id: 'name from the internal profile store', internal: ['Ola Eiersen'], field: 'ask', input: 'Ola Eiersen ringer', expect: 'kunden ringer' },
  { id: 'first name from the internal profile store', internal: ['Ola Eiersen'], field: 'ask', input: 'Eiersen sa ja', expect: 'kunden sa ja' },
  { id: 'first name shared by the client and staff', staff: ['Kari Selgersen'], field: 'ask', input: 'Kari ringer', expect: 'personen ringer' },

  // Round 11 (reviewer's rows).
  { id: 'Illustrator file is no domain', field: 'fileName', input: 'kari-fiktivsen-logo.ai', expect: 'kunden-logo.ai' },
  { id: 'comma before a lower-case word', names: ['Stein Sand'], field: 'ask', input: 'Vi leverer sand, stein og grus', expect: 'Vi leverer sand, stein og grus' },
  { id: 'comma before a domain', field: 'fact:positioning.story', input: 'Siden til Kari, fiktivsen.no, er fra 2012', expect: 'Siden til kunden, fiktivsen.no, er fra 2012' },
  { id: 'æøå domain from a meeting', field: 'fact:website.domain.name', input: 'frisør-kari.no', expect: 'frisør-kari.no' },
  { id: 'æøå domain from the portal', field: 'portalDomain', input: 'frisør-kari.no', expect: 'frisør-kari.no' },
  { id: 'ø domain from a meeting', field: 'fact:website.domain.name', input: 'bjørnstad.no', expect: 'bjørnstad.no' },
  { id: 'surname compound with a lower-case word', field: 'fact:positioning.story', input: 'Fiktivsen-familien har drevet salongen siden 1985', expect: 'kunden-familien har drevet salongen siden 1985' },
  { id: 'first name before a slash', field: 'todo', input: 'Send korrektur til Kari/Ola', expect: 'Send korrektur til kunden/Ola' },
  { id: 'two known contact persons joined by a slash', internal: ['Ola Nordmann'], field: 'ask', input: 'Kari/Ola sender bilder innen fredag', expect: 'kunden/kunden sender bilder innen fredag' },
  { id: 'first name after a slash', internal: ['Ola Nordmann'], field: 'ask', input: 'Ola/Kari', expect: 'kunden/kunden' },
  { id: 'surnames joined by a slash', internal: ['Ola Nordmann'], field: 'todo', input: 'Fiktivsen/Nordmann', expect: 'kunden/kunden' },
  { id: 'v/ before a first name', field: 'todo', input: 'Faktura til Eksempel Salong AS v/Kari', expect: 'Faktura til Eksempel Salong AS v/kunden' },
  { id: 'capitalised name in a URL path stays', field: 'ask', input: 'Se https://eksempel.no/Kari', expect: 'Se https://eksempel.no/Kari', keep: 'a name inside a real URL is a documented limit' },
  { id: 'capitalised name in a bare domain path stays', field: 'ask', input: 'Se eksempel.no/om/Kari', expect: 'Se eksempel.no/om/Kari', keep: 'a name inside a real domain path is a documented limit' },
  { id: 'link host with an unlisted TLD is text', field: 'ask', input: 'Lenk til bit.ly/Kari', expect: 'Lenk til bit.ly/kunden' },
  { id: 'capital TLD after a hyphenated name', field: 'ask', input: 'Se Kari-Fiktivsen.NO', expect: 'Se kunden.NO' },
  { id: 'country code in brackets', field: 'ask', input: 'Ring (+47) 400 00 123', match: /^Ring \(?\[nummer\]\)?$/ },

  // Kundedata and admin values stay (rounds 1-8).
  { id: 'Kundedata e-mail', field: 'kundedata:companyEmail:contact.email', input: 'post@kari-fiktivsen.example', expect: 'post@kari-fiktivsen.example' },
  { id: 'Kundedata phone equal to the call number', field: 'kundedata:companyPhone:contact.phone', input: '400 00 123', expect: '400 00 123' , keep: 'must stay: Kundedata' },
  { id: 'admin review value', field: 'admin:positioning.toneOfVoice', input: 'Varm, slik Kari Fiktivsen snakker', expect: 'Varm, slik Kari Fiktivsen snakker' , keep: 'must stay: an admin value' },
];

let seq = 0;
const nextId = (prefix) => `${prefix}-${String(++seq).padStart(12, '0')}`;
const fact = (path, value, extra = {}) => ({ ...BASE, id: nextId('f'), type: 'fact', path, value, quote: 'sitat', ...extra });

function getPath(target, path) {
  return path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), target);
}

function runRow(row) {
  const client = { id: 'syn-corpus', contactPerson: (row.names || [CLIENT])[0], contactPhone: row.phone || PHONE, businessName: row.brand || BRAND };
  const knownNames = [
    ...(row.names || [CLIENT]).map((name) => ({ name, role: 'client' })),
    ...(row.internal || []).map((name) => ({ name, role: 'client' })),
    { name: SELLER, role: 'sales' },
    ...(row.staff || []).map((name) => ({ name, role: 'sales' })),
  ];
  const sources = { meetings: [], parts: { meetings: [] }, bank: {}, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null, knownNames };
  const items = [];
  const reviews = {};
  let read;
  const [kind, path, target] = row.field.split(':');
  switch (kind) {
    case 'ask':
      items.push({ ...BASE, id: nextId('dir'), type: 'directive', kind: 'change', scope: 'element', area: 'hero', ask: row.input, quote: row.input });
      read = (brief) => brief.directives[0]?.ask;
      break;
    case 'area':
    case 'route':
    case 'sectionKind':
    case 'pageKind':
      items.push({ ...BASE, id: nextId('dir'), type: 'directive', kind: 'change', scope: 'page', area: kind === 'area' ? row.input : 'page:om', route: kind === 'route' ? row.input : '/om', sectionKind: kind === 'sectionKind' ? row.input : null, pageKind: kind === 'pageKind' ? row.input : null, ask: 'Endre siden', quote: 'endre siden' });
      read = (brief) => (kind === 'area' ? brief.directives[0]?.target.area : brief.directives[0]?.target[kind]);
      break;
    case 'promise':
      items.push({ ...BASE, id: nextId('pr'), type: 'promise', featureKey: 'booking', text: row.input, quote: row.input });
      read = (brief) => brief.promises[0]?.text;
      break;
    case 'request':
      items.push({ ...BASE, id: nextId('rq'), type: 'request', kind: 'contact-info', text: row.input, quote: row.input });
      read = (brief) => brief.requests[0]?.text;
      break;
    case 'openQuestion':
    case 'approvalSignal':
      items.push({ ...BASE, id: nextId(kind === 'openQuestion' ? 'oq' : 'ap'), type: kind, text: row.input, quote: row.input });
      read = (brief) => brief[kind === 'openQuestion' ? 'openQuestions' : 'approvalSignals'][0]?.text;
      break;
    case 'linkCount':
      items.push(fact('importantLinks', row.input));
      read = (brief) => brief.facts.importantLinks.length;
      break;
    case 'intentHeadline':
    case 'intentWant':
    case 'include':
      sources.offer = { id: 'o1', status: 'accepted', clientIntent: { headline: kind === 'intentHeadline' ? row.input : 'Ny side', wants: [kind === 'intentWant' ? row.input : 'Booking'] }, products: [{ name: 'Basis', includes: [kind === 'include' ? row.input : 'Oppsett'] }] };
      read = (brief) => (kind === 'intentHeadline' ? brief.offer?.clientIntent?.headline : kind === 'intentWant' ? brief.offer?.clientIntent?.wants[0] : brief.offer?.includes.find((entry) => entry !== 'Basis'));
      break;
    case 'dueAt':
    case 'channel':
      items.push({ ...BASE, id: nextId('fu'), type: 'followUp', text: 'Ringe', quote: 'ringer', who: 'x', [kind]: row.input });
      read = (brief) => brief.followUps[0]?.[kind];
      break;
    case 'fact':
      if (path === 'importantLinks.url') {
        items.push(fact('importantLinks', row.input));
        read = (brief) => brief.facts.importantLinks[0]?.url;
      } else if (path === 'importantLinks') {
        items.push(fact(path, row.input));
        read = (brief) => brief.facts.importantLinks[0]?.label;
      } else {
        items.push(fact(path, row.input));
        read = path.startsWith('website.') ? (brief) => getPath(brief.profile, path) : (brief) => getPath(brief.facts, path);
      }
      break;
    case 'todo':
    case 'outOfScope':
      sources.projectDocument = { todos: [{ id: 't1', category: kind === 'todo' ? 'Innhold' : 'Utenfor scope', title: row.input, detail: 'x' }] };
      read = kind === 'todo' ? (brief) => brief.todos[0]?.title : (brief) => [brief.outOfScope[0]?.title, brief.profile.website.outOfScope?.[0]];
      break;
    case 'changeRequest':
      sources.changeRequests = [{ id: 'c1', type: 'text', title: row.input, status: 'open' }];
      read = (brief) => brief.changeRequests[0]?.title;
      break;
    case 'keyword':
      sources.seo = { agreedKeywords: [{ keyword: row.input, status: 'approved', source: 'sales' }] };
      read = (brief) => brief.seo.agreedKeywords[0]?.keyword ?? null;
      break;
    case 'credit':
    case 'fileName':
      sources.media = [{ id: 'a1', source: 'portal', bucket: 'gallery', fileName: kind === 'fileName' ? row.input : 'bilde.jpg', credit: kind === 'credit' ? row.input : '', mime: 'image/jpeg', bytes: 1000, sha256: 'b'.repeat(64) }];
      read = (brief) => brief.facts.media.manifest[0]?.[kind];
      break;
    case 'productionDomain':
      sources.cmsSetup = { siteId: 's1', productionDomain: row.input, seller: { legalName: '', orgNumber: '' }, approval: { clientApprovedAt: '' } };
      read = (brief) => brief.cmsSetup.productionDomain;
      break;
    case 'offerTitle':
      sources.offer = { id: 'o1', status: 'accepted', contract: { summary: { title: row.input } }, products: [{ name: 'Basis' }] };
      read = (brief) => brief.offer?.title;
      break;
    case 'stat':
      items.push(fact('claims.stats', String(row.input), { number: row.input, unit: '', label: 'tall', quote: `tallet er ${row.input}` }));
      read = (brief) => brief.facts.claims.stats.length;
      break;
    case 'portalDomain':
      sources.bank = { websiteCreatorQuestions: { websiteDomain: row.input } };
      read = (brief) => brief.profile.website.domain?.name;
      break;
    case 'kundedata':
      sources.bank = { generalInfo: { [path]: row.input } };
      read = (brief) => getPath(brief.facts, target);
      break;
    case 'navFact': {
      const item = fact('website.routing.nav', row.input.value, row.input);
      items.push(item);
      const redacted = redactMeetingItems([item], { names: knownNames, brandValues: [client.businessName], phoneBlockKeys: ['40000123'] })[0];
      read = () => redacted[path];
      break;
    }
    case 'admin':
      items.push(fact(path, 'Som en venn'));
      reviews.facts = { [path]: { status: 'accepted', value: row.input, by: 'anna', at: '2026-12-01T10:00:00.000Z' } };
      read = (brief) => getPath(brief.facts, path);
      break;
    default:
      throw new Error(`unknown field ${row.field}`);
  }
  const brief = assembleBrief({ client, sources, extraction: { items }, reviews, now: NOW });
  return { brief, output: read(brief) };
}

test(`the redaction corpus has at least 80 rows with unique ids (${ROWS.length})`, () => {
  assert.ok(ROWS.length >= 80, `${ROWS.length} rows`);
  assert.equal(new Set(ROWS.map((row) => row.id)).size, ROWS.length, 'row ids are unique');
  for (const row of ROWS) assert.ok('expect' in row || row.match, `${row.id}: an exact output or a pattern`);
});

// Folding for the scan: accents and marks off, ø -> o, æ -> ae, aa -> a, oe -> o, lower case.
function scanFold(value) {
  return String(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/aa/g, 'a').replace(/oe/g, 'o');
}
// E-mail addresses, URLs and domains (names inside them stay by design), found independently of the code.
const SCAN_ADDRESS_RE = /[\p{L}\p{N}._%+-]*@[\p{L}\p{N}.-]+|(?:https?:\/\/|www\.)[^\s"\\]+|[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:example|no|as|salon)(?![\p{L}\p{N}])(?:\/[^\s"\\]*)?/gu;

function scanParts(row) {
  const names = [...(row.names || [CLIENT]), ...(row.internal || []), SELLER, ...(row.staff || [])];
  const parts = new Set();
  for (const name of names) {
    for (const word of nameForms(name).nameWords) {
      for (const piece of word.split('-')) {
        const folded = scanFold(piece);
        if ([...folded].length >= 3 && !isCommonNameWord(piece)) parts.add(folded);
      }
    }
  }
  return [...parts];
}

function scanBrief(row, brief) {
  const text = `${JSON.stringify(brief)}\n${renderBriefMarkdown(brief)}`;
  const folded = scanFold(text.replace(SCAN_ADDRESS_RE, ' '));
  for (const part of scanParts(row)) {
    const at = folded.search(new RegExp(`(?<![\\p{L}])${part}`, 'u'));
    assert.equal(at, -1, `name part "${part}" in the brief: ${JSON.stringify(folded.slice(Math.max(0, at - 40), at + 40))}`);
  }
  const key = phoneDigitsKey(row.phone || PHONE);
  if (key) assert.equal(text.replace(/(?<=\d)[^\p{L}\d]{1,4}(?=\d)/gu, '').includes(key), false, 'call-number key in the brief');
}

for (const row of ROWS) {
  test(`corpus: ${row.id}`, () => {
    const { brief, output } = runRow(row);
    const outputs = Array.isArray(output) ? output : [output];
    for (const value of outputs) {
      if ('expect' in row) assert.deepEqual(value, row.expect, `${row.field} ${JSON.stringify(row.input)}`);
      if (row.match) assert.match(String(value ?? ''), row.match, `${row.field} ${JSON.stringify(row.input)}`);
      for (const part of row.absent || []) assert.equal(String(value ?? '').includes(part), false, `${row.field} ${JSON.stringify(row.input)} -> ${JSON.stringify(value)} holds ${part}`);
    }
    if (!row.keep) scanBrief(row, brief);
    const checked = validateDeliveryBrief(brief);
    assert.equal(checked.valid, true, JSON.stringify(checked.errors));
  });
}
