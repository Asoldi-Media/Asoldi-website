/** The internal profile module is added on another branch. Missing means staff lines stay empty. */
export async function loadInternalProfile(client) {
  try {
    const mod = await import('../internal-profile/index.js');
    if (typeof mod.loadInternalProfile !== 'function') return null;
    return await mod.loadInternalProfile(client);
  } catch {
    return null;
  }
}
