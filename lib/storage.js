/**
 * Persistent storage helper backed by chrome.storage.local for linkup settings.
 * Privacy guarantee: ONLY numeric/boolean scanner preferences are stored here.
 * Video titles, descriptions, URLs, and scan results are NEVER persisted.
 */

export const DEFAULT_SETTINGS = {
  concurrency: 6,
  timeoutMs: 10000,
  checkWayback: false, // Opt-in only: queries archive.org when enabled
  checkYouTubeDead: true,
  treatHttpAsWarning: true,
  autoRevokePermissions: true, // Immediately revokes temporary domain access after each scan
};

const SETTINGS_KEY = 'linkup_settings';

export async function getSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) };
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}
