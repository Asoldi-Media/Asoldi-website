/**
 * What each catalogue service means. Section 1 of the contract stays a short
 * "what this client gets" list. These texts explain the words themselves and
 * apply to every standard tier and to custom offers that use the same names.
 *
 * Marketing fluff (custom apps / advanced APIs / dedicated server) is only on
 * the public /pricing Skreddersydd card — not here, not in the calculator.
 */

export const SERVICE_MEANINGS_EN = [
  {
    title: 'Website design and development',
    text: 'Full website design includes responsive design (phone, tablet and desktop), development and layout of the agreed pages. The site is HTML-based, has a sitemap, and is set up for the Client’s domain.',
  },
  {
    title: 'Domain connection',
    text: 'The Client must buy and own their own domain if they do not already have one. Asoldi does not sell the domain name. If the Client already has a domain, Asoldi connects it to the hosting included in the monthly price. Connection work is included; the Client pays their domain registrar separately for the name itself.',
  },
  {
    title: 'Hosting and uptime',
    text: 'While the subscription is active the website is hosted on the Asoldi / Hostinger network. Hosting means the site is kept online with commercially reasonable uptime. Planned maintenance and third-party outages can occur. Hosting is included in the monthly price.',
  },
  {
    title: 'Maintenance and data storage',
    text: 'Maintenance is the ongoing upkeep of the website so it stays available: security, backups and technical care. Asoldi takes data storage seriously and stores Client website data only to operate, secure and maintain the service, as described in the Data Processing Agreement.',
  },
  {
    title: 'Contact form and standard sections',
    text: 'The site includes a contact form and the usual business sections needed for the chosen scope (for example about, services and contact). The form lets visitors send a message and leave an email address so they can reach the Client.',
  },
  {
    title: 'Content changes',
    text: 'Up to four (4) content changes per month are included. These are smaller updates such as prices, images, text or similar visual or content edits. Adding or removing sections, or a larger rebuild, is outside this allowance unless agreed separately.',
  },
  {
    title: 'Guidance meeting (once)',
    text: 'One onboarding meeting is included. It is held once, not as recurring training. For every tier Asoldi shows how to use the Client CMS. When ecommerce is in scope, the same meeting also covers how to add products, add customers and connect a payment processor. After that, basic questions are allowed as part of management. Asoldi does not provide ongoing website-editing training.',
  },
  {
    title: 'SEO (when included in Section 1)',
    text: 'SEO is ongoing work on the agreed keywords: on-page and technical structure, sitemap, and work toward visibility in Google Search, Google Maps and AI search assistants. Optional location- or keyword-related blog posts (up to three per week when the Client wants them) and the Asoldi client backlink network are part of that work when the chosen tier includes them. Managing or developing the Client’s Google Business Profile is a separate product and is not included. Asoldi does not guarantee a specific ranking, traffic volume or revenue result.',
  },
  {
    title: 'Reviews and social media sync (when included in Section 1)',
    text: 'Review display and automatic social-media sync require the Client to log in to the relevant accounts so Asoldi can connect the sync. Asoldi does not store the Client’s social-media login passwords in the Client’s asoldi.com profile. The Client remains the owner of those accounts.',
  },
  {
    title: 'Email list gathering (when included in Section 1)',
    text: 'The website can collect email addresses (for example through a form) and store them for the Client’s marketing, subject to the Client’s own legal duties as controller.',
  },
  {
    title: 'Analytics and reporting (when included in Section 1)',
    text: 'Where the chosen tier includes it, reporting is delivered in the Asoldi CMS analytics page (basic every 14 days on Tier 2, advanced every 7 days on Tier 3). Tier 1 has no analytics page and no scheduled report. A separate PDF is not included unless agreed in writing.',
  },
  {
    title: 'Ecommerce (when included in Section 1)',
    text: 'Ecommerce means a store with product pages, checkout and customer registration, kept available and maintained while the subscription is active. Reasonable catalogue and checkout adjustments fall under the monthly change allowance unless a larger rebuild is agreed separately.',
  },
  {
    title: 'POS / cash-register connection (when included in Section 1)',
    text: 'A one-time integration that connects the Client website (typically the webshop catalogue, stock and/or orders) to the Client’s existing point-of-sale / cash-register system (kassasystem), using that vendor’s documented API or official integration. Asoldi does not sell, license, host or support the POS software or hardware. The Client must already have a POS with a usable integration path, and must give Asoldi the access needed (API keys, admin login or a vendor contact) within a reasonable time after signing. Ongoing POS fees are paid by the Client to the POS vendor. The work is the connection itself as that vendor’s integration allows. Custom POS development, hardware, or work beyond that integration is outside this fee and is quoted separately.',
  },
  {
    title: 'Third-party host and domain connection (when included in Section 1)',
    text: 'A one-time setup that points the Client’s own domain and existing third-party hosting at the website, instead of Asoldi’s included hosting. The Client pays their host and domain registrar. Asoldi does not provide ongoing hosting in that case. The fee is billed once as listed in Section 1.',
  },
];

