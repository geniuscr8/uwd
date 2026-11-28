const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

let pass = 0, fail = 0;
const tests = [];
function t(name, fn) { tests.push([name, fn]); }

let env_store = null;
function makeEnv(fetchImpl) {
  const env = {
    listeners: [],
    sent: [],        // chrome.runtime.sendMessage calls
    executed: [],    // chrome.scripting.executeScript targets
    tabMessages: [], // chrome.tabs.sendMessage
    downloads: [],   // chrome.downloads.download
    fetchCalls: [],
  };
  const chrome = {
    runtime: {
      onMessage: { addListener(fn) { env.listeners.push(fn); } },
      sendMessage(msg) { env.sent.push(msg); return Promise.resolve(); },
      lastError: undefined,
    },
    scripting: { executeScript: async (o) => { env.executed.push(o.files[0]); } },
    tabs: { sendMessage: async (id, msg) => { env.tabMessages.push(msg); } },
    downloads: { download: async (o) => { env.downloads.push(o); } },
    storage: { session: {
      _data: {},
      async get(key) { return { [key]: this._data[key] }; },
      async set(obj) { Object.assign(this._data, obj); },
      async remove(key) { delete this._data[key]; },
    } },
  };
  env_store = chrome.storage.session;
  const ctx = {
    chrome, console,
    fetch: (url, init) => { env.fetchCalls.push({ url, init }); return fetchImpl(url, init); },
    URL, TextEncoder, TextDecoder, atob, btoa, AbortController, Uint8Array, Promise, setTimeout, clearTimeout,
    Number, String, Object, Array, JSON, Math, Set, Map, Error, RegExp, Date,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('background.js', 'utf8'), ctx);
  env.dispatch = (msg) => new Promise(resolve => {
    let async = false;
    const send = (r) => resolve(r);
    for (const l of env.listeners) {
      const ret = l(msg, {}, send);
      if (ret === true) async = true;
    }
    if (!async) resolve(undefined);
  });
  env.ctx = ctx;
  env.fn = (name) => vm.runInContext(name, ctx);
  return env;
}

function okResponse(body, headers = {}) {
  const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(body);
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? (headers['Content-Type'] ?? 'text/html') : (headers[k] ?? null)) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
}

t('fetch_resource: direct request sends Referer and cookies by default', async () => {
  const env = makeEnv(() => okResponse('hi'));
  const r = await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/x', referrer: 'https://a.com/', headers: {}, options: {} });
  assert.strictEqual(r.success, true);
  const c = env.fetchCalls[0];
  assert.strictEqual(c.url, 'https://a.com/x');
  assert.strictEqual(c.init.credentials, 'include');
  assert.strictEqual(c.init.headers.Referer, 'https://a.com/');
  assert.strictEqual(r.data.contentType, 'text/html');
});

t('fetch_resource: useCookies=false sends credentials omit (setting now honoured)', async () => {
  const env = makeEnv(() => okResponse('hi'));
  await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/x', referrer: 'r', headers: {}, options: { useCookies: false } });
  assert.strictEqual(env.fetchCalls[0].init.credentials, 'omit');
});

t('fetch_resource: custom headers merged into request', async () => {
  const env = makeEnv(() => okResponse('hi'));
  await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/x', referrer: 'r', headers: { Authorization: 'Bearer t' }, options: {} });
  assert.strictEqual(env.fetchCalls[0].init.headers.Authorization, 'Bearer t');
});

t('fetch_resource: proxy routes through PHP with X-Custom- headers and no cookies', async () => {
  const env = makeEnv(() => okResponse('hi'));
  await env.dispatch({
    type: 'fetch_resource', url: 'https://a.com/p?x=1&y=2', referrer: 'r',
    headers: { Authorization: 'Bearer t' },
    options: { proxyUrl: 'https://me.example/proxy.php' }
  });
  const c = env.fetchCalls[0];
  assert.strictEqual(c.url, 'https://me.example/proxy.php?url=' + encodeURIComponent('https://a.com/p?x=1&y=2'));
  assert.strictEqual(c.init.headers['X-Custom-Authorization'], 'Bearer t');
  assert.strictEqual(c.init.headers.Referer, undefined);
  assert.strictEqual(c.init.credentials, 'omit');
});

t('fetch_resource: proxy URL that already has a query string uses &', async () => {
  const env = makeEnv(() => okResponse('hi'));
  await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/', referrer: 'r', headers: {}, options: { proxyUrl: 'https://me.example/p.php?k=1' } });
  assert.ok(env.fetchCalls[0].url.startsWith('https://me.example/p.php?k=1&url='));
});

