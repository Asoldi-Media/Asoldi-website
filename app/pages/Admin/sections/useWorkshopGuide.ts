import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScriptSection } from '../../../components/MeetingScriptAside';
import { API, salesAuthHeaders } from '../shared';

export type GuideLine = {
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

export type GuideSection = {
  stage?: string;
  title?: string;
  goal?: string;
  notice?: string;
  unreadable?: boolean;
  lines?: GuideLine[];
};

export type WorkshopGuide = {
  schema?: string;
  counts?: { total?: number; open?: number; conflict?: number; filled?: number };
  sections?: GuideSection[];
  staffBox?: GuideSection | null;
};

export function guideHeader(counts: WorkshopGuide['counts']) {
  const open = (Number(counts?.open) || 0) + (Number(counts?.conflict) || 0);
  const filled = Number(counts?.filled) || 0;
  return `${open} felt åpne · ${filled} å bekrefte`;
}

/** Same counts as guideHeader, worded for the steps page. */
export function guideCountsText(counts: WorkshopGuide['counts']) {
  const open = (Number(counts?.open) || 0) + (Number(counts?.conflict) || 0);
  const filled = Number(counts?.filled) || 0;
  return `${open} åpne · ${filled} å bekrefte`;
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

export function toSections(guide: WorkshopGuide): ScriptSection[] {
  return (guide.sections || []).map((section) => ({
    title: section.title || section.stage || '',
    goal: section.goal,
    lines: (section.lines || []).map(toLine),
  }));
}

export function toStaffBox(guide: WorkshopGuide): ScriptSection | null {
  const box = guide.staffBox;
  if (!box?.lines?.length) return null;
  return {
    title: box.title || box.stage || 'Internt',
    goal: box.goal,
    notice: box.unreadable ? box.notice || 'Interne data kunne ikke leses' : undefined,
    lines: box.lines.map(toLine),
  };
}

/** The guide is read only while the page that shows it (step 2) is open. */
export function guideNeeded(step: number) {
  return step === 2;
}

/** A saved note changes the needs list and the guide only on the step that shows them. */
export function refreshesAfterNote(step: number) {
  return guideNeeded(step);
}

export function useWorkshopGuide(clientId: string, enabled = true) {
  const [guide, setGuide] = useState<WorkshopGuide | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const id = String(clientId || '').trim();
    if (!id) return;
    requestId.current += 1;
    const mine = requestId.current;
    const current = () => alive.current && mine === requestId.current;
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
      if (current()) setGuide(payload as WorkshopGuide);
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : 'Kunne ikke hente workshop-guiden.');
    } finally {
      if (current()) setLoading(false);
    }
  }, [clientId]);

  useEffect(() => {
    if (!enabled) return undefined;
    void load();
    return () => {
      // A response that arrives after a newer request or after unmount is dropped.
      requestId.current += 1;
    };
  }, [load, enabled]);

  return { guide, loading, error, load };
}
