/**
 * Client-facing lines from a workshop guide. Staff-only lines (internal, conflict)
 * stay off the portal and the prep mail. The guide itself is unchanged.
 *
 * Titles are the email questions below. A line's text and quote are meeting talk
 * and never go in the mail.
 */

function text(value) {
  return String(value ?? '').trim();
}

/** fieldPath -> the question we mail. Anything else is never mailed. */
export const CLIENT_QUESTIONS = Object.freeze({
  'website.goal.category': 'Hva er det viktigste besøkende skal gjøre på nettsiden: ringe, bestille, sende melding eller noe annet?',
  'website.goal.text': 'Hva skal det stå på hovedknappen på nettsiden?',
  'website.domain.name': 'Hvilket domene skal nettsiden ligge på?',
  'website.domain.ownership': 'Eier dere domenet allerede, eller skal vi hjelpe dere å skaffe et?',
  'website.pages.new': 'Er det sider dere ønsker på nettsiden som vi ikke har laget ennå? I så fall hvilke?',
  'business.email': 'Hvilken e-postadresse skal kundene deres bruke for å kontakte dere?',
  'business.phone': 'Hvilket telefonnummer skal stå på nettsiden?',
  'business.address': 'Hvilken adresse skal stå på nettsiden?',
  'business.onlineOnly': 'Har dere et sted kundene kan besøke, eller er dere bare på nett?',
  'business.openingHours': 'Hva er åpningstidene deres?',
  'business.socials': 'Hvilke sosiale medier skal vi lenke til fra nettsiden?',
  'business.industry': 'Hva slags virksomhet driver dere?',
  'business.businessWhat': 'Hva gjør bedriften deres, kort fortalt?',
  'business.audience': 'Hvem er kundene deres?',
});

/**
 * Need lines a client may answer: open, spoken, allow-listed business or website questions.
 * Each id is `guide:<fieldPath>`.
 * @returns {{ id: string, title: string, detail: string, source: string }[]}
 */
export function guideLinesForClient(guide) {
  const sections = Array.isArray(guide?.sections) ? guide.sections : [];
  const out = [];
  const seen = new Set();
  for (const section of sections) {
    const lines = Array.isArray(section?.lines) ? section.lines : [];
    for (const line of lines) {
      const dataSet = text(line?.dataSet).toLowerCase();
      if (dataSet !== 'business' && dataSet !== 'website') continue;
      if (text(line?.status).toLowerCase() !== 'open') continue;
      if (line?.spoken === false) continue;
      const fieldPath = text(line?.fieldPath);
      const title = Object.hasOwn(CLIENT_QUESTIONS, fieldPath) ? CLIENT_QUESTIONS[fieldPath] : '';
      if (!title || seen.has(fieldPath)) continue;
      seen.add(fieldPath);
      out.push({
        id: `guide:${fieldPath}`,
        title,
        detail: '',
        source: 'guide',
      });
    }
  }
  return out;
}
