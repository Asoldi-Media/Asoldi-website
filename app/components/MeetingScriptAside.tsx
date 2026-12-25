import { type ReactNode } from 'react';
import { AlertCircle, ChevronRight } from 'lucide-react';

export type ScriptItem = { lead?: string; text?: string; quote?: string };
export type ScriptCandidate = { value?: string; source?: string; redacted?: boolean };
export type ScriptLine = {
  text?: string;
  quote?: string;
  action?: string;
  items?: ScriptItem[];
  fieldPath?: string;
  status?: 'open' | 'filled' | 'conflict';
  value?: string;
  redacted?: boolean;
  redactedPart?: boolean;
  source?: string;
  candidates?: ScriptCandidate[];
  spoken?: boolean;
  staffLine?: string;
  dataSet?: string;
};
export type ScriptSection = { title: string; goal?: string; notice?: string; lines: ScriptLine[] };

type Props = {
  title: string;
  sections: ScriptSection[];
  header?: ReactNode;
  staffBox?: ScriptSection | null;
  onLineAction?: (action: string, line: ScriptLine) => void;
  /** Optional controls under a line, e.g. confirm or reject buttons. */
  lineFooter?: (line: ScriptLine) => ReactNode;
  children?: ReactNode;
};

function bekreftSummary(line: ScriptLine) {
  if (line.redacted) {
    const from = String(line.source || '').trim();
    const lead = line.redactedPart ? 'Bekreft (noe er redigert' : 'Spør (verdien er redigert';
    return from ? `${lead}, fra ${from})` : `${lead})`;
  }
  const value = String(line.value || '').trim();
  const source = String(line.source || '').trim();
  if (value && source) return `Bekreft: ${value} (fra ${source})`;
  if (value) return `Bekreft: ${value}`;
  if (source) return `Bekreft (fra ${source})`;
  return 'Bekreft';
}

// The summary already says "Bekreft: value (fra source)", so the details do not repeat it.
function detailText(line: ScriptLine) {
  const text = String(line.text || '').trim();
  const value = String(line.value || '').trim();
  const source = String(line.source || '').trim();
  if (!text) return '';
  if (value && (text === value || (source && text === `${value} (fra ${source})`))) return '';
  return text;
}

function ItemList({ items, keyPrefix }: { items: ScriptItem[]; keyPrefix: string }) {
  return (
    <ul className="mt-1 list-disc space-y-1 pl-4">
      {items.map((item, itemIndex) => (
        <li key={`${keyPrefix}-${itemIndex}`}>
          {item.lead ? <span className="font-medium text-[#111827]">{item.lead}: </span> : null}
          {item.text && item.text !== item.quote ? <span>{item.text}</span> : null}
          {item.quote ? <span className="text-[#111827]">«{item.quote}»</span> : null}
        </li>
      ))}
    </ul>
  );
}

function OpenLine({
  line,
  stageTitle,
  lineIndex,
  onLineAction,
  footer,
}: {
  line: ScriptLine;
  stageTitle: string;
  lineIndex: number;
  onLineAction?: Props['onLineAction'];
  footer?: ReactNode;
}) {
  const same = Boolean(line.text && line.quote && line.text === line.quote);
  return (
    <li key={`${stageTitle}-${lineIndex}`}>
      {line.text && !same ? <span>{line.text}{line.quote || line.action ? ' ' : ''}</span> : null}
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
      {line.items?.length ? <ItemList items={line.items} keyPrefix={`${stageTitle}-${lineIndex}`} /> : null}
      {footer}
    </li>
  );
}

function isStaffNote(line: ScriptLine) {
  return line.spoken === false || (line.dataSet === 'internal' && line.status === 'filled');
}

