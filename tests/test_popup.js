// Popup tests: the real popup.js runs against a stub DOM built from the real popup.html.
// Element ids, classes, input types, select defaults and textarea defaults are parsed from the markup,
// so the tests see the same starting state a user does.

const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const HTML = fs.readFileSync('popup.html', 'utf8');
const JS = fs.readFileSync('popup.js', 'utf8');

let pass = 0, fail = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const tick = (ms = 8) => new Promise(r => setTimeout(r, ms));

// ── Stub DOM ─────────────────────────────────────────────────────────────────

class El {
  constructor(tag = 'div', init = {}) {
    this.tagName = tag.toUpperCase();
    this.id = init.id || '';
    this.type = init.type || '';
    this.value = init.value ?? '';
    this.checked = !!init.checked;
    this.disabled = false;
    this.src = '';
    this.title = '';
    this.style = {};
    this.dataset = init.dataset || {};
    this.children = [];
    this.listeners = {};
    this._text = init.text || '';
    this.firstChild = init.firstText !== undefined ? { nodeValue: init.firstText } : null;
    const classes = new Set((init.className || '').split(/\s+/).filter(Boolean));
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force;
        on ? classes.add(c) : classes.delete(c);
        return on;
      }
    };
    this._classes = classes;
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); this.classList = this._mkList(); }
  _mkList() {
    const c = this._classes;
    return {
      add: (x) => c.add(x), remove: (x) => c.delete(x), contains: (x) => c.has(x),
      toggle: (x, f) => { const on = f === undefined ? !c.has(x) : !!f; on ? c.add(x) : c.delete(x); return on; }
    };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); if (v === '') this.children = []; }
  addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
  fire(ev) { (this.listeners[ev] || []).forEach(fn => fn({ target: this })); }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { cs.forEach(c => this.children.push(c)); }
  remove() {}
  click() { this.fire('click'); }
}

// Parse the real markup into elements keyed by id, plus the class-based lists the popup queries
function buildDocumentFromHtml(html) {
  const byId = {};
  const lists = { '.tab-btn': [], '.panel': [], '.preset': [] };

  // Element tags carrying an id
  const idRe = /<(\w+)\b([^>]*?)\bid="([^"]+)"([^>]*)>/g;
  let m;
  while ((m = idRe.exec(html)) !== null) {
    const [, tag, pre, id, post] = m;
    const attrs = pre + ' ' + post;
    const cls = (attrs.match(/class="([^"]*)"/) || [])[1] || '';
    const type = (attrs.match(/type="([^"]*)"/) || [])[1] || '';
    const valueAttr = (attrs.match(/\bvalue="([^"]*)"/) || [])[1];
    const init = { id, type, className: cls, checked: /\bchecked\b/.test(attrs) };

    if (tag === 'input') {
      init.value = type === 'checkbox' ? '' : (valueAttr ?? '');
    }
    if (tag === 'textarea') {
      const tm = html.match(new RegExp(`<textarea[^>]*id="${id}"[^>]*>([\\s\\S]*?)</textarea>`));
      init.value = tm ? tm[1] : '';
    }
    if (tag === 'select') {
      const sm = html.match(new RegExp(`<select[^>]*id="${id}"[^>]*>([\\s\\S]*?)</select>`));
      const opts = sm ? [...sm[1].matchAll(/<option\s+value="([^"]*)"([^>]*)>/g)] : [];
      const sel = opts.find(o => /\bselected\b/.test(o[2])) || opts[0];
      init.value = sel ? sel[1] : '';
    }
    if (!['input', 'select', 'textarea', 'img'].includes(tag)) {
      const cm = html.match(new RegExp(`<${tag}[^>]*id="${id}"[^>]*>([\\s\\S]*?)</${tag}>`));
      if (cm) init.text = cm[1].replace(/<[^>]+>/g, '').trim();
    }
    if (id === 'folder-structure-label') {
      init.firstText = 'Preserve folder structure (ZIP only)';
    }
    byId[id] = new El(tag, init);
  }

  // Lists used by class selectors
  for (const mm of html.matchAll(/<button class="tab-btn( active)?" data-tab="([^"]+)"/g)) {
    lists['.tab-btn'].push(new El('button', { className: mm[1] ? 'tab-btn active' : 'tab-btn', dataset: { tab: mm[2] } }));
  }
  for (const mm of html.matchAll(/<section class="panel( active)?" data-tab="([^"]+)"/g)) {
    lists['.panel'].push(new El('section', { className: mm[1] ? 'panel active' : 'panel', dataset: { tab: mm[2] } }));
  }
  for (const mm of html.matchAll(/<button class="preset" data-preset="([^"]+)"/g)) {
    lists['.preset'].push(new El('button', { className: 'preset', dataset: { preset: mm[1] } }));
  }

  return { byId, lists };
}

