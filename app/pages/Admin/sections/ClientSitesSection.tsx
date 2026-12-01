import React from 'react';
import { Edit2, Globe, Key, Plus, Trash2, UserRound } from 'lucide-react';
import type { Site } from '../shared';
import { WEBSITE_PLAN_OPTIONS, authHeaders } from '../shared';
import { OwnerRoutingField } from './OwnerRoutingField';
import {
  CmsFleetToolbar,
  cmsFleetJobBusy,
  cmsFleetStatusLabel,
  runningCmsVersion,
  siteGithubRepo,
  useCmsFleet,
} from './CmsFleetSection';
import { WebsiteDueField } from './WebsiteDueField';
import { ShopPaymentsPlatformCard } from './ShopPaymentsPlatformCard';
import { SecurityCard } from './SecurityCard';
import { SiteCredentialStatus, useSiteCredentials } from './SiteCredentials';
import { TestFlagToggle } from './TestFlagToggle';
import { badgeFlagsForSite } from '../../../../lib/feature-tree-editor-helpers.js';

type Props = {
  sites: Site[];
  loading: boolean;
  copyKey: string | null;
  issuedLocalBlog?: { siteId: string; token: string } | null;
  onAdd: () => void;
  onEdit: (site: Site) => void;
  onEditAdmin?: (site: Site) => void;
  onDelete: (id: string) => void;
  onCopyKey: (key: string) => void;
  onIssueLocalBlogToken?: (site: Site) => void;
  hideHeader?: boolean;
};

function planLabel(planId?: string) {
  return WEBSITE_PLAN_OPTIONS.find((plan) => plan.id === planId)?.name || 'Tier 1: Standard';
}

function catalogLabel(type?: string | null) {
  if (type === 'menu') return 'Menu';
  if (type === 'tiers') return 'Tiers';
  if (type === 'normal') return 'Products';
  return '';
}

/** One-time admin login into the client CMS (link lives 60 s, single use). */
async function openCmsAsAsoldi(site: Site) {
  const win = window.open('', '_blank');
  const res = await fetch(`/api/hub/sites/${encodeURIComponent(site.id)}/cms-sso`, { method: 'POST', headers: authHeaders() });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.url) {
    win?.close();
    window.alert(json.message || 'Could not open the CMS.');
    return;
  }
  if (win) win.location.href = json.url;
  else window.location.href = json.url;
}

function formatSeen(value?: string) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString();
}

