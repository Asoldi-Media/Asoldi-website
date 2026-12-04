/**
 * Client-facing lines from a workshop guide. Staff-only lines (internal, conflict)
 * stay off the portal and the prep mail. The guide itself is unchanged.
 */

function text(value) {
  return String(value ?? '').trim();
}

/**
 * Need lines a client may answer: open business or website questions.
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
      const fieldPath = text(line?.fieldPath);
      if (!fieldPath || fieldPath.startsWith('internal.')) continue;
      if (seen.has(fieldPath)) continue;
      const title = text(line?.text) || text(line?.quote);
      if (!title) continue;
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
