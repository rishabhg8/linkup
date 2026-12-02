import { extractLinksFromDescription, normalizeUrl } from './url-extractor.js';

/**
 * Safely replaces links in a description using exact extracted link boundaries
 * so adjacent text, timestamps, and other URLs are never corrupted.
 *
 * @param {string} description
 * @param {Record<string, string>} replacementsMap - Map of normalizedUrl (or raw link) -> newUrl
 * @returns {{ updatedDescription: string, changeCount: number, changes: Array<{line: number, oldUrl: string, newUrl: string}> }}
 */
export function applyLinkReplacements(description, replacementsMap) {
  if (!description || !replacementsMap) {
    return { updatedDescription: description || '', changeCount: 0, changes: [] };
  }

  const occurrences = extractLinksFromDescription(description);
  if (occurrences.length === 0) {
    return { updatedDescription: description, changeCount: 0, changes: [] };
  }

  // Build normalized lookup table
  const lookup = new Map();
  for (const [oldKey, newVal] of Object.entries(replacementsMap)) {
    if (!newVal || !newVal.trim()) continue;
    lookup.set(oldKey, newVal.trim());
    const norm = normalizeUrl(oldKey);
    if (norm) lookup.set(norm, newVal.trim());
  }

  const edits = [];
  for (const occ of occurrences) {
    const replacement = lookup.get(occ.raw) ?? lookup.get(occ.normalizedUrl);
    if (replacement && replacement !== occ.raw) {
      edits.push({ ...occ, newUrl: replacement });
    }
  }

  if (edits.length === 0) {
    return { updatedDescription: description, changeCount: 0, changes: [] };
  }

  // Apply from back to front so character offsets stay valid
  edits.sort((a, b) => b.start - a.start);
  let updated = description;
  for (const edit of edits) {
    updated = updated.slice(0, edit.start) + edit.newUrl + updated.slice(edit.end);
  }

  // Return changes in top-to-bottom order
  edits.reverse();
  return {
    updatedDescription: updated,
    changeCount: edits.length,
    changes: edits.map((e) => ({
      line: e.line,
      oldUrl: e.raw,
      newUrl: e.newUrl,
    })),
  };
}

/**
 * Produces a concise line-by-line diff showing only changed lines.
 * @param {string} before
 * @param {string} after
 * @returns {Array<{ line: number, before: string, after: string }>}
 */
export function computeChangedLinesDiff(before, after) {
  const beforeLines = (before || '').split(/\r?\n/);
  const afterLines = (after || '').split(/\r?\n/);
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  const diff = [];

  for (let i = 0; i < maxLen; i++) {
    const b = beforeLines[i] ?? '';
    const a = afterLines[i] ?? '';
    if (b !== a) {
      diff.push({ line: i + 1, before: b, after: a });
    }
  }
  return diff;
}
