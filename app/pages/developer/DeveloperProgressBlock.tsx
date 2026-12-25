import React from 'react';
import { devProgressStatusLabel, devProgressStepLabel } from '../../../lib/dev-progress-view.js';

export type DevProgressViewResult = {
  steps: { key: string; status: string; updatedAt: string; error: string }[];
  updatedAt: string;
  previewPath: string;
};

const STATUS_TONE: Record<string, string> = {
  ready: 'bg-green-900/40 border-green-600/40 text-green-300',
  running: 'bg-sky-900/30 border-sky-600/40 text-sky-200',
  partial: 'bg-amber-900/30 border-amber-700/40 text-amber-200',
  failed: 'bg-red-900/30 border-red-700/40 text-red-300',
  stale: 'bg-amber-900/20 border-amber-700/30 text-amber-300',
  idle: 'bg-black/20 border-white/10 text-gray-400',
};

function formatWhen(iso: string) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString('nb-NO', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Build state per step, from the run record the card already holds. No requests of its own. */
export function DeveloperProgressBlock({ view }: { view: DevProgressViewResult }) {
  const errors = view.steps.filter((step) => step.status === 'failed' && step.error);
  const when = formatWhen(view.updatedAt);
  return (
    <div className="rounded-xl border border-white/10 bg-black/20 p-3 space-y-2" data-dev-progress onClick={(event) => event.stopPropagation()}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Utviklingsstatus</span>
        {when ? <span className="text-[11px] text-gray-500" data-dev-progress-updated>Oppdatert {when}</span> : null}
      </div>
      <ul className="flex flex-wrap gap-1.5">
        {view.steps.map((step) => (
          <li
            key={step.key}
            data-dev-progress-step={step.key}
            data-status={step.status}
            className={`px-2 py-1 rounded-md text-[11px] border ${STATUS_TONE[step.status] || STATUS_TONE.idle}`}
          >
            {step.key === 'cms' ? 'CMS' : `Steg ${step.key}`}
            {devProgressStepLabel(step.key) && step.key !== 'cms' ? ` ${devProgressStepLabel(step.key)}` : ''}
            {' · '}
            {devProgressStatusLabel(step.status)}
          </li>
        ))}
      </ul>
      {errors.map((step) => (
        <p key={step.key} className="text-[11px] text-red-300" data-dev-progress-error>
          Steg {step.key}: {step.error}
        </p>
      ))}
      {view.previewPath ? (
        <p className="text-[11px] text-gray-400" data-dev-progress-preview>
          Forhåndsvisning: <span className="text-gray-200 break-all">{view.previewPath}</span>
        </p>
      ) : null}
    </div>
  );
}