export function ClientSitesSection({
  sites,
  loading,
  copyKey,
  issuedLocalBlog = null,
  onAdd,
  onEdit,
  onEditAdmin,
  onDelete,
  onCopyKey,
  onIssueLocalBlogToken,
  hideHeader = false,
}: Props) {
  const fleet = useCmsFleet(sites);
  const credentials = useSiteCredentials(sites);
  return (
    <div className="max-w-4xl">
      {!hideHeader && (
        <>
          <h1 className="text-2xl font-bold text-white mb-2">Manage clients</h1>
          <p className="text-gray-400 text-sm mb-6">Client sites in the hub. Add a site to get a site key for client CMS. Plan and ecommerce catalog type control what the client sees at domain.com/admin.</p>
        </>
      )}
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-lg font-semibold text-white">Sites</h2>
        <button
          type="button"
          onClick={onAdd}
          className="flex items-center gap-2 px-4 py-2 rounded-lg bg-[#FF5B00] text-white font-medium hover:bg-[#e55200]"
        >
          <Plus size={18} /> Add site
        </button>
      </div>

      <ShopPaymentsPlatformCard />
      <SecurityCard />
      {sites.length > 0 ? <CmsFleetToolbar fleet={fleet} /> : null}

      <div className="space-y-4">
        {sites.map((site) => {
          const repo = siteGithubRepo(site);
          const running = runningCmsVersion(site);
          const fleetItem = fleet.itemForSite(site);
          const behind = Boolean(running && fleet.makerVersion && running !== fleet.makerVersion);
          const pushingThis =
            cmsFleetJobBusy(fleet.snapshot?.job) && ['queued', 'pushing'].includes(String(fleetItem?.status || ''));
          return (
          <div key={site.id} className="rounded-xl bg-[#2a2a2a] border border-white/10 p-4 flex flex-wrap items-center gap-4">
            <div className="flex-1 min-w-0">
              <p className="font-medium text-white">{site.name || 'Unnamed'}</p>
              <p className="text-gray-400 text-sm flex items-center gap-1">
                <Globe size={14} /> {site.domain || '—'}
              </p>
              <p className="text-gray-500 text-xs mt-1">{planLabel(site.websitePlan)}</p>
              <div className="mt-1">
                <TestFlagToggle kind="site" id={site.id} initial={site.isTest === true} />
              </div>
              <div className="mt-2">
                <WebsiteDueField
                  siteId={site.id}
                  variant="card"
                  authHeaders={authHeaders()}
                />
                <OwnerRoutingField siteId={site.id} authHeaders={authHeaders()} />
              </div>
              <p className="text-gray-500 text-xs mt-1 flex items-center gap-1">
                <Key size={12} /> <code className="bg-black/30 px-1 rounded">{site.site_key}</code>
                <button type="button" onClick={() => onCopyKey(site.site_key)} className="text-[#FF5B00] hover:underline ml-1">
                  {copyKey === site.site_key ? 'Copied!' : 'Copy'}
                </button>
              </p>
              <div className="mt-2 rounded-lg border border-white/10 bg-black/20 p-2 space-y-1.5">
                <p className="text-white text-xs">
                  CMS {running || 'unknown'}
                  {behind ? <span className="text-amber-300"> · Maker {fleet.makerVersion} available</span> : null}
                </p>
                <p className="text-gray-500 text-xs">
                  {site.cms?.lastSeenAt ? `Seen ${formatSeen(site.cms.lastSeenAt)}` : 'No heartbeat yet'}
                  {repo ? ` · ${repo}` : ' · no GitHub repo'}
                  {fleetItem?.status ? ` · ${cmsFleetStatusLabel(fleetItem.status)}` : ''}
                </p>
                {fleetItem?.error ? <p className="text-red-400 text-xs">{fleetItem.error}</p> : null}
                <SiteCredentialStatus site={site} info={credentials.byId.get(String(site.id))} busy={credentials.busy} onRevoke={(s) => void credentials.revoke(s)} onReset={(s) => void credentials.reset(s)} />
                {repo ? (
                  <label className="inline-flex items-center gap-2 text-gray-300 text-xs">
                    <input
                      type="checkbox"
                      checked={Boolean(fleet.selected[site.id])}
                      onChange={() => fleet.toggle(site.id)}
                    />
                    Select for CMS push
                  </label>
                ) : null}
              </div>
              {site.cms?.adminUrl && (
                <a href={site.cms.adminUrl} target="_blank" rel="noreferrer" className="text-xs text-[#FF5B00] hover:underline">
                  Open client admin
                </a>
              )}
              {(site.cms?.adminUrl || site.domain) && (
                <button type="button" onClick={() => void openCmsAsAsoldi(site)} className="ml-3 text-xs text-[#FF5B00] hover:underline">
                  Open CMS as Asoldi
                </button>
              )}
              {site.features?.blog && (
                <LocalBlogEnv
                  site={site}
                  issuedToken={issuedLocalBlog?.siteId === site.id ? issuedLocalBlog.token : ''}
                  onIssue={onIssueLocalBlogToken}
                />
              )}
            </div>
            <div className="flex items-center gap-2 text-xs flex-wrap justify-end max-w-[220px]">
              {(() => {
                const featureFlags = badgeFlagsForSite(site);
                return (
                  <>
                    {featureFlags?.users && <FeatureBadge label="Users" color="green" />}
                    {featureFlags?.analytics && <FeatureBadge label="Analytics" color="blue" />}
                    {featureFlags?.ecommerce && (
                      <FeatureBadge label={site.ecommerceCatalogType ? `Ecommerce · ${catalogLabel(site.ecommerceCatalogType)}` : 'Ecommerce'} color="purple" />
                    )}
                    {featureFlags?.blog && <FeatureBadge label="Blog" color="orange" />}
                    {featureFlags?.socialSync && <FeatureBadge label="Social" color="teal" />}
                    {featureFlags?.emailMarketing && <FeatureBadge label="Email" color="pink" />}
                    {featureFlags?.general && <FeatureBadge label="General" color="gray" />}
                  </>
                );
              })()}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!repo || fleet.pushing || !fleet.snapshot || fleet.snapshot.githubConfigured === false}
                onClick={() => fleet.pushSite(site)}
                className="px-3 py-1.5 rounded-lg bg-[#FF5B00] text-white text-xs font-medium hover:bg-[#e55200] disabled:opacity-50"
              >
                {pushingThis ? 'Pushing CMS…' : 'Push CMS'}
              </button>
              {onEditAdmin && (
                <button type="button" onClick={() => onEditAdmin(site)} title="Client admin user" className="p-2 rounded-lg text-gray-400 hover:bg-white/10 hover:text-white">
                  <UserRound size={18} />
                </button>
              )}
              <button type="button" onClick={() => onEdit(site)} className="p-2 rounded-lg text-gray-400 hover:bg-white/10 hover:text-white">
                <Edit2 size={18} />
              </button>
              <button type="button" onClick={() => onDelete(site.id)} className="p-2 rounded-lg text-red-400 hover:bg-red-900/20">
                <Trash2 size={18} />
              </button>
            </div>
          </div>
          );
        })}
      </div>

      {!loading && sites.length === 0 && (
        <p className="text-gray-400 text-center py-8">No sites yet. Add one to get a site key for client CMS.</p>
      )}
    </div>
  );
}

