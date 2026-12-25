import React, { useState } from 'react';
import { ChevronDown, ExternalLink, Loader2 } from 'lucide-react';
import { guideCountsText, useWorkshopGuide, type GuideLine, type WorkshopGuide } from '../Admin/sections/useWorkshopGuide';

const MAX_OPEN_LINES = 12;

/** Admin page for one client, on the workshop notes step. Opened in a new tab so the developer keeps their place. */
export function adminStepsHref(clientId: string, step: 1 | 2 | 3 = 2) {
  const id = String(clientId || '').trim();
  const params = new URLSearchParams();
  params.set('steg', id);
  params.set('trinn', String(step));
  return `/admin?${params.toString()}`;
}

/** The lines still open or in conflict, with the section they belong to. Read-only data. */
export function openGuideLines(guide: WorkshopGuide | null | undefined) {
  const rows: { section: string; text: string; conflict: boolean }[] = [];
  for (const section of guide?.sections || []) {
    for (const line of section?.lines || []) {
      const status = (line as GuideLine)?.status;
      if (status !== 'open' && status !== 'conflict') continue;
      const text = String(line?.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      rows.push({ section: String(section?.title || section?.stage || '').trim(), text, conflict: status === 'conflict' });
    }
  }
  return rows;
}

function SummaryBody({ salesClientId }: { salesClientId: string }) {
  // Mounted only when the block is open, so the guide is fetched on demand.
  const { guide, loading, error } = useWorkshopGuide(salesClientId);
  const rows = openGuideLines(guide);
  const shown = rows.slice(0, MAX_OPEN_LINES);

  if (loading && !guide) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-gray-400" data-workshop-summary-state="loading">
        <Loader2 size={12} className="animate-spin" />
        Henter fra workshop…
      </p>
    );
  }
  if (!guide) {
    return (
      <p className="text-xs text-gray-400" data-workshop-summary-state="unavailable">
        {error ? 'Workshop-oppsummeringen er ikke tilgjengelig for denne kontoen. Åpne den i admin.' : 'Ingen workshop-oppsummering ennå.'}
      </p>
    );
  }
  return (
    <div className="space-y-2" data-workshop-summary-state="ready">
      <p className="text-xs text-gray-200" data-workshop-summary-counts>{guideCountsText(guide.counts)}</p>
      {shown.length ? (
        <ul className="space-y-1" data-workshop-summary-open>
          {shown.map((row, index) => (
            <li key={`${row.section}-${index}`} className="text-xs text-gray-300">
              {row.conflict ? <span className="mr-1 text-amber-300">Avvik:</span> : null}
              {row.text}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-green-300">Ingen åpne felt.</p>
      )}
      {rows.length > shown.length ? (
        <p className="text-[11px] text-gray-500">+{rows.length - shown.length} flere i admin</p>
      ) : null}
    </div>
  );
}

export function DeveloperWorkshopSummary({
  salesClientId,
  defaultOpen = false,
}: {
  salesClientId: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = String(salesClientId || '').trim();
  if (!id) return null;
  return (
    <section
      className="rounded-xl border border-white/10 bg-black/20 p-3 space-y-2"
      data-workshop-summary
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-gray-400 hover:text-white"
        >
          <ChevronDown size={13} className={open ? '' : '-rotate-90'} />
          Fra workshop
        </button>
        <a
          href={adminStepsHref(id)}
          target="_blank"
          rel="noopener noreferrer"
          data-open-in-admin
          className="inline-flex items-center gap-1 text-xs text-[#FF5B00] hover:underline"
        >
          Åpne i admin
          <ExternalLink size={11} />
        </a>
      </div>
      {open ? <SummaryBody salesClientId={id} /> : null}
    </section>
  );
}
