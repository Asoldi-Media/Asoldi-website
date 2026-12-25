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

/** The note when a client left the list: archived clients say so, any other client is just gone. */
function goneNote(name, status) {
  return status === 'not-sold' ? `${name} er flyttet til Ikke solgt.` : GONE_NOTE;
}

/** Counts one more tick call for the key: the item counts as ticked while the count is above zero. */
export function addTick(counts, key) {
  if (!key) return;
  counts.set(key, (counts.get(key) || 0) + 1);
}

/** Takes back one tick call for the key; the mark goes away only when no other call still counts. */
export function dropTick(counts, key) {
  if (!key) return;
  const left = (counts.get(key) || 0) - 1;
  if (left > 0) counts.set(key, left);
  else counts.delete(key);
}

/**
 * Wraps a tick callback so the item counts as ticked while the save runs and only stays
 * ticked when the callback resolves to exactly true. A false, an undefined (nothing reported)
 * and a rejection take back only the mark this call added; a rejection is passed on.
 * counts: a Map from item key to the number of calls that count for it, so overlapping
 * calls, and a failed call after a saved one, never remove each other's mark.
 */
export function tickedCall(fn, key, counts) {
  return (...args) => {
    addTick(counts, key);
    const unmark = () => dropTick(counts, key);
    let out;
    try {
      out = typeof fn === 'function' ? fn(...args) : undefined;
    } catch (error) {
      unmark();
      throw error;
    }
    if (out && typeof out.then === 'function') {
      return out.then(
        (result) => {
          if (result !== true) unmark();
          return result;
        },
        (error) => {
          unmark();
          throw error;
        },
      );
    }
    if (out !== true) unmark();
    return out;
  };
}

/**
 * Owner keys a rep's next-action view accepts. The server also hands a rep clients owned by
 * the older `sales:<username>` key, so both the login account key and the username key count.
 * Without a login key the owners of the clients already shown stand in.
 */
export function repOwnerKeys(loginAccountKey, loginUsername, clients) {
  const login = String(loginAccountKey || '').trim();
  if (!login) {
    const owners = new Set();
    for (const row of Array.isArray(clients) ? clients : []) {
      const owner = String(row?.ownerId || '').trim();
      if (owner) owners.add(owner);
    }
    return [...owners];
  }
  const keys = [login];
  const username = String(loginUsername || '').trim();
  if (username && !keys.includes(`sales:${username}`)) keys.push(`sales:${username}`);
  return keys;
}

/** Client id to status for every client, archived ones included (the board list leaves them out). */
export function statusMapFor(clients) {
  const map = {};
  for (const row of Array.isArray(clients) ? clients : []) {
    if (row && row.id) map[row.id] = String(row.status || '');
  }
  return map;
}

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
 * - secondaryKeys: item keys the rep sent to Sekundær in this session; statuses: client id to status.
 *   Together they say why a client's action went away, so the note names the real reason.
 * - lastItem: the pinned item as last seen, for its name and label once it is gone.
 * - ready: false while the client list is empty or still loading; then nothing changes.
 * Returns { pinnedKey, shown, held, notice }.
 */
export function resolvePin({ pinnedKey = '', lastItem = null, held = null, tickedKeys = [], secondaryKeys = [], statuses = {}, entriesByClient = {}, picked = {}, ready = true } = {}) {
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
    if (!entries) return fallback(goneNote(held.item.clientName || 'Kunden', statuses[held.item.clientId]));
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
  const name = (lastItem && lastItem.clientName) || 'Kunden';
  if (!entries) return fallback(goneNote(name, statuses[clientId]));
  if (new Set(secondaryKeys || []).has(pinnedKey) && statuses[clientId] === 'secondary') {
    const note = `${name} er flyttet til Sekundær.`;
    if (entries.length) return { pinnedKey: itemKey(entries[0]), shown: entries[0], held: null, notice: note };
    return fallback(note);
  }
  if (ticked.has(pinnedKey) && lastItem && itemKey(lastItem) === pinnedKey) {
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
