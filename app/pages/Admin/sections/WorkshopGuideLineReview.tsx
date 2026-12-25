import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { ScriptLine } from '../../../components/MeetingScriptAside';
import { API, developmentAuthHeaders, salesAuthHeaders } from '../shared';

type ReviewStatus = 'accepted' | 'rejected' | 'none';

type Props = {
  clientId: string;
  line: ScriptLine;
  /** Called after a saved change so the guide can be read again. */
  onSaved: () => void | Promise<void>;
};

const BUTTON = 'inline-flex items-center gap-1 rounded-md border border-[#E6E9EF] bg-white px-2 py-1 text-[11px] font-medium text-[#111827] hover:border-[#FF5B00] hover:text-[#FF5B00] disabled:opacity-50';
const INPUT = 'min-w-0 flex-1 rounded-md border border-[#E6E9EF] bg-white px-2 py-1 text-[12px] text-[#111827]';

export function isInternalGuideLine(line: ScriptLine) {
  const path = String(line.fieldPath || '');
  return line.dataSet === 'internal' || path.startsWith('internal.');
}

// Choice and list fields keep a stored value that differs from the text the guide shows, so
// a typed or echoed value would never match. They can only be confirmed as they stand, or cleared.
const CHOICE_PATHS = ['website.goal.category', 'website.domain.ownership', 'website.domain.setup'];
const LIST_PATHS = [
  'website.sections',
  'website.pages.important',
  'website.pages.new',
  'website.routing.nav',
  'website.edits',
  'website.outOfScope',
];

export type ReviewActions = {
  kind: 'choice' | 'list' | 'text';
  /** Bekreft is offered when the line already has a value. */
  accept: boolean;
  /** Avvis sends the shown value, which only matches plain text fields. */
  reject: boolean;
  none: boolean;
  /** A typed value may be sent with Bekreft. */
  freeText: boolean;
};

export function reviewActionsFor(path: string): ReviewActions {
  const clean = String(path || '').trim();
  if (CHOICE_PATHS.includes(clean)) return { kind: 'choice', accept: true, reject: false, none: false, freeText: false };
  if (LIST_PATHS.includes(clean)) return { kind: 'list', accept: true, reject: false, none: true, freeText: false };
  return { kind: 'text', accept: true, reject: true, none: true, freeText: true };
}

/** Lists of people are edited on the client card, not here. */
function editablePath(line: ScriptLine) {
  const path = String(line.fieldPath || '').trim();
  if (!path) return '';
  if (path === 'internal.contactPersons') return '';
  return path;
}

async function readError(response: Response, fallback: string) {
  const data = await response.json().catch(() => ({} as { message?: string; code?: string }));
  const message = String((data as { message?: string }).message || fallback);
  const code = String((data as { code?: string }).code || '');
  return code ? `${message} (${code})` : message;
}

/** Bekreft, Avvis and Ingen for one guide line, or a plain value field for an internal line. */
export function WorkshopGuideLineReview({ clientId, line, onSaved }: Props) {
  const path = editablePath(line);
  const internal = isInternalGuideLine(line);
  const allowed = reviewActionsFor(path);
  const hasValue = Boolean(String(line.value || '').trim()) && !line.redacted;
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState(hasValue ? String(line.value || '') : '');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  if (!path || !clientId) return null;

  async function send(url: string, headers: Record<string, string>, body: Record<string, unknown>, key: string) {
    setBusy(key);
    setError('');
    try {
      const response = await fetch(url, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await readError(response, 'Kunne ikke lagre linjen.'));
      setTyping(false);
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunne ikke lagre linjen.');
    } finally {
      setBusy('');
    }
  }

  function review(status: ReviewStatus, value?: string) {
    const body: Record<string, unknown> = { path, status };
    if (value) body.value = value;
    void send(
      `${API}/admin/development/${encodeURIComponent(clientId)}/brief/profile`,
      developmentAuthHeaders() as Record<string, string>,
      body,
      status,
    );
  }

  function saveInternal() {
    void send(
      `${API}/admin/sales/${encodeURIComponent(clientId)}/internal-profile`,
      salesAuthHeaders() as Record<string, string>,
      { path, value: text },
      'internal',
    );
  }

  const spinner = (key: string) => (busy === key ? <Loader2 size={11} className="animate-spin" /> : null);

  return (
    <div className="mt-1 space-y-1" data-line-review={internal ? 'internal' : 'brief'}>
      {internal ? (
        typing ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              value={text}
              onChange={(event) => setText(event.target.value)}
              aria-label="Verdi"
              className={INPUT}
            />
            <button type="button" disabled={Boolean(busy)} onClick={saveInternal} className={BUTTON}>
              {spinner('internal')}
              Lagre
            </button>
            <button type="button" disabled={Boolean(busy)} onClick={() => setTyping(false)} className={BUTTON}>
              Avbryt
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => setTyping(true)} className={BUTTON}>
            {hasValue ? 'Endre' : 'Fyll ut'}
          </button>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            {hasValue ? (
              <button type="button" disabled={Boolean(busy)} onClick={() => review('accepted')} className={BUTTON}>
                {spinner('accepted')}
                Bekreft
              </button>
            ) : allowed.freeText ? (
              <button type="button" disabled={Boolean(busy)} onClick={() => setTyping((prev) => !prev)} className={BUTTON}>
                Bekreft
              </button>
            ) : null}
            {hasValue && allowed.reject ? (
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => review('rejected', String(line.value || ''))}
                className={BUTTON}
              >
                {spinner('rejected')}
                Avvis
              </button>
            ) : null}
            {allowed.none ? (
              <button type="button" disabled={Boolean(busy)} onClick={() => review('none')} className={BUTTON}>
                {spinner('none')}
                Ingen
              </button>
            ) : null}
          </div>
          {typing && !hasValue && allowed.freeText ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                value={text}
                onChange={(event) => setText(event.target.value)}
                aria-label="Verdi"
                className={INPUT}
              />
              <button
                type="button"
                disabled={Boolean(busy) || !text.trim()}
                onClick={() => review('accepted', text.trim())}
                className={BUTTON}
              >
                {spinner('accepted')}
                Lagre
              </button>
            </div>
          ) : null}
        </>
      )}
      {error ? <p className="text-[11px] text-red-600" role="alert">{error}</p> : null}
    </div>
  );
}
