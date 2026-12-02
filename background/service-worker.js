import { extractLinksFromDescription, groupExtractedLinks } from '../lib/url-extractor.js';
import { checkUrlsBatch, probeUrl } from '../lib/link-checker.js';
import { getSettings } from '../lib/storage.js';

// Open Side Panel directly when clicking the toolbar icon
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.warn('sidePanel.setPanelBehavior error:', err));

function broadcastMessage(payload) {
  chrome.runtime.sendMessage(payload).catch(() => {
    // Side panel may not be open; ignore receiving-end error
  });
}

async function handleCheckDescriptionLinks({ description, requestId }) {
  const settings = await getSettings();
  const occurrences = extractLinksFromDescription(description);
  const grouped = groupExtractedLinks(occurrences);
  const uniqueUrls = grouped.map((g) => g.normalizedUrl);

  if (uniqueUrls.length === 0) {
    return {
      ok: true,
      totalOccurrences: 0,
      uniqueCount: 0,
      items: [],
    };
  }

  const resultsMap = await checkUrlsBatch(
    uniqueUrls,
    {
      concurrency: settings.concurrency,
      timeoutMs: settings.timeoutMs,
      checkWayback: settings.checkWayback,
      checkYouTubeDead: settings.checkYouTubeDead,
      treatHttpAsWarning: settings.treatHttpAsWarning,
    },
    (progress) => {
      broadcastMessage({
        type: 'SCAN_PROGRESS',
        requestId,
        completed: progress.completed,
        total: progress.total,
        currentUrl: progress.url,
      });
    }
  );

  const items = grouped.map((g) => {
    const check = resultsMap.get(g.normalizedUrl);
    return {
      normalizedUrl: g.normalizedUrl,
      rawVariants: g.rawVariants,
      occurrences: g.occurrences,
      ...check,
    };
  });

  return {
    ok: true,
    totalOccurrences: occurrences.length,
    uniqueCount: uniqueUrls.length,
    items,
  };
}

async function handleVerifySingleUrl({ url }) {
  const settings = await getSettings();
  const result = await probeUrl(url, {
    timeoutMs: Math.min(settings.timeoutMs || 10000, 10000),
    checkYouTubeDead: settings.checkYouTubeDead,
    treatHttpAsWarning: false,
  });
  return { ok: true, result };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    switch (message.type) {
      case 'OPEN_SIDE_PANEL': {
        if (sender.tab?.id) {
          await chrome.sidePanel.open({ tabId: sender.tab.id });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'CHECK_DESCRIPTION_LINKS': {
        const res = await handleCheckDescriptionLinks(message);
        sendResponse(res);
        break;
      }

      case 'VERIFY_SINGLE_URL': {
        const res = await handleVerifySingleUrl(message);
        sendResponse(res);
        break;
      }

      default:
        sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
    }
  })().catch((err) => {
    console.error('[linkup SW Error]', message.type, err);
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true; // keep message channel open for async response
});
