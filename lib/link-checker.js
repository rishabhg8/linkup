import { isMeaningfulRedirect, normalizeUrl, urlToOriginPattern } from './url-extractor.js';

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CONCURRENCY = 6;
const MAX_REDIRECT_HOPS = 5;

// Status codes often returned by WAFs / anti-bot shields rather than truly dead links
const BOT_WARNING_STATUSES = new Set([401, 403, 405, 406, 429, 999]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Privacy-hardened fetch wrapper:
 * - credentials: 'omit' -> NEVER sends browser cookies or HTTP auth headers
 * - referrerPolicy: 'no-referrer' -> NEVER leaks Referer headers
 * - cache: 'no-store' -> avoids writing probed URLs to HTTP cache
 */
async function privacyFetch(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function hasHostPermission(url) {
  if (typeof chrome === 'undefined' || !chrome.permissions?.contains) {
    return true;
  }
  const pattern = urlToOriginPattern(url);
  if (!pattern) return false;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

function isYouTubeVideoUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be' && u.pathname.length > 1) return true;
    if (
      (host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com') &&
      ((u.pathname === '/watch' && u.searchParams.has('v')) || u.pathname.startsWith('/shorts/'))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function checkYouTubeOEmbed(url, timeoutMs) {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
  const resp = await privacyFetch(oembedUrl, { method: 'GET', redirect: 'follow' }, timeoutMs);
  if (resp.ok) {
    let title = '';
    try {
      const data = await resp.json();
      title = data?.title || '';
    } catch {
      // ignore json parse issue
    }
    return { ok: true, status: 200, title };
  }
  if (resp.status === 404 || resp.status === 400) {
    return { ok: false, status: 404, reason: 'YouTube video unavailable or deleted' };
  }
  if (resp.status === 401 || resp.status === 403) {
    return { ok: false, status: resp.status, reason: 'YouTube video is private or embed-restricted' };
  }
  return null;
}

/**
 * Optional (opt-in only) lookup on archive.org for a working archived snapshot.
 */
export async function lookupWaybackSnapshot(url, timeoutMs = 6000) {
  try {
    const api = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`;
    if (!(await hasHostPermission(api))) return null;
    const resp = await privacyFetch(api, { method: 'GET', redirect: 'follow' }, timeoutMs);
    if (!resp.ok) return null;
    const data = await resp.json();
    const closest = data?.archived_snapshots?.closest;
    if (closest?.available && closest?.url) {
      const ts = closest.timestamp || '';
      const dateStr =
        ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : '';
      return {
        url: closest.url.replace(/^http:\/\//i, 'https://'),
        date: dateStr,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Performs a single cookie-free HTTP hop (HEAD with GET fallback on method rejection).
 */
async function singleHopProbe(url, timeoutMs) {
  let response = null;
  let lastError = null;

  try {
    response = await privacyFetch(url, { method: 'HEAD', redirect: 'manual' }, timeoutMs);
    if (
      response.status === 405 ||
      response.status === 403 ||
      response.status === 400 ||
      response.status === 501 ||
      response.status === 404
    ) {
      try {
        const getResp = await privacyFetch(url, { method: 'GET', redirect: 'manual' }, timeoutMs);
        if (getResp.body && typeof getResp.body.cancel === 'function') {
          getResp.body.cancel().catch(() => {});
        }
        response = getResp;
      } catch (getErr) {
        lastError = getErr;
      }
    }
  } catch (headErr) {
    lastError = headErr;
    try {
      const getResp = await privacyFetch(url, { method: 'GET', redirect: 'manual' }, timeoutMs);
      if (getResp.body && typeof getResp.body.cancel === 'function') {
        getResp.body.cancel().catch(() => {});
      }
      response = getResp;
      lastError = null;
    } catch (getErr) {
      lastError = getErr;
    }
  }

  return { response, error: lastError };
}

/**
 * Probes a URL with strict privacy (no cookies, no referrer, scoped permissions)
 * and controlled redirect following.
 */
export async function probeUrl(url, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const checkYouTubeDead = options.checkYouTubeDead !== false;
  const startedAt = Date.now();

  const normalized = normalizeUrl(url);
  if (!normalized) {
    return {
      url,
      category: 'broken',
      httpStatus: 0,
      statusLabel: 'Invalid URL',
      finalUrl: url,
      redirected: false,
      latencyMs: 0,
      error: 'Malformed URL',
    };
  }

  // Special check for YouTube video links via YouTube oEmbed
  if (checkYouTubeDead && isYouTubeVideoUrl(normalized)) {
    try {
      const yt = await checkYouTubeOEmbed(normalized, timeoutMs);
      if (yt) {
        const latencyMs = Date.now() - startedAt;
        if (yt.ok) {
          return {
            url: normalized,
            category: 'ok',
            httpStatus: 200,
            statusLabel: '200 OK',
            finalUrl: normalized,
            redirected: false,
            latencyMs,
            note: yt.title ? `Video: ${yt.title}` : undefined,
          };
        }
        return {
          url: normalized,
          category: yt.status === 404 ? 'broken' : 'warning',
          httpStatus: yt.status,
          statusLabel: yt.status === 404 ? 'Unavailable Video' : `Restricted (${yt.status})`,
          finalUrl: normalized,
          redirected: false,
          latencyMs,
          error: yt.reason,
        };
      }
    } catch {
      // Fall through to standard HTTP probe
    }
  }

  // Ensure permission exists for the initial domain (unless skipped)
  if (!(await hasHostPermission(normalized))) {
    return {
      url: normalized,
      category: 'warning',
      httpStatus: 0,
      statusLabel: 'Permission needed',
      finalUrl: normalized,
      redirected: false,
      latencyMs: Date.now() - startedAt,
      error: 'Site access was not granted — scan again or verify manually',
    };
  }

  let currentUrl = normalized;
  let lastResponse = null;
  let lastError = null;
  let redirected = false;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const { response, error } = await singleHopProbe(currentUrl, timeoutMs);
    lastResponse = response;
    lastError = error;

    if (!response) break;

    // Handle redirect responses manually so we never silently probe ungranted third-party hosts
    if (REDIRECT_STATUSES.has(response.status)) {
      const locationHeader = response.headers.get('location');
      if (!locationHeader) break;

      let nextUrl = null;
      try {
        nextUrl = new URL(locationHeader, currentUrl).href;
      } catch {
        break;
      }

      redirected = isMeaningfulRedirect(normalized, nextUrl);
      currentUrl = nextUrl;

      // Follow next hop only if we already have permission for its origin
      if (hop < MAX_REDIRECT_HOPS && (await hasHostPermission(nextUrl))) {
        continue;
      }

      // Cross-origin redirect to a new domain not requested in this scan: report target cleanly!
      return {
        url: normalized,
        category: 'redirect',
        httpStatus: response.status,
        statusLabel: `Redirect (${response.status})`,
        finalUrl: nextUrl,
        redirected: true,
        latencyMs: Date.now() - startedAt,
        note: 'Redirects to another domain — click Verify to confirm destination',
      };
    }

    break;
  }

  const latencyMs = Date.now() - startedAt;

  if (!lastResponse) {
    const isTimeout = lastError?.name === 'AbortError';
    return {
      url: normalized,
      category: 'broken',
      httpStatus: 0,
      statusLabel: isTimeout ? 'Timed Out' : 'Unreachable',
      finalUrl: currentUrl,
      redirected,
      latencyMs,
      error: isTimeout
        ? `No response within ${Math.round(timeoutMs / 1000)}s`
        : lastError?.message || 'Network or DNS error',
    };
  }

  const status = lastResponse.status;
  const finalUrl = currentUrl;
  const meaningfulRedirect = redirected || isMeaningfulRedirect(normalized, finalUrl);

  if (status >= 200 && status < 300) {
    if (meaningfulRedirect) {
      return {
        url: normalized,
        category: 'redirect',
        httpStatus: status,
        statusLabel: `Redirect (${status})`,
        finalUrl,
        redirected: true,
        latencyMs,
      };
    }
    if (options.treatHttpAsWarning && normalized.startsWith('http://')) {
      return {
        url: normalized,
        category: 'warning',
        httpStatus: status,
        statusLabel: 'Insecure HTTP',
        finalUrl,
        redirected: false,
        latencyMs,
        note: 'Uses unencrypted http://',
      };
    }
    return {
      url: normalized,
      category: 'ok',
      httpStatus: status,
      statusLabel: `${status} OK`,
      finalUrl,
      redirected: false,
      latencyMs,
    };
  }

  if (BOT_WARNING_STATUSES.has(status)) {
    return {
      url: normalized,
      category: 'warning',
      httpStatus: status,
      statusLabel: status === 429 ? '429 Rate-Limited' : `${status} Access Blocked`,
      finalUrl,
      redirected: meaningfulRedirect,
      latencyMs,
      error: 'Site may block automated checks — verify manually in a tab',
    };
  }

  return {
    url: normalized,
    category: 'broken',
    httpStatus: status,
    statusLabel: `${status} ${status === 404 ? 'Not Found' : status === 410 ? 'Gone' : 'Error'}`,
    finalUrl,
    redirected: meaningfulRedirect,
    latencyMs,
    error: `Server returned HTTP ${status}`,
  };
}

/**
 * Generates ranked smart replacement suggestions for a checked link.
 */
export async function buildSuggestionsForResult(result, { checkWayback = false, timeoutMs = 6000 } = {}) {
  const suggestions = [];
  const seenUrls = new Set([result.url]);

  const addSuggestion = (type, label, url, detail = '') => {
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    suggestions.push({ type, label, url, detail });
  };

  // 1. Resolved Redirect Destination
  if (
    result.redirected &&
    result.finalUrl &&
    ((result.httpStatus >= 200 && result.httpStatus < 300) || REDIRECT_STATUSES.has(result.httpStatus))
  ) {
    addSuggestion(
      'redirect',
      'Use Final URL',
      result.finalUrl,
      'Resolved redirect destination'
    );
  }

  // 2. HTTP -> HTTPS upgrade check (only if https:// on same domain is permitted)
  if (result.url.startsWith('http://')) {
    const httpsCandidate = result.url.replace(/^http:\/\//i, 'https://');
    if (!seenUrls.has(httpsCandidate) && (await hasHostPermission(httpsCandidate))) {
      try {
        const probe = await probeUrl(httpsCandidate, {
          timeoutMs: Math.min(timeoutMs, 5000),
          checkYouTubeDead: false,
        });
        if (probe.category === 'ok' || probe.category === 'redirect') {
          addSuggestion(
            'https',
            'Upgrade to HTTPS',
            probe.finalUrl || httpsCandidate,
            `Verified (${probe.httpStatus})`
          );
        }
      } catch {
        // ignore failed https probe
      }
    }
  }

  // 3. Opt-in Wayback Machine snapshot for broken links
  if (checkWayback && result.category === 'broken') {
    const snapshot = await lookupWaybackSnapshot(result.url, Math.min(timeoutMs, 6000));
    if (snapshot) {
      addSuggestion(
        'wayback',
        snapshot.date ? `Wayback (${snapshot.date})` : 'Wayback Archive',
        snapshot.url,
        'Archived working snapshot on archive.org'
      );
    }
  }

  return suggestions;
}

/**
 * Checks a list of unique URLs with bounded concurrency and emits progress callbacks.
 */
export async function checkUrlsBatch(urls, options = {}, onProgress = null) {
  const uniqueUrls = Array.from(new Set(urls));
  const concurrency = Math.max(1, Math.min(12, options.concurrency || DEFAULT_CONCURRENCY));
  const results = new Map();
  let completed = 0;
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < uniqueUrls.length) {
      const idx = nextIndex++;
      const url = uniqueUrls[idx];

      const probe = await probeUrl(url, options);
      const suggestions =
        probe.category !== 'ok'
          ? await buildSuggestionsForResult(probe, {
              checkWayback: options.checkWayback === true,
              timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
            })
          : [];

      results.set(url, { ...probe, suggestions });
      completed++;
      if (typeof onProgress === 'function') {
        onProgress({
          completed,
          total: uniqueUrls.length,
          url,
          result: results.get(url),
        });
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, uniqueUrls.length) }, () => worker());
  await Promise.all(workers);

  return results;
}
