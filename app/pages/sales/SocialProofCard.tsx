import React, { useEffect, useState } from 'react';
import { API, salesAuthHeaders } from '../Admin/shared';

type TestimonialRow = { quote: string; name?: string; consentAt: string };

type SocialProof = {
  liveSites?: number;
  signedClients?: number;
  testimonials?: TestimonialRow[];
  ranks?: { method: string } & Record<string, number | string>;
};

const METRIC_LABELS: Record<string, string> = {
  liveSites: 'Live nettsider',
  signedClients: 'Signerte kunder',
};

const RANK_LABELS: Record<string, string> = {
  n: 'Utvalg',
  medianOrganic: 'Median organisk',
  medianMaps: 'Median kart',
};

function asProof(value: unknown): SocialProof | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as SocialProof;
}

function visible(proof: SocialProof) {
  return proof.liveSites != null
    || proof.signedClients != null
    || Boolean(proof.testimonials?.length)
    || proof.ranks != null;
}

function rankFigures(ranks: SocialProof['ranks']) {
  if (!ranks) return [];
  return Object.entries(ranks).filter((entry): entry is [string, number] => entry[0] !== 'method' && typeof entry[1] === 'number');
}

export function SocialProofView({ proof }: { proof: SocialProof | null }) {
  if (!proof || !visible(proof)) return null;
  const metrics = (['liveSites', 'signedClients'] as const).filter((key) => proof[key] != null);
  const quotes = proof.testimonials || [];
  return (
    <section aria-label="Tall fra kundene" className="max-w-[1440px] mx-auto px-3 sm:px-5 pt-3">
      <div className="rounded-xl border border-white/10 bg-[#161616] p-4 text-sm text-gray-200">
        <h2 className="text-sm font-semibold text-white">Tall fra kundene</h2>
        {(metrics.length > 0 || quotes.length > 0) && (
          <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
            {metrics.map((key) => (
              <div key={key}>
                <dt className="text-xs text-gray-400">{METRIC_LABELS[key]}</dt>
                <dd className="text-white font-semibold">{proof[key]}</dd>
              </div>
            ))}
            {quotes.length > 0 && (
              <div>
                <dt className="text-xs text-gray-400">Omtaler</dt>
                <dd className="text-white font-semibold">{quotes.length}</dd>
              </div>
            )}
          </dl>
        )}
        {proof.ranks && (
          <div className="mt-3 border-t border-white/10 pt-3">
            <h3 className="text-xs font-medium text-white">Rangering</h3>
            <p className="mt-1 text-xs text-gray-300">{proof.ranks.method}</p>
            {rankFigures(proof.ranks).length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-xs">
                {rankFigures(proof.ranks).map(([key, value]) => (
                  <li key={key}>
                    <span className="text-gray-400">{RANK_LABELS[key] || key}</span>
                    {' '}
                    <span className="text-white">{value.toLocaleString('nb-NO')}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {quotes.length > 0 && (
          <ul className="mt-3 space-y-2">
            {quotes.map((row, index) => (
              <li key={`${index}:${row.consentAt}:${row.name || ''}`} className="rounded-lg bg-black/30 px-3 py-2">
                <p className="text-gray-100">{row.quote}</p>
                {row.name ? <p className="mt-1 text-xs text-gray-400">{row.name}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function SocialProofCard() {
  const [proof, setProof] = useState<SocialProof | null>(null);

  useEffect(() => {
    let alive = true;
    fetch(`${API}/admin/sales/social-proof`, { headers: { ...salesAuthHeaders() } })
      .then(async (res) => (res.ok ? asProof(await res.json()) : null))
      .then((next) => {
        if (alive) setProof(next);
      })
      .catch(() => {
        if (alive) setProof(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  return <SocialProofView proof={proof} />;
}
