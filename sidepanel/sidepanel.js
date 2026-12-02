import {
  applyLinkReplacements,
  computeChangedLinesDiff,
} from '../lib/replacer.js';
import {
  getSettings,
  saveSettings,
} from '../lib/storage.js';
import {
  collectScanOriginPatterns,
  extractLinksFromDescription,
  normalizeUrl,
} from '../lib/url-extractor.js';

// Manifest content-script origins (never treated as removable optional permissions)
const BUILTIN_ORIGINS = new Set([
  'https://studio.youtube.com/*',
  'https://www.youtube.com/*',
]);

// ==================== Application State ====================
const state = {
  view: 'main', // 'main' | 'settings'
  settings: null,
  grantedOrigins: new Set(), // synced with chrome.permissions.getAll()

  currentContext: {
    source: 'none', // 'studio' | 'watch' | 'manual' | 'none'
    editable: false,
    tabId: null,
    videoId: null,
    title: '',
    description: '',
    studioEditUrl: '',
  },
  currentScan: null,
  currentFilter: 'all',
  currentReplacements: new Map(),
  expandedOkInputs: new Set(),
  currentRequestId: null,

  perLinkFindCursor: new Map(),
  stepperIndex: -1,
  activeLocatedUrl: null,
};

// ==================== DOM Helpers ====================
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(str) {
  return escapeHtml(str);
}

let toastTimer = null;
function showToast(msg, variant = 'default') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${variant === 'error' ? 'toast-error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function sendBg(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (resp) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!resp) {
        reject(new Error('No response from background service.'));
        return;
      }
      if (resp.ok === false) {
        reject(new Error(resp.error || 'Operation failed.'));
        return;
      }
      resolve(resp);
    });
  });
}

function openModal({ title, bodyHtml, footerButtons = [] }) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = bodyHtml;
  const footer = $('#modal-footer');
  footer.innerHTML = '';
  for (const btnSpec of footerButtons) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = btnSpec.className || 'btn btn-secondary btn-sm';
    btn.textContent = btnSpec.label;
    if (btnSpec.disabled) btn.disabled = true;
    btn.addEventListener('click', () => btnSpec.onClick?.(btn));
    footer.appendChild(btn);
  }
  $('#modal-overlay').classList.remove('hidden');
}

function closeModal() {
  $('#modal-overlay').classList.add('hidden');
}

function dotClassFor(category) {
  switch (category) {
    case 'broken': return 'dot-broken';
    case 'redirect': return 'dot-redirect';
    case 'warning': return 'dot-warning';
    default: return 'dot-ok';
  }
}

// ==================== Scoped On-Demand Host Permissions ====================
async function syncGrantedOrigins() {
  try {
    const perms = await chrome.permissions.getAll();
    state.grantedOrigins = new Set(perms?.origins || []);
  } catch {
    state.grantedOrigins = new Set();
  }
}

/**
 * Computes which origin patterns are not yet granted (synchronously, so
 * chrome.permissions.request can be called immediately inside a click gesture).
 */
function getMissingOrigins(requiredPatterns) {
  return requiredPatterns.filter(
    (origin) => !BUILTIN_ORIGINS.has(origin) && !state.grantedOrigins.has(origin)
  );
}

async function requestTemporaryOrigins(missingOrigins) {
  if (!missingOrigins || missingOrigins.length === 0) return [];
  const granted = await chrome.permissions.request({ origins: missingOrigins });
  if (!granted) return null; // User declined
  await syncGrantedOrigins();
  return missingOrigins;
}

async function revokeTemporaryOrigins(originsToRevoke) {
  const removable = (originsToRevoke || []).filter((o) => !BUILTIN_ORIGINS.has(o));
  if (removable.length === 0) return;
  try {
    await chrome.permissions.remove({ origins: removable });
    await syncGrantedOrigins();
  } catch {
    // ignore if already removed
  }
}

async function revokeAllOptionalOrigins() {
  await syncGrantedOrigins();
  const removable = Array.from(state.grantedOrigins).filter((o) => !BUILTIN_ORIGINS.has(o));
  if (removable.length === 0) {
    showToast('No temporary site permissions active');
    return;
  }
  await chrome.permissions.remove({ origins: removable });
  await syncGrantedOrigins();
  showToast(`Revoked access to ${removable.length} domain${removable.length === 1 ? '' : 's'}`);
}

