// Pure helpers for the one-action-at-a-time sales view: which item the card keeps showing,
// and what happens to the card when its action leaves the list.

/** Stable identity of a next-up item across the minute tick and client reloads. */
export function itemKey(item) {
  if (!item) return '';
  return `${item.clientId}:${item.categoryId}:${item.actionKey}`;
}

/** Rows for «Neste»: the picked next item and the up-next items, minus the one on the card. */
export function upNextRows(next, upNext, shownItem) {
  const shownKey = itemKey(shownItem);
  return [...(next ? [next] : []), ...(Array.isArray(upNext) ? upNext : [])]
    .filter((item) => !shownKey || itemKey(item) !== shownKey);
}

export const GONE_NOTE = 'Kunden er ikke lenger i listen.';

function clientIdOf(pinnedKey, lastItem) {
  if (lastItem && itemKey(lastItem) === pinnedKey) return lastItem.clientId;
  const at = String(pinnedKey || '').indexOf(':');
  return at < 0 ? '' : pinnedKey.slice(0, at);
}

/**
 * Decides which card to show and what the pin does next. Pure: the view keeps the returned
 * pinnedKey and held in state and shows `shown` (or the held card) straight away.
 *
 * - entriesByClient: every open action per client from pickNextUp (not only the top four);
 *   a client missing from it is gone or belongs to another rep.
 * - tickedKeys: item keys the rep ticked in this session. Only a ticked item leaves a finished card.
 * - lastItem: the pinned item as last seen, for its name and label once it is gone.
 * - ready: false while the client list is empty or still loading; then nothing changes.
 * Returns { pinnedKey, shown, held, notice }.
 */
export function resolvePin({ pinnedKey = '', lastItem = null, held = null, tickedKeys = [], entriesByClient = {}, picked = {}, ready = true } = {}) {
  const next = picked && picked.next ? picked.next : null;
  const byClient = entriesByClient && typeof entriesByClient === 'object' ? entriesByClient : {};
  const entriesOf = (clientId) => (Array.isArray(byClient[clientId]) ? byClient[clientId] : null);
  const ticked = new Set(tickedKeys || []);
  const fallback = (notice = '') => ({ pinnedKey: itemKey(next), shown: next, held: null, notice });

  if (!ready) {
    const kept = pinnedKey && lastItem && itemKey(lastItem) === pinnedKey ? lastItem : null;
    return { pinnedKey, shown: held ? null : kept || (pinnedKey ? null : next), held, notice: '' };
  }

  if (held) {
    const entries = entriesOf(held.item.clientId);
    if (!entries) return fallback(GONE_NOTE);
    const back = entries.find((item) => itemKey(item) === itemKey(held.item));
    // An undo brings the ticked item back into the list: show it as a normal card again.
    if (back) return { pinnedKey: itemKey(back), shown: back, held: null, notice: '' };
    return { pinnedKey: '', shown: null, held, notice: '' };
  }

  if (!pinnedKey) return fallback();

  const clientId = clientIdOf(pinnedKey, lastItem);
  const entries = entriesOf(clientId);
  const found = entries ? entries.find((item) => itemKey(item) === pinnedKey) : null;
  if (found) return { pinnedKey, shown: found, held: null, notice: '' };

  // The pinned action is gone.
  if (!entries) return fallback(GONE_NOTE);
  if (ticked.has(pinnedKey) && lastItem && itemKey(lastItem) === pinnedKey) {
    const name = lastItem.clientName || 'Kunden';
    return {
      pinnedKey: '',
      shown: null,
      held: { item: lastItem, note: `${name}: ${lastItem.actionLabel || 'Handlingen'} er ferdig.` },
      notice: '',
    };
  }
  // Not ticked here: the action changed its key with time, was done elsewhere, or the meeting was marked missed.
  if (entries.length) return { pinnedKey: itemKey(entries[0]), shown: entries[0], held: null, notice: '' };
  return fallback();
}
