import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Undo2 } from 'lucide-react';
import type { SalesClient } from '../shared';
import { FocusCard, ModeChip, since, when } from './SalesFocusBoard';
import type { FocusEntry, SalesFocusBoardProps } from './SalesFocusBoard';
import { salesFocusCategoriesFor, salesFocusEntries } from '../../../../lib/sales-playbook.js';
import { pickNextUp } from '../../../../lib/sales-next-up.js';
import { afterPinVanished, itemKey, pinnedOrNext, upNextRows as rowsBelow } from '../../../../lib/sales-next-up-view.js';

type NextItem = {
  clientId: string;
  clientName: string;
  categoryId: string;
  categoryLabel: string;
  actionKey: string;
  actionLabel: string;
  dueAt: string;
  overdueMs: number;
  state: string;
};

type Picked = {
  next: NextItem | null;
  upNext: NextItem[];
  pastDue: NextItem[];
  counts: Record<string, number>;
  toAssign: NextItem[];
};

export type SalesNextUpProps = Omit<SalesFocusBoardProps, 'category' | 'onCategory'> & {
  /** Login key(s) of the rep. Ignored for an admin, who sees every client. */
  repKeys: string[];
};

type UndoStrip = { client: SalesClient; step: 'noShow' | 'skip'; text: string };

const UNDO_MS = 15000;

function dueText(item: NextItem, nowMs: number) {
  if (item.overdueMs > 0) return `Forfalt ${since(item.dueAt, nowMs) || 'nå'}`;
  if (item.state === 'sendNow') return 'Send nå';
  if (!item.dueAt) return '';
  return `Frist ${when(item.dueAt, nowMs)}`;
}

function ItemRow({ item, nowMs, onOpen }: { key?: string; item: NextItem; nowMs: number; onOpen: () => void }) {
  const due = dueText(item, nowMs);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="w-full cursor-pointer text-left px-3 py-2.5 flex items-center gap-3 hover:bg-white/5 transition-colors"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-white">{item.clientName || 'Uten navn'}</span>
          <span className="block truncate text-[11px] text-gray-400">
            <span className="uppercase tracking-wide text-gray-500">{item.categoryLabel}</span>
            {' · '}
            {item.actionLabel}
          </span>
        </span>
        {due ? (
          <span className={`shrink-0 text-[11px] tabular-nums ${item.overdueMs > 0 ? 'text-red-300' : 'text-gray-400'}`}>{due}</span>
        ) : null}
        <ChevronRight size={14} className="shrink-0 text-gray-500" />
      </button>
    </li>
  );
}

