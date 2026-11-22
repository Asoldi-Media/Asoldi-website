/**
 * Superadmin write routes under /api/admin/email/.
 * A missing or bad token stays 401. A bearer token that fails the admin check but is a valid
 * token of another staff role (probed with salesAuth against a stub that never writes the real
 * response) is 403. Without salesAuth the answer stays whatever adminAuth already decided.
 */

function muteResponse() {
  return {
    statusCode: 0,
    body: undefined,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.headersSent = true; return this; },
    send(payload) { this.body = payload; this.headersSent = true; return this; },
    set() { return this; },
    setHeader() { return this; },
    getHeader() { return undefined; },
    end(payload) { if (payload !== undefined) this.body = payload; this.headersSent = true; return this; },
    type() { return this; },
  };
}

function settle(pending, done) {
  if (pending && typeof pending.then === 'function') pending.then(done, done);
  else done();
}

export function emailStaffGuard({ adminAuth, salesAuth } = {}) {
  return function emailStaffGuardMiddleware(req, res, next) {
    if (typeof adminAuth !== 'function') {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }
    const stub = muteResponse();
    let allowed = false;
    const afterAdmin = () => {
      if (res.headersSent) return;
      if (allowed) {
        next();
        return;
      }
      const replay = () => {
        if (res.headersSent) return;
        const status = stub.statusCode || 401;
        const body = stub.body && typeof stub.body === 'object' ? stub.body : { message: 'Unauthorized' };
        res.status(status).json(body);
      };
      if ((stub.statusCode || 401) !== 401 || typeof salesAuth !== 'function') {
        replay();
        return;
      }
      const salesStub = muteResponse();
      let salesOk = false;
      try {
        settle(salesAuth(req, salesStub, () => { salesOk = true; }), () => {
          if (res.headersSent) return;
          if (salesOk) res.status(403).json({ message: 'Forbidden' });
          else replay();
        });
      } catch {
        replay();
      }
    };
    try {
      settle(adminAuth(req, stub, () => { allowed = true; }), afterAdmin);
    } catch {
      if (!res.headersSent) res.status(401).json({ message: 'Unauthorized' });
    }
  };
}
