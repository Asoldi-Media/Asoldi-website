// Strict matching for the damian@ mailbox. A mail is filed to a client only on an exact sender,
// contact, alias or booking reference match. Names are never compared, so a lookalike name or
// domain files nothing. More than one client for the same key goes to needs-review; nothing is guessed.
function addressOf(value = '') {
  const raw = String(value || '').trim().toLowerCase();
  const angled = raw.match(/<([^>]+)>/);
  const email = (angled ? angled[1] : raw).replace(/^mailto:/, '').trim();
  return /^[^@\s]+@[^@\s]+$/.test(email) ? email : '';
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function exactAddresses(client = {}) {
  const contacts = listOf(client.contacts).map((entry) => (typeof entry === 'string' ? entry : entry?.email));
  return {
    sender: [client.clientEmail, client.contactEmail, client.websiteEmail].map(addressOf).filter(Boolean),
    contact: contacts.map(addressOf).filter(Boolean),
    alias: [...listOf(client.emailAliases), ...listOf(client.aliases)].map((entry) => addressOf(typeof entry === 'string' ? entry : entry?.email)).filter(Boolean),
  };
}

const REF_RE = /\b[A-Z]{2,5}-\d{4,8}\b/g;

function refsIn(text = '') {
  return [...new Set(String(text || '').match(REF_RE) || [])];
}

function refsOf(client = {}) {
  return listOf(client.bookingRefs).map((entry) => String(entry || '').trim()).filter(Boolean);
}

/**
 * @returns {{status:'matched'|'needs-review'|'none', client:object|null, via:string, candidates:string[]}}
 */
export function strictMatchClient(clients = [], { from = '', subject = '' } = {}) {
  const list = listOf(clients).filter((client) => client?.id);
  const email = addressOf(from);
  const tiers = ['sender', 'contact', 'alias'];
  if (email) {
    for (const via of tiers) {
      const hits = list.filter((client) => exactAddresses(client)[via].includes(email));
      const ids = [...new Set(hits.map((client) => client.id))];
      if (ids.length > 1) return { status: 'needs-review', client: null, via, candidates: ids };
      if (ids.length === 1) return { status: 'matched', client: hits[0], via, candidates: ids };
    }
  }
  const found = refsIn(subject);
  if (found.length) {
    const hits = list.filter((client) => refsOf(client).some((ref) => found.includes(ref)));
    const ids = [...new Set(hits.map((client) => client.id))];
    if (ids.length > 1) return { status: 'needs-review', client: null, via: 'reference', candidates: ids };
    if (ids.length === 1) return { status: 'matched', client: hits[0], via: 'reference', candidates: ids };
  }
  return { status: 'none', client: null, via: '', candidates: [] };
}
