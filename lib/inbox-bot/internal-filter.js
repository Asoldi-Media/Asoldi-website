// The internal filter: the owner's own mail and automated mail never reach the matcher or a model.
// Pure; it takes the headers of one message and the settings lists and returns a reason or ''.
function addressOf(value = '') {
  const raw = String(value || '').trim().toLowerCase();
  const angled = raw.match(/<([^>]+)>/);
  const email = (angled ? angled[1] : raw).replace(/^mailto:/, '').trim();
  return /^[^@\s]+@[^@\s]+$/.test(email) ? email : '';
}

function header(headers = {}, name) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return String(Array.isArray(v) ? v[0] : v ?? '').trim();
  }
  return '';
}

const AUTOMATED_LOCALS = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|postmaster|bounce[s]?|notifications?|newsletter|alerts?)([-_.+].*)?$/;

/**
 * @returns {string} '' when the mail may continue, else one of: unparseable, internal-sender,
 * internal-domain, automated-sender, auto-submitted, bulk, list.
 */
export function internalFilterReason({ from = '', headers = {}, internalDomains = [], internalSenders = [] } = {}) {
  const email = addressOf(from);
  if (!email) return 'unparseable';
  const [local, domain] = email.split('@');
  const senders = new Set((internalSenders || []).map((entry) => addressOf(entry)).filter(Boolean));
  if (senders.has(email)) return 'internal-sender';
  const domains = (internalDomains || []).map((entry) => String(entry || '').trim().toLowerCase()).filter(Boolean);
  if (domains.some((entry) => domain === entry || domain.endsWith(`.${entry}`))) return 'internal-domain';
  if (AUTOMATED_LOCALS.test(local)) return 'automated-sender';
  const auto = header(headers, 'Auto-Submitted').toLowerCase();
  if (auto && auto !== 'no') return 'auto-submitted';
  if (header(headers, 'X-Auto-Response-Suppress')) return 'auto-submitted';
  if (/^(bulk|list|junk)$/.test(header(headers, 'Precedence').toLowerCase())) return 'bulk';
  if (header(headers, 'List-Id') || header(headers, 'List-Unsubscribe')) return 'list';
  return '';
}
