/**
 * Extracts URLs from YouTube video descriptions with exact character positions,
 * handling balanced parentheses, trailing punctuation, and bare www. links.
 */

// Matches http(s)://... or standalone www.domain.tld/...
const URL_REGEX = /(?:https?:\/\/|(?<![a-zA-Z0-9@._-])www\.)[^\s<>"'`\u200B-\u200D\uFEFF]+/gi;

const SIMPLE_TRAILING_PUNCT = /[.,;:!?'""’”›»]+$/;

/**
 * Strips trailing punctuation while preserving balanced parentheses/brackets
 * (e.g., https://en.wikipedia.org/wiki/Link_(disambiguation)).
 */
function trimTrailingPunctuation(raw) {
  let s = raw;
  let changed = true;

  while (changed && s.length > 0) {
    changed = false;

    const stripped = s.replace(SIMPLE_TRAILING_PUNCT, '');
    if (stripped !== s) {
      s = stripped;
      changed = true;
    }

    // Balance closing parentheses / square brackets
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['{', '}'],
    ]) {
      while (s.endsWith(close)) {
        const opens = (s.match(new RegExp(`\\${open}`, 'g')) || []).length;
        const closes = (s.match(new RegExp(`\\${close}`, 'g')) || []).length;
        if (closes > opens) {
          s = s.slice(0, -1);
          changed = true;
        } else {
          break;
        }
      }
    }
  }

  return s;
}

/**
 * Normalizes a raw extracted link string to a valid http(s) URL, or returns null if invalid.
 */
export function normalizeUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Extracts every URL occurrence in a video description along with line info and context.
 * @param {string} description
 * @returns {Array<{
 *   raw: string,
 *   normalizedUrl: string,
 *   start: number,
 *   end: number,
 *   line: number,
 *   context: string
 * }>}
 */
export function extractLinksFromDescription(description) {
  if (!description || typeof description !== 'string') return [];

  const results = [];
  const lines = description.split(/\r?\n/);

  // Precompute line start offsets for quick line lookup
  const lineStarts = [];
  let offset = 0;
  for (const lineText of lines) {
    lineStarts.push(offset);
    offset += lineText.length + 1; // approximate for \n; refined below
  }

  // Exact line start computation handling both \r\n and \n
  const exactLineStarts = [0];
  for (let i = 0; i < description.length; i++) {
    if (description[i] === '\n') {
      exactLineStarts.push(i + 1);
    }
  }

  function getLineIndex(pos) {
    let lo = 0;
    let hi = exactLineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (exactLineStarts[mid] <= pos) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi);
  }

  URL_REGEX.lastIndex = 0;
  let match;
  while ((match = URL_REGEX.exec(description)) !== null) {
    const rawMatch = match[0];
    const cleanRaw = trimTrailingPunctuation(rawMatch);
    const normalizedUrl = normalizeUrl(cleanRaw);
    if (!normalizedUrl) continue;

    const start = match.index;
    const end = start + cleanRaw.length;
    const lineIdx = getLineIndex(start);
    const fullLine = (lines[lineIdx] || '').trim();

    // Build a concise surrounding snippet (label before link on same line)
    const context = fullLine.length > 90 ? `${fullLine.slice(0, 87)}...` : fullLine;

    results.push({
      raw: cleanRaw,
      normalizedUrl,
      start,
      end,
      line: lineIdx + 1,
      context,
    });
  }

  return results;
}

/**
 * Groups extracted occurrences by unique normalizedUrl while retaining all raw variants & positions.
 */
export function groupExtractedLinks(occurrences) {
  const map = new Map();
  for (const occ of occurrences) {
    let group = map.get(occ.normalizedUrl);
    if (!group) {
      group = {
        normalizedUrl: occ.normalizedUrl,
        rawVariants: new Set(),
        occurrences: [],
      };
      map.set(occ.normalizedUrl, group);
    }
    group.rawVariants.add(occ.raw);
    group.occurrences.push(occ);
  }
  return Array.from(map.values()).map((g) => ({
    normalizedUrl: g.normalizedUrl,
    rawVariants: Array.from(g.rawVariants),
    occurrences: g.occurrences,
  }));
}

/**
 * Converts an http(s) URL into a Chrome host match pattern (e.g. "https://example.com/*").
 * Strips ports, paths, queries, and hashes. Returns null if invalid.
 */
export function urlToOriginPattern(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return null;
  }
}

/**
 * Computes the minimal set of Chrome origin patterns required to check a list of URLs.
 * - Excludes YouTube origins already declared in manifest content scripts unless needed.
 * - For plain http:// URLs, also includes https:// on the same hostname so HTTPS upgrade checks work.
 * - Only includes https://archive.org/* when Wayback suggestions are explicitly enabled.
 */
export function collectScanOriginPatterns(urls, { checkWayback = false } = {}) {
  const origins = new Set();
  for (const raw of urls || []) {
    const norm = normalizeUrl(raw);
    if (!norm) continue;
    const pattern = urlToOriginPattern(norm);
    if (pattern) origins.add(pattern);
    // For http:// links, also allow testing https:// upgrade on the exact same domain
    if (norm.startsWith('http://')) {
      const httpsPattern = urlToOriginPattern(norm.replace(/^http:\/\//i, 'https://'));
      if (httpsPattern) origins.add(httpsPattern);
    }
  }
  if (checkWayback && origins.size > 0) {
    origins.add('https://archive.org/*');
  }
  return Array.from(origins);
}

/**
 * Helper to check if two URLs are meaningfully different (ignoring only trailing slash on root).
 */
export function isMeaningfulRedirect(originalUrl, finalUrl) {
  try {
    const a = new URL(originalUrl);
    const b = new URL(finalUrl);
    if (a.protocol !== b.protocol) return true;
    if (a.hostname.toLowerCase() !== b.hostname.toLowerCase()) return true;
    const pathA = a.pathname.replace(/\/+$/, '') || '/';
    const pathB = b.pathname.replace(/\/+$/, '') || '/';
    if (pathA !== pathB) return true;
    if (a.search !== b.search) return true;
    return false;
  } catch {
    return originalUrl !== finalUrl;
  }
}
