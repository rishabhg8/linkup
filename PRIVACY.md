# Privacy Policy — linkup

**Effective Date:** December 2, 2026

**linkup** is built with strict privacy-by-design for YouTube creators. The extension runs 100% locally in your browser and **does not collect, log, sell, or transmit your personal data, browsing history, YouTube analytics, or video descriptions to any developer server.**

## 1. Data We Do NOT Collect or Access

- **No browsing history**: linkup does not request the Chrome `tabs` or `history` permissions and cannot read URLs or titles from non-YouTube tabs.
- **No broad "all websites" install access**: linkup only runs its content script on `https://studio.youtube.com/*` and `https://www.youtube.com/*`.
- **No cookies or authentication tokens**: Every link verification request is sent with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`, so your cookies, login sessions, and referring page are never sent to checked websites.
- **No analytics, tracking, or telemetry**: There are zero analytics SDKs, crash reporters, remote servers, or external fonts/CDNs.
- **No stored descriptions or link lists**: Video titles, descriptions, and scan results exist only in temporary browser memory while the Side Panel is open and are never written to disk or synced.

## 2. What linkup Does Access (and Why)

1. **Active YouTube Studio / Watch Video Description**
   - When you open linkup on a YouTube Studio video edit page (`studio.youtube.com`) or a YouTube watch page (`www.youtube.com`), linkup reads only that video's title and description field on demand so it can extract URLs, locate link instances, and insert your approved link replacements back into the description field.
   - linkup never reads your YouTube channel analytics, revenue, comments, account credentials, or other tabs.
2. **Temporary Per-Domain Link Verification (`optional_host_permissions`)**
   - When you click **Scan** (or **Verify** on a replacement URL), linkup requests temporary Chrome host permission **only for the exact domains found in that description**.
   - By default (**Auto-revoke site access** enabled), linkup immediately revokes those temporary domain permissions as soon as the scan completes.
3. **Local Preferences (`chrome.storage.local`)**
   - Only your numeric and boolean scanner preferences (concurrency, timeout, auto-revoke toggle, and suggestion toggles) are saved locally on your device.
4. **Optional Third-Party Requests**
   - **YouTube oEmbed (`www.youtube.com/oembed`)**: When enabled (default), checks whether YouTube video links inside your description point to deleted or private videos.
   - **Wayback Machine (`archive.org`)**: **Disabled by default (opt-in only)**. If you turn it on in Settings, broken (404) URLs from your description are checked against the public Wayback Machine availability API to suggest archived snapshots.

## 3. Data Sharing & Retention

Because linkup has no backend servers and stores no user content, no user data is retained or shared with third parties beyond the direct HTTP status checks you initiate to the URLs in your own video description.

## 4. Open Source & Transparency

You can audit the complete, unminified source code of linkup directly in this repository.

## 5. Contact

If you have any privacy questions or concerns, please open an issue on this project's GitHub repository.
