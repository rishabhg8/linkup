# linkup — Minimal, Privacy-First Link Checker for YouTube Creators

A zero-build Chrome Extension (Manifest V3) that helps YouTubers verify every link in their video descriptions, jump directly to broken link instances without scrolling, and swap dead or redirected URLs with working ones right inside **YouTube Studio**.

## Privacy-First Design

Built specifically so YouTube creators can trust it completely:

- **No "Read your browsing history" warning**: Does **not** request the `tabs` or `history` permissions and cannot read URLs or titles of non-YouTube tabs.
- **No "All websites" install permission**: Only accesses `studio.youtube.com` and `www.youtube.com` at install time.
- **Scoped, auto-revoked link checks**: Uses `optional_host_permissions` to request access **only for the exact domains inside the description you scan**, and automatically revokes those temporary permissions as soon as the scan finishes.
- **Zero cookies or Referer sent**: Every link check runs with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`.
- **Zero data stored or transmitted**: No analytics, no backend servers, and no saved descriptions or URLs. See [PRIVACY.md](PRIVACY.md).

## Features

- **YouTube Studio Live Mode (Zero Setup)**: Open any video edit page on `studio.youtube.com`, click **linkup** (or the toolbar icon), verify every link, preview a line-by-line diff, and inject fixed links directly into YouTube Studio's description box.
- **Instant "Find Next Instance" Jump**: Click **Locate / Find Next** on any link — or use the **Find next (↑ / ↓)** stepper — to land directly on the exact link in YouTube Studio, YouTube Watch, or pasted text with a visual spotlight highlight and native selection.
- **Smart Link Verification & Suggestions**:
  - Detects **deleted or private YouTube videos** linked in descriptions via YouTube oEmbed.
  - Distinguishes **Broken** links (404, 410, 5xx, DNS/timeout) from **Redirects**, **Warnings** (403/429 bot shields or plain HTTP), and **OK (200)** links.
  - Suggests resolved redirect destinations, verified `HTTP → HTTPS` upgrades, and optional (opt-in) Wayback Machine archive snapshots.
  - **Live Verify Button**: Check any replacement URL before swapping it in.
- **Ultra-Minimal UI**: Clean monochrome hairline design with automatic light & dark mode support.

## Install in Chrome (Unpacked — Zero Build Step)

1. Open Chrome and navigate to `chrome://extensions/`.
2. Enable **Developer mode** (top-right corner).
3. Click **Load unpacked** and select this folder (`yt-fixer`).
4. Pin **linkup** to your toolbar and click its icon to open the Side Panel.

## Packaging for Chrome Web Store

Run from this folder in PowerShell to create a clean release ZIP:

```powershell
Compress-Archive -Path manifest.json,icons,background,content,lib,sidepanel -DestinationPath linkup-v1.0.0.zip -Force
```

## Running Unit & Privacy Tests

```bash
node tests/run-tests.mjs
```