// ==================== View & Drawer Switching ====================
function setView(viewName) {
  state.view = viewName;
  $('#view-main').classList.toggle('active', viewName === 'main');
  $('#view-settings').classList.toggle('active', viewName === 'settings');
  $('#btn-toggle-settings').classList.toggle('is-active', viewName === 'settings');
}

function setPasteDrawerOpen(open) {
  const drawer = $('#paste-drawer');
  drawer.classList.toggle('hidden', !open);
  $('#btn-toggle-paste').classList.toggle('is-active', open);
  if (open) {
    if (state.view !== 'main') setView('main');
    $('#manual-description-input').focus();
  }
}

// ==================== Active Tab Context (Zero "tabs" Permission) ====================
async function readActiveTabContext() {
  try {
    // Does NOT require the "tabs" permission and NEVER reads URLs of non-YouTube tabs.
    // We only message the active tabId; our content script only exists on YouTube Studio & Watch.
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab || typeof tab.id !== 'number') {
      setNoVideoContext('Open YouTube Studio or paste a description');
      return;
    }

    const resp = await new Promise((resolve) => {
      chrome.tabs.sendMessage(tab.id, { type: 'READ_VIDEO_DESCRIPTION' }, (r) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            error: 'Open a YouTube Studio video (or reload tab once)',
          });
          return;
        }
        resolve(r || { ok: false, error: 'Could not read page' });
      });
    });

    if (!resp.ok) {
      setNoVideoContext(resp.error || 'Open a video edit page in Studio');
      return;
    }

    state.currentContext = {
      source: resp.source,
      editable: Boolean(resp.editable),
      tabId: tab.id,
      videoId: resp.videoId || null,
      title: resp.title || 'Untitled video',
      description: resp.description || '',
      studioEditUrl: resp.studioEditUrl || '',
    };

    renderCurrentContextHeader();
  } catch (err) {
    setNoVideoContext(err.message || 'Could not inspect active tab');
  }
}

function setNoVideoContext(subText) {
  state.currentContext = {
    source: 'none',
    editable: false,
    tabId: null,
    videoId: null,
    title: 'No video detected',
    description: '',
    studioEditUrl: '',
  };
  $('#current-mode-pill').textContent = 'Idle';
  $('#current-video-title').textContent = 'No video detected';
  $('#current-video-title').title = '';
  $('#current-video-sub').textContent = subText;
  $('#current-watch-banner').classList.add('hidden');
  $('#btn-scan-current').disabled = true;
}

function renderCurrentContextHeader() {
  const ctx = state.currentContext;
  const tag = $('#current-mode-pill');

  if (ctx.source === 'studio') {
    tag.textContent = 'Studio';
    $('#current-watch-banner').classList.add('hidden');
  } else if (ctx.source === 'watch') {
    tag.textContent = 'Watch';
    if (ctx.studioEditUrl) {
      $('#link-open-studio').href = ctx.studioEditUrl;
      $('#current-watch-banner').classList.remove('hidden');
    }
  } else if (ctx.source === 'manual') {
    tag.textContent = 'Paste';
    $('#current-watch-banner').classList.add('hidden');
  }

  const title = ctx.title || 'Untitled video';
  $('#current-video-title').textContent = title;
  $('#current-video-title').title = title;
  const charCount = (ctx.description || '').length;
  $('#current-video-sub').textContent = `${charCount.toLocaleString()} / 5,000 chars`;
  $('#btn-scan-current').disabled = false;
}

// ==================== Find Next Instance ====================
function getFilteredOccurrencesInOrder() {
  if (!state.currentScan?.items) return [];
  const list = [];
  for (const item of state.currentScan.items) {
    if (state.currentFilter !== 'all' && item.category !== state.currentFilter) continue;
    const occs = item.occurrences || [];
    occs.forEach((occ, idxWithinLink) => {
      list.push({
        item,
        occ,
        idxWithinLink,
        totalForLink: occs.length,
      });
    });
  }
  list.sort((a, b) => a.occ.start - b.occ.start);
  return list;
}

function updateStepperLabel() {
  const nextBtn = $('#btn-find-next');
  const prevBtn = $('#btn-find-prev');
  if (!nextBtn || !prevBtn) return;

  const entries = getFilteredOccurrencesInOrder();
  const total = entries.length;

  nextBtn.disabled = total === 0;
  prevBtn.disabled = total === 0;

  const label =
    state.currentFilter === 'broken'
      ? 'Next broken'
      : state.currentFilter === 'redirect'
        ? 'Next redirect'
        : state.currentFilter === 'warning'
          ? 'Next warning'
          : 'Find next';

  if (total === 0) {
    nextBtn.textContent = label;
    return;
  }

  const shownIdx = state.stepperIndex >= 0 && state.stepperIndex < total ? state.stepperIndex + 1 : 0;
  nextBtn.textContent = `${label} (${shownIdx}/${total})`;
}