function renderLine(
  line: ScriptLine,
  stageTitle: string,
  lineIndex: number,
  onLineAction?: Props['onLineAction'],
  lineFooter?: Props['lineFooter'],
) {
  const footer = lineFooter ? lineFooter(line) : null;
  if (line.status === 'conflict') {
    const candidates = Array.isArray(line.candidates) ? line.candidates : [];
    const muted = line.spoken === false;
    return (
      <li
        key={`${stageTitle}-${lineIndex}`}
        data-status="conflict"
        data-spoken={muted ? 'false' : undefined}
        className={muted
          ? 'rounded-md border border-[#E6E9EF] bg-[#F3F4F6] px-2 py-1 text-[#6B7280]'
          : 'rounded-md border border-[#FF5B00]/40 bg-[#FFF4EC] px-2 py-1'}
      >
        <span className="inline-flex items-start gap-1">
          <AlertCircle size={14} className={`mt-0.5 shrink-0 ${muted ? 'text-[#6B7280]' : 'text-[#FF5B00]'}`} />
          {line.text ? <span>{line.text}</span> : null}
        </span>
        {!muted && line.quote ? <div className="mt-1 text-[#111827]">«{line.quote}»</div> : null}
        {candidates.length ? (
          <ul className="mt-1 space-y-1 pl-4">
            {candidates.map((candidate, index) => (
              <li
                key={`${stageTitle}-${lineIndex}-${index}`}
                className={index === 0 && !muted ? 'font-medium text-[#FF5B00]' : muted ? 'text-[#6B7280]' : 'text-[#374151]'}
              >
                {candidate.redacted ? 'verdien er redigert' : candidate.value}
                {candidate.source ? ` (${candidate.source})` : ''}
                {index === 0 ? ' — brukes nå' : ''}
              </li>
            ))}
          </ul>
        ) : null}
        {footer}
      </li>
    );
  }
  if (isStaffNote(line)) {
    const note = line.staffLine || line.text || '';
    const labelled = /^intern/i.test(note);
    return (
      <li key={`${stageTitle}-${lineIndex}`} data-spoken="false" className="text-[#6B7280]">
        {labelled ? null : <span className="font-medium">Internt</span>}
        {note ? <span>{labelled ? '' : ' '}{note}</span> : null}
        {line.items?.length ? <ItemList items={line.items} keyPrefix={`${stageTitle}-${lineIndex}-s`} /> : null}
        {footer}
      </li>
    );
  }
  if (line.status === 'filled') {
    return (
      <li key={`${stageTitle}-${lineIndex}`} data-status="filled">
        <details className="text-[13px]">
          <summary className="cursor-pointer list-none text-[#111827]">
            <ChevronRight size={14} className="mr-1 inline text-[#FF5B00]" />
            {bekreftSummary(line)}
          </summary>
          {detailText(line) || line.quote || line.items?.length ? (
            <div className="mt-1 pl-4 text-[#374151]">
              {detailText(line) ? <span>{detailText(line)}</span> : null}
              {line.quote ? <span className="text-[#111827]"> «{line.quote}»</span> : null}
              {line.items?.length ? <ItemList items={line.items} keyPrefix={`${stageTitle}-${lineIndex}-f`} /> : null}
            </div>
          ) : null}
        </details>
        {footer}
      </li>
    );
  }
  return OpenLine({ line, stageTitle, lineIndex, onLineAction, footer });
}

function StaffBox({
  box,
  onLineAction,
  lineFooter,
}: {
  box: ScriptSection;
  onLineAction?: Props['onLineAction'];
  lineFooter?: Props['lineFooter'];
}) {
  return (
    <details className="rounded-md bg-[#F3F4F6] px-2 py-1 text-[13px] text-[#6B7280]">
      <summary className="cursor-pointer font-medium text-[#374151]">
        {box.title || 'Internt'}
        {box.goal ? <span className="font-normal text-[#6B7280]"> ({box.goal})</span> : null}
        {box.notice ? <span className="ml-2 font-medium text-[#B45309]">{box.notice}</span> : null}
        <span className="ml-2 font-medium text-[#B91C1C]">Bare for oss: ikke del skjermen mens denne er åpen.</span>
      </summary>
      <ul className="mt-1.5 list-disc space-y-1.5 pl-4">
        {(box.lines || []).map((line, lineIndex) => renderLine(line, box.title || 'Internt', lineIndex, onLineAction, lineFooter))}
      </ul>
    </details>
  );
}

export function MeetingScriptAside({ title, sections, header, staffBox, onLineAction, lineFooter, children }: Props) {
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
                {(stage.lines || []).map((line, lineIndex) => renderLine(line, stage.title, lineIndex, onLineAction, lineFooter))}
              </ul>
            </li>
          ))}
        </ol>
        {staffBox?.lines?.length ? <StaffBox box={staffBox} onLineAction={onLineAction} lineFooter={lineFooter} /> : null}
        {children}
      </div>
    </>
  );
}
