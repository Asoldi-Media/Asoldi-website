import React, { useState } from 'react';
import { API, salesAuthHeaders } from '../Admin/shared';

type Finding = { code: string; severity: string; url?: string; textNb: string };

export type PresalesResult = {
  ok?: boolean;
  reason?: string;
  url?: string;
  score?: number;
  grade?: string;
  graded?: boolean;
  findings?: Finding[];
  topIssues?: Finding[];
};

const SEVERITY_LABELS: Record<string, string> = {
  high: 'Viktig',
  medium: 'Middels',
  low: 'Liten',
};

function asResult(value: unknown): PresalesResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as PresalesResult;
}

export function PresalesResultView({ result }: { result: PresalesResult | null }) {
  if (!result) return null;
  if (result.ok === false) {
    return (
      <p className="mt-3 text-xs text-gray-300">
        {result.reason === 'safe-mode' ? 'Sjekken er slått av i sikker modus.' : 'Sjekken kunne ikke kjøres.'}
      </p>
    );
  }
  if (result.graded === false && result.reason === 'robots-disallowed') {
    return (
      <p className="mt-3 border-t border-white/10 pt-3 text-xs text-gray-300">
        Vi fikk ikke lest nettstedets regler for automatiske besøk (robots.txt), eller nettstedet ber om å ikke bli sjekket, så vi gir ingen karakter.
      </p>
    );
  }
  if (result.graded === false && result.reason === 'redirect-refused') {
    return (
      <p className="mt-3 border-t border-white/10 pt-3 text-xs text-gray-300">
        Forsiden sendte oss videre til en adresse vi ikke følger, så vi fikk ikke lest den og gir ingen karakter.
      </p>
    );
  }
  const issues = result.topIssues || [];
  const total = result.findings?.length ?? issues.length;
  return (
    <div className="mt-3 border-t border-white/10 pt-3">
      {result.graded === false ? (
        <p className="text-xs text-gray-300">Vi kom ikke inn på forsiden, så nettstedet får ingen karakter.</p>
      ) : (
        <p className="text-white">
          <span className="text-lg font-semibold">{result.grade}</span>
          {' '}
          <span className="text-xs text-gray-400">{result.score} av 100</span>
        </p>
      )}
      {issues.length > 0 ? (
        <>
          <h3 className="mt-2 text-xs font-medium text-white">
            Det viktigste
            {total > issues.length ? ` (${issues.length} av ${total})` : ''}
          </h3>
          <ul className="mt-1 space-y-1">
            {issues.map((issue, index) => (
              <li key={`${issue.code}:${index}`} className="rounded-lg bg-black/30 px-3 py-2 text-xs">
                <span className="text-gray-400">{SEVERITY_LABELS[issue.severity] || issue.severity}</span>
                {' '}
                <span className="text-gray-100">{issue.textNb}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="mt-2 text-xs text-gray-300">Ingen funn.</p>
      )}
    </div>
  );
}

function failureText(status: number) {
  if (status === 429) return 'Vent litt før neste sjekk.';
  if (status === 400) return 'Skriv en nettadresse, for eksempel www.firma.no.';
  if (status === 401 || status === 403) return 'Bare administratorer kan kjøre sjekken.';
  return 'Sjekken feilet. Prøv igjen senere.';
}

export function PresalesCheckCard() {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PresalesResult | null>(null);
  const [error, setError] = useState('');

  async function run(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !url.trim()) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const res = await fetch(`${API}/admin/sales/presales-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...salesAuthHeaders() },
        body: JSON.stringify({ url: url.trim() }),
      });
      if (!res.ok) {
        setError(failureText(res.status));
      } else {
        setResult(asResult(await res.json()));
      }
    } catch {
      setError(failureText(0));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Sjekk nettsiden til en kunde" className="max-w-[1440px] mx-auto px-3 sm:px-5 pt-3">
      <div className="rounded-xl border border-white/10 bg-[#161616] p-4 text-sm text-gray-200">
        <h2 className="text-sm font-semibold text-white">Sjekk nettsiden til en kunde</h2>
        <p className="mt-1 text-xs text-gray-400">Leser forsiden, sidekartet og beskjeden til søkemotorer. Ingenting lagres.</p>
        <form onSubmit={run} className="mt-2 flex flex-wrap gap-2">
          <input
            type="text"
            inputMode="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="www.firma.no"
            aria-label="Nettadresse"
            maxLength={2048}
            className="flex-1 min-w-[12rem] rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-white"
          />
          <button
            type="submit"
            disabled={busy || !url.trim()}
            className="px-4 py-2 rounded-lg bg-[#FF5B00] text-white hover:bg-[#e55200] disabled:opacity-50"
          >
            {busy ? 'Sjekker…' : 'Sjekk'}
          </button>
        </form>
        {error ? <p role="alert" className="mt-3 text-xs text-gray-300">{error}</p> : null}
        <PresalesResultView result={result} />
      </div>
    </section>
  );
}
