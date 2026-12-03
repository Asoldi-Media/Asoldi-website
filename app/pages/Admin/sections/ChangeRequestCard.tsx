import React, { useEffect, useRef, useState } from 'react';
import { API, authHeaders as defaultAuthHeaders } from '../shared';

type ChangeAction = 'accept' | 'reject' | 'start' | 'done';

export type ChangeRequestRow = {
  id: string;
  title?: string;
  type?: string;
  priority?: string;
  status?: string;
  size?: string;
  dueAt?: string;
  overQuota?: boolean;
  businessName?: string;
  salesClientId?: string;
  flags?: string[];
};

type Quota = { used?: number; limit?: number | null } | null;

type HeaderSource = Record<string, string> | (() => Record<string, string>);

const STATUS_LABELS: Record<string, string> = {
  received: 'Mottatt',
  accepted: 'Godkjent',
  'in-progress': 'I arbeid',
  done: 'Ferdig',
  rejected: 'Avvist',
};

export function statusLabel(status = ''): string {
  return STATUS_LABELS[status] || '';
}

export function actionsFor(status = ''): Array<{ action: ChangeAction; label: string }> {
  if (status === 'received') return [{ action: 'accept', label: 'Godkjenn' }, { action: 'reject', label: 'Avvis' }];
  if (status === 'accepted') return [{ action: 'start', label: 'Start' }, { action: 'reject', label: 'Avvis' }];
  if (status === 'in-progress') return [{ action: 'done', label: 'Ferdig' }];
  return [];
}

/** The staff list is hidden while the change-request switch is off. */
export function boardClosed(status: number, code = ''): boolean {
  return status === 404 && code === 'disabled';
}

/** Empty for a quote answer, so the card shows its own message and no error line. */
export function actionFailure(status: number, code = ''): string {
  if (boardClosed(status, code) || (status === 409 && code === 'needs_quote')) return '';
  if (status >= 400) return 'Kunne ikke oppdatere.';
  return '';
}

export function finishedCount(items: Array<{ status?: string }> = []): number {
  return items.filter((row) => row?.status === 'done').length;
}

function overQuota(request: ChangeRequestRow, quota: Quota): boolean {
  if (request.overQuota === true) return true;
  if (request.flags?.includes('over-quota')) return true;
  return Boolean(quota && quota.limit != null && Number(quota.used) > Number(quota.limit));
}

export function ChangeRequestCard({
  request,
  quota = null,
  busy = false,
  needsQuote = false,
  onAction,
}: {
  request: ChangeRequestRow;
  quota?: Quota;
  busy?: boolean;
  needsQuote?: boolean;
  onAction?: (action: ChangeAction) => void;
}) {
  const actions = actionsFor(request.status || '');
  return (
    <article data-request-id={request.id} className="rounded-xl border border-white/10 bg-black/20 p-3 text-sm text-white space-y-2">
      <header className="flex items-center justify-between gap-2">
        <strong>{request.businessName || request.id}</strong>
        {request.priority === 'urgent' ? <span className="rounded bg-red-500/20 px-2 py-0.5 text-xs text-red-200">Haster</span> : null}
      </header>
      <h3>{request.title}</h3>
      <p>{[request.type, statusLabel(request.status || ''), request.size].filter(Boolean).join(' · ')}</p>
      {request.dueAt ? <p>Frist {request.dueAt}</p> : null}
      {overQuota(request, quota) ? <p>Over kvoten</p> : null}
      {request.flags?.length ? (
        <ul>
          {request.flags.map((flag) => <li key={flag}>{flag}</li>)}
        </ul>
      ) : null}
      {needsQuote ? <p>Utenfor planen: send et tilbud.</p> : null}
      {actions.length ? (
        <div className="flex flex-wrap gap-2">
          {actions.map((item) => (
            <button
              key={item.action}
              type="button"
              data-action={item.action}
              disabled={item.action === 'start' && busy}
              onClick={() => onAction?.(item.action)}
              className="rounded-lg bg-white/10 px-2.5 py-1.5 text-xs disabled:opacity-40"
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function headerBag(authHeaders?: HeaderSource): Record<string, string> {
  if (typeof authHeaders === 'function') return authHeaders() || {};
  if (authHeaders) return authHeaders;
  return defaultAuthHeaders();
}

/** Open change requests for the admin board. Renders nothing while the switch is off. */
export function ChangeRequestBoard({
  authHeaders,
  disabled = false,
}: {
  authHeaders?: HeaderSource;
  disabled?: boolean;
}) {
  const [items, setItems] = useState<ChangeRequestRow[]>([]);
  const [quotaByClient, setQuotaByClient] = useState<Record<string, Quota>>({});
  const [hidden, setHidden] = useState(disabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [quoted, setQuoted] = useState<Record<string, boolean>>({});
  const alive = useRef(true);

  async function load() {
    const response = await fetch(`${API}/admin/change-requests`, { headers: headerBag(authHeaders), cache: 'no-store' });
    const data = await response.json().catch(() => ({} as { code?: string; items?: ChangeRequestRow[]; quotaByClient?: Record<string, Quota> }));
    if (!alive.current) return;
    if (boardClosed(response.status, data.code || '')) {
      setHidden(true);
      return;
    }
    setHidden(false);
    setItems(Array.isArray(data.items) ? data.items : []);
    setQuotaByClient(data.quotaByClient || {});
  }

  useEffect(() => {
    alive.current = true;
    if (disabled) return undefined;
    void load().catch(() => {
      if (alive.current) setError('Kunne ikke oppdatere.');
    });
    return () => {
      alive.current = false;
    };
  }, [disabled]);

  async function onAction(id: string, action: ChangeAction) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${API}/admin/change-requests/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { ...headerBag(authHeaders), 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ action }),
      });
      const data = await response.json().catch(() => ({} as { code?: string }));
      if (!alive.current) return;
      if (response.status === 409 && data.code === 'needs_quote') setQuoted((current) => ({ ...current, [id]: true }));
      else if (boardClosed(response.status, data.code || '')) {
        setHidden(true);
        return;
      } else {
        const failure = actionFailure(response.status, data.code || '');
        if (failure) setError(failure);
      }
    } catch {
      if (alive.current) setError('Kunne ikke oppdatere.');
    } finally {
      if (alive.current) setBusy(false);
    }
    try {
      await load();
    } catch {
      if (alive.current) setError((current) => current || 'Kunne ikke oppdatere.');
    }
  }

  if (disabled || hidden) return null;
  const open = items.filter((row) => row.status !== 'done' && row.status !== 'rejected');
  return (
    <section className="space-y-3" data-testid="change-request-board">
      <h2 className="text-sm font-semibold text-white">Endringer <span className="font-normal text-gray-400">Ferdige: {finishedCount(items)}</span></h2>
      {error ? <p>{error}</p> : null}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {open.map((request) => (
          <React.Fragment key={request.id}>
          <ChangeRequestCard
            request={request}
            quota={quotaByClient[request.salesClientId || ''] || null}
            busy={busy}
            needsQuote={quoted[request.id] === true}
            onAction={(action) => { void onAction(request.id, action); }}
          />
          </React.Fragment>
        ))}
      </div>
    </section>
  );
}
