/** The internal profile module is added on another branch. Absent means staff lines stay open. */
import { pathToFileURL } from 'node:url';

const MODULE_URL = new URL('../internal-profile/index.js', import.meta.url).href;
let internalFailureLogged = false;

async function importInternalProfile() {
  return import('../internal-profile/index.js');
}

export function resetInternalFailureLog() {
  internalFailureLogged = false;
}

function missingUrl(error) {
  const url = String(error?.url || '');
  if (url) return url;
  // Older Node: the missing path only appears in the message, "Cannot find module '<path>' imported from ...".
  const match = /Cannot find module '([^']+)'/.exec(String(error?.message || ''));
  if (!match) return '';
  try {
    return match[1].startsWith('file:') ? match[1] : pathToFileURL(match[1]).href;
  } catch {
    return '';
  }
}

/** True only when the internal profile module itself is absent, not a missing import inside it. */
export function isInternalModuleAbsent(error, moduleUrl = MODULE_URL) {
  return error?.code === 'ERR_MODULE_NOT_FOUND' && missingUrl(error) === moduleUrl;
}

export async function loadInternalProfile(client, importModule = importInternalProfile, moduleUrl = MODULE_URL) {
  try {
    const mod = await importModule();
    if (typeof mod.loadInternalProfile !== 'function') return null;
    return await mod.loadInternalProfile(client);
  } catch (error) {
    if (isInternalModuleAbsent(error, moduleUrl)) return null;
    if (!internalFailureLogged) {
      internalFailureLogged = true;
      console.error(`[workshop-guide] internal profile load failed: ${String(error?.code || 'error')}`);
    }
    return null;
  }
}

let storeFailureLogged = false;

export function resetStoreFailureLog() {
  storeFailureLogged = false;
}

async function readStrictFromStore(clientId) {
  const mod = await import('../internal-profile/store.js');
  return mod.readInternalProfileStoreStrict(clientId);
}

/**
 * The internal profile plus whether its stored file could be read. The lenient loader turns an
 * unreadable file into card-only values, so the strict reader is asked too. A failure is logged once
 * (the code only, never a value) and flagged, so the guide can say that stored overrides are unverified.
 */
export async function loadInternalState(client, deps = {}) {
  const { importModule = importInternalProfile, moduleUrl = MODULE_URL, readStrict = readStrictFromStore } = deps;
  const profile = await loadInternalProfile(client, importModule, moduleUrl);
  let unreadable = false;
  if (client?.id) {
    try {
      await readStrict(client.id);
    } catch (error) {
      if (error?.code === 'internal-profile-unreadable') {
        unreadable = true;
        if (!storeFailureLogged) {
          storeFailureLogged = true;
          console.error(`[workshop-guide] internal profile store unreadable: ${String(error.code)}`);
        }
      }
    }
  }
  return { profile, unreadable };
}