t('fetch_resource: declared Content-Length over limit is rejected without reading body', async () => {
  let bodyRead = false;
  const env = makeEnv(() => Promise.resolve({
    ok: true, status: 200,
    headers: { get: (k) => (k === 'Content-Length' ? '999999999' : 'application/octet-stream') },
    arrayBuffer: async () => { bodyRead = true; return new ArrayBuffer(0); },
  }));
  const r = await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/big', referrer: 'r', headers: {}, options: { sizeLimitBytes: 1000 } });
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.data.tooLarge, true);
  assert.strictEqual(bodyRead, false, 'body should not be downloaded');
});

t('fetch_resource: body over limit without Content-Length is rejected', async () => {
  const env = makeEnv(() => okResponse(new Uint8Array(5000)));
  const r = await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/b', referrer: 'r', headers: {}, options: { sizeLimitBytes: 1000 } });
  assert.strictEqual(r.data.tooLarge, true);
});

t('fetch_resource: HTTP error reported back to content script', async () => {
  const env = makeEnv(() => Promise.resolve({ ok: false, status: 404, headers: { get: () => null } }));
  const r = await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/missing', referrer: 'r', headers: {}, options: {} });
  assert.strictEqual(r.success, false);
  assert.strictEqual(r.error, 'HTTP 404');
});

t('fetch_resource: stalled request times out (TIMEOUT setting now honoured)', async () => {
  const env = makeEnv((url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  }));
  const r = await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/slow', referrer: 'r', headers: {}, options: { timeoutMs: 50 } });
  assert.strictEqual(r.success, false);
  assert.strictEqual(r.error, 'Timed out after 50 ms');
});

t('start_download: loads jszip from the flat root path (was lib/jszip.min.js)', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'start_download', config: {}, tabId: 7, url: 'https://a.com/' });
  await new Promise(r => setTimeout(r, 250));
  assert.strictEqual(env.executed[0], 'jszip.min.js');
  assert.strictEqual(env.executed[1], 'content.js');
  assert.strictEqual(env.tabMessages[0].type, 'start_crawl');
});

t('content progress/complete/error are NOT re-forwarded (no duplicate popup events)', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'progress', status: 'x', progress: 1 });
  await env.dispatch({ type: 'complete', pages: 1 });
  await env.dispatch({ type: 'error', error: 'boom' });
  assert.strictEqual(env.sent.length, 0, 'background sent: ' + JSON.stringify(env.sent));
});

const wait = (ms = 20) => new Promise(r => setTimeout(r, ms));
const run = (env) => env.ctx.chrome.storage.session._data.uwdRun;

t('fetch_resource: finalUrl reports where a redirect ended up', async () => {
  const env = makeEnv(() => Promise.resolve({
    ok: true, status: 200, url: 'https://a.com/login?next=/x',
    headers: { get: (k) => (k === 'Content-Type' ? 'text/html' : null) },
    arrayBuffer: async () => new TextEncoder().encode('x').buffer,
  }));
  const r = await env.dispatch({ type: 'fetch_resource', url: 'https://a.com/x', referrer: 'r', headers: {}, options: {} });
  assert.strictEqual(r.data.finalUrl, 'https://a.com/login?next=/x');
});

t('start_download records a starting run with the tab id', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'start_download', config: {}, tabId: 9, url: 'https://a.com/' });
  await wait();
  assert.strictEqual(run(env).state, 'starting');
  assert.strictEqual(run(env).tabId, 9);
  assert.strictEqual(run(env).url, 'https://a.com/');
});

t('progress updates the stored run state (so a reopened popup can resume it)', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'start_download', config: {}, tabId: 9, url: 'https://a.com/' });
  await env.dispatch({ type: 'progress', status: 'Crawling…', progress: 42, pages: 5, assets: 9, errors: 1, found: 12 });
  await wait();
  const r = run(env);
  assert.strictEqual(r.state, 'running');
  assert.strictEqual(r.phase, 'Crawling…');
  assert.strictEqual(r.progress, 42);
  assert.strictEqual(r.found, 12);
  assert.strictEqual(r.tabId, 9, 'tabId must survive progress updates');
});

t('complete stores a summary but never the file contents', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'complete', pages: 3, assets: 4, errors: 1, time: 2, cancelled: false, stopped: false,
    errorList: [{ url: 'https://a.com/x', error: 'HTTP 404' }], loginPages: [], loginRedirects: ['https://a.com/p'],
    sitemapCount: 2, files: [{ filename: 'index.html', base64: 'HUGE' }] });
  await wait();
  const r = run(env);
  assert.strictEqual(r.state, 'finished');
  assert.strictEqual(r.summary.pages, 3);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.summary.loginRedirects)), ['https://a.com/p']);
  assert.strictEqual(r.summary.files, undefined);
  assert.ok(!JSON.stringify(r).includes('HUGE'));
});

