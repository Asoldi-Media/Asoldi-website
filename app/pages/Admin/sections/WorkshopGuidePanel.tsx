import React from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { MeetingScriptAside } from '../../../components/MeetingScriptAside';
import { guideHeader, toSections, toStaffBox, useWorkshopGuide } from './useWorkshopGuide';

type Props = { clientId: string };

export function WorkshopGuidePanel({ clientId }: Props) {
  const { guide, loading, error, load } = useWorkshopGuide(clientId);

  if (!clientId) return null;

  return (
    <section className="rounded-2xl bg-[#2a2a2a] border border-white/10 p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-white">Workshop-guide</h3>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
        >
          {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          Oppdater
        </button>
      </div>
      {error ? (
        <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200">{error}</p>
      ) : null}
      {guide ? (
        <div className="overflow-hidden rounded-xl bg-[#F8F9FB]">
          <MeetingScriptAside
            title="Workshop-guide"
            header={guideHeader(guide.counts)}
            sections={toSections(guide)}
            staffBox={toStaffBox(guide)}
          />
        </div>
      ) : null}
    </section>
  );
}
