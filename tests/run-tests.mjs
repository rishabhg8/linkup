import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  collectScanOriginPatterns,
  extractLinksFromDescription,
  groupExtractedLinks,
  isMeaningfulRedirect,
  normalizeUrl,
  urlToOriginPattern,
} from '../lib/url-extractor.js';
import {
  applyLinkReplacements,
  computeChangedLinesDiff,
} from '../lib/replacer.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('Running linkup unit & privacy tests...\n');

test('extracts https, http, and bare www URLs with accurate line numbers', () => {
  const desc = [
    '0:00 Intro',
    'Check out my gear: https://example.com/camera?ref=yt.',
    'Docs (see https://en.wikipedia.org/wiki/Link_(disambiguation)) and www.mysite.org/store!',
    'Old HTTP link: http://legacy.example.org/promo, thanks!',
    'Email me at creator@example.com (not a URL)',
  ].join('\n');

  const links = extractLinksFromDescription(desc);
  assert.equal(links.length, 4);

  assert.equal(links[0].raw, 'https://example.com/camera?ref=yt');
  assert.equal(links[0].line, 2);

  assert.equal(links[1].raw, 'https://en.wikipedia.org/wiki/Link_(disambiguation)');
  assert.equal(links[1].line, 3);

  assert.equal(links[2].raw, 'www.mysite.org/store');
  assert.equal(links[2].normalizedUrl, 'https://www.mysite.org/store');
  assert.equal(links[2].line, 3);

  assert.equal(links[3].raw, 'http://legacy.example.org/promo');
  assert.equal(links[3].line, 4);
});

test('groups duplicate URLs across occurrences', () => {
  const desc = 'First: https://shop.test/item\nSecond: https://shop.test/item\nThird: www.shop.test/item';
  const occs = extractLinksFromDescription(desc);
  const grouped = groupExtractedLinks(occs);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].occurrences.length, 2);
});

test('computes minimal scoped Chrome origin patterns without third-party archive.org by default', () => {
  assert.equal(urlToOriginPattern('https://shop.example.com:8443/p/1?a=b#c'), 'https://shop.example.com/*');
  assert.equal(urlToOriginPattern('javascript:alert(1)'), null);

  const originsDefault = collectScanOriginPatterns(
    ['https://a.example.com/1', 'https://a.example.com/2', 'http://legacy.example.org/x'],
    { checkWayback: false }
  );
  assert.deepEqual(originsDefault, [
    'https://a.example.com/*',
    'http://legacy.example.org/*',
    'https://legacy.example.org/*',
  ]);

  const originsWithWayback = collectScanOriginPatterns(['https://a.example.com/1'], {
    checkWayback: true,
  });
  assert.deepEqual(originsWithWayback, ['https://a.example.com/*', 'https://archive.org/*']);
});

test('detects meaningful redirects vs trivial trailing slash differences', () => {
  assert.equal(isMeaningfulRedirect('https://example.com', 'https://example.com/'), false);
  assert.equal(isMeaningfulRedirect('http://example.com/a', 'https://example.com/a'), true);
  assert.equal(isMeaningfulRedirect('https://bit.ly/abc', 'https://newsite.com/landing'), true);
  assert.equal(isMeaningfulRedirect('https://example.com/old', 'https://example.com/new'), true);
});

test('applies multiple link replacements without corrupting text, punctuation, or timestamps', () => {
  const desc = [
    '0:00 Intro',
    'Sponsor: https://old.example/deal.',
    'Also check (https://old.example/deal) and www.old-merch.com/hoodie!',
    'Keep untouched: https://healthy.example/ok',
  ].join('\n');

  const { updatedDescription, changeCount, changes } = applyLinkReplacements(desc, {
    'https://old.example/deal': 'https://new.example/deal-2026',
    'https://www.old-merch.com/hoodie': 'https://new-merch.com/hoodie',
  });

  assert.equal(changeCount, 3);
  assert.equal(changes.length, 3);
  assert.equal(
    updatedDescription,
    [
      '0:00 Intro',
      'Sponsor: https://new.example/deal-2026.',
      'Also check (https://new.example/deal-2026) and https://new-merch.com/hoodie!',
      'Keep untouched: https://healthy.example/ok',
    ].join('\n')
  );

  const diff = computeChangedLinesDiff(desc, updatedDescription);
  assert.equal(diff.length, 2);
  assert.equal(diff[0].line, 2);
  assert.equal(diff[1].line, 3);
});

test('normalizeUrl rejects non-http protocols and malformed hosts', () => {
  assert.equal(normalizeUrl('javascript:alert(1)'), null);
  assert.equal(normalizeUrl('not-a-url'), null);
  assert.equal(normalizeUrl('https://valid.example.com/a'), 'https://valid.example.com/a');
});

test('manifest.json enforces strict privacy (no tabs, no history, no broad install host_permissions)', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'linkup');

  // Must NEVER request browsing-history-triggering permissions or broad install-time host access
  assert.ok(!manifest.permissions.includes('tabs'), 'Must not request "tabs" permission');
  assert.ok(!manifest.permissions.includes('history'), 'Must not request "history" permission');
  assert.ok(!manifest.permissions.includes('identity'), 'Must not request "identity" permission');
  assert.ok(!manifest.host_permissions, 'Must not declare broad install-time host_permissions');
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*', 'http://*/*']);

  // Verify all referenced files exist
  assert.ok(fs.existsSync(path.join(root, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(root, manifest.side_panel.default_path)));
  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(root, iconPath)), `Missing icon: ${iconPath}`);
  }
  for (const cs of manifest.content_scripts) {
    for (const f of [...(cs.js || []), ...(cs.css || [])]) {
      assert.ok(fs.existsSync(path.join(root, f)), `Missing content script file: ${f}`);
    }
  }
});

test('link-checker enforces cookie-free, referrer-free fetches', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const checkerSrc = fs.readFileSync(path.join(root, 'lib/link-checker.js'), 'utf8');
  assert.ok(checkerSrc.includes("credentials: 'omit'"), 'Must omit cookies on link checks');
  assert.ok(checkerSrc.includes("referrerPolicy: 'no-referrer'"), 'Must omit Referer header');
});

console.log(`\n${passed} tests passed!`);
