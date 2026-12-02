/**
 * Read-only content script for YouTube watch pages (https://www.youtube.com/*)
 * Allows creators to audit links on any live watch page, jump directly to any link
 * instance in the description, and open YouTube Studio to fix them.
 */

(() => {
  if (window.__ytLinkFixerWatchLoaded) return;
  window.__ytLinkFixerWatchLoaded = true;

  let watchHighlightTimer = null;

  function getWatchVideoId() {
    try {
      const u = new URL(location.href);
      if (u.pathname === '/watch') return u.searchParams.get('v');
      const shortsMatch = u.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{6,})/);
      if (shortsMatch) return shortsMatch[1];
    } catch {
      // ignore
    }
    return null;
  }

  function resolveAnchorUrl(a) {
    const href = a.getAttribute('href') || '';
    if (href.startsWith('/redirect')) {
      try {
        const redirectUrl = new URL(href, location.origin);
        return redirectUrl.searchParams.get('q') || '';
      } catch {
        return '';
      }
    }
    if (/^https?:\/\//i.test(href)) return href;
    return '';
  }

  function getDescriptionContainer() {
    return (
      document.querySelector('#description-inline-expander yt-attributed-string') ||
      document.querySelector('#description-inline-expander #expanded') ||
      document.querySelector('#description yt-formatted-string') ||
      document.querySelector('ytd-text-inline-expander')
    );
  }

  function extractDescriptionFromWatchDom() {
    try {
      const scripts = document.querySelectorAll('script');
      for (const s of scripts) {
        const text = s.textContent || '';
        if (text.includes('var ytInitialPlayerResponse =')) {
          const start = text.indexOf('{');
          const end = text.lastIndexOf('}');
          if (start !== -1 && end > start) {
            const parsed = JSON.parse(text.slice(start, end + 1));
            const vd = parsed?.videoDetails;
            const currentId = getWatchVideoId();
            if (vd && (!currentId || vd.videoId === currentId) && typeof vd.shortDescription === 'string') {
              return {
                title: vd.title || document.title.replace(/ - YouTube$/, ''),
                description: vd.shortDescription,
              };
            }
          }
        }
      }
    } catch {
      // Fall through to live DOM extraction
    }

    const titleEl =
      document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
      document.querySelector('h1.title yt-formatted-string');
    const title = (titleEl?.textContent || document.title.replace(/ - YouTube$/, '')).trim();

    const descContainer = getDescriptionContainer();
    let description = '';
    if (descContainer) {
      const clone = descContainer.cloneNode(true);
      clone.querySelectorAll('a[href]').forEach((a) => {
        const resolvedUrl = resolveAnchorUrl(a);
        if (resolvedUrl && !resolvedUrl.startsWith('https://www.youtube.com/hashtag/')) {
          a.textContent = resolvedUrl;
        }
      });
      description = (clone.innerText || clone.textContent || '').trim();
    }

    return { title, description };
  }

  function locateLinkOnWatchPage({ searchTerms, normalizedUrl, occurrenceIndex = 0 }) {
    // Expand collapsed description box automatically if "...more" button is visible
    const expandBtn = document.querySelector('#description-inline-expander #expand');
    if (expandBtn && expandBtn.offsetParent !== null) {
      expandBtn.click();
    }

    const container = getDescriptionContainer();
    if (!container) {
      return { ok: false, error: 'Could not locate the description area on this YouTube page.' };
    }

    const targets = new Set(
      [...(searchTerms || []), normalizedUrl]
        .filter(Boolean)
        .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    );

    const matchingAnchors = [];
    container.querySelectorAll('a[href]').forEach((a) => {
      const resolved = resolveAnchorUrl(a).trim().replace(/\/+$/, '').toLowerCase();
      const text = (a.textContent || '').trim().replace(/\/+$/, '').toLowerCase();
      if (targets.has(resolved) || targets.has(text)) {
        matchingAnchors.push(a);
      }
    });

    if (matchingAnchors.length === 0) {
      return {
        ok: false,
        error: 'Could not find that link inside the expanded YouTube description.',
      };
    }

    const idx = ((occurrenceIndex % matchingAnchors.length) + matchingAnchors.length) % matchingAnchors.length;
    const anchor = matchingAnchors[idx];

    anchor.scrollIntoView({ behavior: 'smooth', block: 'center' });

    clearTimeout(watchHighlightTimer);
    document.querySelectorAll('[data-linkup-highlight="true"]').forEach((el) => {
      el.style.outline = '';
      el.style.backgroundColor = '';
      el.style.borderRadius = '';
      el.removeAttribute('data-linkup-highlight');
    });

    anchor.setAttribute('data-linkup-highlight', 'true');
    anchor.style.outline = '2px solid #ff3b3b';
    anchor.style.backgroundColor = 'rgba(255, 59, 59, 0.22)';
    anchor.style.borderRadius = '4px';

    watchHighlightTimer = setTimeout(() => {
      anchor.style.outline = '';
      anchor.style.backgroundColor = '';
      anchor.style.borderRadius = '';
      anchor.removeAttribute('data-linkup-highlight');
    }, 3600);

    return { ok: true, matchIndex: idx, totalMatches: matchingAnchors.length };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === 'READ_VIDEO_DESCRIPTION') {
      const videoId = getWatchVideoId();
      if (!videoId) {
        sendResponse({
          ok: false,
          source: 'watch',
          error: 'Open a YouTube video watch page or YouTube Studio Details page to scan its description.',
        });
        return false;
      }

      const { title, description } = extractDescriptionFromWatchDom();
      sendResponse({
        ok: true,
        source: 'watch',
        editable: false,
        videoId,
        title,
        description,
        studioEditUrl: `https://studio.youtube.com/video/${videoId}/edit`,
      });
      return false;
    }

    if (message.type === 'LOCATE_LINK_INSTANCE') {
      const res = locateLinkOnWatchPage(message);
      sendResponse(res);
      return false;
    }

    return false;
  });
})();
