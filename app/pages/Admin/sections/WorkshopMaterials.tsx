import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Circle, Loader2 } from 'lucide-react';
import { API, salesAuthHeaders } from '../shared';
import { materialsChecklist, type MaterialLine } from './materialsChecklist';

type Props = {
  clientId: string;
  /** Changing this number reads the list again. */
  refreshKey?: number;
};

const CARD = 'rounded-2xl border border-white/10 bg-[#2a2a2a] p-3 sm:p-4';

/** Materialer: logo, products, images and opening hours, read from the needs list. */
export function WorkshopMaterials({ clientId, refreshKey = 0 }: Props) {
  const [lines, setLines] = useState<MaterialLine[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = String(clientId || '').trim();
    if (!id) return;
    requestId.current += 1;
    const mine = requestId.current;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API}/admin/sales/${encodeURIComponent(id)}/workshop-needs`, {
        headers: salesAuthHeaders(),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.message || 'Kunne ikke hente materialene.');
      if (mine === requestId.current) setLines(Array.isArray(payload.lines) ? payload.lines : []);
    } catch (err) {
      if (mine === requestId.current) setError(err instanceof Error ? err.message : 'Kunne ikke hente materialene.');
    } finally {
      if (mine === requestId.current) setLoading(false);
    }
  }, [clientId]);

  useEffect(() => {
    void load();
    return () => {
      requestId.current += 1;
    };
  }, [load, refreshKey]);

  const groups = materialsChecklist(lines);
  const doneCount = groups.filter((group) => group.done).length;

  return (
    <section className={CARD} data-materials>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-white">Materialer</h3>
        <span className="inline-flex items-center gap-1 text-[11px] text-gray-300">
          {loading ? <Loader2 size={11} className="animate-spin" /> : null}
          {lines ? `${doneCount} av ${groups.length} klare` : 'Henter…'}
        </span>
      </div>
      {error ? (
        <p className="mt-2 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200" role="alert">
          {error}
        </p>
      ) : null}
      <ul className="mt-2 space-y-1.5">
        {groups.map((group) => (
          <li
            key={group.key}
            data-material-group={group.key}
            data-done={group.done ? 'true' : 'false'}
            className="rounded-lg border border-white/10 bg-black/20 px-2.5 py-2"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-100">
                {group.done ? <Check size={13} className="text-emerald-300" aria-hidden /> : <Circle size={13} className="text-gray-400" aria-hidden />}
                {group.label}
              </span>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  group.done ? 'bg-emerald-500/15 text-emerald-200' : 'bg-[#FF5B00]/20 text-orange-200'
                }`}
              >
                {group.done ? 'Klar' : 'Åpen'}
              </span>
            </div>
            {group.lines.length ? (
              <ul className="mt-1 space-y-0.5 pl-5">
                {group.lines.map((row) => (
                  <li key={row.id} data-line-id={row.id} className={`text-[11px] ${row.done ? 'text-gray-300' : 'text-orange-200'}`}>
                    {row.text}
                    {row.note ? <span className="text-gray-400"> · {row.note}</span> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 pl-5 text-[11px] text-gray-500">{lines ? 'Ingen opplysninger ennå.' : ''}</p>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-3 text-[11px] text-gray-400" data-materials-hint>
        Utseende, integrasjoner, SEO-område og hvem som godkjenner innhold har ingen egne felt. Noter dem i notatfeltet under.
      </p>
    </section>
  );
}

export default WorkshopMaterials;
