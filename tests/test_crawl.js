// Integration tests for the v1.3 crawler against a simulated site.
// The DOM is faked (only <a href> is parsed), fetch and chrome.runtime are stubbed,
// so these run in Node. Rendering via iframe needs a real browser and is not covered here.

const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

// Values created inside the vm sandbox have another realm's Array prototype;
// round-trip them through JSON so strict deep equality compares content only.
const plain = (x) => JSON.parse(JSON.stringify(x));
const assertSame = (actual, expected, msg) => assert.deepStrictEqual(plain(actual), expected, msg);

let pass = 0, fail = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

// ── Simulated site ───────────────────────────────────────────────────────────

const ROUTES = {
  'https://site.test/': {
    body: `<html><body><nav>
      <a href="/about">About</a>
      <a href="/logout">Log out</a>
      <a href="https://other.test/x">Partner</a>
      <a href="/account">Account</a>
      <a href="/private">Private</a>
    </nav></body></html>`
  },
  'https://site.test/about': {
    body: `<html><a href="/docs/a">A</a><a href="/contact">Contact</a><a href="/missing">Missing</a></html>`
  },
  'https://site.test/docs/a': { body: '<html>doc a</html>' },
  'https://site.test/docs/b': { body: '<html>doc b</html>' },
  'https://site.test/contact': { body: '<html>contact</html>' },
  'https://site.test/account': {
    body: '<html><form><input type="password" name="pw"></form></html>'
  },
  'https://site.test/private': {
    body: '<html>private</html>',
    finalUrl: 'https://site.test/login?next=/private'
  },
  'https://site.test/sitemap-only': { body: '<html>only in sitemap</html>' },
  'https://site.test/logout': { body: '<html>bye</html>' },
  'https://site.test/sitemap.xml': {
    contentType: 'application/xml',
    body: `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://site.test/pages.xml</loc></sitemap></sitemapindex>`
  },
  'https://site.test/pages.xml': {
    contentType: 'application/xml',
    body: `<?xml version="1.0"?><urlset>
      <url><loc>https://site.test/sitemap-only</loc></url>
      <url><loc>https://site.test/docs/b</loc></url>
      <url><loc>https://site.test/logout</loc></url>
      <url><loc>https://other.test/x</loc></url>
    </urlset>`
  },
  'https://site.test/x.css': { contentType: 'text/css', body: 'body{color:red}' },
};

// ── Environment ──────────────────────────────────────────────────────────────

function loadEnv(opts = {}) {
  const sent = [];
  const fetchLog = [];
  const bgFetchPayloads = [];

  // Background fetches (cross-origin) answered with 3 bytes [1,2,3]
  const chrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener() {} },
      sendMessage(msg, cb) {
        sent.push(msg);
        if (msg.type === 'fetch_resource' && cb) {
          bgFetchPayloads.push(msg);
          setTimeout(() => cb({ success: true, data: { base64: 'AQID', contentType: 'image/png', finalUrl: msg.url, contentLength: 3 } }), 0);
        }
      }
    }
  };

  const fakeFetch = async (url, init) => {
    fetchLog.push({ url, init });
    if (opts.onFetch) opts.onFetch(url);
    const route = ROUTES[url];
    if (!route) {
      return { ok: false, status: 404, url, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const bytes = new TextEncoder().encode(route.body);
    return {
      ok: true, status: 200,
      url: route.finalUrl || url,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? (route.contentType || 'text/html; charset=utf-8') : null) },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    };
  };

  // Fake DOM: understands only "a[href]"-style selectors, which is all the crawl link finder needs
  class FakeDOMParser {
    parseFromString(html) {
      const anchors = [...html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi)]
        .map(m => ({ getAttribute: (n) => (n === 'href' ? m[1] : null) }));
      return {
        documentElement: { outerHTML: html },
        querySelector: () => null,
        querySelectorAll: (sel) => (sel.includes('a[href]') ? anchors : [])
      };
    }
  }

  let src = fs.readFileSync('content.js', 'utf8');
  const marker = '})();';
  const idx = src.lastIndexOf(marker);
  src = src.slice(0, idx) +
    'globalThis.__T = { WebsiteDownloader, parseSkipPatterns, normalizePathPrefix, parseSitemapLocs, isSitemapIndex, looksLikeLoginForm, isLoginRedirect };\n' +
    src.slice(idx);

  const ctx = {
    window: { location: { href: 'https://site.test/' } },
    chrome, console, fetch: fakeFetch,
    DOMParser: FakeDOMParser,
    URL, TextEncoder, TextDecoder, atob, btoa, AbortController,
    Uint8Array, ArrayBuffer, Promise, setTimeout, clearTimeout, setImmediate, clearImmediate, Buffer,
    Math, Date, JSON, Set, Map, Array, Object, String, Number, Error, RegExp, Boolean,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);

  return { T: ctx.__T, sent, fetchLog, bgFetchPayloads, ctx };
}

