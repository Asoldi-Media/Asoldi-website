import { type ReactNode } from 'react';
import { AlertCircle, ChevronRight } from 'lucide-react';

export type ScriptItem = { lead?: string; text?: string; quote?: string };
export type ScriptCandidate = { value?: string; source?: string };
export type ScriptLine = {
  text?: string;
  quote?: string;
  action?: string;
  items?: ScriptItem[];
  fieldPath?: string;
  status?: 'open' | 'filled' | 'conflict';
  value?: string;
  source?: string;
  candidates?: ScriptCandidate[];
};
export type ScriptSection = { title: string; goal?: string; lines: ScriptLine[] };

type Props = {
  title: string;
  sections: ScriptSection[];
  header?: ReactNode;
  onLineAction?: (action: string, line: ScriptLine) => void;
  children?: ReactNode;
};

function bekreftSummary(line: ScriptLine) {
  const value = String(line.value || '').trim();
  const source = String(line.source || '').trim();
  if (value && source) return `Bekreft: ${value} (fra ${source})`;
  if (value) return `Bekreft: ${value}`;
  if (source) return `Bekreft (fra ${source})`;
  return 'Bekreft';
}

function OpenLine({
  line,
  stageTitle,
  lineIndex,
  onLineAction,
}: {
  line: ScriptLine;
  stageTitle: string;
  lineIndex: number;
  onLineAction?: Props['onLineAction'];
}) {
  return (
    <li key={`${stageTitle}-${lineIndex}`}>
      {line.text ? <span>{line.text}{line.quote || line.action ? ' ' : ''}</span> : null}
      {line.action ? (
        <button
          type="button"
          onClick={() => onLineAction?.(line.action || '', line)}
          className="text-[#FF5B00] font-medium underline underline-offset-2 hover:text-[#e55200]"
        >
          {line.action === 'projects' ? 'tidligere prosjekter' : line.action}
        </button>
      ) : null}
      {line.quote ? <span className="text-[#111827]">«{line.quote}»</span> : null}
      {line.items?.length ? (
        <ul className="mt-1 list-disc space-y-1 pl-4">
          {line.items.map((item, itemIndex) => (
            <li key={`${stageTitle}-${lineIndex}-${itemIndex}`}>
              {item.lead ? <span className="font-medium text-[#111827]">{item.lead}: </span> : null}
              {item.text ? <span>{item.text}</span> : null}
              {item.quote ? <span className="text-[#111827]">«{item.quote}»</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function renderLine(
  line: ScriptLine,
  stageTitle: string,
  lineIndex: number,
  onLineAction?: Props['onLineAction'],
) {
  if (line.status === 'filled') {
    return (
      <li key={`${stageTitle}-${lineIndex}`} data-status="filled">
        <details className="text-[13px]">
          <summary className="cursor-pointer list-none text-[#111827]">
            <ChevronRight size={14} className="mr-1 inline text-[#FF5B00]" />
            {bekreftSummary(line)}
          </summary>
          {line.text || line.quote ? (
            <div className="mt-1 pl-4 text-[#374151]">
              {line.text ? <span>{line.text}</span> : null}
              {line.quote ? <span className="text-[#111827]"> «{line.quote}»</span> : null}
            </div>
          ) : null}
        </details>
      </li>
    );
  }
  if (line.status === 'conflict') {
    const candidates = Array.isArray(line.candidates) ? line.candidates : [];
    return (
      <li key={`${stageTitle}-${lineIndex}`} data-status="conflict" className="rounded-md border border-[#FF5B00]/40 bg-[#FFF4EC] px-2 py-1">
        <span className="inline-flex items-start gap-1">
          <AlertCircle size={14} className="mt-0.5 shrink-0 text-[#FF5B00]" />
          {line.text ? <span>{line.text}</span> : null}
        </span>
        {candidates.length ? (
          <ul className="mt-1 space-y-1 pl-4">
            {candidates.map((candidate, index) => (
              <li
                key={`${stageTitle}-${lineIndex}-${index}`}
                className={index === 0 ? 'font-medium text-[#FF5B00]' : 'text-[#374151]'}
              >
                {candidate.value}
                {candidate.source ? ` (${candidate.source})` : ''}
                {index === 0 ? ' — brukes nå' : ''}
              </li>
            ))}
          </ul>
        ) : null}
      </li>
    );
  }
  return OpenLine({ line, stageTitle, lineIndex, onLineAction });
}

export function MeetingScriptAside({ title, sections, header, onLineAction, children }: Props) {
  const blocks = Array.isArray(sections) ? sections : [];
  return (
    <>
      {title || header ? (
        <div className="px-4 py-3 border-b border-[#E6E9EF]">
          {title ? <h4 className="font-medium text-[#111827]">{title}</h4> : null}
          {header ? <div className="mt-1 text-xs text-[#6B7280]">{header}</div> : null}
        </div>
      ) : null}
      <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-4">
        <ol className="space-y-4">
          {blocks.map((stage, index) => (
            <li key={stage.title || index}>
              <h5 className="text-sm font-semibold text-[#111827]">
                {index + 1}. {stage.title}
                {stage.goal ? (
                  <span className="font-normal text-[#6B7280]"> ({stage.goal})</span>
                ) : null}
              </h5>
              <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-[13px] leading-snug text-[#374151]">
                {(stage.lines || []).map((line, lineIndex) => renderLine(line, stage.title, lineIndex, onLineAction))}
              </ul>
            </li>
          ))}
        </ol>
        {children}
      </div>
    </>
  );
}
