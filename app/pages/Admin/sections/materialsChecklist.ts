// Groups the lines of the needs list into the four material groups shown on the steps page.

export type MaterialLine = {
  id?: string;
  bucket?: string;
  title?: string;
  detail?: string;
  status?: string;
};

export type MaterialsLine = { id: string; text: string; done: boolean; note: string };
export type MaterialsGroup = { key: string; label: string; done: boolean; lines: MaterialsLine[] };

const GROUPS: { key: string; label: string; ids: string[] }[] = [
  { key: 'logo', label: 'Logo', ids: ['have.logo', 'need.logo'] },
  { key: 'products', label: 'Produkter', ids: ['have.product-count', 'have.product-notes', 'need.products'] },
  { key: 'images', label: 'Bilder', ids: ['have.media-count', 'have.maker-uploads', 'need.media'] },
  { key: 'hours', label: 'Åpningstider', ids: ['have.opening-hours', 'heard.hours'] },
];

// These lines are always present, also with a count of zero. A zero means nothing was found.
const COUNT_IDS = new Set(['have.product-count', 'have.media-count', 'have.maker-uploads']);

const NOTE_BY_STATUS: Record<string, string> = {
  received: 'Mottatt på e-post',
  checked: 'Avkrysset',
};

function clean(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function lineDone(id: string, status: string) {
  if (id.startsWith('have.')) return true;
  if (id.startsWith('need.')) return status === 'filled' || status === 'received' || status === 'checked';
  return false;
}

/**
 * The four groups, always in the same order. Lines with other ids (the domain among them) are
 * left out, missing ids are fine, and a group without lines is open.
 */
export function materialsChecklist(lines: MaterialLine[] | null | undefined): MaterialsGroup[] {
  const rows = Array.isArray(lines) ? lines.filter((row) => row && typeof row === 'object') : [];
  return GROUPS.map((group) => {
    const found: MaterialsLine[] = [];
    for (const id of group.ids) {
      const row = rows.find((candidate) => clean(candidate.id) === id);
      if (!row) continue;
      const detail = clean(row.detail);
      if (COUNT_IDS.has(id) && (!detail || Number(detail) === 0)) continue;
      const status = clean(row.status);
      const title = clean(row.title) || id;
      found.push({
        id,
        text: COUNT_IDS.has(id) && detail ? `${title}: ${detail}` : title,
        done: lineDone(id, status),
        note: NOTE_BY_STATUS[status] || '',
      });
    }
    return { key: group.key, label: group.label, done: found.length > 0 && found.every((row) => row.done), lines: found };
  });
}