const BASE = {
  MAX_DEPTH: 2, MAX_PAGES: 50, SAVE_AS_ZIP: false, CREATE_FOLDER_STRUCTURE: true,
  INCLUDE_DYNAMIC_CONTENT: false, MEMORY_OPTIMIZATION: false, CONCURRENT_REQUESTS: 4,
  FILE_SIZE_LIMIT_MB: 10, USE_COOKIES: true, CUSTOM_HEADERS: '', USE_SITEMAP: true,
  PATH_PREFIX: '', TIMEOUT: 5000
};

async function crawl(overrides = {}, envOpts = {}, beforeStart = null) {
  const env = loadEnv(envOpts);
  const d = new env.T.WebsiteDownloader();
  if (envOpts.bindDownloader) envOpts.bindDownloader(d);
  if (beforeStart) beforeStart(d);
  await d.start(Object.assign({}, BASE, overrides), 'https://site.test/');
  const complete = env.sent.find(m => m.type === 'complete');
  const error = env.sent.find(m => m.type === 'error');
  return { env, d, complete, error, files: complete ? complete.files.map(f => f.filename).sort() : [] };
}

// ── Crawl behaviour ──────────────────────────────────────────────────────────

t('full run follows nav links and sitemap, skips logout and other hosts', async () => {
  const r = await crawl();
  assert.ok(!r.error, r.error && r.error.error);
  assertSame(r.files, [
    'about.html', 'account.html', 'contact.html', 'docs/a.html', 'docs/b.html',
    'index.html', 'private.html', 'sitemap-only.html'
  ]);
  assert.ok(!r.files.includes('logout.html'));
});

t('sitemap index is followed and counted', async () => {
  const r = await crawl();
  assert.strictEqual(r.complete.sitemapCount, 2);  // sitemap-only and docs/b; logout and other host are filtered
});

t('sitemap disabled: pages reachable only from the sitemap are not crawled', async () => {
  const r = await crawl({ USE_SITEMAP: false });
  assert.ok(!r.files.includes('docs/b.html'));
  assert.ok(!r.files.includes('sitemap-only.html'));
  assert.ok(r.files.includes('docs/a.html'));  // reachable through /about
});

t('depth 1 stops at the first ring of links', async () => {
  const r = await crawl({ MAX_DEPTH: 1, USE_SITEMAP: false });
  assertSame(r.files, ['about.html', 'account.html', 'index.html', 'private.html']);
});

t('path prefix limits pages to that folder (start page still saved)', async () => {
  const r = await crawl({ PATH_PREFIX: '/docs/' });
  assertSame(r.files, ['docs/b.html', 'index.html']);
});

t('custom skip pattern excludes matching links', async () => {
  const r = await crawl({ SKIP_PATTERNS: 'account, private' });
  assert.ok(!r.files.includes('account.html'));
  assert.ok(!r.files.includes('private.html'));
  assert.ok(r.files.includes('about.html'));
});

t('empty skip list skips nothing (logout is then crawled)', async () => {
  const r = await crawl({ SKIP_PATTERNS: '' });
  assert.ok(r.files.includes('logout.html'));
});

t('maximum pages is respected', async () => {
  const r = await crawl({ MAX_PAGES: 3 });
  assert.strictEqual(r.complete.pages, 3);
});

// ── Session ──────────────────────────────────────────────────────────────────

t('same-origin pages are fetched with the browser session (credentials include)', async () => {
  const r = await crawl();
  const sameOrigin = r.env.fetchLog.filter(f => f.url.startsWith('https://site.test/'));
  assert.ok(sameOrigin.length > 5);
  assert.ok(sameOrigin.every(f => f.init.credentials === 'include'));
});

t('"Use my browser session" off sends no cookies (credentials omit)', async () => {
  const r = await crawl({ USE_COOKIES: false });
  const sameOrigin = r.env.fetchLog.filter(f => f.url.startsWith('https://site.test/'));
  assert.ok(sameOrigin.every(f => f.init.credentials === 'omit'));
});

t('a sign-in form on a crawled page is reported', async () => {
  const r = await crawl();
  assertSame(r.complete.loginPages, ['https://site.test/account']);
});

t('a redirect to a sign-in URL is reported as a possible expired session', async () => {
  const r = await crawl();
  assertSame(r.complete.loginRedirects, ['https://site.test/private']);
});

t('failed pages are listed with their error', async () => {
  const r = await crawl();
  assert.ok(r.complete.errorList.some(e => e.url === 'https://site.test/missing' && e.error === 'HTTP 404'));
  assert.strictEqual(r.complete.errors, r.complete.errorList.length);
});

