import React, { useCallback, useEffect, useState } from 'react';
import { Mail, RefreshCw } from 'lucide-react';
import { API, authHeaders } from '../shared';

type EmailSite = { siteId: string; name: string; domain: string; suspended: { reason?: string } | null };
type EmailAlert = { kind: string; siteId: string; key: string; stopped?: boolean };
type DnsCheck = { id: string; status: 'pass' | 'warn' | 'fail'; detail: string };
type Warmup = { siteId: string; name: string; day: number | null; cap: number | null };
type SiteQuota = { campaigns?: number };
type EmailStatus = {
  enabled: boolean;
  rollout?: { mode?: string };
  killSwitch: boolean;
  brevo?: { sandbox?: boolean; keySource?: 'env' | 'secrets' | null; keyLast4?: string };
  quota?: { total?: number; limit?: number; pool?: { status?: string }; unavailable?: boolean; bySite?: Record<string, SiteQuota> } | null;
  sites?: EmailSite[];
  alerts?: EmailAlert[];
  testRecipients?: string[];
  testRecipientLock?: boolean;
  alertsUnavailable?: boolean;
};

const card = 'rounded-xl border border-white/10 bg-[#141414] p-4';
const button = 'px-3 py-1.5 rounded-lg text-sm disabled:opacity-50';
const input = 'px-3 py-2 rounded-lg bg-[#1a1a1a] border border-white/20 text-white text-sm';

const CHECK_LABEL: Record<string, string> = { spf: 'SPF', dkim: 'DKIM', dmarc: 'DMARC', alignment: 'Justering' };
const STATUS_CLASS: Record<string, string> = { pass: 'text-green-400', warn: 'text-amber-300', fail: 'text-red-400' };

function warmupText(row: Warmup) {
  if (row.day == null) return 'ingen (ikke eget domene)';
  const cap = row.cap == null ? 'ingen tak' : String(row.cap);
  return `dag ${row.day}, tak ${cap}`;
}

/** Marketing sends counted toward the daily cap (`campaigns`), one line per site. The ledger day is Oslo. */
function campaignSentToday(data: EmailStatus) {
  const bySite = data.quota?.bySite || {};
  const names = new Map((data.sites || []).map((site) => [site.siteId, site.name || site.domain || site.siteId]));
  const ids = [...names.keys()];
  for (const id of Object.keys(bySite)) {
    if (!names.has(id) && Number(bySite[id]?.campaigns) > 0) ids.push(id);
  }
  return ids.map((siteId) => ({
    siteId,
    name: names.get(siteId) || siteId,
    sent: Math.max(0, Math.floor(Number(bySite[siteId]?.campaigns) || 0)),
  }));
}

/**
 * Superadmin → System safety → E-post. Status, alerts, a read-only DNS check and the warmup line.
 * The Brevo key is not entered on this card; production keeps it in the environment.
 */
