import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { MeetingScriptAside, type ScriptSection } from '../../../components/MeetingScriptAside';
import { API, salesAuthHeaders } from '../shared';

type GuideLine = {
  id?: string;
  text?: string;
  quote?: string;
  items?: { lead?: string; text?: string; quote?: string }[];
  fieldPath?: string;
  status?: 'open' | 'filled' | 'conflict';
  value?: string;
  source?: string;
  redacted?: boolean;
  redactedPart?: boolean;
  candidates?: { value?: string; source?: string; redacted?: boolean }[];
  spoken?: boolean;
  staffLine?: string;
  dataSet?: string;
};

type GuideSection = {
  stage?: string;
  title?: string;
  goal?: string;
  notice?: string;
  unreadable?: boolean;
  lines?: GuideLine[];
};

type WorkshopGuide = {
  schema?: string;
  counts?: { total?: number; open?: number; conflict?: number; filled?: number };
  sections?: GuideSection[];
  staffBox?: GuideSection | null;
};

type Props = { clientId: string };

function guideHeader(counts: WorkshopGuide['counts']) {
  const open = (Number(counts?.open) || 0) + (Number(counts?.conflict) || 0);
  const filled = Number(counts?.filled) || 0;
  return `${open} felt åpne · ${filled} å bekrefte`;
}

function toLine(line: GuideLine) {
  return {
    text: line.text,
    quote: line.quote,
    items: line.items,
    fieldPath: line.fieldPath,
    status: line.status,
    value: line.value,
    redacted: line.redacted,
    redactedPart: line.redactedPart,
    source: line.source,
    candidates: line.candidates,
    spoken: line.spoken,
    staffLine: line.staffLine,
    dataSet: line.dataSet,
  };
}

function toSections(guide: WorkshopGuide): ScriptSection[] {
  return (guide.sections || []).map((section) => ({
    title: section.title || section.stage || '',
    goal: section.goal,
    lines: (section.lines || []).map(toLine),
  }));
}

function toStaffBox(guide: WorkshopGuide): ScriptSection | null {
  const box = guide.staffBox;
  if (!box?.lines?.length) return null;
  return {
    title: box.title || box.stage || 'Internt',
    goal: box.goal,
    notice: box.unreadable ? box.notice || 'Interne data kunne ikke leses' : undefined,
    lines: box.lines.map(toLine),
  };
}

export function WorkshopGuidePanel({ clientId }: Props) {
  const [guide, setGuide] = useState<WorkshopGuide | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const id = String(clientId || '').trim();
    if (!id) return;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API}/admin/sales/${encodeURIComponent(id)}/workshop-guide`, {
        headers: salesAuthHeaders(),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.message || 'Kunne ikke hente workshop-guiden.');
      }
      setGuide(payload as WorkshopGuide);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunne ikke hente workshop-guiden.');
    } finally {
      setLoading(false);
    }
  }, [clientId]);

  useEffect(() => {
    void load();
  }, [load]);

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
