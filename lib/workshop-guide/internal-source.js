/** The internal profile module is added on another branch. Missing means staff lines stay open. */
let internalFailureLogged = false;

async function importInternalProfile() {
  return import('../internal-profile/index.js');
}

export async function loadInternalProfile(client, importModule = importInternalProfile) {
  try {
    const mod = await importModule();
    if (typeof mod.loadInternalProfile !== 'function') return null;
    return await mod.loadInternalProfile(client);
  } catch (error) {
    const code = String(error?.code || '');
    const message = String(error?.message || '');
    if (code === 'ERR_MODULE_NOT_FOUND' && message.includes('internal-profile/index.js')) return null;
    if (!internalFailureLogged) {
      internalFailureLogged = true;
      console.error(`[workshop-guide] internal profile load failed: ${code}`);
    }
    return null;
  }
}
