import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw, Search } from 'lucide-react';
import { API } from '../Admin/shared';
import { AgreedKeywordsPicker } from './AgreedKeywordsPicker';
import {
  approveSeoKeyword,
  blockSeoKeyword,
  fetchSeoRecord,
  putAgreedKeywords,
  SeoRecordCallError,
  type SeoRecordView,
} from './seoRecordApi';
import { seoPhraseKey } from '../../../lib/seo-ops/phrase-filters.js';

type Props = {
  salesClientId: string;
  authHeaders: Record<string, string>;
  canEdit?: boolean;
};

type PendingPost = {
  id: string;
  salesClientId?: string;
  title?: string;
  html?: string;
  excerpt?: string;
  keyword?: string;
};

function formatDate(value?: string | null) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('nb-NO', { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * The SEO panel on the developer page: the agreed keywords (decide them with the picker), the
 * contract line they give, the Maker's plan summary and the page map's primaries.
 */
export function DeveloperSeoPanel({ salesClientId, authHeaders, canEdit = false }: Props) {
  const [record, setRecord] = useState<SeoRecordView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyPhrase, setBusyPhrase] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<PendingPost[] | null>(null);
  const [pendingError, setPendingError] = useState('');
  const [signing, setSigning] = useState('');
  const headersKey = JSON.stringify(authHeaders);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setRecord((await fetchSeoRecord(salesClientId, authHeaders)).record);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [salesClientId, headersKey]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const pendingQuery = salesClientId ? `?salesClientId=${encodeURIComponent(salesClientId)}` : '';
        const response = await fetch(`${API}/admin/seo/blog/pending${pendingQuery}`, { headers: authHeaders });
        if (response.status === 404) {
          if (!cancelled) setPending(null);
          return;
        }
        if (!response.ok) throw new Error('pending');
        const data = await response.json();
        const items = (Array.isArray(data?.items) ? data.items : []).filter((item: PendingPost) => item?.salesClientId === salesClientId);
        if (!cancelled) setPending(items);
      } catch {
        if (!cancelled) setPending(null);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [salesClientId, headersKey]);

  async function approvePost(id: string) {
    setSigning(id);
    setPendingError('');
    try {
      const response = await fetch(`${API}/admin/seo/blog/${encodeURIComponent(id)}/sign`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 409 && data?.code === 'claims') {
        setPendingError('Innlegget ble ikke godkjent. Påstandene må rettes før det kan publiseres.');
        return;
      }
      if (response.status === 401 || response.status === 403) {
        setPendingError('Du har ikke tilgang til å godkjenne innlegg. Logg inn på nytt.');
        return;
      }
      if (!response.ok) {
        setPendingError('Innlegget kunne ikke godkjennes.');
        return;
      }
      setPending((rows) => (rows || []).filter((row) => row.id !== id));
    } catch {
      setPendingError('Innlegget kunne ikke godkjennes.');
    } finally {
      setSigning('');
    }
  }

  async function act(phrase: string, run: () => Promise<{ record: SeoRecordView | null }>) {
    setBusyPhrase(phrase);
    setError('');
    try {
      setRecord((await run()).record);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPhrase('');
    }
  }

  /** Approves a phrase; the business's own name is approved only after the developer confirms it. */
  async function approve(phrase: string, source: string) {
    setBusyPhrase(phrase);
    setError('');
    try {
      try {
        setRecord((await approveSeoKeyword(salesClientId, phrase, authHeaders, source)).record);
      } catch (err) {
        if (!(err instanceof SeoRecordCallError) || err.code !== 'brand') throw err;
        if (!window.confirm(`${err.message}\n\nGodkjenne «${phrase}» likevel?`)) return;
        setRecord((await approveSeoKeyword(salesClientId, phrase, authHeaders, source, true)).record);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPhrase('');
    }
  }

  const summary = record?.planSummary || null;
  const primaries = (record?.pageMap || []).filter((row) => row.indexable !== false && row.primary);
  return (
    <section className="rounded-xl border border-white/10 bg-[#161616] p-4 space-y-3" aria-label="SEO">
      <div className="flex items-center gap-2">
        <Search size={15} className="text-gray-400" />
        <div className="font-medium text-white text-sm">SEO</div>
        <button type="button" onClick={() => void load()} className="ml-auto rounded-md p-1 text-gray-400 hover:text-white" aria-label="Oppdater" title="Oppdater">
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </button>
      </div>
      {error ? <p className="text-[11px] text-red-300">{error}</p> : null}
      {pending ? (
        <div className="space-y-2">
          <h3 className="text-[12px] font-medium text-white">Innlegg som venter på Asoldi-godkjenning</h3>
          {pendingError ? <p className="text-[11px] text-red-300">{pendingError}</p> : null}
          {pending.length === 0 ? <p className="text-[11px] text-gray-500">Ingen innlegg venter.</p> : null}
          <ul className="space-y-2">
            {pending.map((item) => (
              <li key={item.id} className="space-y-1 rounded-lg border border-white/10 bg-black/20 p-2">
                <div className="text-[12px] text-white">{item.title || 'Uten tittel'}</div>
                {item.keyword ? <div className="text-[10px] text-gray-500">{item.keyword}</div> : null}
                {item.excerpt ? <p className="text-[11px] text-gray-300">{item.excerpt}</p> : null}
                {item.html ? <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[11px] text-gray-400">{item.html}</pre> : null}
                {canEdit ? (
                  <button
                    type="button"
                    disabled={signing === item.id}
                    onClick={() => void approvePost(item.id)}
                    className="rounded-md bg-[#FF5B00] px-2 py-1 text-[11px] text-white disabled:opacity-50"
                  >
                    {signing === item.id ? 'Godkjenner…' : 'Godkjenn'}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!loading && !record && !error ? (
        <p className="text-[11px] text-gray-500">Ingen søkeordsplan fra Website Maker ennå. Avtalte søkeord kan likevel legges inn.</p>
      ) : null}
      <AgreedKeywordsPicker
        record={record}
        canEdit={canEdit}
        busyPhrase={busyPhrase}
        onApprove={(phrase, source) => void approve(phrase, source)}
        onBlock={(phrase) => void act(phrase, () => blockSeoKeyword(salesClientId, phrase, authHeaders))}
        onRemove={(phrase) => void act(phrase, () => putAgreedKeywords(
          salesClientId,
          (record?.agreedKeywords || []).filter((row) => seoPhraseKey(row.phrase) !== seoPhraseKey(phrase)),
          authHeaders,
        ))}
      />
      <div className="rounded-lg border border-white/10 bg-black/20 px-2 py-1.5 text-[11px]">
        <div className="text-[10px] uppercase tracking-wide text-gray-500">I kontrakten</div>
        <div className="text-gray-200">{record?.contractText || 'Ingen avtalte søkeord i kontrakten.'}</div>
      </div>
      {summary ? (
        <div className="space-y-1 text-[11px] text-gray-400">
          <div className="text-[10px] uppercase tracking-wide text-gray-500">Søkeordsplan</div>
          <div>
            {summary.mode === 'preview' ? 'Forhåndsanalyse' : 'Plan'}
            {summary.builtAt ? ` fra ${formatDate(summary.builtAt)}` : ''}
            {summary.town ? ` · ${summary.town}` : ''}
            {summary.counts?.candidates ? ` · ${summary.counts.candidates} kandidater` : ''}
            {summary.qa?.status ? ` · kvalitet: ${summary.qa.status}` : ''}
          </div>
          {summary.primaries?.length ? <div>Hovedsøkeord: {summary.primaries.map((row) => row.phrase).join(', ')}</div> : null}
        </div>
      ) : null}
      {primaries.length ? (
        <div className="space-y-1 text-[11px]">
          <div className="text-[10px] uppercase tracking-wide text-gray-500">Søkeord per side</div>
          <ul className="space-y-0.5">
            {primaries.slice(0, 20).map((row) => (
              <li key={row.route} className="flex gap-2">
                <span className="font-mono text-gray-500">{row.route}</span>
                <span className="text-gray-200">{row.primary}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {record?.guidesConsumers && record.linked ? (
        <p className="text-[10px] text-gray-500">Maps-rangering og analysemål bruker de godkjente søkeordene først, og aldri de blokkerte.</p>
      ) : null}
      {record?.guidesConsumers && !record.linked ? (
        <p className="text-[10px] text-amber-300">
          Kunden er ikke koblet til kundeportalen ennå. Maps-rangering og analysemål tar i bruk søkeordene etter neste overføring fra Website Maker som kobler kunden.
        </p>
      ) : null}
    </section>
  );
}
