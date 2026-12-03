import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Site } from '../shared';
import { API, authHeaders } from '../shared';
import { asoldiPageIsOnThisComputer, fetchLocalMakerJson, makerBrowserUnreachableMessage } from '../../../../lib/maker-browser-client.js';

export type CmsFleetItem = {
  id?: string;
  repo?: string;
  status?: string;
  error?: string;
  fromVersion?: string;
  toVersion?: string;
};

export type CmsFleetJob = {
  id?: string;
  status?: string;
  targetVersion?: string;
  error?: string;
  items?: CmsFleetItem[];
};

export type CmsFleetSnapshot = {
  packageVersion?: string;
  contractVersion?: number;
  githubConfigured?: boolean;
  missingEnv?: string[];
  error?: string;
  job?: CmsFleetJob | null;
};

export function siteGithubRepo(site: Site) {
  return String(site.cms?.githubRepo || '').trim();
}

export function runningCmsVersion(site: Site) {
  return String(site.cms?.packageVersion || '').trim();
}

export function cmsFleetJobBusy(job?: CmsFleetJob | null) {
  return job?.status === 'queued' || job?.status === 'running';
}

export function cmsFleetStatusLabel(status = '') {
  if (status === 'finished') return 'Pushed';
  if (status === 'pushing') return 'Pushing';
  if (status === 'queued') return 'Queued';
  if (status === 'skipped') return 'Skipped';
  if (status === 'failed') return 'Failed';
  return status || '';
}

