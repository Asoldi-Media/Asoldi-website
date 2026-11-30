const queries = [
  'https://data.brreg.no/enhetsregisteret/api/enheter?navn=bilrigg&size=20',
  'https://data.brreg.no/enhetsregisteret/api/underenheter?navn=bilrigg&size=20',
  'https://data.brreg.no/enhetsregisteret/api/enheter?navn=varebilinnredning&size=20',
  'https://data.brreg.no/enhetsregisteret/api/underenheter?navn=varebilinnredning&size=20',
  'https://data.brreg.no/enhetsregisteret/api/enheter?navn=ostre%20rosten&size=20',
];

for (const url of queries) {
  const r = await fetch(url);
  const d = await r.json();
  const units = d?._embedded?.enheter || d?._embedded?.underenheter || [];
  console.log('\n', url);
  for (const u of units.slice(0, 10)) {
    console.log(
      [
        u.organisasjonsnummer,
        u.navn,
        u.forretningsadresse?.adresse?.[0],
        u.forretningsadresse?.poststed,
        u.overordnetEnhet,
      ]
        .filter(Boolean)
        .join(' | ')
    );
  }
}

const page = await (
  await fetch('https://www.bilrigg.no/', { headers: { 'User-Agent': 'Mozilla/5.0' } })
).text();
console.log('\norg-like snippets:');
for (const m of page.matchAll(/org[^<]{0,50}\d{3}[\s.]?\d{3}[\s.]?\d{3}/gi)) {
  console.log(m[0]);
}
const digits = [...new Set([...page.matchAll(/\b\d{3}\s?\d{3}\s?\d{3}\b/g)].map((m) => m[0].replace(/\s/g, '')))];
console.log('9-digit candidates', digits.slice(0, 30));