t('a cancelled or stopped completion is stored with its flag', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'complete', pages: 0, assets: 0, errors: 0, time: 0, cancelled: true, files: [] });
  await wait();
  assert.strictEqual(run(env).summary.cancelled, true);
});

t('events are written in order: progress then complete ends as finished', async () => {
  const env = makeEnv(() => okResponse(''));
  env.dispatch({ type: 'progress', status: 'x', progress: 99, pages: 1, assets: 0, errors: 0, found: 1 });
  env.dispatch({ type: 'complete', pages: 1, assets: 0, errors: 0, time: 1, files: [] });
  await wait(50);
  assert.strictEqual(run(env).state, 'finished');
});

t('error is stored as an error state', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'error', error: 'JSZip library failed to load' });
  await wait();
  assert.strictEqual(run(env).state, 'error');
  assert.strictEqual(run(env).error, 'JSZip library failed to load');
});

t('stop is routed to the crawling tab', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'start_download', config: {}, tabId: 9, url: 'https://a.com/' });
  await wait();
  await env.dispatch({ type: 'control_download', action: 'stop' });
  await wait();
  const msg = env.tabMessages.find(m => m.type === 'control');
  assert.ok(msg, 'no control message reached the tab');
  assert.strictEqual(msg.action, 'stop');
});

t('cancel is routed to the crawling tab', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'start_download', config: {}, tabId: 4, url: 'https://a.com/' });
  await wait();
  await env.dispatch({ type: 'control_download', action: 'cancel' });
  await wait();
  assert.ok(env.tabMessages.some(m => m.type === 'control' && m.action === 'cancel'));
});

t('control after a run has finished is not sent to the tab', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'start_download', config: {}, tabId: 4, url: 'https://a.com/' });
  await wait();
  await env.dispatch({ type: 'complete', pages: 1, assets: 0, errors: 0, time: 1, files: [] });
  await wait();
  await env.dispatch({ type: 'control_download', action: 'stop' });
  await wait();
  assert.ok(!env.tabMessages.some(m => m.type === 'control'));
});

t('control with no run in progress does nothing', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'control_download', action: 'cancel' });
  await wait();
  assert.strictEqual(env.tabMessages.length, 0);
});

t('background-originated errors still reach popup (injection failure path)', async () => {
  const env = makeEnv(() => okResponse(''));
  env.ctx.chrome.scripting.executeScript = async () => { throw new Error('Cannot access a chrome:// URL'); };
  await env.dispatch({ type: 'start_download', config: {}, tabId: 1, url: 'https://a.com/' });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(env.sent.some(m => m.type === 'error' && m.error.includes('chrome://')));
});

t('download_zip: accepts base64 payload (new) as a data URI', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'download_zip', zipBase64: 'UEsFBg==', filename: 'site.zip' });
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(env.downloads[0].url, 'data:application/zip;base64,UEsFBg==');
  assert.strictEqual(env.downloads[0].filename, 'site.zip');
  assert.strictEqual(env.downloads[0].saveAs, true);
});

t('download_zip: legacy byte-array payload still works', async () => {
  const env = makeEnv(() => okResponse(''));
  await env.dispatch({ type: 'download_zip', zipData: [80, 75, 5, 6], filename: 'a.zip' });
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(env.downloads[0].url, 'data:application/zip;base64,UEsFBg==');
});

t('download_individual: base64 files, MIME stripped of charset, no stack overflow on big input', async () => {
  const env = makeEnv(() => okResponse(''));
  const big = new Uint8Array(400000).fill(65);
  await env.dispatch({ type: 'download_individual', files: [
    { filename: 'index.html', contentType: 'text/html; charset=utf-8', base64: 'PGgxPg==' },
    { filename: 'assets/big.bin', contentType: 'application/octet-stream', data: Array.from(big) },
  ]});
  await new Promise(r => setTimeout(r, 600));
  assert.strictEqual(env.downloads.length, 2);
  assert.strictEqual(env.downloads[0].url, 'data:text/html;base64,PGgxPg==');
  assert.ok(env.downloads[1].url.startsWith('data:application/octet-stream;base64,'));
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  PASS', name); }
    catch (e) { fail++; console.log('  FAIL', name, '\n       ', e.message); }
  }
  console.log(`\nbackground.js: ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})();