function LocalBlogEnv({
  site,
  issuedToken,
  onIssue,
}: {
  site: Site;
  issuedToken: string;
  onIssue?: (site: Site) => void;
}) {
  return (
    <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3 text-xs text-gray-300 space-y-2">
      <p className="text-white">Local service posts</p>
      <p>
        Token: {site.localBlog?.tokenSet ? 'issued' : 'not issued'}
        {site.localBlog?.issuedAt ? ` · ${new Date(site.localBlog.issuedAt).toLocaleString()}` : ''}
      </p>
      {onIssue && (
        <button
          type="button"
          onClick={() => onIssue(site)}
          className="px-2 py-1 rounded bg-white/10 text-white hover:bg-white/15"
        >
          {site.localBlog?.tokenSet ? 'Replace token' : 'Issue token'}
        </button>
      )}
      {issuedToken && (
        <p>
          Paste this once into Hostinger. It is not shown again.{' '}
          <code className="bg-black/40 px-1 rounded break-all">{issuedToken}</code>
        </p>
      )}
      <p>This screen cannot write the Hostinger env tab. Paste these on that site:</p>
      <ul className="list-disc pl-4 space-y-1">
        <li><code>DEEPSEEK_API_KEY</code></li>
        <li><code>DEEPSEEK_MODEL</code> optional, default <code>deepseek-chat</code></li>
        <li><code>LOCAL_BLOG_TOKEN</code> the token from this card</li>
        <li><code>LOCAL_BLOG_ENABLED=1</code> only while Blog is on</li>
      </ul>
      <p>hubUrl and siteKey stay in cms.config.json. A republish ships the writer. Posts are text only. Add a cover later in the client blog editor, from the media library.</p>
    </div>
  );
}

function FeatureBadge({ label, color }: { label: string; color: 'green' | 'blue' | 'purple' | 'orange' | 'teal' | 'pink' | 'gray' }) {
  const classes = {
    green: 'bg-green-900/50 text-green-300',
    blue: 'bg-blue-900/50 text-blue-300',
    purple: 'bg-purple-900/50 text-purple-300',
    orange: 'bg-orange-900/50 text-orange-300',
    teal: 'bg-teal-900/50 text-teal-300',
    pink: 'bg-pink-900/50 text-pink-300',
    gray: 'bg-gray-700/60 text-gray-200',
  };
  return <span className={`px-2 py-1 rounded ${classes[color]}`}>{label}</span>;
}
