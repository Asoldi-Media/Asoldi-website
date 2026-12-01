// Promise-versus-feature check for the cancellation and export clause (hub-legal rule: the catalog texts
// describe only what is built). Each promise names the pattern that marks it in the clause text and the
// source markers that show the feature exists; unbuiltExportPromises() lists the promises in the clause whose
// feature is missing. scripts/cancellation-stops.test.mjs runs it on the tree, and again with the export route
// hidden (negative control).
import { readFileSync } from 'node:fs';
import { clauseById } from './legal/catalog.js';

const ROOT = new URL('../', import.meta.url);

// The export answers 503 sources-unavailable until server.js hands the routes their data sources (Maker static
// site, CMS /admin/export/data, media). Until this marker is in server.js the clause must not promise the export.
const WIRED = { file: 'server.js', contains: 'exportSources:' };

export const EXPORT_PROMISES = Object.freeze([
  {
    id: 'portal-export',
    nb: /i kundeportalen fram til hostingen stopper/,
    en: /in the client portal until hosting stops/,
    built: [
      { file: 'lib/routes/export-routes.js', contains: "app.post('/api/client/export'" },
      { file: 'lib/routes/optional-routes.js', contains: "'./export-routes.js': exportRoutes" },
      WIRED,
    ],
  },
  {
    id: 'link-once-seven-days',
    nb: /kan brukes én gang og gjelder i 7 dager/,
    en: /works once and is valid for 7 days/,
    built: [
      { file: 'lib/export-jobs.js', contains: 'EXPORT_LINK_DAYS = 7' },
      { file: 'lib/export-jobs.js', contains: 'job.usedAt = ' },
      WIRED,
    ],
  },
  {
    id: 'export-contents',
    nb: /den ferdige nettsiden, CMS-data \(produkter, bestillinger, kunder, innlegg, skjemaer og samtykkeregister\) som JSON og CSV, og mediefilene/,
    en: null,
    built: [WIRED, { file: 'lib/export-package.js', contains: "DATA_SECTIONS = Object.freeze(['products', 'orders', 'customers', 'posts', 'forms', 'consent'])" }],
  },
  {
    id: 'no-cms-server-code',
    nb: /Koden til Asoldi CMS følger ikke med/,
    en: /The Asoldi CMS follows its licence and is not transferred/,
    built: [{ file: 'lib/export-package.js', contains: 'isServerCodePath' }],
  },
]);

function defaultRead(file) {
  try {
    return readFileSync(new URL(file, ROOT), 'utf8');
  } catch {
    return '';
  }
}

/** Ids of the promises that the clause makes and the tree does not build. `read(file)` gives a file's text ('' when absent). */
export function unbuiltExportPromises({ clause = clauseById('general.cancellation'), read = defaultRead } = {}) {
  const all = [
    ...(clause?.nb?.terms || []),
    ...(clause?.nb?.contract || []),
    ...(clause?.en?.contract || []),
  ].join('\n');
  const missing = [];
  for (const promise of EXPORT_PROMISES) {
    const made = (promise.nb && promise.nb.test(all)) || (promise.en && promise.en.test(all));
    if (!made) continue;
    if (!promise.built.every((marker) => read(marker.file).includes(marker.contains))) missing.push(promise.id);
  }
  return missing;
}