export const SERVICE_MEANINGS_NO = [
  {
    title: 'Nettsidedesign og utvikling',
    text: 'Full nettsideutvikling omfatter responsivt design (mobil, nettbrett og PC), utvikling og layout av de avtalte sidene. Siden er HTML-basert, har sitemap og settes opp mot kundens domene.',
  },
  {
    title: 'Domenekobling',
    text: 'Kunden må kjøpe og eie sitt eget domene hvis de ikke allerede har ett. Asoldi selger ikke domenenavnet. Har kunden allerede et domene, kobler Asoldi det til hostingen som inngår i månedsprisen. Koblingsarbeidet er inkludert; kunden betaler domeneregistratoren separat for selve navnet.',
  },
  {
    title: 'Hosting og oppetid',
    text: 'Så lenge abonnementet er aktivt hostes nettsiden på Asoldis Hostinger-nettverk. Hosting betyr at siden holdes tilgjengelig med kommersielt rimelig oppetid. Planlagt vedlikehold og feil hos tredjepart kan forekomme. Hosting inngår i månedsprisen.',
  },
  {
    title: 'Vedlikehold og datalagring',
    text: 'Vedlikehold er løpende drift slik at siden holder seg oppe: sikkerhet, sikkerhetskopier og teknisk stell. Asoldi tar datalagring på alvor og lagrer kundens nettsidedata for å drifte, sikre og vedlikeholde tjenesten, som beskrevet i databehandleravtalen.',
  },
  {
    title: 'Kontaktskjema og standard seksjoner',
    text: 'Siden har kontaktskjema og de vanlige bedriftsseksjonene som hører til valgt omfang (for eksempel om oss, tjenester og kontakt). Skjemaet lar besøkende sende melding og legge igjen e-post, slik at de kan nå kunden.',
  },
  {
    title: 'Innholdsendringer',
    text: 'Inntil fire (4) innholdsendringer per måned inngår. Det er mindre oppdateringer som priser, bilder, tekst eller tilsvarende visuell/innholdsmessig justering. Å legge til eller fjerne seksjoner, eller en større ombygging, ligger utenfor denne kvoten med mindre det avtales særskilt.',
  },
  {
    title: 'Veiledningsmøte (én gang)',
    text: 'Ett oppstartsmøte inngår. Det holdes én gang, ikke som løpende opplæring. På alle nivåer viser Asoldi hvordan kunden bruker CMS. Når nettbutikk inngår, dekker samme møte også hvordan man legger inn produkter, legger til kunder og kobler til en betalingsløsning. Etter det er enkle spørsmål tillatt som del av administrasjonen. Asoldi gir ikke løpende opplæring i å redigere nettsiden.',
  },
  {
    title: 'SEO (når det inngår i valgt nivå)',
    text: 'SEO er løpende arbeid mot avtalte søkeord: tekst og teknisk struktur på siden, sitemap, og arbeid mot synlighet i Google Søk, Google Maps og AI-søk. Valgfrie steds- eller søkeordsrelaterte blogginnlegg (inntil tre per uke når kunden ønsker det) og Asoldis internlenkenettverk inngår når valgt nivå inkluderer det. Drift eller utvikling av kundens Google Business Profile er et eget produkt og inngår ikke. Asoldi garanterer ikke en bestemt plassering, et bestemt trafikkvolum eller et bestemt omsetningsresultat.',
  },
  {
    title: 'Anmeldelser og synk mot sosiale medier (når det inngår)',
    text: 'Visning av anmeldelser og automatisk synk mot sosiale medier krever at kunden logger inn på de aktuelle kontoene slik at Asoldi kan koble synken. Asoldi lagrer ikke kundens innloggingspassord til sosiale medier i kundens profil på asoldi.com. Kunden eier fortsatt kontoene.',
  },
  {
    title: 'Innsamling av e-postlister (når det inngår)',
    text: 'Nettsiden kan samle e-postadresser (for eksempel via skjema) og lagre dem til kundens markedsføring, innenfor kundens eget behandlingsansvar.',
  },
  {
    title: 'Analyse og rapportering (når det inngår)',
    text: 'Der valgt nivå inkluderer det, leveres rapportering i analysesiden i Asoldi CMS (grunrapport hver 14. dag på nivå 2, avansert hver 7. dag på nivå 3). Nivå 1 har verken analyseside eller planlagt rapport. En separat PDF inngår ikke med mindre det er avtalt skriftlig.',
  },
  {
    title: 'Nettbutikk (når det inngår)',
    text: 'Nettbutikk betyr butikk med produktsider, utsjekk og kunderegistrering, som holdes tilgjengelig og vedlikeholdt så lenge abonnementet er aktivt. Rimelige justeringer i katalog og utsjekk faller inn under den månedlige endringskvoten med mindre en større ombygging avtales særskilt.',
  },
  {
    title: 'Kassasystem-oppkobling (når det inngår)',
    text: 'Engangsarbeid som kobler nettsiden (vanligvis nettbutikkens katalog, lager og/eller ordrer) til kundens eksisterende kassasystem, via leverandørens dokumenterte API eller offisielle integrasjon. Asoldi selger, lisensierer, hoster eller supporterer ikke kassasystemet eller kassahardware. Kunden må allerede ha et kassasystem med en brukbar integrasjonsvei, og gi Asoldi nødvendig tilgang (API-nøkler, admininnlogging eller leverandørkontakt) innen rimelig tid etter signering. Løpende avgift til kassaleverandøren betales av kunden. Arbeidet er selve oppkoblingen slik leverandørens integrasjon tillater. Egenutvikling, hardware eller arbeid utenfor den integrasjonen inngår ikke og avtales særskilt.',
  },
  {
    title: 'Tredjeparts host og domenekobling (når det inngår)',
    text: 'Engangsoppsett som peker kundens eget domene og eksisterende tredjepartshosting mot nettsiden, i stedet for Asoldis inkluderte hosting. Kunden betaler vert og domeneregistrator selv. Asoldi leverer da ikke løpende hosting. Gebyret faktureres én gang som oppgitt i kontraktens punkt 1.',
  },
];
