/**
 * Content script for YouTube Studio (https://studio.youtube.com/*)
 * - Reads the current video's title & description
 * - Safely applies link replacements (enabling the Studio Save button)
 * - Locates, scrolls to, selects, and spotlights any link occurrence on demand ("Find Next Instance")
 * - Provides a lightweight floating trigger button on video edit pages
 */

(() => {
  if (window.__ytLinkFixerStudioLoaded) return;
  window.__ytLinkFixerStudioLoaded = true;

  const FAB_ID = 'ytlf-studio-fab';
  const TOAST_ID = 'ytlf-studio-toast';
  const SPOTLIGHT_CLASS = 'ytlf-spotlight-layer';
  let lastNotifiedUrl = location.href;
  let spotlightCleanupTimer = null;

  /**
   * Queries an element recursively through open Shadow DOMs if needed.
   */
  function deepQuerySelector(selector, root = document) {
    const direct = root.querySelector(selector);
    if (direct) return direct;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.shadowRoot) {
        const found = deepQuerySelector(selector, node.shadowRoot);
        if (found) return found;
      }
    }
    return null;
  }

  function deepQuerySelectorAll(selector, root = document, acc = []) {
    acc.push(...root.querySelectorAll(selector));
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.shadowRoot) {
        deepQuerySelectorAll(selector, node.shadowRoot, acc);
      }
    }
    return acc;
  }

  function parseStudioVideoId(urlStr = location.href) {
    const match = urlStr.match(/\/video\/([a-zA-Z0-9_-]{6,})\/edit/);
    return match ? match[1] : null;
  }

  function findDescriptionElement() {
    const selectors = [
      'ytcp-video-description #textbox[contenteditable="true"]',
      '#description-textarea #textbox[contenteditable="true"]',
      'ytcp-social-suggestions-textbox[id*="description"] #textbox[contenteditable="true"]',
      '#textbox[aria-label*="Tell viewers about your video" i]',
      '#textbox[aria-label*="description" i]',
    ];

    for (const sel of selectors) {
      const el = deepQuerySelector(sel);
      if (el && el.offsetParent !== null) return el;
    }

    const editor = deepQuerySelector('ytcp-video-metadata-editor');
    if (editor) {
      const boxes = deepQuerySelectorAll(
        'ytcp-social-suggestions-textbox #textbox[contenteditable="true"]',
        editor
      );
      if (boxes.length >= 2) return boxes[1];
    }

    const allBoxes = deepQuerySelectorAll(
      'ytcp-social-suggestions-textbox #textbox[contenteditable="true"]'
    );
    if (allBoxes.length >= 2) return allBoxes[1];

    return null;
  }

  function findTitleElement() {
    const selectors = [
      'ytcp-video-title #textbox[contenteditable="true"]',
      '#title-textarea #textbox[contenteditable="true"]',
      '#textbox[aria-label*="Add a title" i]',
    ];
    for (const sel of selectors) {
      const el = deepQuerySelector(sel);
      if (el) return el;
    }
    const editor = deepQuerySelector('ytcp-video-metadata-editor');
    if (editor) {
      const boxes = deepQuerySelectorAll(
        'ytcp-social-suggestions-textbox #textbox[contenteditable="true"]',
        editor
      );
      if (boxes.length >= 1) return boxes[0];
    }
    return null;
  }

  function readElementText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return el.value || '';
    }
    const raw = (el.innerText ?? el.textContent ?? '').replace(/\r\n/g, '\n');
    return raw.endsWith('\n') && !raw.endsWith('\n\n') ? raw.slice(0, -1) : raw;
  }

  function showStudioToast(message, variant = 'success') {
    let existing = document.getElementById(TOAST_ID);
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.id = TOAST_ID;
    toast.className = `ytlf-toast ytlf-toast--${variant}`;
    toast.textContent = message;
    document.body.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('ytlf-toast--hiding');
      setTimeout(() => toast.remove(), 260);
    }, 4500);
  }

  // ==================== Non-Destructive Link Locator & Spotlight ====================

  function clearSpotlight() {
    clearTimeout(spotlightCleanupTimer);
    document.querySelectorAll(`.${SPOTLIGHT_CLASS}`).forEach((el) => el.remove());
  }

  /**
   * Draws a temporary, non-intrusive visual spotlight over a DOM Range's client rects
   * so the matched link stands out clearly even while focus remains in the Side Panel.
   */
  function showSpotlightForRange(range, badgeText = '') {
    clearSpotlight();
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (rects.length === 0) return;

    const layer = document.createElement('div');
    layer.className = SPOTLIGHT_CLASS;

    rects.forEach((r) => {
      const box = document.createElement('div');
      box.className = 'ytlf-spotlight-box';
      box.style.left = `${Math.max(0, r.left - 4)}px`;
      box.style.top = `${Math.max(0, r.top - 3)}px`;
      box.style.width = `${r.width + 8}px`;
      box.style.height = `${r.height + 6}px`;
      layer.appendChild(box);
    });

    if (badgeText) {
      const first = rects[0];
      const badge = document.createElement('div');
      badge.className = 'ytlf-spotlight-badge';
      badge.textContent = badgeText;
      badge.style.left = `${Math.max(8, first.left)}px`;
      badge.style.top = `${Math.max(8, first.top - 26)}px`;
      layer.appendChild(badge);
    }

    document.body.appendChild(layer);

    const dismiss = () => {
      clearSpotlight();
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('pointerdown', dismiss, true);
    };
    // Defer attaching scroll listener slightly so our own smooth/instant scroll finishes first
    setTimeout(() => {
      window.addEventListener('scroll', dismiss, true);
      window.addEventListener('pointerdown', dismiss, true);
    }, 350);

    spotlightCleanupTimer = setTimeout(() => {
      layer.classList.add('ytlf-spotlight-layer--fading');
      setTimeout(dismiss, 280);
    }, 3600);
  }

  /**
   * Finds all exact DOM Range occurrences of any needle in searchTerms inside a contenteditable element.
   */
  function findTextRangesInElement(rootEl, searchTerms) {
    const uniqueTerms = Array.from(
      new Set((searchTerms || []).map((t) => String(t || '').trim()).filter(Boolean))
    );
    if (uniqueTerms.length === 0) return [];

    // Collect every text node with flat character offsets, inserting '\n' on <br> and block boundaries
    const segments = [];
    let flat = '';
    const walker = document.createTreeWalker(
      rootEl,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
    );
    let node;
    let prevParent = null;

    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === 'BR' && !flat.endsWith('\n')) {
          flat += '\n';
        }
        continue;
      }
      const text = node.nodeValue || '';
      if (!text) continue;
      if (prevParent && prevParent !== node.parentNode && !flat.endsWith('\n')) {
        flat += '\n';
      }
      const start = flat.length;
      flat += text;
      segments.push({ node, start, end: flat.length });
      prevParent = node.parentNode;
    }

    // Locate all non-overlapping full-URL matches sorted in document order
    const matches = [];
    const seenStarts = new Set();
    const URL_CONT_CHAR = /[a-zA-Z0-9_\-\/=&?#%]/;

    for (const term of uniqueTerms) {
      let fromIndex = 0;
      while (fromIndex < flat.length) {
        const idx = flat.indexOf(term, fromIndex);
        if (idx === -1) break;
        const nextChar = flat[idx + term.length] || '';
        const isPrefixOfLongerUrl = nextChar !== '' && URL_CONT_CHAR.test(nextChar);
        if (!isPrefixOfLongerUrl && !seenStarts.has(idx)) {
          seenStarts.add(idx);
          matches.push({ start: idx, end: idx + term.length, matchedText: term });
        }
        fromIndex = idx + 1;
      }
    }

    matches.sort((a, b) => a.start - b.start);

    // Map each flat match back into an exact DOM Range
    const ranges = [];
    for (const m of matches) {
      let startSeg = null;
      let endSeg = null;
      for (const seg of segments) {
        if (!startSeg && m.start >= seg.start && m.start <= seg.end) {
          startSeg = seg;
        }
        if (m.end >= seg.start && m.end <= seg.end) {
          endSeg = seg;
          break;
        }
      }
      if (startSeg && endSeg) {
        const range = document.createRange();
        range.setStart(startSeg.node, m.start - startSeg.start);
        range.setEnd(endSeg.node, m.end - endSeg.start);
        ranges.push(range);
      }
    }

    return ranges;
  }

  /**
   * Scrolls any scrollable ancestor containers AND the window so a DOM Range is centered on screen.
   */
  function scrollRangeIntoViewCentered(range, fallbackEl) {
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      fallbackEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    // Walk up through scrollable ancestors (including across shadow roots)
    let cur = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer
      : range.startContainer.parentElement;

    while (cur) {
      const style = getComputedStyle(cur);
      const overflowY = style.overflowY;
      const isScrollable =
        (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
        cur.scrollHeight > cur.clientHeight + 4;

      if (isScrollable) {
        const curRect = cur.getBoundingClientRect();
        const rRect = range.getBoundingClientRect();
        const delta = rRect.top - curRect.top - curRect.height / 2 + rRect.height / 2;
        cur.scrollTop += delta;
      }

      if (cur.parentElement) {
        cur = cur.parentElement;
      } else {
        const root = cur.getRootNode();
        cur = root && root.host ? root.host : null;
      }
    }

    // Also center inside the main window if needed
    const finalRect = range.getBoundingClientRect();
    if (finalRect.top < 80 || finalRect.bottom > window.innerHeight - 80) {
      const targetY = window.scrollY + finalRect.top - window.innerHeight / 2 + finalRect.height / 2;
      window.scrollTo({ top: Math.max(0, targetY), behavior: 'instant' });
    }
  }

  function locateLinkInStudio({ searchTerms, occurrenceIndex = 0, label = '' }) {
    const descEl = findDescriptionElement();
    if (!descEl) {
      return {
        ok: false,
        error: 'Could not find the YouTube Studio description box on this page.',
      };
    }

    if (descEl.tagName === 'TEXTAREA' || descEl.tagName === 'INPUT') {
      const text = descEl.value || '';
      const hits = [];
      for (const term of searchTerms || []) {
        let pos = 0;
        while ((pos = text.indexOf(term, pos)) !== -1) {
          hits.push({ start: pos, end: pos + term.length });
          pos += term.length;
        }
      }
      hits.sort((a, b) => a.start - b.start);
      if (hits.length === 0) {
        return { ok: false, error: 'Could not find that link in the description.' };
      }
      const idx = ((occurrenceIndex % hits.length) + hits.length) % hits.length;
      const hit = hits[idx];
      descEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      descEl.focus();
      descEl.setSelectionRange(hit.start, hit.end);
      return { ok: true, matchIndex: idx, totalMatches: hits.length };
    }

    const ranges = findTextRangesInElement(descEl, searchTerms);
    if (ranges.length === 0) {
      return {
        ok: false,
        error: 'Could not find that link in the current description. Try clicking Refresh & Scan Links.',
      };
    }

    const idx = ((occurrenceIndex % ranges.length) + ranges.length) % ranges.length;
    const range = ranges[idx];

    // 1. Scroll the description box and page directly to the exact link
    scrollRangeIntoViewCentered(range, descEl);

    // 2. Select the exact URL natively (without altering content or marking form dirty)
    descEl.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }

    // 3. Spotlight overlay so the link pops clearly even when focus returns to the Side Panel
    const counterText =
      ranges.length > 1
        ? `linkup • ${label ? `${label} • ` : ''}Instance ${idx + 1}/${ranges.length}`
        : `linkup • ${label || 'Found link'}`;
    requestAnimationFrame(() => showSpotlightForRange(range, counterText));

    return {
      ok: true,
      matchIndex: idx,
      totalMatches: ranges.length,
    };
  }

  /**
   * Safely replaces text in YouTube Studio's contenteditable #textbox so Polymer
   * marks the form dirty and enables the native Save button.
   */
  function writeDescriptionText(el, newText) {
    clearSpotlight();
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.focus();

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      el.value = newText;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return true;
    }

    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);

    let applied = false;
    try {
      applied = document.execCommand('insertText', false, newText);
    } catch {
      applied = false;
    }

    const after = readElementText(el);
    if (!applied || after.trim() !== newText.trim()) {
      el.innerText = newText;
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: newText,
        })
      );
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    }

    el.classList.add('ytlf-updated-highlight');
    setTimeout(() => el.classList.remove('ytlf-updated-highlight'), 2200);

    const saveBtn = deepQuerySelector('ytcp-button#save');
    if (saveBtn) {
      saveBtn.classList.add('ytlf-save-pulse');
      setTimeout(() => saveBtn.classList.remove('ytlf-save-pulse'), 4000);
    }

    return true;
  }

  function ensureFloatingButton() {
    const isEditPage = Boolean(parseStudioVideoId());
    const existing = document.getElementById(FAB_ID);

    if (!isEditPage) {
      if (existing) existing.remove();
      return;
    }

    if (existing) return;

    const btn = document.createElement('button');
    btn.id = FAB_ID;
    btn.type = 'button';
    btn.className = 'ytlf-fab';
    btn.title = 'Open linkup to scan and repair links in this video description';
    btn.innerHTML = `
      <span class="ytlf-fab-dot"></span>
      <span class="ytlf-fab-label">linkup</span>
    `;
    btn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'OPEN_SIDE_PANEL' }).catch(() => {});
    });
    document.body.appendChild(btn);
  }

  setInterval(() => {
    ensureFloatingButton();
    if (location.href !== lastNotifiedUrl) {
      lastNotifiedUrl = location.href;
      clearSpotlight();
      chrome.runtime
        .sendMessage({
          type: 'PAGE_CONTEXT_CHANGED',
          source: 'studio',
        })
        .catch(() => {});
    }
  }, 900);

  ensureFloatingButton();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === 'READ_VIDEO_DESCRIPTION') {
      const videoId = parseStudioVideoId();
      const descEl = findDescriptionElement();
      if (!descEl) {
        sendResponse({
          ok: false,
          source: 'studio',
          videoId,
          error: videoId
            ? 'Could not locate the description box yet. Wait for YouTube Studio to finish loading and click Refresh.'
            : 'Open a video Details page in YouTube Studio (studio.youtube.com/video/.../edit) to edit links directly.',
        });
        return false;
      }

      const titleEl = findTitleElement();
      const title = readElementText(titleEl).trim() || 'YouTube Studio Video';
      const description = readElementText(descEl);

      sendResponse({
        ok: true,
        source: 'studio',
        editable: true,
        videoId,
        title,
        description,
      });
      return false;
    }

    if (message.type === 'LOCATE_LINK_INSTANCE') {
      const result = locateLinkInStudio(message);
      sendResponse(result);
      return false;
    }

    if (message.type === 'WRITE_VIDEO_DESCRIPTION') {
      const descEl = findDescriptionElement();
      if (!descEl) {
        sendResponse({
          ok: false,
          error: 'Could not find the YouTube Studio description field. Make sure you are on the Details tab.',
        });
        return false;
      }

      const newDescription = message.description;
      if (typeof newDescription !== 'string') {
        sendResponse({ ok: false, error: 'Missing updated description text.' });
        return false;
      }
      if (newDescription.length > 5000) {
        sendResponse({
          ok: false,
          error: `Updated description is ${newDescription.length} characters (YouTube's limit is 5,000).`,
        });
        return false;
      }

      writeDescriptionText(descEl, newDescription);
      const count = message.changeCount || 1;
      showStudioToast(
        `linkup updated ${count} link${count === 1 ? '' : 's'}! Click "Save" in YouTube Studio to publish.`,
        'success'
      );
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