// Build a fresh popup context for each test
function makeUI(options = {}) {
  const { byId, lists } = buildDocumentFromHtml(HTML);
  // Reuse the real elements for lists so event wiring is consistent
  const docListeners = {};
  const sent = [];
  const runtimeListeners = [];
  const blobs = [];
  const timers = [];
  const storageLocal = Object.assign({}, options.storageLocal || {});
  const sessionStore = Object.assign({}, options.session || {});

  const tab = options.tab === undefined
    ? { id: 42, url: 'https://example.com/docs/guide/page', favIconUrl: 'https://example.com/favicon.ico' }
    : options.tab;
  const cookies = options.cookies || [];
  const cookieSets = [];
  const created = [];

  const document = {
    getElementById: (id) => byId[id] || null,
    querySelectorAll: (sel) => lists[sel] || [],
    querySelector: () => null,
    createElement: (tag) => new El(tag, {}),
    addEventListener(ev, fn) { docListeners[ev] = fn; },
  };

  const chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: storageLocal[key] }),
        set: async (obj) => { Object.assign(storageLocal, obj); },
      },
      session: {
        get: async (key) => ({ [key]: sessionStore[key] }),
        set: async (obj) => { Object.assign(sessionStore, obj); },
        remove: async (key) => { delete sessionStore[key]; },
      }
    },
    tabs: {
      query: async () => (tab ? [tab] : []),
      create: (o) => { created.push(o); },
    },
    cookies: {
      getAll: async () => cookies,
      set: async (o) => { cookieSets.push(o); },
    },
    runtime: {
      sendMessage: (m) => { sent.push(m); return Promise.resolve(); },
      onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
    },
  };

  const ctx = {
    document, chrome, console,
    Blob: class { constructor(parts, o) { blobs.push({ parts, opts: o }); this.parts = parts; } },
    URL: Object.assign(URL, {
      createObjectURL: () => 'blob:test',
      revokeObjectURL: () => {},
    }),
    setTimeout: (fn, ms, ...a) => (ms >= 1000 ? 0 : setTimeout(fn, ms, ...a)),
    clearTimeout: () => {},
    setInterval: () => 0,       // never keep the test process alive
    clearInterval: () => {},
    JSON, Math, Promise, Set, Map, Array, Object, String, Number, Error, RegExp, Date, parseInt, Boolean,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(JS.replace(/document\.addEventListener\('DOMContentLoaded'[^\n]*\n/, ''), ctx);

  // Construct the UI exactly as DOMContentLoaded would, and return the handle
  const ui = vm.runInContext('new DownloaderUI()', ctx);

  return {
    ui, byId, sent, runtimeListeners, blobs, storageLocal, sessionStore, cookieSets, created,
    fire: (msg) => runtimeListeners.forEach(fn => fn(msg)),
    click: (id) => byId[id].fire('click'),
    change: (id) => byId[id].fire('change'),
    input: (id) => byId[id].fire('input'),
    ctx,
  };
}

// Make a UI and wait for its async start-up (settings, site, restore) to finish
async function ready(options) {
  const h = makeUI(options);
  await tick(20);
  return h;
}

const txt = (h, id) => h.byId[id].textContent;
const visible = (h, id) => !h.byId[id].classList.contains('hidden');

// ── Tests ────────────────────────────────────────────────────────────────────

t('every element popup.js looks up exists in popup.html', () => {
  const ids = new Set([...HTML.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const used = [...JS.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]);
  const missing = [...new Set(used)].filter(id => !ids.has(id));
  assert.deepStrictEqual(missing, []);
});

t('starts with the run and result panels hidden and the Crawl tab open', async () => {
  const h = await ready();
  assert.ok(!visible(h, 'run-card'));
  assert.ok(!visible(h, 'result-card'));
  assert.strictEqual(h.byId['start-download'].textContent.includes('Download site'), true);
});

t('site card shows the host, favicon and a session status', async () => {
  const h = await ready({ cookies: [{ name: 'sessionid' }, { name: 'theme' }] });
  assert.strictEqual(txt(h, 'site-host'), 'example.com');
  assert.strictEqual(h.byId['site-icon'].src, 'https://example.com/favicon.ico');
  assert.ok(visible(h, 'site-icon'));
  assert.strictEqual(txt(h, 'session-pill'), 'Session found');
  assert.ok(h.byId['session-pill'].classList.contains('ok'));
});

t('no cookies shows "No session" with a warning style', async () => {
  const h = await ready({ cookies: [] });
  assert.strictEqual(txt(h, 'session-pill'), 'No session');
  assert.ok(h.byId['session-pill'].classList.contains('warn'));
});

t('a page with cookies but no session-looking name is not called "signed in"', async () => {
  const h = await ready({ cookies: [{ name: 'theme' }] });
  assert.strictEqual(txt(h, 'session-pill'), '1 cookie');
});

t('the Start button sends a complete config for the current tab', async () => {
  const h = await ready();
  h.byId['max-pages'].value = '25';
  h.click('start-download');
  await tick();
  const msg = h.sent.find(m => m.type === 'start_download');
  assert.ok(msg);
  assert.strictEqual(msg.tabId, 42);
  assert.strictEqual(msg.url, 'https://example.com/docs/guide/page');
  assert.strictEqual(msg.config.MAX_PAGES, 25);
  assert.strictEqual(msg.config.MAX_DEPTH, 1);
  assert.strictEqual(msg.config.USE_SITEMAP, true);
  assert.strictEqual(msg.config.SKIP_PATTERNS, 'logout, log-out, signout, sign-out, sign_out');
  assert.strictEqual(msg.config.USE_COOKIES, true);
  assert.strictEqual(msg.config.RENDER_WAIT_MS, 2000);
});

t('starting shows the run panel and disables Start', async () => {
  const h = await ready();
  h.click('start-download');
  await tick();
  assert.ok(visible(h, 'run-card'));
  assert.strictEqual(h.byId['start-download'].disabled, true);
});

t('a second Start while running is ignored', async () => {
  const h = await ready();
  h.click('start-download');
  await tick();
  h.click('start-download');
  await tick();
  assert.strictEqual(h.sent.filter(m => m.type === 'start_download').length, 1);
});

t('an invalid extra-headers JSON blocks the run and opens the Session tab', async () => {
  const h = await ready();
  h.byId['custom-headers'].value = '{not json';
  h.click('start-download');
  await tick();
  assert.strictEqual(h.sent.filter(m => m.type === 'start_download').length, 0);
  assert.ok(h.byId['custom-headers'].style.borderColor);
});

t('valid extra headers pass through to the config', async () => {
  const h = await ready();
  h.byId['custom-headers'].value = '{"Authorization":"Bearer t"}';
  h.click('start-download');
  await tick();
  const msg = h.sent.find(m => m.type === 'start_download');
  assert.strictEqual(msg.config.CUSTOM_HEADERS, '{"Authorization":"Bearer t"}');
});

t('proxy on with a bad URL is blocked', async () => {
  const h = await ready();
  h.byId['use-proxy'].checked = true;
  h.byId['server-url'].value = 'not a url';
  h.click('start-download');
  await tick();
  assert.strictEqual(h.sent.filter(m => m.type === 'start_download').length, 0);
});

t('Stop sends a stop request and shows "Stopping…"', async () => {
  const h = await ready();
  h.click('start-download');
  await tick();
  h.click('stop-download');
  assert.deepStrictEqual({ ...h.sent.find(m => m.type === 'control_download') }, { type: 'control_download', action: 'stop' });
  assert.strictEqual(txt(h, 'stop-download'), 'Stopping…');
  assert.strictEqual(h.byId['stop-download'].disabled, true);
});

t('Cancel needs a second click (armed state), then sends cancel', async () => {
  const h = await ready();
  h.click('start-download');
  await tick();
  h.click('cancel-download');
  assert.ok(h.byId['cancel-download'].classList.contains('armed'));
  assert.strictEqual(h.sent.filter(m => m.type === 'control_download').length, 0, 'first click must not cancel');
  h.click('cancel-download');
  const msg = h.sent.find(m => m.type === 'control_download');
  assert.strictEqual(msg.action, 'cancel');
});

t('progress updates the run panel: percent, counts and phase', async () => {
  const h = await ready();
  h.click('start-download');
  await tick();
  h.fire({ type: 'progress', status: 'Crawling… 12 pages, 30 files', progress: 37, pages: 12, found: 40, assets: 30, errors: 2 });
  assert.strictEqual(txt(h, 'run-percent'), '37%');
  assert.strictEqual(txt(h, 'run-pages'), '12');
  assert.strictEqual(txt(h, 'run-found'), '40');
  assert.strictEqual(txt(h, 'run-assets'), '30');
  assert.strictEqual(txt(h, 'run-errors'), '2');
  assert.strictEqual(txt(h, 'run-phase'), 'Crawling… 12 pages, 30 files');
});

t('completion hides the run panel, re-enables Start and shows a result', async () => {
  const h = await ready();
  h.click('start-download');
  await tick();
  h.fire({ type: 'complete', pages: 8, assets: 20, errors: 0, time: 12, files: [], cancelled: false, stopped: false,
           errorList: [], loginPages: [], loginRedirects: [], sitemapCount: 2 });
  assert.ok(!visible(h, 'run-card'));
  assert.ok(visible(h, 'result-card'));
  assert.strictEqual(txt(h, 'result-title'), '✅ Download complete');
  assert.ok(txt(h, 'result-summary').includes('8 pages'));
  assert.ok(txt(h, 'result-summary').includes('20 files'));
  assert.strictEqual(h.byId['start-download'].disabled, false);
});

t('a session that expired mid-crawl produces a sign-in warning', async () => {
  const h = await ready();
  h.fire({ type: 'complete', pages: 3, assets: 0, errors: 0, time: 1, files: [], cancelled: false, stopped: false,
           errorList: [], loginPages: [], loginRedirects: ['https://example.com/private', 'https://example.com/x'], sitemapCount: 0 });
  assert.ok(visible(h, 'result-warnings'));
  assert.ok(h.byId['result-warnings'].children[0].textContent.includes('2 pages redirected to a sign-in page'));
});

t('pages with a sign-in form are flagged too', async () => {
  const h = await ready();
  h.fire({ type: 'complete', pages: 1, assets: 0, errors: 0, time: 1, files: [], cancelled: false, stopped: false,
           errorList: [], loginPages: ['https://example.com/account'], loginRedirects: [], sitemapCount: 0 });
  assert.ok(h.byId['result-warnings'].children[0].textContent.includes('sign-in form'));
});

t('errors are hidden behind a toggle and listed when opened', async () => {
  const h = await ready();
  h.fire({ type: 'complete', pages: 2, assets: 0, errors: 2, time: 1, files: [], cancelled: false, stopped: false,
           errorList: [{ url: 'https://example.com/a', error: 'HTTP 404' }, { url: 'https://example.com/b', error: 'Timed out after 30000 ms' }],
           loginPages: [], loginRedirects: [], sitemapCount: 0 });
  assert.ok(visible(h, 'toggle-errors'));
  assert.strictEqual(txt(h, 'toggle-errors'), 'Show 2 errors');
  assert.ok(!visible(h, 'error-list'));
  h.click('toggle-errors');
  assert.ok(visible(h, 'error-list'));
  assert.strictEqual(h.byId['error-list'].children.length, 2);
  assert.strictEqual(h.byId['error-list'].children[0].children[1].textContent, 'HTTP 404');
});

t('a cancelled run says nothing was saved and offers no files', async () => {
  const h = await ready();
  h.fire({ type: 'complete', pages: 0, assets: 0, errors: 0, time: 0, files: [], cancelled: true, stopped: false,
           errorList: [], loginPages: [], loginRedirects: [], sitemapCount: 0 });
  assert.strictEqual(txt(h, 'result-title'), 'Cancelled');
  assert.strictEqual(txt(h, 'result-summary'), 'Nothing was saved.');
  assert.ok(!visible(h, 'skip-zip-download'));
});

t('a stopped run says so and keeps what was saved', async () => {
  const h = await ready();
  h.fire({ type: 'complete', pages: 4, assets: 1, errors: 0, time: 3, files: [], cancelled: false, stopped: true,
           errorList: [], loginPages: [], loginRedirects: [], sitemapCount: 0 });
  assert.ok(txt(h, 'result-title').includes('Stopped'));
  assert.ok(txt(h, 'result-summary').includes('4 pages'));
});

t('an error event shows the failure message in the result panel', async () => {
  const h = await ready();
  h.click('start-download');
  await tick();
  h.fire({ type: 'error', error: 'Cannot access a chrome:// URL' });
  assert.strictEqual(txt(h, 'result-title'), '❌ Download failed');
  assert.strictEqual(txt(h, 'result-summary'), 'Cannot access a chrome:// URL');
  assert.ok(!visible(h, 'run-card'));
});

t('individual-files mode offers to save the collected files', async () => {
  const h = await ready();
  h.fire({ type: 'complete', pages: 1, assets: 1, errors: 0, time: 1, cancelled: false, stopped: false,
           errorList: [], loginPages: [], loginRedirects: [], sitemapCount: 0,
           files: [{ filename: 'index.html', contentType: 'text/html', base64: 'PGgxPg==' },
                   { filename: 'assets/a.css', contentType: 'text/css', base64: 'Ym9keXt9' }] });
  assert.ok(visible(h, 'skip-zip-download'));
  assert.strictEqual(txt(h, 'skip-zip-download'), 'Save 2 files individually');
  h.click('skip-zip-download');
  const msg = h.sent.find(m => m.type === 'download_individual');
  assert.strictEqual(msg.files.length, 2);
});

t('restore: a fresh run in progress is shown again when the popup reopens', async () => {
  const now = Date.now();
  const h = await ready({ session: { uwdRun: { state: 'running', phase: 'Crawling…', progress: 50, pages: 5, found: 10, assets: 3, errors: 0, startedAt: now - 5000, updatedAt: now } } });
  assert.ok(visible(h, 'run-card'));
  assert.strictEqual(txt(h, 'run-percent'), '50%');
  assert.strictEqual(h.byId['start-download'].disabled, true);
});

t('restore: a run with no progress for two minutes is reported as interrupted', async () => {
  const now = Date.now();
  const h = await ready({ session: { uwdRun: { state: 'running', progress: 10, updatedAt: now - 5 * 60 * 1000, startedAt: now - 6 * 60 * 1000 } } });
  assert.ok(!visible(h, 'run-card'));
  assert.ok(visible(h, 'result-card'));
  assert.ok(txt(h, 'result-summary').includes('No progress'));
});

t('restore: a finished run shows its summary until dismissed', async () => {
  const h = await ready({ session: { uwdRun: { state: 'finished', summary: { pages: 9, assets: 2, errors: 0, time: 4, cancelled: false, stopped: false, errorList: [], loginPages: [], loginRedirects: [], sitemapCount: 0 } } } });
  assert.ok(visible(h, 'result-card'));
  assert.ok(txt(h, 'result-summary').includes('9 pages'));
  h.click('dismiss-result');
  await tick();
  assert.ok(!visible(h, 'result-card'));
  assert.strictEqual(h.sessionStore.uwdRun, undefined);
});

t('presets fill in the crawl controls and remember them', async () => {
  const h = await ready();
  const preset = h.ctx.document.querySelectorAll('.preset').find(b => b.dataset.preset === 'full');
  preset.fire('click');
  await tick();
  assert.strictEqual(h.byId['max-depth'].value, '5');
  assert.strictEqual(h.byId['max-pages'].value, '300');
  assert.strictEqual(h.byId['use-sitemap'].checked, true);
  assert.strictEqual(h.byId['dynamic-content'].checked, false);
  assert.strictEqual(h.byId['path-prefix'].value, '');
  assert.strictEqual(h.storageLocal.downloader_settings['max-depth'], '5');
  assert.ok(h.ctx.document.querySelectorAll('.preset').find(b => b.dataset.preset === 'full').classList.contains('active'));
});

t('the "This section" preset limits the crawl to the current folder', async () => {
  const h = await ready({ tab: { id: 1, url: 'https://example.com/docs/guide/page' } });
  h.ctx.document.querySelectorAll('.preset').find(b => b.dataset.preset === 'section').fire('click');
  await tick();
  assert.strictEqual(h.byId['path-prefix'].value, '/docs/guide/');
});

t('the "This section" preset on the home page covers the whole site', async () => {
  const h = await ready({ tab: { id: 1, url: 'https://example.com/' } });
  h.ctx.document.querySelectorAll('.preset').find(b => b.dataset.preset === 'section').fire('click');
  await tick();
  assert.strictEqual(h.byId['path-prefix'].value, '');
});

t('the Signed-in preset turns on the session and JavaScript rendering', async () => {
  const h = await ready();
  h.ctx.document.querySelectorAll('.preset').find(b => b.dataset.preset === 'signedin').fire('click');
  await tick();
  assert.strictEqual(h.byId['dynamic-content'].checked, true);
  assert.strictEqual(h.byId['use-cookies'].checked, true);
});

t('max-pages slider label updates while dragging and caps at 500', async () => {
  const h = await ready();
  h.byId['max-pages'].value = '42';
  h.input('max-pages');
  assert.strictEqual(txt(h, 'max-pages-label'), '42 pages');
  h.byId['max-pages'].value = '500';
  h.input('max-pages');
  assert.strictEqual(txt(h, 'max-pages-label'), '500 (maximum)');
});

t('output preview reflects ZIP mode and the chosen name', async () => {
  const h = await ready();
  assert.ok(txt(h, 'output-preview').startsWith('→ ') && txt(h, 'output-preview').endsWith('.zip'));
  h.byId['zip-filename'].value = 'my:site.zip';
  h.input('zip-filename');
  assert.strictEqual(txt(h, 'output-preview'), '→ my_site.zip');
  h.byId['zip-mode'].checked = false;
  h.change('zip-mode');
  assert.ok(txt(h, 'output-preview').includes('individual files'));
});

t('folder-structure label follows the ZIP toggle without overwriting its hint', async () => {
  const h = await ready();
  h.byId['zip-mode'].checked = false;
  h.change('zip-mode');
  assert.strictEqual(h.byId['folder-structure-label'].firstChild.nodeValue, 'Preserve folder structure (individual files)');
});

t('cookie import adds each pair to the browser for this site and clears the box', async () => {
  const h = await ready({ tab: { id: 1, url: 'https://example.com/a' } });
  h.byId['import-cookies'].value = 'sessionid=abc123; csrftoken=x=y';
  h.click('apply-cookies');
  await tick();
  assert.strictEqual(h.cookieSets.length, 2);
  assert.deepStrictEqual({ ...h.cookieSets[0] }, { url: 'https://example.com', name: 'sessionid', value: 'abc123', path: '/', secure: true });
  assert.strictEqual(h.cookieSets[1].value, 'x=y', 'values may contain =');
  assert.strictEqual(h.byId['import-cookies'].value, '');
});

t('cookie import on https sets secure cookies', async () => {
  const h = await ready({ tab: { id: 1, url: 'https://example.com/a' } });
  h.byId['import-cookies'].value = 'a=1';
  h.click('apply-cookies');
  await tick();
  assert.strictEqual(h.cookieSets[0].secure, true);
});

t('cookie import with nothing valid reports an error and sets nothing', async () => {
  const h = await ready();
  h.byId['import-cookies'].value = 'justaword';
  h.click('apply-cookies');
  await tick();
  assert.strictEqual(h.cookieSets.length, 0);
  assert.ok(visible(h, 'notification-bar'));
});

t('open-login opens the current page in a new tab', async () => {
  const h = await ready({ tab: { id: 1, url: 'https://example.com/login' } });
  h.click('open-login');
  assert.deepStrictEqual({ ...h.created[0] }, { url: 'https://example.com/login' });
});

t('settings saved earlier are restored when the popup opens', async () => {
  const h = await ready({ storageLocal: { downloader_settings: { 'max-depth': '3', 'max-pages': '77', 'use-sitemap': false, 'path-prefix': '/x/' } } });
  assert.strictEqual(h.byId['max-depth'].value, '3');
  assert.strictEqual(h.byId['max-pages'].value, '77');
  assert.strictEqual(h.byId['use-sitemap'].checked, false);
  assert.strictEqual(h.byId['path-prefix'].value, '/x/');
  assert.strictEqual(txt(h, 'max-pages-label'), '77 pages');
});

t('the import-cookies box is never saved to settings', async () => {
  const h = await ready();
  h.byId['import-cookies'].value = 'sessionid=secret';
  h.change('max-depth');
  await tick();
  const saved = h.storageLocal.downloader_settings;
  assert.ok(!('import-cookies' in saved));
  assert.ok(!JSON.stringify(saved).includes('secret'));
});

t('the PHP proxy download contains the private-address guard and verifies SSL', async () => {
  const h = await ready();
  h.click('generate-php-btn');
  assert.strictEqual(h.blobs.length, 1);
  const php = h.blobs[0].parts[0];
  assert.ok(php.startsWith('<?php'));
  assert.ok(php.includes('FILTER_FLAG_NO_PRIV_RANGE'));
  assert.ok(php.includes('CURLOPT_SSL_VERIFYPEER  => true'));
  assert.ok(php.trimEnd().endsWith('?>'));
  const count = (s, ch) => s.split(ch).length - 1;
  assert.strictEqual(count(php, '{'), count(php, '}'));
  assert.strictEqual(count(php, '('), count(php, ')'));
});

t('ticking "Download the PHP script" downloads it straight away', async () => {
  const h = await ready();
  h.byId['generate-php'].checked = true;
  h.change('generate-php');
  assert.strictEqual(h.blobs.length, 1);
});

t('the proxy URL from the Proxy tab is sent as PROXY_URL when the proxy is on', async () => {
  const h = await ready();
  h.byId['use-proxy'].checked = true;
  h.byId['server-url'].value = 'https://me.example/p.php';
  h.click('start-download');
  await tick();
  const msg = h.sent.find(m => m.type === 'start_download');
  assert.strictEqual(msg.config.PROXY_URL, 'https://me.example/p.php');
  assert.strictEqual(msg.config.USE_PROXY, true);
});

t('the footer Start button is disabled when the active tab is not a web page', async () => {
  const h = await ready({ tab: { id: 1, url: 'chrome://extensions' } });
  assert.strictEqual(h.byId['start-download'].disabled, true);
  assert.ok(txt(h, 'site-host').includes('Open a website'));
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  PASS', name); }
    catch (e) { fail++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(`\npopup: ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})();