// ── Stop and cancel ──────────────────────────────────────────────────────────

t('cancel before the crawl starts saves nothing and reports cancelled', async () => {
  const r = await crawl({}, {}, (d) => d.requestControl('cancel'));
  assert.strictEqual(r.complete.cancelled, true);
  assertSame(r.complete.files, []);
  assert.strictEqual(r.complete.pages, 0);
});

t('stop mid-crawl finishes the current page and saves what was collected', async () => {
  let d = null;
  const r = await crawl({}, {
    bindDownloader: (x) => { d = x; },
    onFetch: (url) => { if (url === 'https://site.test/about' && d) d.requestControl('stop'); }
  });
  assert.ok(!r.error);
  assert.strictEqual(r.complete.cancelled, false);
  assert.strictEqual(r.complete.stopped, true);
  assert.ok(r.files.includes('index.html'));
  assert.ok(r.files.includes('about.html'));
  assert.ok(!r.files.includes('docs/a.html'));
});

t('cancel overrides a later stop', async () => {
  const env = loadEnv();
  const d = new env.T.WebsiteDownloader();
  d.requestControl('cancel');
  d.requestControl('stop');
  assert.strictEqual(d.control, 'cancel');
});

t('control requests after completion are ignored', async () => {
  const r = await crawl();
  // d.finished is now true; a late request must not change anything
  r.d.requestControl('cancel');
  assert.strictEqual(r.d.control, null);
});

// ── Transport ────────────────────────────────────────────────────────────────

t('same-origin resource is fetched directly, not through the service worker', async () => {
  const env = loadEnv();
  const d = new env.T.WebsiteDownloader();
  d.config = Object.assign({}, BASE);
  d.baseUrl = new URL('https://site.test/');
  const res = await d.fetchResource('https://site.test/x.css', 'https://site.test/');
  assert.strictEqual(res.contentType, 'text/css');
  assert.strictEqual(env.fetchLog.length, 1);
  assert.ok(!env.sent.some(m => m.type === 'fetch_resource'));
});

t('cross-origin resource goes through the service worker with cookie and proxy options', async () => {
  const env = loadEnv();
  const d = new env.T.WebsiteDownloader();
  d.config = Object.assign({}, BASE, { USE_PROXY: true, PROXY_URL: 'https://me.example/p.php' });
  d.baseUrl = new URL('https://site.test/');
  const res = await d.fetchResource('https://cdn.other.test/a.png', 'https://site.test/');
  assertSame(Array.from(res.data), [1, 2, 3]);
  const msg = env.sent.find(m => m.type === 'fetch_resource');
  assert.ok(msg, 'no fetch_resource message');
  assert.strictEqual(msg.options.proxyUrl, 'https://me.example/p.php');
  assert.strictEqual(msg.options.useCookies, true);
  assert.strictEqual(env.fetchLog.length, 0);
});

t('quiet fetches (sitemap probing) do not add errors', async () => {
  const env = loadEnv();
  const d = new env.T.WebsiteDownloader();
  d.config = Object.assign({}, BASE);
  d.baseUrl = new URL('https://site.test/');
  await d.fetchResource('https://site.test/robots.txt', 'https://site.test/', { quiet: true });
  assert.strictEqual(d.errors.length, 0);
  await d.fetchResource('https://site.test/robots.txt', 'https://site.test/');
  assert.strictEqual(d.errors.length, 1);
});

t('discoverSitemaps reads robots.txt Sitemap lines as well as /sitemap.xml', async () => {
  const env = loadEnv();
  // Make robots.txt advertise a second sitemap that lists only /contact
  ROUTES['https://site.test/robots.txt'] = {
    body: 'User-agent: *\nSitemap: https://site.test/extra.xml\n'
  };
  ROUTES['https://site.test/extra.xml'] = {
    contentType: 'application/xml',
    body: '<urlset><url><loc>https://site.test/contact</loc></url></urlset>'
  };
  try {
    const d = new env.T.WebsiteDownloader();
    d.config = Object.assign({}, BASE);
    d.baseUrl = new URL('https://site.test/');
    const urls = await d.discoverSitemaps();
    assert.ok(urls.includes('https://site.test/contact'));
    assert.ok(urls.includes('https://site.test/sitemap-only'));
  } finally {
    delete ROUTES['https://site.test/robots.txt'];
    delete ROUTES['https://site.test/extra.xml'];
  }
});

// ── ZIP output (real JSZip) ──────────────────────────────────────────────────

