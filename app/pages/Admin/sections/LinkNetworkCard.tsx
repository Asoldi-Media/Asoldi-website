import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link2, RefreshCw } from 'lucide-react';
import { API, authHeaders } from '../shared';

type NetworkLink = { from: string; to: string; anchor: string };
type KillLog = { killed: boolean; by: string; at: string };
type LinkNetworkStatus = {
  enabled: boolean;
  killed: boolean;
  mode: string;
  builtAt: string;
  members: number;
  edges: number;
  links: NetworkLink[];
  linksLimited?: boolean;
  pending?: boolean;
  error?: string;
  lastKill?: KillLog | null;
  code?: string;
};

const card = 'rounded-xl border border-white/10 bg-[#141414] p-4';
const button = 'px-3 py-1.5 rounded-lg text-sm bg-white/10 text-white hover:bg-white/15 disabled:opacity-50';

function when(iso: string) {
  if (!iso) return 'never';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('nb-NO', { dateStyle: 'short', timeStyle: 'short' });
}

function linksBySite(links: NetworkLink[]) {
  const groups = new Map<string, NetworkLink[]>();
  for (const link of links || []) {
    const rows = groups.get(link.from) || [];
    rows.push(link);
    groups.set(link.from, rows);
  }
  return [...groups.entries()];
}

/** Superadmin → System safety. Partner-link status, the kill switch and a rebuild. */
export function LinkNetworkCard() {
  const [status, setStatus] = useState<LinkNetworkStatus | null>(null);
  const [off, setOff] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const poll = useRef(0);

  function watch(body: LinkNetworkStatus | null) {
    window.clearTimeout(poll.current);
    if (body?.pending) poll.current = window.setTimeout(() => { void load(); }, 2000);
  }

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await fetch(`${API}/admin/link-network`, { headers: authHeaders() });
      const body = await res.json().catch(() => ({}));
      if (res.status === 404) {
        setOff(true);
        setStatus(null);
        return;
      }
      if (!res.ok) {
        setOff(false);
        setStatus(null);
        setError(body.message || 'Could not load the link network.');
        return;
      }
      setOff(false);
      setStatus(body);
      if (typeof body.error === 'string' && body.error) setError(body.error);
      watch(body);
    } catch {
      setOff(false);
      setStatus(null);
      setError('Could not load the link network.');
    }
  }, []);

  useEffect(() => {
    void load();
    return () => window.clearTimeout(poll.current);
  }, [load]);

  async function act(path: string, body?: object) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${API}/admin/link-network/${path}`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      const next = await res.json().catch(() => ({}));
      if (res.status === 404) {
        setOff(true);
        setStatus(null);
        return;
      }
      if (!res.ok) {
        setError(next.message || 'Could not update the link network.');
        return;
      }
      setStatus(next);
      setOff(false);
      watch(next);
    } catch {
      setError('Could not update the link network.');
    } finally {
      setBusy(false);
    }
  }

  const groups = status ? linksBySite(status.links) : [];

  return (
    <div className={card}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <Link2 className="text-gray-400 shrink-0" size={18} />
          <div>
            <h3 className="text-white font-medium">Link network</h3>
            <p className="text-gray-400 text-sm">
              {off && 'Off. Partner sites are not asked for links.'}
              {!off && !status && !error && 'Loading…'}
              {status && (status.killed
                ? 'Kill switch is on. Every read returns no links.'
                : `${status.mode === 'auto' ? 'On' : 'Shadow'} · ${status.members} sites · ${status.edges} links · rebuilt ${when(status.builtAt)}`)}
            </p>
            {status?.lastKill?.at && (
              <p className="text-gray-500 text-xs mt-1">
                Kill switch {status.lastKill.killed ? 'on' : 'off'} by {status.lastKill.by || 'unknown'} · {when(status.lastKill.at)}
              </p>
            )}
          </div>
        </div>
        <button type="button" onClick={() => void load()} className={`${button} inline-flex items-center`} aria-label="Refresh">
          <RefreshCw size={14} className={busy ? 'animate-spin' : ''} />
        </button>
      </div>
      {error && <p className="text-red-400 text-sm mt-2">{error}</p>}
      {status?.linksLimited && (
        <p className="text-gray-500 text-xs mt-2">Showing the first 50 of {status.edges}.</p>
      )}
      {groups.length > 0 && (
        <ul className="mt-3 space-y-2 text-sm">
          {groups.map(([site, rows]) => (
            <li key={site}>
              <p className="text-gray-400">{site}</p>
              <ul>
                {rows.map((link) => (
                  <li key={`${link.from}>${link.to}`} className="text-gray-200">{link.anchor} → {link.to}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {status && (
        <div className="flex flex-wrap gap-2 mt-3">
          <button type="button" className={button} disabled={busy} onClick={() => void act('kill', { killed: !status.killed })}>
            {status.killed ? 'Turn kill switch off' : 'Kill switch'}
          </button>
          <button type="button" className={button} disabled={busy} onClick={() => void act('rebuild')}>
            Rebuild
          </button>
        </div>
      )}
    </div>
  );
}