export function useCmsFleet(sites: Site[]) {
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [snapshot, setSnapshot] = useState<CmsFleetSnapshot | null>(null);
  const [makerError, setMakerError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadFleet = useCallback(async () => {
    if (typeof window !== 'undefined' && !asoldiPageIsOnThisComputer(window.location.hostname)) {
      setSnapshot(null);
      setMakerError('');
      return null;
    }
    try {
      const data = (await fetchLocalMakerJson('/api/cms-fleet')) as CmsFleetSnapshot;
      setSnapshot(data);
      setMakerError('');
      return data;
    } catch (error) {
      setMakerError(error instanceof Error ? error.message : makerBrowserUnreachableMessage());
      return null;
    }
  }, []);

  useEffect(() => {
    void loadFleet();
  }, [loadFleet]);

  useEffect(() => {
    if (!cmsFleetJobBusy(snapshot?.job)) return undefined;
    const timer = window.setInterval(() => {
      void loadFleet();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [loadFleet, snapshot?.job?.status, snapshot?.job?.id]);

  const withRepo = useMemo(() => sites.filter((site) => siteGithubRepo(site)), [sites]);
  const selectedRepos = withRepo.filter((site) => selected[site.id]).map(siteGithubRepo);
  const itemByRepo = useMemo(() => {
    const map = new Map<string, CmsFleetItem>();
    for (const item of snapshot?.job?.items || []) {
      const repo = String(item.repo || '').trim().toLowerCase();
      if (!repo) continue;
      map.set(repo, item);
      const shortName = repo.split('/').pop();
      if (shortName) map.set(shortName, item);
    }
    return map;
  }, [snapshot?.job]);

  function itemForSite(site: Site) {
    const repo = siteGithubRepo(site);
    if (!repo) return undefined;
    const key = repo.toLowerCase();
    return itemByRepo.get(key) || itemByRepo.get(key.split('/').pop() || '');
  }

  const allSelected = withRepo.length > 0 && withRepo.every((site) => selected[site.id]);
  const makerVersion = snapshot?.packageVersion || '';
  const pushing = busy || cmsFleetJobBusy(snapshot?.job);

  function toggle(id: string) {
    setSelected((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function toggleAll() {
    if (allSelected) {
      setSelected({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const site of withRepo) next[site.id] = true;
    setSelected(next);
  }

  async function push(body: { repos?: string[]; all?: boolean }, confirmText: string) {
    if (typeof window !== 'undefined' && !asoldiPageIsOnThisComputer(window.location.hostname)) {
      return;
    }
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    try {
      const post = fetchLocalMakerJson as (
        pathname: string,
        opts?: { method?: string; body?: unknown }
      ) => Promise<CmsFleetSnapshot>;
      await post('/api/cms-fleet', { method: 'POST', body });
      await loadFleet();
    } catch (error) {
      setMakerError(error instanceof Error ? error.message : makerBrowserUnreachableMessage());
    } finally {
      setBusy(false);
    }
  }

  function pushSite(site: Site) {
    const repo = siteGithubRepo(site);
    if (!repo) return;
    const name = site.name || site.domain || repo;
    void push(
      { repos: [repo] },
      `Push CMS ${makerVersion || 'this version'} to ${name}? The website HTML and cms.site.json will not change.`
    );
  }

  function pushSelected() {
    void push(
      { repos: selectedRepos },
      `Push CMS ${makerVersion || 'this version'} to ${selectedRepos.length} selected site(s)? The website HTML and cms.site.json will not change.`
    );
  }

  function pushAll() {
    void push(
      { all: true },
      `Push CMS ${makerVersion || 'this version'} to every website--- repo on GitHub? The website HTML and cms.site.json will not change.`
    );
  }

  const rolloutTargets = useMemo(() => rolloutTargetsOf(withRepo), [withRepo]);

  return {
    rolloutTargets,
    snapshot,
    makerError,
    makerVersion,
    pushing,
    selected,
    selectedRepos,
    allSelected,
    itemByRepo,
    itemForSite,
    toggle,
    toggleAll,
    pushSite,
    pushSelected,
    pushAll,
  };
}

type ToolbarProps = {
  fleet: ReturnType<typeof useCmsFleet>;
};

export function CmsFleetToolbar({ fleet }: ToolbarProps) {
  const { snapshot, makerError, makerVersion, pushing, selectedRepos, allSelected, toggleAll, pushSelected, pushAll } =
    fleet;
  if (typeof window !== 'undefined' && !asoldiPageIsOnThisComputer(window.location.hostname)) {
    return (
      <p className="mb-4 text-gray-500 text-xs">
        CMS push runs from Website Creator on this computer. Start Docker Maker, then use a local asoldi page.
      </p>
    );
  }
  return (
    <div className="mb-4 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={toggleAll}
          className="px-3 py-2 rounded-lg bg-white/10 text-white text-sm hover:bg-white/15"
        >
          {allSelected ? 'Clear CMS selection' : 'Select all with a GitHub repo'}
        </button>
        <button
          type="button"
          disabled={pushing || !selectedRepos.length}
          onClick={pushSelected}
          className="px-3 py-2 rounded-lg bg-[#FF5B00] text-white text-sm font-medium hover:bg-[#e55200] disabled:opacity-50"
        >
          Push CMS to selected
        </button>
        <button
          type="button"
          disabled={pushing || !snapshot || snapshot.githubConfigured === false}
          onClick={pushAll}
          className="px-3 py-2 rounded-lg bg-white/10 text-white text-sm hover:bg-white/15 disabled:opacity-50"
        >
          Push CMS to all
        </button>
      </div>
      <p className="text-gray-500 text-xs">
        Maker CMS {makerVersion || (snapshot ? 'unknown' : '…')}
        {snapshot?.githubConfigured === false
          ? ` · GitHub missing ${(snapshot.missingEnv || ['GITHUB_TOKEN']).join(', ')}`
          : snapshot
            ? ' · GitHub ready'
            : ''}
        {snapshot?.job ? ` · last job ${cmsFleetStatusLabel(snapshot.job.status)}` : ''}
      </p>
      {makerError && <p className="text-red-400 text-sm">{makerError}</p>}
      <CmsRolloutCard targets={fleet.rolloutTargets} />
    </div>
  );
}

// ---------------------------------------------------------------- staged rollout card
// The rollout itself runs in the Maker (canary, batches of three, verification, rollback); this card only
// shows its job and, when the hub switch cmsFleetRollout is 'auto', asks the Maker to start, resume, stop or
// roll back. While the switch is off the hub answers 404 and the card renders nothing.

export type RolloutBatch = { index: number; state: string; repos: string[]; firstBackup?: string };
export type RolloutJob = {
  jobId: string;
  state: string;
  sha?: string;
  targetVersion?: string;
  revertTarget?: string;
  stopRule?: string;
  stopReason?: string;
  needsDeveloperRestore?: boolean;
  window?: { from: string; to: string };
  canary?: { repo: string; state: string };
  batches?: RolloutBatch[];
  updatedAt?: string;
};
export type RolloutHubView = {
  switch: 'shadow' | 'auto';
  controls: boolean;
  current: RolloutJob | null;
  history: RolloutJob[];
  health: Record<string, { badge: 'ok' | 'failing' | 'unknown'; at?: string }>;
};
export type RolloutTarget = { repo: string; url: string };
export type RolloutSignals = {
  hubPushInProgress: boolean;
  kazalTestRunning: boolean;
  health: Record<string, { flag: string; at: string }[]>;
  heartbeats: Record<string, { firstBackup: string }>;
};

/** The sites a Start sends to the Maker: every site with a GitHub repo and a domain, https. The Maker re-checks each one against its inventory and push allow-list. */
export function rolloutTargetsOf(sites: Site[]): RolloutTarget[] {
  const out: RolloutTarget[] = [];
  for (const site of sites) {
    const repo = siteGithubRepo(site);
    const domain = String(site.domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    if (repo && domain) out.push({ repo, url: `https://${domain}` });
  }
  return out;
}

/**
 * What the card relays to the Maker on every poll: the last wake ping per site as a health flag when it is failing.
 * The hub has no source for a hub push in progress, a Kazal test or a backup heartbeat, so those go out as false / empty;
 * the Maker treats a relay older than 10 minutes as missing and does not start a batch on it.
 */
export function rolloutSignalsOf(health: RolloutHubView['health'] | undefined): RolloutSignals {
  const flags: RolloutSignals['health'] = {};
  for (const [repo, row] of Object.entries(health || {})) {
    if (row?.badge === 'failing' && row.at) flags[repo] = [{ flag: 'health-failing', at: row.at }];
  }
  return { hubPushInProgress: false, kazalTestRunning: false, health: flags, heartbeats: {} };
}

export type RolloutAction = 'start' | 'resume' | 'stop' | 'rollback';

const ROLLOUT_LABELS: Record<string, string> = {
  idle: 'Ready, waiting for Start',
  canary: 'Canary running',
  verifying: 'Verifying',
  batch: 'Batch running',
  running: 'Running',
  paused: 'Paused',
  stopped: 'Stopped',
  completed: 'Completed',
  rolled_back: 'Rolled back',
  rolling_back: 'Rolling back',
  needs_restore: 'Stopped: developer restore needed',
  failed: 'Failed',
};

export function rolloutStateLabel(state = '') {
  return ROLLOUT_LABELS[state] || state.replace(/[_-]/g, ' ') || 'Unknown';
}

export function rolloutActive(job?: RolloutJob | null) {
  return ['canary', 'verifying', 'batch', 'running', 'rolling_back'].includes(job?.state || '');
}

/** Which controls make sense for a state. The Maker enforces the same rules again; this only hides buttons. */
export function rolloutAllowed(job: RolloutJob | null | undefined): Record<RolloutAction, boolean> {
  const state = job?.state || 'idle';
  const active = rolloutActive(job);
  return {
    start: !job || (['idle', 'completed', 'rolled_back', 'stopped', 'failed', 'needs_restore'].includes(state) && !job.needsDeveloperRestore),
    resume: state === 'paused' || state === 'interrupted' || (active && state !== 'rolling_back'),
    stop: active,
    rollback: !job?.needsDeveloperRestore && ['canary', 'verifying', 'batch', 'running', 'paused', 'stopped', 'failed', 'completed'].includes(state),
  };
}

export function rolloutBatchSummary(job?: RolloutJob | null) {
  const sizes = (job?.batches || []).map((batch) => batch.repos.length);
  return sizes.length ? sizes.join(', ') : '';
}

export function useCmsRollout(targets: RolloutTarget[] = []) {
  const [view, setView] = useState<RolloutHubView | null>(null);
  const [job, setJob] = useState<RolloutJob | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const healthRef = useRef<RolloutHubView['health']>({});

  const loadHub = useCallback(async () => {
    try {
      const res = await fetch(`${API}/admin/cms-fleet/rollout`, { headers: authHeaders() });
      if (!res.ok) {
        setView(null);
        return null;
      }
      const data = (await res.json()) as RolloutHubView;
      setView(data);
      healthRef.current = data.health || {};
      return data;
    } catch {
      setView(null);
      return null;
    }
  }, []);

  const loadMaker = useCallback(async () => {
    try {
      // Relay what the hub knows on every poll, so the Maker's stop rules see fresh signals.
      const relay = fetchLocalMakerJson as (p: string, o?: { method?: string; body?: unknown }) => Promise<unknown>;
      await relay('/api/cms-fleet/rollout', { method: 'POST', body: { action: 'signals', signals: rolloutSignalsOf(healthRef.current) } }).catch(() => undefined);
      const data = (await fetchLocalMakerJson('/api/cms-fleet/rollout')) as { job?: RolloutJob | null };
      const next = data?.job || null;
      setJob(next);
      setError('');
      if (next?.jobId) {
        await fetch(`${API}/admin/cms-fleet/rollout/record`, {
          method: 'POST',
          headers: { ...authHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ job: next }),
        }).catch(() => undefined);
        await loadHub();
      }
      return next;
    } catch (e) {
      setError(e instanceof Error ? e.message : makerBrowserUnreachableMessage());
      return null;
    }
  }, [loadHub]);

  useEffect(() => {
    if (typeof window !== 'undefined' && !asoldiPageIsOnThisComputer(window.location.hostname)) return;
    void loadHub().then((data) => {
      if (data) void loadMaker();
    });
  }, [loadHub, loadMaker]);

  useEffect(() => {
    if (!view || !rolloutActive(job)) return undefined;
    const timer = window.setInterval(() => void loadMaker(), 5000);
    return () => window.clearInterval(timer);
  }, [view, job?.state, job?.jobId, loadMaker]);

  async function act(action: RolloutAction, confirmText: string) {
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    try {
      const post = fetchLocalMakerJson as (p: string, o?: { method?: string; body?: unknown }) => Promise<unknown>;
      // A fresh relay first, then the targets with Start: the Maker refuses a Start without targets.
      await post('/api/cms-fleet/rollout', { method: 'POST', body: { action: 'signals', signals: rolloutSignalsOf(view?.health) } });
      await post('/api/cms-fleet/rollout', { method: 'POST', body: action === 'start' ? { action, targets } : { action } });
      await loadMaker();
    } catch (e) {
      setError(e instanceof Error ? e.message : makerBrowserUnreachableMessage());
    } finally {
      setBusy(false);
    }
  }

  return { view, job: job || view?.current || null, error, busy, act };
}

export function CmsRolloutCard({ targets = [] }: { targets?: RolloutTarget[] }) {
  const { view, job, error, busy, act } = useCmsRollout(targets);
  if (!view) return null;
  const allowed = rolloutAllowed(job);
  const target = job?.targetVersion || 'the new version';
  const buttons: { action: RolloutAction; label: string; confirm: string }[] = [
    { action: 'start', label: 'Start rollout', confirm: `Start the rollout of CMS ${target}? It pushes the canary first, then batches of three, and rolls back by itself when a check fails.` },
    { action: 'resume', label: 'Resume', confirm: 'Resume the rollout where it stopped? No site is pushed twice.' },
    { action: 'stop', label: 'Stop', confirm: 'Stop the rollout after the current site? Sites already pushed stay as they are.' },
    { action: 'rollback', label: 'Roll back', confirm: 'Revert the last rollout push on the sites it reached? Only the push commit is reverted.' },
  ];
  return (
    <div className="mb-4 rounded-lg border border-white/10 p-3 space-y-2" data-testid="cms-rollout-card">
      <p className="text-white text-sm font-medium">CMS rollout</p>
      {job ? (
        <>
          <p className="text-gray-300 text-sm">
            {rolloutStateLabel(job.state)}
            {job.targetVersion ? ` · ${job.targetVersion}` : ''}
            {rolloutBatchSummary(job) ? ` · batches ${rolloutBatchSummary(job)}` : ''}
          </p>
          {job.stopReason && <p className="text-amber-400 text-sm">Stopped: {job.stopReason}</p>}
          {job.needsDeveloperRestore && (
            <p className="text-red-400 text-sm">A data restore by a developer is needed. Nothing is reverted automatically.</p>
          )}
          <ul className="text-xs text-gray-400 space-y-1">
            {job.canary && (
              <li>
                Canary {job.canary.repo}: {rolloutStateLabel(job.canary.state)} · health {view.health[job.canary.repo]?.badge || 'unknown'}
              </li>
            )}
            {(job.batches || []).map((batch) => (
              <li key={batch.index}>
                Batch {batch.index}: {rolloutStateLabel(batch.state)} · {batch.repos.length} site(s)
                {batch.repos.some((repo) => view.health[repo]?.badge === 'failing') ? ' · a site fails its health ping' : ''}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-gray-500 text-xs">No rollout reported by the Maker yet.</p>
      )}
      {view.controls ? (
        <div className="flex flex-wrap gap-2">
          {buttons.map((b) => (
            <button
              key={b.action}
              type="button"
              disabled={busy || !allowed[b.action]}
              onClick={() => void act(b.action, b.confirm)}
              className="px-3 py-2 rounded-lg bg-white/10 text-white text-sm hover:bg-white/15 disabled:opacity-50"
            >
              {b.label}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-gray-500 text-xs">Read only: the controls are switched off.</p>
      )}
      {error && <p className="text-red-400 text-sm">{error}</p>}
    </div>
  );
}
