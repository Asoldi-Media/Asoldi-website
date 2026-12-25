// Pure helpers for the one-action-at-a-time sales view: which item the card keeps showing,
// and what happens to the card when its action leaves the list.
import { salesMissedMeeting } from './sales-playbook.js';

/** Stable identity of a next-up item across the minute tick and client reloads. */
export function itemKey(item) {
  if (!item) return '';
  return `${item.clientId}:${item.categoryId}:${item.actionKey}`;
}

/**
 * The card keeps showing the pinned item for as long as it is still listed.
 * Only when it is gone (done, skipped, moved) does the view fall back to the picked next item.
 * Returns the item to show and whether it is the pinned one.
 */
export function pinnedOrNext(everything, pinnedKey, next) {
  const list = Array.isArray(everything) ? everything : [];
  if (pinnedKey) {
    const pinned = list.find((item) => itemKey(item) === pinnedKey);
    if (pinned) return { item: pinned, pinned: true };
  }
  return { item: next || null, pinned: false };
}

/**
 * What to do with the card once its pinned action has left the list.
 * A missed or archived client moves on at once (the undo strip or the list covers it);
 * any other client stays on screen as a finished card until the rep moves on.
 */
export function afterPinVanished({ client, item, nowMs }) {
  const name = (client && client.businessName) || (item && item.clientName) || 'Kunden';
  if (!client) return { hold: false, note: `${name} er ikke lenger i listen.` };
  if (client.status === 'not-sold') return { hold: false, note: `${name} er flyttet til Ikke solgt.` };
  let missed = null;
  try {
    missed = salesMissedMeeting(client, nowMs);
  } catch {
    missed = null;
  }
  if (missed && missed.undoable) return { hold: false, note: '' };
  const action = (item && item.actionLabel) || 'Handlingen';
  return { hold: true, note: `${name}: ${action} er ferdig.` };
}

/** Rows for «Neste»: the picked next item and the up-next items, minus the one on the card. */
export function upNextRows(next, upNext, shownItem) {
  const shownKey = itemKey(shownItem);
  return [...(next ? [next] : []), ...(Array.isArray(upNext) ? upNext : [])]
    .filter((item) => !shownKey || itemKey(item) !== shownKey);
}
