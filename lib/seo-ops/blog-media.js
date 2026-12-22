/**
 * Featured image for a generated post. The only source is the client media library.
 * An item counts only when it has alt text and a usable url; otherwise the post has none.
 */

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function usableUrl(value) {
  const url = text(value);
  if (!url || url.length > 2000 || /[\s"'<>]/.test(url)) return '';
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return url;
  } catch {
    return '';
  }
  return '';
}

/** Rows looked at, whatever the list's length says (a sparse array may claim 2**32 - 1). */
const MAX_MEDIA_ROWS = 1000;

/**
 * The first library item that can be a cover, or null.
 * `media` is [{ url, alt, kind? }]. A set kind other than image is skipped.
 * @returns {{url: string, alt: string} | null}
 */
export function featuredImage(media) {
  const rows = Array.isArray(media) ? media : [];
  const length = Math.min(rows.length, MAX_MEDIA_ROWS);
  for (let i = 0; i < length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object') continue;
    if (row.kind && row.kind !== 'image') continue;
    const alt = text(row.alt);
    const url = usableUrl(row.url || row.src);
    if (!alt || !url) continue;
    return { url, alt };
  }
  return null;
}
