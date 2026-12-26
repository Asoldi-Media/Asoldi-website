import React, { useState } from 'react';
import { FastForward, Loader2 } from 'lucide-react';
import { API } from '../Admin/shared';
import { isFinishedPreview } from '../../../lib/production-continue.js';

type Props = {
  makerRun?: { runId?: string } | null;
  authHeaders: Record<string, string>;
  onError: (message: string) => void;
  onNotice?: (message: string) => void;
};

const REFUSALS: Record<string, string> = {
  'cross-origin': 'Forespørselen ble avvist (feil opprinnelse).',
  'bad-run-id': 'Kjøringen har en ugyldig id.',
  'safe-mode': 'Trygg modus er på. Ingenting ble sendt til Maker.',
  'unknown-run': 'Fant ingen kunde med denne kjøringen.',
  'not-a-finished-preview': 'Kjøringen er ikke en ferdig preview.',
  'not-available': 'Produksjonskjøring er ikke tilgjengelig i denne Maker-versjonen.',
  'maker-unreachable': 'Maker svarte ikke; sjekk kjøringen før du prøver igjen.',
  'not-enqueued': 'Maker startet ingenting.',
  'no-budget-cap': 'Ingen budsjettgrense er satt for videreføring.',
  'nothing-to-continue': 'Det er ingenting igjen å kjøre.',
};

/**
 * "Fortsett til produksjon": asks Maker to carry a finished preview on through layout, CMS,
 * development and SEO. Renders nothing unless the stored run record is a finished preview. The
 * hub route is for the Superadmin. It sends Maker the run id and the budget cap set on the hub,
 * and refuses to send anything when no cap is set. The button itself sends no body.
 */
export function ProductionContinueButton({ makerRun, authHeaders, onError, onNotice }: Props) {
  const [busy, setBusy] = useState(false);
  const runId = String(makerRun?.runId || '').trim();
  if (!runId || !isFinishedPreview(makerRun)) return null;

  async function send() {
    if (busy) return;
    if (!window.confirm('Fortsette denne preview-kjøringen til produksjon? Maker kjører resten av stegene (layout, CMS, utvikling og SEO). Ingenting publiseres.')) return;
    setBusy(true);
    onError('');
    try {
      const response = await fetch(`${API}/admin/production-continue/${encodeURIComponent(runId)}`, {
        method: 'POST',
        headers: authHeaders,
      });
      const data = (await response.json().catch(() => ({}))) as { code?: string; alreadyRequested?: boolean };
      if (!response.ok) {
        const code = String(data.code || '');
        throw new Error(REFUSALS[code] || (response.status === 401 || response.status === 403 ? 'Bare administrator kan fortsette til produksjon.' : `Kunne ikke fortsette til produksjon (${code || response.status}).`));
      }
      onNotice?.(data.alreadyRequested ? 'Forespørselen er allerede sendt. Maker kjører resten av stegene.' : 'Maker kjører resten av stegene. Ingenting publiseres.');
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke fortsette til produksjon.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        void send();
      }}
      disabled={busy}
      title="Maker kjører layout, CMS, utvikling og SEO for denne kjøringen"
      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
    >
      {busy ? <Loader2 size={13} className="animate-spin" /> : <FastForward size={13} />}
      Fortsett til produksjon
    </button>
  );
}
