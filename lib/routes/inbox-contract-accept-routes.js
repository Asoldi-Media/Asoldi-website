// The inbox-contract accept route, registered through lib/routes/optional-routes.js.
//   POST /api/admin/inbox/contracts/:itemId/accept   { alternativeIndex? }   (staff: sales or admin)
// Sets a stored signed_contract inbox item to 'accepted' and calls the signer (source inbox-contract).
// A dual offer needs the chosen alternative: without an index the signer answers needsChoice, the item
// stays as it was and nothing is signed. A second accept of an accepted item signs nothing again.
// While inbox.contractAccept is off the route answers 404 { ok:false, code:'disabled' } before it
// reads an inbox item, and writes nothing. The sign actor is the signed-in staff user's id or username.
import express from 'express';
import { getAutomationSettings } from '../../data/automation-settings.js';
import * as defaultSales from '../../data/sales.js';
import { listInboxItems, updateInboxItem } from '../inbox-bot/store.js';
import { contractSigningSettled, resolveSigningPlan } from '../contract-signing.js';
import { markClientSoldFromSignedContract } from '../sales-signed-contract.js';

const ITEM_RE = /^[A-Za-z0-9_.-]{1,120}$/;

function fail(res, status, code, extra = {}) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ ok: false, code, ...extra });
}

function indexOf(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 9 ? n : NaN;
}

function contractAcceptOn(deps) {
  try {
    const dataDir = typeof deps.getDataDir === 'function' ? deps.getDataDir() : undefined;
    return getAutomationSettings({ dataDir }).inbox?.contractAccept === true;
  } catch {
    return false;
  }
}

function staffActor(user) {
  const id = String(user?.userId || user?.id || '').trim();
  if (id) return id;
  return String(user?.username || '').trim();
}

export function register(app, deps = {}) {
  const { salesAuth } = deps;
  if (typeof salesAuth !== 'function') throw new Error('inbox-contract-accept-routes: salesAuth is required');
  const sales = deps.sales || defaultSales;
  const needsChoice = deps.needsChoice || ((client, alternativeIndex) => resolveSigningPlan(client, { alternativeIndex }).needsChoice === true);
  const sign = deps.sign || (async (clientId, signing) => {
    markClientSoldFromSignedContract(clientId, { fastTrack: false }, signing);
    await contractSigningSettled(clientId);
    return sales.getSalesClientById(clientId);
  });
  const items = deps.listInboxItems || listInboxItems;
  const update = deps.updateInboxItem || updateInboxItem;

  function mayAccess(req, client) {
    const user = req.salesUser || {};
    if (user.isAdmin || user.role === 'admin') return true;
    const owner = String(client?.ownerId || '').trim();
    if (!owner) return false;
    return [user.userId, user.id, user.accountKey, user.username].map((v) => String(v || '').trim()).includes(owner);
  }

  app.post('/api/admin/inbox/contracts/:itemId/accept', salesAuth, express.json({ limit: '4kb' }), async (req, res) => {
    try {
      if (!contractAcceptOn(deps)) return fail(res, 404, 'disabled');
      const itemId = String(req.params.itemId || '');
      if (!ITEM_RE.test(itemId)) return fail(res, 404, 'unknown-item');
      const item = items({ kind: 'signed_contract' }).find((row) => row.id === itemId);
      if (!item || !item.salesClientId) return fail(res, 404, 'unknown-item');
      const client = sales.getSalesClientById(item.salesClientId);
      if (!client) return fail(res, 404, 'unknown-client');
      if (!mayAccess(req, client)) return fail(res, 403, 'forbidden');
      const alternativeIndex = indexOf(req.body?.alternativeIndex);
      if (Number.isNaN(alternativeIndex)) return fail(res, 400, 'bad-alternative');
      if (item.status === 'accepted') return res.json({ ok: true, alreadyAccepted: true, itemId, salesClientId: client.id });
      if (item.status !== 'pending') return fail(res, 409, 'not-pending', { status: item.status });
      // A dual offer needs the chosen alternative: nothing is signed and the item stays pending until it is given.
      if (needsChoice(client, alternativeIndex)) return fail(res, 409, 'needs-choice');
      const after = await sign(client.id, { source: 'inbox-contract', actor: staffActor(req.salesUser), ...(alternativeIndex === null ? {} : { alternativeIndex }) });
      const signedNow = Boolean(after?.progression?.contractSigned);
      if (!signedNow) return fail(res, 409, 'not-signed');
      update(itemId, { status: 'accepted', ...(alternativeIndex === null ? {} : { acceptedAlternative: alternativeIndex }) });
      return res.json({ ok: true, alreadyAccepted: false, itemId, salesClientId: client.id, signed: true });
    } catch {
      return fail(res, 500, 'error');
    }
  });
}