t('ZIP output contains only files (no empty folder entries) and the rewritten pages', async () => {
  const env = loadEnv();
  const jszipSrc = fs.readFileSync('jszip.min.js', 'utf8');
  vm.runInContext(jszipSrc, env.ctx);
  env.ctx.JSZip = env.ctx.window.JSZip;     // the UMD bundle exports onto window in this stub
  assert.ok(typeof env.ctx.JSZip === 'function', 'JSZip did not load');

  const d = new env.T.WebsiteDownloader();
  await d.start(Object.assign({}, BASE, { SAVE_AS_ZIP: true, USE_SITEMAP: false, MAX_DEPTH: 1 }), 'https://site.test/');

  const zipMsg = env.sent.find(m => m.type === 'download_zip');
  assert.ok(zipMsg, 'no download_zip message');
  assert.ok(/\.zip$/.test(zipMsg.filename));

  const bytes = Buffer.from(zipMsg.zipBase64, 'base64');
  const zip = await env.ctx.JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files).sort();
  assert.ok(!names.some(n => n.endsWith('/')), 'folder entries present: ' + names.join(', '));
  assert.ok(names.includes('index.html'));
  assert.ok(names.includes('about.html'));
  // Link rewriting needs a real DOM to mutate attributes; it is verified in the
  // browser end-to-end run, where the saved pages are checked on disk.
});

// ── Pure helpers ─────────────────────────────────────────────────────────────

t('parseSkipPatterns: undefined → defaults, empty → none, mixed separators', () => {
  const env = loadEnv();
  const { parseSkipPatterns } = env.T;
  assert.ok(parseSkipPatterns(undefined).includes('logout'));
  assertSame(parseSkipPatterns(''), []);
  assertSame(parseSkipPatterns('A, b\n  C  '), ['a', 'b', 'c']);
});

t('normalizePathPrefix', () => {
  const { normalizePathPrefix } = loadEnv().T;
  assert.strictEqual(normalizePathPrefix(''), '');
  assert.strictEqual(normalizePathPrefix('/'), '');
  assert.strictEqual(normalizePathPrefix('docs/'), '/docs/');
  assert.strictEqual(normalizePathPrefix('  /docs  '), '/docs');
});

t('parseSitemapLocs handles CDATA, whitespace and XML entities', () => {
  const { parseSitemapLocs, isSitemapIndex } = loadEnv().T;
  const xml = '<urlset><url><loc>\n <![CDATA[https://a.test/x?a=1]]>\n</loc></url>' +
              '<url><loc>https://a.test/y?p=1&amp;q=2</loc></url></urlset>';
  assertSame(parseSitemapLocs(xml), ['https://a.test/x?a=1', 'https://a.test/y?p=1&q=2']);
  assert.strictEqual(isSitemapIndex('<sitemapindex><sitemap></sitemap></sitemapindex>'), true);
  assert.strictEqual(isSitemapIndex(xml), false);
});

t('looksLikeLoginForm detects a password field in any attribute order', () => {
  const { looksLikeLoginForm } = loadEnv().T;
  assert.ok(looksLikeLoginForm('<input type="password" name="x">'));
  assert.ok(looksLikeLoginForm("<input name='pw' type='password'>"));
  assert.ok(looksLikeLoginForm('<input type=password>'));
  assert.ok(!looksLikeLoginForm('<input type="text" name="password_hint">'));
  assert.ok(!looksLikeLoginForm('<p>type password here</p>'));
});

t('isLoginRedirect: only when a sign-in URL appears unexpectedly', () => {
  const { isLoginRedirect } = loadEnv().T;
  assert.ok(isLoginRedirect('https://a.test/private', 'https://a.test/login?next=/private'));
  assert.ok(isLoginRedirect('https://a.test/x', 'https://a.test/sign-in'));
  assert.ok(!isLoginRedirect('https://a.test/login', 'https://a.test/login/'));      // asked for it
  assert.ok(!isLoginRedirect('https://a.test/a', 'https://a.test/a'));              // no redirect
  assert.ok(!isLoginRedirect('https://a.test/signup', 'https://a.test/signup/2'));  // not a sign-in page
  assert.ok(!isLoginRedirect('https://a.test/a', 'https://a.test/about'));
});

t('inScope: same origin, path prefix, skip patterns, case-insensitive skip', () => {
  const env = loadEnv();
  const d = new env.T.WebsiteDownloader();
  d.baseUrl = new URL('https://site.test/');
  d.pathPrefix = '/docs/';
  d.skipPatterns = env.T.parseSkipPatterns(undefined);
  assert.strictEqual(d.inScope('https://site.test/docs/x'), true);
  assert.strictEqual(d.inScope('https://site.test/about'), false);
  assert.strictEqual(d.inScope('https://other.test/docs/x'), false);
  d.pathPrefix = '';
  assert.strictEqual(d.inScope('https://site.test/LOGOUT?x=1'), false);
  assert.strictEqual(d.inScope('https://site.test/contact'), true);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  PASS', name); }
    catch (e) { fail++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(`\ncrawl integration: ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})();
