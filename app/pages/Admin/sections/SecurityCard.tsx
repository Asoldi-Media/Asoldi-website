import React, { useCallback, useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { authHeaders } from '../shared';
import { SiteCredentialsPanel } from './SiteCredentials';

type Counter = { total: number; lastHour: number; lastDay: number; lastAt: string | null };
type FirefliesStatus = {
  webhookUrl: string;
  trustedSource: 'data' | 'none';
  stored: boolean;
  damaged?: boolean;
  rotatedAt: string | null;
  acceptQueryToken: boolean;
  lastVerified: { via: string; at: string } | null;
  envRetired: boolean;
  retiredEnvPresent: { secret: boolean; token: boolean };
  apiKeyConfigured: boolean;
  apiKeySource: string | null;
  pullIngest: boolean;
  counters: Record<string, Counter>;
};
type Rotation = { at: string; by: string | null };
type RotationName = 'admin-secret' | 'maker-callback-token';
type SecurityStatus = {
  adminSecretSource: string;
  adminSecretEnvRejected: string | null;
  secretsMemoryOnly?: RotationName[];
  makerCallbackTokenSource: string;
  secretRotations?: Partial<Record<RotationName, Rotation>>;
  secretRotationHistory?: Array<Rotation & { name: RotationName }>;
  rotateConfirmWord?: string;
  tokens: {
    maxTokenAgeDays: number;
    maxTokenAgeSource: 'env' | 'data' | 'default';
    revokedBefore: Record<'all' | 'admin' | 'staff' | 'client', string | null>;
    revokedSubjects: number;
  };
  firefliesWebhook: FirefliesStatus;
  counters: Record<string, Counter>;
  loginAddressMode?: string;
  loginAddresses?: LoginAddresses;
};
type LoginAddresses = {
  mode: string;
  modesLastHour: Record<string, number>;
  attemptsLastHour: number;
  distinctLastHour: number;
  hopFromRight: number | null;
  peer: string | null;
  trustedHops: number | null;
  processId?: number;
  processStartedAt?: string;
};
type Reveal = { webhookUrl: string; secret: string; tokenUrl: string | null; rotatedAt: string };
type RotateKind = 'signing-secret' | 'maker-callback-token';
type MakerTokenReveal = { token: string; envKeys: string[]; rotatedAt: string | null };

const ROTATE_TEXT: Record<RotateKind, { title: string; button: string; effect: string; done: string }> = {
  'signing-secret': {
    title: 'Token signing secret',
    button: 'Make a new signing secret',
    effect: 'Every admin, staff and client portal login is signed out at once (you get a new login here). Google sign-ins that are half-way also have to start again.',
    done: 'New signing secret made. Everyone else has to sign in again.',
  },
  'maker-callback-token': {
    title: 'Maker callback token',
    button: 'Make a new Maker token',
    effect: 'Maker status callbacks and preview pushes with the old token get 401 at once, also for runs that were started before. Paste the new token into the Maker .env right away.',
    done: 'New Maker token made. It is shown below.',
  },
};

const input = 'px-3 py-2 rounded-lg bg-[#1a1a1a] border border-white/20 text-white text-sm';
const button = 'px-3 py-1.5 rounded-lg text-sm disabled:opacity-50';

function Dot({ ok }: { ok: boolean }) {
  return <span className={`inline-block w-2 h-2 rounded-full mr-2 ${ok ? 'bg-green-400' : 'bg-amber-400'}`} />;
}

function when(value: string | null | undefined) {
  if (!value) return 'never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('nb-NO');
}

/**
 * One line on where the login limits took client addresses from in the last hour (never an
 * address). The figures and the limits are kept per hub process: the one that answered this page.
 */
function loginAddressLine(login: LoginAddresses) {
  const scope = `in this hub process${login.processId ? ` (pid ${login.processId}, started ${when(login.processStartedAt)})` : ''}`;
  if (!login.attemptsLastHour) return `Sign-in addresses ${scope}: no sign-in attempts in the last hour.`;
  const sources: Record<string, string> = {
    forwarded: `X-Forwarded-For entry ${login.hopFromRight ?? 1} from the right`,
    'forwarded-internal': 'an internal proxy address (every client behind it shares one count)',
    socket: 'the connecting address (no X-Forwarded-For)',
  };
  const source = sources[login.mode] || login.mode;
  const hops = login.trustedHops ? ` Trusted proxy hops (sign-ins and the public form, analytics, heartbeat and enrollment limits): ${login.trustedHops}.` : '';
  const shared = login.attemptsLastHour >= 10 && login.distinctLastHour === 1
    ? ' Every attempt counted as one address: check the proxy in front of the hub.'
    : '';
  const publicPeer = login.mode === 'forwarded' && login.peer === 'public'
    ? ' The connection comes from a public address, so X-Forwarded-For may be written by the client: check the proxy in front of the hub.'
    : '';
  return `Sign-in addresses ${scope}, last hour: ${login.distinctLastHour} different over ${login.attemptsLastHour} attempts, counted by ${source}.${hops}${shared}${publicPeer}`;
}

function storeAdminToken(token: string) {
  // Keep the admin signed in after "log out all admins": replace whichever key holds the session.
  if (localStorage.getItem('superAdminToken') && !localStorage.getItem('adminToken')) {
    localStorage.setItem('superAdminToken', token);
  } else {
    localStorage.setItem('adminToken', token);
  }
}

/** Superadmin: signing secret source, token policy, Fireflies webhook secret, security counters. */
export function SecurityCard() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<SecurityStatus | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [rotating, setRotating] = useState<RotateKind | null>(null);
  const [rotatePassword, setRotatePassword] = useState('');
  const [rotateConfirm, setRotateConfirm] = useState('');
  const [makerToken, setMakerToken] = useState<MakerTokenReveal | null>(null);
  const [days, setDays] = useState('');
  const [editingHops, setEditingHops] = useState(false);
  const [hops, setHops] = useState('');
  const [hopsPassword, setHopsPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/admin/system/security', { headers: authHeaders() });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(body.message || 'Could not load security status');
      return;
    }
    setData(body);
    setDays(body.tokens?.maxTokenAgeSource === 'data' ? String(body.tokens.maxTokenAgeDays) : '');
    setHops(body.loginAddresses?.trustedHops ? String(body.loginAddresses.trustedHops) : '');
  }, []);

  useEffect(() => {
    if (open && !data) void load();
  }, [open, data, load]);

  async function send(method: string, path: string, body?: unknown, done = 'Saved.') {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const res = await fetch(path, {
        method,
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.message || 'Request failed');
        return null;
      }
      if (json.token) storeAdminToken(json.token);
      setMessage(done);
      await load();
      return json;
    } finally {
      setBusy(false);
    }
  }

  async function revoke(scope: 'client' | 'staff' | 'admin' | 'all') {
    const label = { client: 'every client portal login', staff: 'every staff login', admin: 'every other admin session', all: 'everyone (you stay signed in)' }[scope];
    if (!window.confirm(`Log out ${label}?`)) return;
    await send('POST', '/api/admin/security/revoke-tokens', { scope }, `Logged out: ${label}.`);
  }

  async function showFirefliesSecret(rotate: boolean) {
    if (rotate && !window.confirm('Make a new Fireflies webhook secret? The current one stops working at once. Transcripts keep arriving through the pull ingest.')) return;
    const json = await send('POST', `/api/admin/security/fireflies-webhook/${rotate ? 'rotate' : 'reveal'}`, {}, rotate ? 'New secret made.' : 'Secret shown below.');
    if (json) setReveal(json as Reveal);
  }

  function startRotate(kind: RotateKind) {
    setRotating(kind);
    setRotatePassword('');
    setRotateConfirm('');
    setMakerToken(null);
    setError('');
    setMessage('');
  }

  async function rotate(kind: RotateKind) {
    const json = await send(
      'POST',
      `/api/admin/security/${kind}/rotate`,
      { currentPassword: rotatePassword, confirm: rotateConfirm },
      ROTATE_TEXT[kind].done,
    );
    setRotatePassword('');
    if (!json) return;
    setRotating(null);
    setRotateConfirm('');
    if (json.auditSaved === false) {
      setError('The secret was rotated, but the rotation record could not be saved on the hub disk (see the server log).');
    }
    if (kind === 'maker-callback-token' && typeof json.callbackToken === 'string') {
      setMakerToken({ token: json.callbackToken, envKeys: Array.isArray(json.envKeys) ? json.envKeys : [], rotatedAt: json.rotatedAt || null });
    }
  }

  function startHops() {
    setEditingHops(true);
    setHops(data?.loginAddresses?.trustedHops ? String(data.loginAddresses.trustedHops) : '');
    setHopsPassword('');
    setError('');
    setMessage('');
  }

  // Only the hub admin, with the current password (wrong ones count toward the login limits).
  async function saveHops() {
    const json = await send(
      'PUT',
      '/api/admin/security/login-address',
      { trustedHops: hops ? Number(hops) : null, currentPassword: hopsPassword },
      'Trusted proxy hops saved.',
    );
    setHopsPassword('');
    if (json) setEditingHops(false);
  }

  const ff = data?.firefliesWebhook;
  const counters = data ? (Object.entries(data.counters) as Array<[string, Counter]>) : [];
  const confirmWord = data?.rotateConfirmWord || 'ROTER';
  const rotations = data?.secretRotations || {};
  const fromEnv: Record<RotateKind, boolean> = {
    'signing-secret': data?.adminSecretSource === 'env',
    'maker-callback-token': data?.makerCallbackTokenSource === 'env',
  };
  const history = data?.secretRotationHistory || [];
  const rotationTitle: Record<RotationName, string> = {
    'admin-secret': ROTATE_TEXT['signing-secret'].title,
    'maker-callback-token': ROTATE_TEXT['maker-callback-token'].title,
  };
  const rotationKey: Record<RotateKind, RotationName> = {
    'signing-secret': 'admin-secret',
    'maker-callback-token': 'maker-callback-token',
  };

  return (
    <div className="mb-6 rounded-xl bg-[#2a2a2a] border border-white/10">
      <button type="button" onClick={() => setOpen((v) => !v)} className="w-full flex items-center justify-between p-4 text-left">
        <span className="flex items-center gap-2 text-white font-semibold">
          <ShieldCheck size={18} /> Security (logins, tokens, site credentials, Fireflies webhook)
        </span>
        <span className="text-gray-400 text-sm">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-5">
          {!data && !error && <p className="text-gray-400 text-sm">Loading…</p>}
          {data && (
            <>
              <section className="space-y-1">
                <h3 className="text-white font-medium">Signing secrets</h3>
                <p className="text-sm text-gray-300">
                  <Dot ok={!data.adminSecretEnvRejected} />
                  Login tokens are signed with the {data.adminSecretSource === 'env' ? 'ADMIN_SECRET env value' : 'secret generated on the hub disk'}.
                  {data.adminSecretEnvRejected ? ` The ADMIN_SECRET env value is ignored (${data.adminSecretEnvRejected}).` : ''}
                </p>
                <p className="text-sm text-gray-300">
                  <Dot ok />
                  Maker callback token: {data.makerCallbackTokenSource === 'env' ? 'env value' : 'generated on the hub disk'}.
                </p>
                {data.secretsMemoryOnly && data.secretsMemoryOnly.length > 0 && (
                  <p className="text-sm text-amber-300">
                    <Dot ok={false} />
                    Damaged on the hub disk, so this hub process signs with a value kept in memory only: {data.secretsMemoryOnly.join(', ')}. Other hub processes cannot check what it signs. Rotate it below to repair.
                  </p>
                )}
              </section>

              <section className="space-y-2">
                <h3 className="text-white font-medium">Rotate secrets</h3>
                <p className="text-xs text-gray-500">
                  Makes a new value on the hub disk at once, without FTP or a deploy. Needs your password and the word {confirmWord}.
                </p>
                {(['signing-secret', 'maker-callback-token'] as const).map((kind) => {
                  const last = rotations[rotationKey[kind]];
                  return (
                    <div key={kind} className="rounded-lg border border-white/10 p-3 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm text-gray-200">
                          {ROTATE_TEXT[kind].title}
                          <span className="text-xs text-gray-500"> · last rotated {last ? `${when(last.at)}${last.by ? ` by ${last.by}` : ''}` : 'never'}</span>
                        </span>
                        {rotating !== kind && (
                          <button
                            type="button"
                            disabled={busy || fromEnv[kind]}
                            onClick={() => startRotate(kind)}
                            className={`${button} border border-white/20 text-gray-200 hover:bg-white/10`}
                          >
                            {ROTATE_TEXT[kind].button}
                          </button>
                        )}
                      </div>
                      {fromEnv[kind] && (
                        <p className="text-xs text-amber-300">
                          {kind === 'signing-secret'
                            ? 'Kommer fra ADMIN_SECRET i miljøvariablene, og den vinner over nøkkelen på disken. Bytt den der i stedet.'
                            : 'Kommer fra WEBSITE_MAKER_STATUS_CALLBACK_TOKEN / SALES_MAKER_STATUS_CALLBACK_TOKEN i miljøvariablene. Bytt den der i stedet.'}
                        </p>
                      )}
                      {rotating === kind && (
                        <form
                          className="space-y-2"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void rotate(kind);
                          }}
                        >
                          <p className="text-xs text-amber-300">{ROTATE_TEXT[kind].effect}</p>
                          <div className="flex flex-wrap gap-2">
                            <input
                              className={`${input} w-56`}
                              type="password"
                              autoComplete="current-password"
                              placeholder="Your password"
                              value={rotatePassword}
                              onChange={(e) => setRotatePassword(e.target.value)}
                              required
                            />
                            <input
                              className={`${input} w-40`}
                              type="text"
                              autoComplete="off"
                              placeholder={`Type ${confirmWord}`}
                              aria-label={`Type ${confirmWord} to confirm`}
                              value={rotateConfirm}
                              onChange={(e) => setRotateConfirm(e.target.value)}
                              required
                            />
                          </div>
                          <div className="flex gap-2">
                            <button
                              type="submit"
                              disabled={busy || !rotatePassword || rotateConfirm.trim().toUpperCase() !== confirmWord}
                              className={`${button} bg-red-600 text-white`}
                            >
                              {ROTATE_TEXT[kind].button}
                            </button>
                            <button type="button" disabled={busy} onClick={() => setRotating(null)} className={`${button} text-gray-400 hover:text-white`}>
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}
                      {kind === 'maker-callback-token' && makerToken && (
                        <div className="rounded-lg border border-white/10 bg-[#1a1a1a] p-3 space-y-2 text-sm">
                          <p className="text-gray-300">
                            Put it in the Maker <code>.env</code> as {makerToken.envKeys.join(' and ')}, then restart the Maker. This box shows it
                            until you hide it; an admin can read the current token again with <code>GET /api/admin/system/maker-callback-token</code>.
                          </p>
                          <input className={`${input} w-full font-mono`} readOnly value={makerToken.token} onFocus={(e) => e.currentTarget.select()} />
                          <button type="button" onClick={() => setMakerToken(null)} className="text-xs text-gray-400 hover:text-white">Hide</button>
                        </div>
                      )}
                    </div>
                  );
                })}
                {history.length > 0 && (
                  <details className="text-xs text-gray-400">
                    <summary className="cursor-pointer">Rotation history ({history.length})</summary>
                    <ul className="mt-1 space-y-0.5">
                      {history.slice(0, 20).map((row) => (
                        <li key={`${row.name}-${row.at}`}>
                          {when(row.at)} · {rotationTitle[row.name] || row.name}{row.by ? ` · ${row.by}` : ''}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>

              <section className="space-y-2">
                <h3 className="text-white font-medium">Login tokens</h3>
                <p className="text-sm text-gray-300">
                  Tokens expire after {data.tokens.maxTokenAgeDays} days ({data.tokens.maxTokenAgeSource === 'env' ? 'AUTH_TOKEN_MAX_AGE_DAYS env' : data.tokens.maxTokenAgeSource === 'data' ? 'set here' : 'default'}).
                  {data.tokens.revokedSubjects ? ` ${data.tokens.revokedSubjects} users have used "log out everywhere" or changed password.` : ''}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <input className={`${input} w-28`} type="number" min={1} max={365} placeholder="30" value={days} onChange={(e) => setDays(e.target.value)} />
                  <span className="text-sm text-gray-400">days</span>
                  <button
                    type="button"
                    disabled={busy || data.tokens.maxTokenAgeSource === 'env'}
                    onClick={() => void send('PUT', '/api/admin/security/token-settings', { maxTokenAgeDays: days ? Number(days) : null }, 'Token age saved.')}
                    className={`${button} bg-[#FF5B00] text-white`}
                  >
                    Save
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {(['client', 'staff', 'admin', 'all'] as const).map((scope) => (
                    <button key={scope} type="button" disabled={busy} onClick={() => void revoke(scope)} className={`${button} border border-white/20 text-gray-200 hover:bg-white/10`}>
                      {{ client: 'Log out all clients', staff: 'Log out all staff', admin: 'Log out other admins', all: 'Log out everyone' }[scope]}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-gray-500">
                  Last forced logout: clients {when(data.tokens.revokedBefore.client)} · staff {when(data.tokens.revokedBefore.staff)} · admins {when(data.tokens.revokedBefore.admin)} · everyone {when(data.tokens.revokedBefore.all)}
                </p>
                {data.loginAddresses && <p className="text-xs text-gray-500">{loginAddressLine(data.loginAddresses)}</p>}
                {!editingHops && (
                  <button type="button" disabled={busy} onClick={startHops} className={`${button} border border-white/20 text-gray-200 hover:bg-white/10`}>
                    Set trusted proxy hops
                  </button>
                )}
                {editingHops && (
                  <form
                    className="rounded-lg border border-white/10 p-3 space-y-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveHops();
                    }}
                  >
                    <p className="text-xs text-amber-300">
                      How many public proxies (a CDN in front of the hosting proxy, for example) every request passes. Raise it only when
                      every request passes that many: the sign-in limits and the public form, analytics, heartbeat, enrollment and CMS
                      sign-in redeem limits then count the client by that X-Forwarded-For entry from the right.
                      Needs your password.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <select className={`${input} w-40`} aria-label="Trusted proxy hops" value={hops} onChange={(e) => setHops(e.target.value)}>
                        <option value="">Default (1)</option>
                        {[1, 2, 3, 4, 5].map((n) => (
                          <option key={n} value={String(n)}>{n}</option>
                        ))}
                      </select>
                      <input
                        className={`${input} w-56`}
                        type="password"
                        autoComplete="current-password"
                        placeholder="Your password"
                        value={hopsPassword}
                        onChange={(e) => setHopsPassword(e.target.value)}
                        required
                      />
                    </div>
                    <div className="flex gap-2">
                      <button type="submit" disabled={busy || !hopsPassword} className={`${button} bg-[#FF5B00] text-white`}>
                        Save
                      </button>
                      <button type="button" disabled={busy} onClick={() => setEditingHops(false)} className={`${button} text-gray-400 hover:text-white`}>
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </section>

              {ff && (
                <section className="space-y-2">
                  <h3 className="text-white font-medium">Fireflies webhook</h3>
                  <p className="text-sm text-gray-300">
                    <Dot ok={ff.stored} />
                    Trusted secret: {ff.stored ? `on the hub disk (made ${when(ff.rotatedAt)})` : ff.damaged ? 'the file on the hub disk is damaged: rotate the webhook secret to replace it' : 'missing: the data folder is not writable'}.
                    {' '}Last accepted webhook: {ff.lastVerified ? `${ff.lastVerified.via}, ${when(ff.lastVerified.at)}` : 'none yet'}.
                  </p>
                  <p className="text-sm text-gray-300">
                    <Dot ok={ff.pullIngest} />
                    Pull ingest (every 60 s): {ff.pullIngest ? `on, API key from ${ff.apiKeySource}` : 'off: set FIREFLIES_API_KEY or FIREFLIES_API'}. Transcripts, the recording e-mail and the media copy all work this way, also before the new secret is pasted into Fireflies.
                  </p>
                  {(ff.retiredEnvPresent.secret || ff.retiredEnvPresent.token) && (
                    <p className="text-xs text-gray-500">
                      FIREFLIES_WEBHOOK_SECRET / FIREFLIES_WEBHOOK_TOKEN in the env are retired: requests using them get 401
                      {ff.counters['fireflies-webhook-retired-credential'] ? ` (${ff.counters['fireflies-webhook-retired-credential'].total} since restart)` : ''}.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={busy} onClick={() => void showFirefliesSecret(false)} className={`${button} bg-[#FF5B00] text-white`}>
                      Show secret for Fireflies
                    </button>
                    <button type="button" disabled={busy} onClick={() => void showFirefliesSecret(true)} className={`${button} border border-white/20 text-gray-200 hover:bg-white/10`}>
                      Make a new secret
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void send('POST', '/api/admin/security/fireflies-webhook/query-token', { enabled: !ff.acceptQueryToken }, 'Saved.')}
                      className={`${button} border border-white/20 text-gray-200 hover:bg-white/10`}
                    >
                      {ff.acceptQueryToken ? 'Turn off ?token= URLs' : 'Allow ?token= URLs'}
                    </button>
                  </div>
                  {reveal && (
                    <div className="rounded-lg border border-white/10 bg-[#1a1a1a] p-3 space-y-2 text-sm">
                      <p className="text-gray-300">
                        In Fireflies: Settings → Developer settings → Webhooks. Webhook URL and secret:
                      </p>
                      <input className={`${input} w-full font-mono`} readOnly value={reveal.webhookUrl} onFocus={(e) => e.currentTarget.select()} />
                      <input className={`${input} w-full font-mono`} readOnly value={reveal.secret} onFocus={(e) => e.currentTarget.select()} />
                      {reveal.tokenUrl && (
                        <>
                          <p className="text-xs text-gray-500">Only if Fireflies cannot sign: this URL carries a token instead.</p>
                          <input className={`${input} w-full font-mono`} readOnly value={reveal.tokenUrl} onFocus={(e) => e.currentTarget.select()} />
                        </>
                      )}
                      <button type="button" onClick={() => setReveal(null)} className="text-xs text-gray-400 hover:text-white">Hide</button>
                    </div>
                  )}
                </section>
              )}

              <SiteCredentialsPanel />

              {counters.length > 0 && (
                <section className="space-y-1">
                  <h3 className="text-white font-medium">Since the last restart</h3>
                  <ul className="text-xs text-gray-400 space-y-0.5">
                    {counters.map(([kind, row]) => (
                      <li key={kind}>
                        {kind}: {row.total} (last hour {row.lastHour}, last {when(row.lastAt)})
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
          {message && <p className="text-sm text-green-400">{message}</p>}
          {error && <p className="text-sm text-red-400">{error}</p>}
        </div>
      )}
    </div>
  );
}