export function SalesNextUp(props: SalesNextUpProps) {
  const {
    clients,
    nowMs,
    isAdmin,
    repKeys,
    salesReps,
    assigningId,
    onAssign,
    renderRecording,
    onMissedStep,
  } = props;
  const { repKeys: _repKeys, ...cardProps } = props;
  /** The card keeps this item until it leaves the list or the rep moves on. */
  const [pinnedKey, setPinnedKey] = useState('');
  /** A ticked item stays on screen as a finished card until the rep moves on. */
  const [held, setHeld] = useState<{ item: NextItem; note: string } | null>(null);
  const lastShownRef = useRef<NextItem | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [pastDueOpen, setPastDueOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [listenId, setListenId] = useState('');
  const [undo, setUndo] = useState<UndoStrip | null>(null);

  const picked = useMemo(
    () => pickNextUp(clients, { now: nowMs, repKey: repKeys, isAdmin }) as unknown as Picked,
    [clients, nowMs, repKeys, isAdmin],
  );
  const everything = useMemo(
    () => [...(picked.next ? [picked.next] : []), ...picked.upNext, ...picked.pastDue],
    [picked],
  );
  const candidate = pinnedOrNext(everything, pinnedKey, picked.next).item as NextItem | null;
  const shownItem = held ? null : candidate;
  const heldClient = held ? clients.find((row) => row.id === held.item.clientId) || null : null;
  const boardCategories = useMemo(
    () => salesFocusCategoriesFor({ isAdmin: false }) as Array<{ id: string; label: string }>,
    [],
  );
  const upNextRows = rowsBelow(picked.next, picked.upNext, shownItem || held?.item || null) as NextItem[];
  const listed = new Set([...(shownItem ? [itemKey(shownItem)] : []), ...upNextRows.map(itemKey)]);
  /** Forfalt lists the late ones that are not already on screen above. */
  const pastDueRows = picked.pastDue.filter((item) => !listed.has(itemKey(item)));

  useEffect(() => {
    if (held) {
      // An undo brings the item back into the list: show it as a normal card again.
      if (everything.some((item) => itemKey(item) === itemKey(held.item))) {
        setPinnedKey(itemKey(held.item));
        setHeld(null);
      } else if (!heldClient) {
        setHeld(null);
      }
      return;
    }
    const present = pinnedKey ? everything.find((item) => itemKey(item) === pinnedKey) || null : null;
    if (present) {
      lastShownRef.current = present;
      return;
    }
    if (pinnedKey) {
      const gone = lastShownRef.current && itemKey(lastShownRef.current) === pinnedKey ? lastShownRef.current : null;
      setPinnedKey('');
      if (!gone) return;
      const client = clients.find((row) => row.id === gone.clientId) || null;
      const after = afterPinVanished({ client, item: gone, nowMs }) as { hold: boolean; note: string };
      if (after.hold && client) setHeld({ item: gone, note: after.note });
      else if (after.note) setNotice(after.note);
      return;
    }
    if (!pinnedKey && picked.next) setPinnedKey(itemKey(picked.next));
  }, [held, heldClient, pinnedKey, everything, picked.next, clients, nowMs]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(''), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  /** Opening a row is an explicit choice: it replaces the pinned card and any finished card. */
  const openItem = (item: NextItem) => {
    setHeld(null);
    setNotice('');
    setPinnedKey(itemKey(item));
  };

  useEffect(() => {
    if (!undo) return undefined;
    const timer = window.setTimeout(() => setUndo(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [undo]);

  const entryFor = (item: NextItem): FocusEntry | null => {
    const client = clients.find((row) => row.id === item.clientId);
    if (!client) return null;
    const entries = salesFocusEntries(client, nowMs, { isAdmin }) as FocusEntry[];
    return entries.find((entry) => entry.category === item.categoryId && (entry.focusRowId || entry.stepId) === item.actionKey)
      || entries.find((entry) => entry.category === item.categoryId)
      || null;
  };
  const shownEntry = shownItem ? entryFor(shownItem) : null;

  /** The undo strip appears only once the step was saved, and goes away only once the undo was saved. */
  const handleMissedStep = async (client: SalesClient, step: 'noShow' | 'skip' | 'missedCall', done: boolean, note?: string) => {
    const saved = await onMissedStep(client, step, done, note);
    if (saved === false) return false;
    if (step === 'missedCall') return true;
    if (done) {
      setUndo({ client, step, text: `${client.businessName || 'Kunden'}: ${step === 'skip' ? 'Hoppet over' : 'Møtte ikke opp'}.` });
    } else {
      setUndo(null);
    }
    return true;
  };
  const undoStep = async () => {
    if (!undo || undoBusy) return;
    setUndoBusy(true);
    try {
      await handleMissedStep(undo.client, undo.step, false);
    } finally {
      setUndoBusy(false);
    }
  };

  const due = shownItem ? dueText(shownItem, nowMs) : '';
  const heldEntry: FocusEntry | null = held && heldClient
    ? { client: heldClient, category: held.item.categoryId as FocusEntry['category'], stepId: '', focusRowId: '', state: 'done', dueAt: '', overdue: false }
    : null;

  return (
    <section data-next-up aria-label="Neste handling" className="rounded-2xl bg-[#2a2a2a] border border-white/10 p-3 sm:p-4 space-y-4">
      {isAdmin && picked.toAssign.length ? (
        <div data-assign-strip className="rounded-xl border border-[#FF5B00]/40 bg-[#FF5B00]/5">
          <button
            type="button"
            onClick={() => setAssignOpen((open) => !open)}
            aria-expanded={assignOpen}
            className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left"
          >
            <span className="text-sm font-medium text-white">
              Tildel selger
              <span className="ml-2 inline-flex min-w-6 h-6 items-center justify-center rounded-full bg-[#FF5B00] px-1.5 text-xs font-semibold text-white">{picked.toAssign.length}</span>
            </span>
            <ChevronDown size={15} className={`text-gray-400 transition-transform ${assignOpen ? 'rotate-180' : ''}`} />
          </button>
          {assignOpen ? (
            <ul className="divide-y divide-white/5 border-t border-white/10">
              {picked.toAssign.map((item) => {
                const client = clients.find((row) => row.id === item.clientId);
                const busy = assigningId === item.clientId;
                return (
                  <li key={item.clientId} className="px-3 py-2.5 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm text-white">{item.clientName || 'Uten navn'}</span>
                      {client ? (
                        <button
                          type="button"
                          onClick={() => setListenId(listenId === item.clientId ? '' : item.clientId)}
                          className="shrink-0 rounded-md bg-white/10 px-2 py-1 text-[11px] text-gray-100 hover:bg-white/15"
                        >
                          {listenId === item.clientId ? 'Skjul opptak' : 'Lytt'}
                        </button>
                      ) : null}
                      <select
                        aria-label={`Selger for ${item.clientName || 'kunden'}`}
                        defaultValue=""
                        disabled={busy || !client}
                        onChange={(event) => {
                          const ownerId = event.target.value;
                          if (ownerId && client) onAssign(client, ownerId);
                        }}
                        className="min-w-0 rounded-lg bg-[#161616] border border-white/10 text-white text-sm px-2.5 py-1.5 disabled:opacity-50"
                      >
                        <option value="">{busy ? 'Tildeler…' : 'Velg selger…'}</option>
                        {salesReps.map((rep) => (
                          <option key={rep.id} value={rep.id}>{rep.label}</option>
                        ))}
                      </select>
                    </div>
                    {client && listenId === item.clientId ? renderRecording(client) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}

      {undo ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-green-600/40 bg-green-900/40 px-3 py-2 text-sm text-green-300">
          <span>{undo.text}</span>
          <button
            type="button"
            onClick={() => void undoStep()}
            disabled={undoBusy}
            className="shrink-0 inline-flex items-center gap-1 cursor-pointer rounded-lg bg-white/10 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/15"
          >
            <Undo2 size={13} />
            Angre
          </button>
        </div>
      ) : null}

      {notice && !held ? (
        <div role="status" className="rounded-xl border border-green-600/40 bg-green-900/40 px-3 py-2 text-sm text-green-300">
          {notice}
        </div>
      ) : null}

      {held && heldEntry ? (
        <div className="space-y-2">
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-green-600/40 bg-green-900/40 px-3 py-2 text-sm text-green-300">
            <span>{held.note} Angre med haken under.</span>
            <button
              type="button"
              onClick={() => { setHeld(null); setPinnedKey(''); }}
              className="shrink-0 inline-flex items-center gap-1 cursor-pointer rounded-lg bg-[#FF5B00] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#e55200]"
            >
              {picked.next ? <>Neste: {picked.next.clientName || 'kunde'}</> : 'Lukk'}
              <ChevronRight size={14} />
            </button>
          </div>
          <FocusCard
            {...cardProps}
            category={heldEntry.category}
            onCategory={() => {}}
            onMissedStep={handleMissedStep}
            entry={heldEntry}
            pager={null}
            eyebrow={held.item.categoryLabel}
            lead={<span className="font-medium text-white">{held.item.actionLabel}</span>}
          />
        </div>
      ) : shownItem && shownEntry ? (
        <div className="space-y-2">
          {picked.next && itemKey(picked.next) !== itemKey(shownItem) ? (
            <button
              type="button"
              onClick={() => { setNotice(''); setPinnedKey(''); }}
              className="text-xs text-[#ff8a4d] hover:underline"
            >
              Tilbake til neste handling
            </button>
          ) : null}
          <React.Fragment key={itemKey(shownItem)}>
            <FocusCard
              {...cardProps}
              category={shownEntry.category}
              onCategory={() => {}}
              onMissedStep={handleMissedStep}
              entry={shownEntry}
              pager={null}
              eyebrow={shownItem.categoryLabel}
              lead={(
                <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium text-white">{shownItem.actionLabel}</span>
                  <ModeChip client={shownEntry.client} />
                  {due ? <span className={shownItem.overdueMs > 0 ? 'text-red-300' : 'text-gray-300'}>{due}</span> : null}
                </span>
              )}
            />
          </React.Fragment>
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-white/15 px-4 py-10 text-center">
          <CheckCircle2 size={24} className="mx-auto text-green-400" />
          <p className="mt-2 text-base text-gray-100">Ingen handlinger akkurat nå.</p>
          <p className="mt-1 text-xs text-gray-500">Nye handlinger dukker opp her når de forfaller. Ikke gjorte handlinger kommer tilbake kl 09:00.</p>
        </div>
      )}

      {upNextRows.length ? (
        <div data-up-next>
          <h3 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-gray-400">Neste</h3>
          <ul className="divide-y divide-white/5 overflow-hidden rounded-xl border border-white/10 bg-black/20">
            {upNextRows.map((item) => (
              <ItemRow key={itemKey(item)} item={item} nowMs={nowMs} onOpen={() => openItem(item)} />
            ))}
          </ul>
        </div>
      ) : null}

      {pastDueRows.length ? (
        <div data-past-due>
          <button
            type="button"
            onClick={() => setPastDueOpen((open) => !open)}
            aria-expanded={pastDueOpen}
            className="w-full flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/20 px-3 py-2.5 text-left text-sm text-gray-200 hover:bg-white/5"
          >
            <span>
              Forfalt
              <span className="ml-1.5 tabular-nums text-red-300">({pastDueRows.length})</span>
            </span>
            <ChevronDown size={15} className={`text-gray-400 transition-transform ${pastDueOpen ? 'rotate-180' : ''}`} />
          </button>
          {pastDueOpen ? (
            <ul className="mt-1.5 divide-y divide-white/5 overflow-hidden rounded-xl border border-white/10 bg-black/20">
              {pastDueRows.map((item) => (
                <ItemRow key={itemKey(item)} item={item} nowMs={nowMs} onOpen={() => openItem(item)} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div data-category-counts className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/10 pt-3 text-[11px] text-gray-500">
        {boardCategories.map((category) => (
          <span key={category.id} className="inline-flex items-center gap-1.5">
            {category.label}
            <span className="tabular-nums text-gray-300">{picked.counts[category.id] || 0}</span>
          </span>
        ))}
      </div>
    </section>
  );
}
