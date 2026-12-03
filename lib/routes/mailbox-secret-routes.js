// The write-only mailbox secret route, registered through lib/routes/optional-routes.js.
//   PUT    /api/admin/inbox/mailboxes/:mailbox/secret   { password }  store the IMAP password (admin only)
//   GET    /api/admin/inbox/mailboxes/:mailbox/secret                 { configured, setAt } and never the password
//   DELETE /api/admin/inbox/mailboxes/:mailbox/secret                 remove it (the rollback step)
// 401 without staff credentials, 403 for a staff role that is not admin. Nothing here logs a password.
import express from 'express';
import { getPersistentDataDir } from '../../data/storage-path.js';
import {
  deleteMailboxPassword,
  mailboxPasswordStatus,
  setMailboxPassword,
  usesSecretStore,
} from '../inbox-bot/mailbox-secret.js';

function noStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

function fail(res, status, code) {
  noStore(res);
  return res.status(status).json({ ok: false, code });
}

export function register(app, deps = {}) {
  const { salesAuth } = deps;
  if (typeof salesAuth !== 'function') throw new Error('mailbox-secret-routes: salesAuth is required');
  const dataDir = () => (typeof deps.getDataDir === 'function' ? deps.getDataDir() : getPersistentDataDir());
  const route = '/api/admin/inbox/mailboxes/:mailbox/secret';

  function adminOnly(req, res, next) {
    const user = req.salesUser || req.admin || null;
    if (!user) return fail(res, 401, 'unauthorized');
    if (user.role !== 'admin' && user.isAdmin !== true) return fail(res, 403, 'forbidden');
    return next();
  }

  function mailboxOf(req, res, next) {
    const mailbox = String(req.params.mailbox || '').trim().toLowerCase();
    if (!usesSecretStore(mailbox)) return fail(res, 404, 'unknown-mailbox');
    req.secretMailbox = mailbox;
    return next();
  }

  const wrap = (handler) => (req, res) => {
    try {
      return handler(req, res);
    } catch {
      return fail(res, 500, 'error');
    }
  };

  app.put(route, salesAuth, adminOnly, mailboxOf, express.json({ limit: '4kb' }), wrap((req, res) => {
    const result = setMailboxPassword(req.secretMailbox, req.body?.password, { dataDir: dataDir() });
    if (!result.ok) return fail(res, 400, result.code);
    noStore(res);
    return res.json({ ok: true, mailbox: req.secretMailbox, configured: true, setAt: result.setAt });
  }));

  app.get(route, salesAuth, adminOnly, mailboxOf, wrap((req, res) => {
    noStore(res);
    return res.json({ ok: true, ...mailboxPasswordStatus(req.secretMailbox, { dataDir: dataDir() }) });
  }));

  app.delete(route, salesAuth, adminOnly, mailboxOf, wrap((req, res) => {
    const result = deleteMailboxPassword(req.secretMailbox, { dataDir: dataDir() });
    noStore(res);
    return res.json({ ok: true, mailbox: req.secretMailbox, configured: false, removed: result.removed });
  }));
}