function highlightActiveLinkRow(normalizedUrl) {
  state.activeLocatedUrl = normalizedUrl;
  $$('#current-links-list .link-row').forEach((row) => {
    const isMatch = row.dataset.linkUrl === normalizedUrl;
    row.classList.toggle('link-row--located', isMatch);
    if (isMatch) {
      row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });
}

function updateLocateButtonText(normalizedUrl, matchIndex, totalMatches) {
  const row = document.querySelector(
    `#current-links-list .link-row[data-link-url="${CSS.escape(normalizedUrl)}"]`
  );
  const btn = row?.querySelector('[data-action="locate-link"]');
  if (!btn) return;
  btn.classList.add('is-active');
  btn.textContent =
    totalMatches > 1 ? `Next ${matchIndex + 1}/${totalMatches}` : 'Found';
}

async function locateLinkOccurrence(item, occurrenceIndex = 0) {
  const occs = item.occurrences || [];
  const total = Math.max(1, occs.length);
  const safeIdx = ((occurrenceIndex % total) + total) % total;
  const occ = occs[safeIdx] || occs[0];

  highlightActiveLinkRow(item.normalizedUrl);

  if (state.currentContext.source === 'manual') {
    setPasteDrawerOpen(true);
    const textarea = $('#manual-description-input');
    if (textarea && occ) {
      textarea.focus();
      textarea.setSelectionRange(occ.start, occ.end);
      const totalLines = Math.max(1, (textarea.value || '').split('\n').length);
      const ratio = Math.max(0, (occ.line - 1) / totalLines);
      textarea.scrollTop = Math.max(0, textarea.scrollHeight * ratio - textarea.clientHeight / 2);
    }
    state.perLinkFindCursor.set(item.normalizedUrl, safeIdx);
    updateLocateButtonText(item.normalizedUrl, safeIdx, total);
    return true;
  }

  if (!state.currentContext.tabId) {
    showToast('Open the YouTube tab to locate this link', 'error');
    return false;
  }

  const searchTerms = Array.from(
    new Set([occ?.raw, ...(item.rawVariants || []), item.normalizedUrl].filter(Boolean))
  );

  try {
    const resp = await new Promise((resolve) => {
      chrome.tabs.sendMessage(
        state.currentContext.tabId,
        {
          type: 'LOCATE_LINK_INSTANCE',
          searchTerms,
          normalizedUrl: item.normalizedUrl,
          occurrenceIndex: safeIdx,
          label: item.statusLabel || '',
        },
        (r) => {
          if (chrome.runtime.lastError) {
            resolve({
              ok: false,
              error: 'Reload the YouTube tab once, then refresh',
            });
            return;
          }
          resolve(r || { ok: false, error: 'Could not locate link' });
        }
      );
    });

    if (!resp.ok) {
      showToast(resp.error || 'Could not locate link', 'error');
      return false;
    }

    const landedIdx = resp.matchIndex ?? safeIdx;
    const landedTotal = resp.totalMatches ?? total;
    state.perLinkFindCursor.set(item.normalizedUrl, landedIdx);
    updateLocateButtonText(item.normalizedUrl, landedIdx, landedTotal);
    return true;
  } catch (err) {
    showToast(err.message || 'Could not locate link', 'error');
    return false;
  }
}

async function stepGlobalFind(direction = 1) {
  const entries = getFilteredOccurrencesInOrder();
  if (entries.length === 0) return;

  if (state.stepperIndex < 0) {
    state.stepperIndex = direction >= 0 ? 0 : entries.length - 1;
  } else {
    state.stepperIndex = (state.stepperIndex + direction + entries.length) % entries.length;
  }

  const target = entries[state.stepperIndex];
  updateStepperLabel();
  await locateLinkOccurrence(target.item, target.idxWithinLink);
}

// ==================== Link Scanning (with Scoped Permission Request + Auto-Revoke) ====================
async function scanCurrentDescription(overrideDescription = null, { skipPermissionPrompt = false } = {}) {
  const initialDesc =
    overrideDescription !== null ? overrideDescription : (state.currentContext.description || '');

  if (overrideDescription !== null) {
    state.currentContext = {
      source: 'manual',
      editable: false,
      tabId: null,
      videoId: null,
      title: 'Pasted description',
      description: overrideDescription,
      studioEditUrl: '',
    };
    renderCurrentContextHeader();
  }

  if (!initialDesc.trim()) {
    showToast('Description is empty', 'error');
    return;
  }

  // IMPORTANT: Compute required origins synchronously BEFORE any await so
  // chrome.permissions.request() preserves the user click gesture!
  const previewLinks = extractLinksFromDescription(initialDesc);
  const requiredOrigins = collectScanOriginPatterns(
    previewLinks.map((l) => l.normalizedUrl),
    { checkWayback: state.settings?.checkWayback === true }
  );
  const missingOrigins = getMissingOrigins(requiredOrigins);

  let newlyGranted = [];
  if (!skipPermissionPrompt && missingOrigins.length > 0) {
    newlyGranted = await requestTemporaryOrigins(missingOrigins);
    if (newlyGranted === null) {
      showToast('Domain permission declined — scan cancelled', 'error');
      return;
    }
  }

  // Refresh latest Studio/Watch description text after permission grant
  if (overrideDescription === null && (state.currentContext.source === 'studio' || state.currentContext.source === 'watch')) {
    await readActiveTabContext();
  }

  const desc = state.currentContext.description || initialDesc;
  const requestId = `cur_${Date.now()}`;
  state.currentRequestId = requestId;
  state.currentReplacements.clear();
  state.expandedOkInputs.clear();
  state.perLinkFindCursor.clear();
  state.stepperIndex = -1;
  state.activeLocatedUrl = null;

  $('#btn-scan-current').disabled = true;
  $('#current-progress').classList.remove('hidden');
  $('#current-progress-count').textContent = '0/0';
  $('#current-progress-bar').style.width = '6%';
  $('#current-progress-url').textContent = 'Scanning description…';

  try {
    const res = await sendBg({
      type: 'CHECK_DESCRIPTION_LINKS',
      description: desc,
      requestId,
    });

    state.currentScan = res;
    renderCurrentScanResults();
    if (res.uniqueCount === 0) {
      showToast('No links found');
    } else {
      const brokenCount = res.items.filter((i) => i.category === 'broken').length;
      showToast(
        brokenCount > 0
          ? `${brokenCount} broken out of ${res.uniqueCount} links`
          : `All ${res.uniqueCount} links verified`,
        brokenCount > 0 ? 'error' : 'default'
      );
    }
  } catch (err) {
    showToast(err.message || 'Scan failed', 'error');
  } finally {
    // Privacy guarantee: auto-revoke temporary domain permissions right after scan
    if (state.settings?.autoRevokePermissions !== false && newlyGranted.length > 0) {
      await revokeTemporaryOrigins(newlyGranted);
    }
    $('#current-progress').classList.add('hidden');
    $('#btn-scan-current').disabled = state.currentContext.source === 'none';
  }
}

function renderCurrentScanResults() {
  const scan = state.currentScan;
  const listEl = $('#current-links-list');
  const summaryBar = $('#current-summary-bar');

  if (!scan || scan.items.length === 0) {
    summaryBar.classList.add('hidden');
    listEl.innerHTML = `
      <div class="empty">
        <p class="empty-title">No URLs found</p>
        <p class="empty-sub">No links were detected in this description.</p>
      </div>
    `;
    updateCurrentStickyBar();
    updateStepperLabel();
    return;
  }

  const counts = { all: scan.items.length, broken: 0, redirect: 0, warning: 0, ok: 0 };
  let hasAnySuggestion = false;
  for (const item of scan.items) {
    counts[item.category] = (counts[item.category] || 0) + 1;
    if (item.suggestions && item.suggestions.length > 0) hasAnySuggestion = true;
  }

  summaryBar.classList.remove('hidden');
  $('#btn-auto-fill-current').classList.toggle('hidden', !hasAnySuggestion);
  for (const key of Object.keys(counts)) {
    const statEl = $(`[data-stat="${key}"]`);
    if (statEl) statEl.textContent = String(counts[key]);
  }

  const order = { broken: 0, redirect: 1, warning: 2, ok: 3 };
  const filtered = scan.items
    .filter((i) => state.currentFilter === 'all' || i.category === state.currentFilter)
    .sort((a, b) => (order[a.category] ?? 9) - (order[b.category] ?? 9));

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="empty">
        <p class="empty-title">Nothing here</p>
        <p class="empty-sub">No links match this filter.</p>
      </div>
    `;
    updateCurrentStickyBar();
    updateStepperLabel();
    return;
  }

  listEl.innerHTML = filtered
    .map((item) => renderLinkRowHtml(item, state.currentReplacements.get(item.normalizedUrl) || ''))
    .join('');

  bindLinkRowEvents(listEl);
  updateCurrentStickyBar();
  updateStepperLabel();
}

function renderLinkRowHtml(item, stagedUrl) {
  const isStaged = Boolean(stagedUrl && stagedUrl.trim() && stagedUrl.trim() !== item.normalizedUrl);
  const isLocated = state.activeLocatedUrl === item.normalizedUrl;
  const occCount = item.occurrences?.length || 1;
  const lastCursor = state.perLinkFindCursor.get(item.normalizedUrl);
  const lines = item.occurrences
    ? Array.from(new Set(item.occurrences.map((o) => o.line))).join(',')
    : '';

  let locateLabel = occCount > 1 ? `Find (${occCount})` : 'Locate';
  if (typeof lastCursor === 'number') {
    locateLabel = occCount > 1 ? `Next ${lastCursor + 1}/${occCount}` : 'Found';
  }

  const showReplaceInput =
    item.category !== 'ok' || isStaged || state.expandedOkInputs.has(item.normalizedUrl);

  const suggestionsHtml =
    item.suggestions && item.suggestions.length > 0
      ? `<div class="suggestions">
          ${item.suggestions
            .map(
              (s) => `
              <button
                type="button"
                class="sug-btn"
                data-action="apply-suggestion"
                data-url="${escapeAttr(item.normalizedUrl)}"
                data-suggestion-url="${escapeAttr(s.url)}"
                title="${escapeAttr(s.url)}"
              >
                → ${escapeHtml(s.label)}
              </button>
            `
            )
            .join('')}
        </div>`
      : '';

  const redirectHtml =
    item.redirected && item.finalUrl && item.finalUrl !== item.normalizedUrl
      ? `<div class="link-redirect">↳ ${escapeHtml(item.finalUrl)}</div>`
      : '';

  return `
    <article class="link-row ${isStaged ? 'link-row--staged' : ''} ${isLocated ? 'link-row--located' : ''}" data-link-url="${escapeAttr(item.normalizedUrl)}">
      <div class="link-head">
        <div class="link-status">
          <span class="dot ${dotClassFor(item.category)}"></span>
          <span class="link-status-label">${escapeHtml(item.statusLabel || item.category)}</span>
          ${lines ? `<span class="link-line-num">L${escapeHtml(lines)}</span>` : ''}
        </div>
        <div class="link-actions">
          <button
            type="button"
            class="locate-btn ${typeof lastCursor === 'number' ? 'is-active' : ''}"
            data-action="locate-link"
            data-url="${escapeAttr(item.normalizedUrl)}"
            title="${occCount > 1 ? `Jump to next instance (${occCount} total)` : 'Jump to link in description'}"
          >${escapeHtml(locateLabel)}</button>
          ${
            !showReplaceInput
              ? `<button type="button" class="locate-btn" data-action="expand-replace" data-url="${escapeAttr(item.normalizedUrl)}">Replace</button>`
              : ''
          }
          <a href="${escapeAttr(item.normalizedUrl)}" target="_blank" rel="noopener" class="open-link" title="Open link in new tab">↗</a>
        </div>
      </div>

      <a href="${escapeAttr(item.normalizedUrl)}" target="_blank" rel="noopener" class="link-url">
        ${escapeHtml(item.rawVariants?.[0] || item.normalizedUrl)}
      </a>

      ${item.error ? `<div class="link-sub link-sub--error">${escapeHtml(item.error)}</div>` : ''}
      ${item.note && !item.error ? `<div class="link-sub">${escapeHtml(item.note)}</div>` : ''}
      ${redirectHtml}
      ${suggestionsHtml}

      ${
        showReplaceInput
          ? `<div class="replace-wrap">
              <div class="replace-row">
                <input
                  type="url"
                  class="input"
                  data-role="replacement-input"
                  data-url="${escapeAttr(item.normalizedUrl)}"
                  placeholder="Replacement URL…"
                  value="${escapeAttr(stagedUrl)}"
                />
                <button
                  type="button"
                  class="text-btn"
                  data-action="verify-replacement"
                  data-url="${escapeAttr(item.normalizedUrl)}"
                >Verify</button>
              </div>
              <div class="verify-note" data-role="verify-status"></div>
            </div>`
          : ''
      }
    </article>
  `;
}

function bindLinkRowEvents(container) {
  container.querySelectorAll('[data-action="locate-link"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const url = btn.dataset.url;
      const item = state.currentScan?.items?.find((i) => i.normalizedUrl === url);
      if (!item) return;

      const total = Math.max(1, item.occurrences?.length || 1);
      const prevIdx = state.perLinkFindCursor.get(url);
      const nextIdx = typeof prevIdx === 'number' ? (prevIdx + 1) % total : 0;

      await locateLinkOccurrence(item, nextIdx);
    });
  });

  container.querySelectorAll('[data-action="expand-replace"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.url;
      state.expandedOkInputs.add(url);
      renderCurrentScanResults();
      const input = document.querySelector(
        `.link-row[data-link-url="${CSS.escape(url)}"] [data-role="replacement-input"]`
      );
      input?.focus();
    });
  });

  container.querySelectorAll('[data-role="replacement-input"]').forEach((input) => {
    input.addEventListener('input', () => {
      const url = input.dataset.url;
      const val = input.value.trim();
      const row = input.closest('.link-row');
      if (val && val !== url) {
        state.currentReplacements.set(url, val);
        row?.classList.add('link-row--staged');
      } else {
        state.currentReplacements.delete(url);
        row?.classList.remove('link-row--staged');
      }
      const statusEl = row?.querySelector('[data-role="verify-status"]');
      if (statusEl) {
        statusEl.textContent = '';
        statusEl.className = 'verify-note';
      }
      updateCurrentStickyBar();
    });
  });

  container.querySelectorAll('[data-action="apply-suggestion"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.url;
      const sug = btn.dataset.suggestionUrl;
      state.currentReplacements.set(url, sug);
      renderCurrentScanResults();
      showToast('Replacement staged');
    });
  });

  container.querySelectorAll('[data-action="verify-replacement"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.link-row');
      const input = row?.querySelector('[data-role="replacement-input"]');
      const statusEl = row?.querySelector('[data-role="verify-status"]');
      const candidate = input?.value.trim();
      if (!candidate) {
        showToast('Enter a URL first', 'error');
        return;
      }
      const norm = normalizeUrl(candidate);
      if (!norm) {
        if (statusEl) {
          statusEl.className = 'verify-note is-err';
          statusEl.textContent = 'Invalid URL (include https://)';
        }
        return;
      }

      // Request scoped permission ONLY for this single replacement URL's origin
      const requiredOrigins = collectScanOriginPatterns([norm], { checkWayback: false });
      const missing = getMissingOrigins(requiredOrigins);
      let newlyGranted = [];
      if (missing.length > 0) {
        newlyGranted = await requestTemporaryOrigins(missing);
        if (newlyGranted === null) {
          if (statusEl) {
            statusEl.className = 'verify-note is-warn';
            statusEl.textContent = 'Permission declined';
          }
          return;
        }
      }

      btn.disabled = true;
      btn.textContent = '…';
      if (statusEl) {
        statusEl.className = 'verify-note';
        statusEl.textContent = 'Checking…';
      }

      try {
        const { result } = await sendBg({ type: 'VERIFY_SINGLE_URL', url: norm });
        if (result.category === 'ok') {
          statusEl.className = 'verify-note is-ok';
          statusEl.textContent = `✓ ${result.statusLabel} (${result.latencyMs}ms)`;
        } else if (result.category === 'redirect') {
          statusEl.className = 'verify-note is-warn';
          statusEl.textContent = `↪ ${result.httpStatus} → ${result.finalUrl}`;
        } else if (result.category === 'warning') {
          statusEl.className = 'verify-note is-warn';
          statusEl.textContent = `${result.statusLabel} — verify manually`;
        } else {
          statusEl.className = 'verify-note is-err';
          statusEl.textContent = `Broken: ${result.statusLabel}`;
        }
      } catch (err) {
        statusEl.className = 'verify-note is-err';
        statusEl.textContent = err.message;
      } finally {
        if (state.settings?.autoRevokePermissions !== false && newlyGranted.length > 0) {
          await revokeTemporaryOrigins(newlyGranted);
        }
        btn.disabled = false;
        btn.textContent = 'Verify';
      }
    });
  });
}

function updateCurrentStickyBar() {
  const count = state.currentReplacements.size;
  const bar = $('#current-apply-bar');
  if (count === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  $('#current-staged-count').textContent = `${count} change${count === 1 ? '' : 's'} staged`;
}

function autoFillSuggestions() {
  const items = state.currentScan?.items || [];
  let filled = 0;

  for (const item of items) {
    const key = item.normalizedUrl || item.url;
    if (state.currentReplacements.has(key)) continue;
    const best = item.suggestions?.[0];
    if (best && best.url && best.url !== key) {
      state.currentReplacements.set(key, best.url);
      filled++;
    }
  }

  renderCurrentScanResults();
  showToast(filled > 0 ? `Filled ${filled} suggestion${filled === 1 ? '' : 's'}` : 'No suggestions to fill');
}

function previewAndApplyCurrent() {
  const replacementsObj = Object.fromEntries(state.currentReplacements.entries());
  const { updatedDescription, changeCount, changes } = applyLinkReplacements(
    state.currentContext.description,
    replacementsObj
  );

  if (changeCount === 0) {
    showToast('No changes to apply', 'error');
    return;
  }

  const diffLines = computeChangedLinesDiff(state.currentContext.description, updatedDescription);
  const overLimit = updatedDescription.length > 5000;

  const bodyHtml = `
    <div class="diff-meta">
      <span>${changeCount} replacement${changeCount === 1 ? '' : 's'}</span>
      <span class="${overLimit ? 'over-limit' : ''}">${updatedDescription.length.toLocaleString()} / 5,000 chars</span>
    </div>
    ${diffLines
      .map(
        (d) => `
      <div class="diff-block">
        <div class="diff-line-header">Line ${d.line}</div>
        <div class="diff-del">- ${escapeHtml(d.before)}</div>
        <div class="diff-add">+ ${escapeHtml(d.after)}</div>
      </div>
    `
      )
      .join('')}
  `;

  const footerButtons = [
    { label: 'Cancel', className: 'text-btn', onClick: closeModal },
    {
      label: 'Copy text',
      className: 'btn btn-secondary btn-sm',
      onClick: async () => {
        await navigator.clipboard.writeText(updatedDescription);
        showToast('Copied to clipboard');
      },
    },
  ];

  if (state.currentContext.editable && state.currentContext.tabId) {
    footerButtons.push({
      label: 'Apply to Studio',
      className: 'btn btn-primary btn-sm',
      disabled: overLimit,
      onClick: async (btn) => {
        btn.disabled = true;
        btn.textContent = 'Applying…';
        try {
          await new Promise((resolve, reject) => {
            chrome.tabs.sendMessage(
              state.currentContext.tabId,
              {
                type: 'WRITE_VIDEO_DESCRIPTION',
                description: updatedDescription,
                changeCount,
              },
              (r) => {
                if (chrome.runtime.lastError) {
                  reject(new Error(chrome.runtime.lastError.message));
                  return;
                }
                if (!r?.ok) {
                  reject(new Error(r?.error || 'Could not update Studio'));
                  return;
                }
                resolve(r);
              }
            );
          });

          state.currentContext.description = updatedDescription;
          state.currentReplacements.clear();
          state.currentScan = null;
          closeModal();
          renderCurrentContextHeader();
          $('#current-summary-bar').classList.add('hidden');
          $('#current-links-list').innerHTML = `
            <div class="empty">
              <p class="empty-title">Updated ${changeCount} link${changeCount === 1 ? '' : 's'} in Studio</p>
              <p class="empty-sub">Click <strong>Save</strong> in YouTube Studio to publish, or click <strong>Scan</strong> to re-verify.</p>
            </div>
          `;
          updateCurrentStickyBar();
          showToast(`Applied ${changeCount} fix${changeCount === 1 ? '' : 'es'} — click Save in Studio`);
        } catch (err) {
          showToast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = 'Apply to Studio';
        }
      },
    });
  }

  openModal({
    title: `Preview (${changes.length} link${changes.length === 1 ? '' : 's'})`,
    bodyHtml,
    footerButtons,
  });
}

// ==================== Settings ====================
async function loadSettingsUI() {
  state.settings = await getSettings();
  $('#setting-concurrency').value = String(state.settings.concurrency || 6);
  $('#setting-timeout').value = String(Math.round((state.settings.timeoutMs || 10000) / 1000));
  $('#setting-auto-revoke').checked = state.settings.autoRevokePermissions !== false;
  $('#setting-wayback').checked = state.settings.checkWayback === true;
  $('#setting-yt-dead').checked = state.settings.checkYouTubeDead !== false;
  $('#setting-http-warn').checked = state.settings.treatHttpAsWarning !== false;
}

// ==================== Event Listeners & Initialization ====================
function bindGlobalEvents() {
  $('#btn-toggle-settings').addEventListener('click', () => {
    setView(state.view === 'settings' ? 'main' : 'settings');
  });
  $('#btn-back-main').addEventListener('click', () => setView('main'));

  $('#btn-toggle-paste').addEventListener('click', () => {
    const isHidden = $('#paste-drawer').classList.contains('hidden');
    setPasteDrawerOpen(isHidden);
  });
  $('#btn-close-paste').addEventListener('click', () => setPasteDrawerOpen(false));
  $('#btn-empty-paste')?.addEventListener('click', () => setPasteDrawerOpen(true));

  $('#btn-open-tab').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel/sidepanel.html') });
  });

  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-overlay').addEventListener('click', (e) => {
    if (e.target === $('#modal-overlay')) closeModal();
  });

  $('#btn-refresh-page').addEventListener('click', readActiveTabContext);
  $('#btn-scan-current').addEventListener('click', () => scanCurrentDescription());
  $('#btn-scan-manual').addEventListener('click', () => {
    const text = $('#manual-description-input').value;
    if (!text.trim()) {
      showToast('Paste a description first', 'error');
      return;
    }
    scanCurrentDescription(text);
  });

  $('#current-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter');
    if (!btn) return;
    state.currentFilter = btn.dataset.filter;
    state.stepperIndex = -1;
    $$('#current-filters .filter').forEach((b) => b.classList.toggle('active', b === btn));
    renderCurrentScanResults();
  });

  $('#btn-find-next').addEventListener('click', () => stepGlobalFind(1));
  $('#btn-find-prev').addEventListener('click', () => stepGlobalFind(-1));

  $('#btn-auto-fill-current').addEventListener('click', autoFillSuggestions);
  $('#btn-clear-current-staged').addEventListener('click', () => {
    state.currentReplacements.clear();
    renderCurrentScanResults();
  });
  $('#btn-preview-current').addEventListener('click', previewAndApplyCurrent);

  $('#btn-revoke-all-perms').addEventListener('click', revokeAllOptionalOrigins);

  $('#btn-save-settings').addEventListener('click', async () => {
    const concurrency = Math.max(1, Math.min(12, parseInt($('#setting-concurrency').value, 10) || 6));
    const timeoutSec = Math.max(3, Math.min(30, parseInt($('#setting-timeout').value, 10) || 10));
    state.settings = await saveSettings({
      concurrency,
      timeoutMs: timeoutSec * 1000,
      autoRevokePermissions: $('#setting-auto-revoke').checked,
      checkWayback: $('#setting-wayback').checked,
      checkYouTubeDead: $('#setting-yt-dead').checked,
      treatHttpAsWarning: $('#setting-http-warn').checked,
    });
    const msg = $('#settings-saved-msg');
    msg.textContent = 'Saved';
    setTimeout(() => (msg.textContent = ''), 2000);
    showToast('Settings saved');
  });

  chrome.permissions?.onAdded?.addListener(syncGrantedOrigins);
  chrome.permissions?.onRemoved?.addListener(syncGrantedOrigins);

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'SCAN_PROGRESS' && msg.requestId === state.currentRequestId) {
      const pct = msg.total > 0 ? Math.round((msg.completed / msg.total) * 100) : 0;
      $('#current-progress-count').textContent = `${msg.completed}/${msg.total}`;
      $('#current-progress-bar').style.width = `${pct}%`;
      $('#current-progress-url').textContent = msg.currentUrl || '';
    }

    if (msg.type === 'PAGE_CONTEXT_CHANGED') {
      if (state.currentContext.source !== 'manual') {
        readActiveTabContext();
      }
    }
  });

  chrome.tabs.onActivated.addListener(() => {
    if (state.currentContext.source !== 'manual') {
      readActiveTabContext();
    }
  });
}

async function init() {
  bindGlobalEvents();
  await Promise.all([loadSettingsUI(), syncGrantedOrigins()]);
  await readActiveTabContext();
}

init();