export function EmailCard() {
  const [data, setData] = useState<EmailStatus | null>(null);
  const [warmup, setWarmup] = useState<Warmup[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [domain, setDomain] = useState('asoldi.com');
  const [checks, setChecks] = useState<DnsCheck[] | null>(null);
  const [dnsError, setDnsError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`${API}/admin/email/status`, { headers: authHeaders() });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message || 'Kunne ikke laste e-poststatus.');
        return;
      }
      setData(body);
      const sites: EmailSite[] = Array.isArray(body.sites) ? body.sites : [];
      const rows = await Promise.all(sites.map(async (site) => {
        const warm = await fetch(`${API}/admin/email/warmup?siteId=${encodeURIComponent(site.siteId)}`, { headers: authHeaders() });
        const line = await warm.json().catch(() => ({}));
        return { siteId: site.siteId, name: site.name, day: line.day ?? null, cap: line.cap ?? null };
      }));
      if (!sites.length) {
        const warm = await fetch(`${API}/admin/email/warmup`, { headers: authHeaders() });
        const line = await warm.json().catch(() => ({}));
        setWarmup([{ siteId: '', name: 'Plattform', day: line.day ?? null, cap: line.cap ?? null }]);
      } else {
        setWarmup(rows);
      }
    } catch {
      setError('Kunne ikke laste e-poststatus.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function putSettings(patch: Record<string, unknown>) {
    const res = await fetch(`${API}/admin/email/settings`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(body.message || 'Kunne ikke lagre.');
      return;
    }
    await load();
  }

  async function toggleKill() {
    if (!data || busy) return;
    const next = !data.killSwitch;
    const question = next ? 'Slå på nødstopp? Utsending stopper med en gang.' : 'Slå av nødstopp?';
    if (!window.confirm(question)) return;
    setBusy(true);
    setError('');
    try {
      await putSettings({ killSwitch: next });
    } finally {
      setBusy(false);
    }
  }

  async function unsuspend(siteId: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${API}/admin/email/sites/${encodeURIComponent(siteId)}/unsuspend`, { method: 'POST', headers: authHeaders() });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message || 'Kunne ikke oppheve blokkeringen.');
        return;
      }
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function checkDns() {
    if (busy) return;
    setBusy(true);
    setDnsError('');
    setChecks(null);
    try {
      const res = await fetch(`${API}/admin/email/dns-check`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: domain.trim() || 'asoldi.com' }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDnsError(body.message || 'DNS-sjekken feilet.');
        return;
      }
      setChecks(Array.isArray(body.checks) ? body.checks : []);
    } finally {
      setBusy(false);
    }
  }

  const quota = data?.quota;
  const quotaLine = !quota || quota.unavailable
    ? 'utilgjengelig'
    : `${quota.total ?? 0} av ${quota.limit ?? 0}${quota.pool?.status ? ` (${quota.pool.status})` : ''}`;
  const campaignsToday = data && !quota?.unavailable ? campaignSentToday(data) : [];
  const keySource = data?.brevo?.keySource || 'ingen';
  const keyLast4 = data?.brevo?.keyLast4 || '';

  return (
    <div className={card}>
      <div className="flex items-center justify-between gap-4 mb-3">
        <h3 className="text-white font-medium inline-flex items-center gap-2">
          <Mail size={16} /> E-post
        </h3>
        <button type="button" onClick={() => void load()} className={`${button} bg-white/10 text-white hover:bg-white/15 inline-flex items-center gap-2`}>
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Oppdater
        </button>
      </div>
      {error && <p className="text-red-400 text-sm mb-2">{error}</p>}
      {!data && !error && <p className="text-gray-500 text-sm">Laster…</p>}
      {data && (
        <div className="text-sm space-y-3">
          <p className="text-gray-300">
            Status: <span className="text-white">{data.enabled ? 'På' : 'Av'}</span>
            {' · '}Utrulling: <span className="text-white">{data.rollout?.mode || 'off'}</span>
            {' · '}Sandkasse: <span className="text-white">{data.brevo?.sandbox ? 'Ja' : 'Nei'}</span>
          </p>
          <p className="text-gray-300">
            Brevo-nøkkel: <span className="text-white">{keySource}</span>
            {keyLast4 ? <span className="text-white"> · ····{keyLast4}</span> : null}
          </p>
          <p className="text-gray-300">
            Testmottakere: <span className="text-white">{data.testRecipientLock ? 'Låst' : 'Ikke låst'}</span>
            {data.testRecipients?.length ? <span className="text-white"> · {data.testRecipients.join(', ')}</span> : null}
          </p>
          <p className="text-gray-300">Kvote: <span className="text-white">{quotaLine}</span></p>
          <div>
            <p className="text-gray-400 text-xs mb-1">Kampanjer i dag</p>
            {quota?.unavailable && <p className="text-gray-500 text-sm">Utilgjengelig.</p>}
            {!quota?.unavailable && campaignsToday.length === 0 && <p className="text-gray-500 text-sm">Ingen nettsteder.</p>}
            {campaignsToday.map((row) => (
              <p key={row.siteId} className="text-gray-300">
                {row.name}: <span className="text-white">{row.sent}</span>
              </p>
            ))}
          </div>
          <button type="button" disabled={busy} onClick={() => void toggleKill()} className={`${button} ${data.killSwitch ? 'bg-red-500/20 text-red-300' : 'bg-white/10 text-white'}`}>
            {data.killSwitch ? 'Nødstopp er på' : 'Nødstopp'}
          </button>

          <div>
            <p className="text-gray-400 text-xs mb-1">Varsler</p>
            {data.alertsUnavailable && <p className="text-red-400 text-sm">Varsler er utilgjengelige.</p>}
            {!data.alertsUnavailable && !data.alerts?.length && <p className="text-gray-500 text-sm">Ingen varsler.</p>}
            <ul className="space-y-1">
              {(data.alerts || []).map((alert) => (
                <li key={alert.key} className="flex flex-wrap items-center gap-2">
                  <span className="text-gray-300">{alert.kind}{alert.siteId ? ` · ${alert.siteId}` : ''}</span>
                  {alert.stopped && <span className="text-red-400 text-xs font-medium">Stoppet</span>}
                  {alert.stopped && alert.siteId && (
                    <button type="button" disabled={busy} onClick={() => void unsuspend(alert.siteId)} className={`${button} bg-white/10 text-white`}>
                      Opphev blokkering
                    </button>
                  )}
                </li>
              ))}
              {(data.sites || []).filter((site) => site.suspended && !(data.alerts || []).some((alert) => alert.stopped && alert.siteId === site.siteId)).map((site) => (
                <li key={site.siteId} className="flex flex-wrap items-center gap-2">
                  <span className="text-gray-300">{site.name || site.siteId}</span>
                  <span className="text-red-400 text-xs font-medium">Stoppet</span>
                  <button type="button" disabled={busy} onClick={() => void unsuspend(site.siteId)} className={`${button} bg-white/10 text-white`}>
                    Opphev blokkering
                  </button>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <p className="text-gray-400 text-xs mb-1">Oppvarming</p>
            {warmup.map((row) => (
              <p key={row.siteId || 'platform'} className="text-gray-300">
                {row.name || row.siteId || 'Plattform'}: <span className="text-white">{warmupText(row)}</span>
              </p>
            ))}
          </div>

          <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); void checkDns(); }}>
            <input className={input} value={domain} maxLength={253} onChange={(event) => setDomain(event.target.value)} aria-label="Domene" />
            <button type="submit" disabled={busy} className={`${button} bg-white text-black`}>Sjekk DNS</button>
          </form>
          {dnsError && <p className="text-red-400 text-sm">{dnsError}</p>}
          {checks && (
            <ul className="space-y-1">
              {checks.map((row) => (
                <li key={row.id} className="flex justify-between gap-4">
                  <span className="text-gray-300">{CHECK_LABEL[row.id] || row.id}</span>
                  <span className={STATUS_CLASS[row.status] || 'text-white'}>{row.status} · {row.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
