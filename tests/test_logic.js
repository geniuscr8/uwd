const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '\n       ', e.message); }
}

// ── Load content.js in a sandbox and expose internals (test-only injection) ──
function loadContent(config) {
  let src = fs.readFileSync('content.js', 'utf8');
  const marker = '})();';
  const idx = src.lastIndexOf(marker);
  src = src.slice(0, idx) +
    'globalThis.__T = { WebsiteDownloader, relativeHref, capName, addSuffix, withSuffix, hashString, encodeCssUrl, bytesToBase64, base64ToBytes, charsetOf, pathOf, safeDecode };\n' +
    src.slice(idx);
  const ctx = {
    window: { location: { href: 'https://example.com/start/page?x=1#top' } },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage() {} } },
    document: {},
    console,
    URL, TextEncoder, TextDecoder, atob, btoa, AbortController, Promise, setTimeout, clearTimeout,
    Uint8Array, JSON, Math, Date, Set, Map, RegExp, Error, Array, Object, String, Number,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const T = ctx.__T;
  const d = new T.WebsiteDownloader();
  d.config = Object.assign({ CREATE_FOLDER_STRUCTURE: true, FILE_SIZE_LIMIT_MB: 10 }, config || {});
  d.baseUrl = new URL('https://example.com/');
  return { T, d, ctx };
}

const { T, d } = loadContent();

console.log('\n[relativeHref]');
t('sibling folder goes up one', () => assert.strictEqual(T.relativeHref('about/index.html', 'assets/style.css'), '../assets/style.css'));
t('root page to nested asset', () => assert.strictEqual(T.relativeHref('index.html', 'assets/a.css'), 'assets/a.css'));
t('same folder', () => assert.strictEqual(T.relativeHref('a/b/c.html', 'a/b/d.css'), 'd.css'));
t('deep to shallow', () => assert.strictEqual(T.relativeHref('a/x/y.html', 'a/z.png'), '../z.png'));
t('encodes spaces in names', () => assert.strictEqual(T.relativeHref('index.html', 'assets/my file.css'), 'assets/my%20file.css'));

console.log('\n[urlToLocalPath / allocatePath — folder structure ON]');
t('site root -> index.html', () => assert.strictEqual(d.urlToLocalPath('https://example.com/', 'text/html', true), 'index.html'));
t('trailing slash -> folder/index.html', () => assert.strictEqual(d.urlToLocalPath('https://example.com/about/', 'text/html', true), 'about/index.html'));
t('bare path -> .html file', () => assert.strictEqual(d.urlToLocalPath('https://example.com/about', 'text/html', true), 'about.html'));
t('.php page saved as .php.html', () => assert.strictEqual(d.urlToLocalPath('https://example.com/page.php', 'text/html', true), 'page.php.html'));
t('query strings do not collide', () => {
  const a = d.urlToLocalPath('https://example.com/search?q=a', 'text/html', true);
  const b = d.urlToLocalPath('https://example.com/search?q=b', 'text/html', true);
  assert.notStrictEqual(a, b);
  assert.ok(a.endsWith('.html'));
});
t('asset keeps folders under assets/', () => assert.strictEqual(
  d.urlToLocalPath('https://cdn.example.com/x/y/style.css', 'text/css', false), 'assets/x/y/style.css'));
t('extensionless JSON gets extension from MIME', () => assert.strictEqual(
  d.urlToLocalPath('https://example.com/api/data', 'application/json', false), 'assets/api/data.json'));
t('percent-encoded names are decoded', () => assert.strictEqual(
  d.urlToLocalPath('https://example.com/my%20docs/a.pdf', 'application/pdf', false), 'assets/my docs/a.pdf'));

console.log('\n[folder structure OFF = flat]');
const flat = { config: { CREATE_FOLDER_STRUCTURE: false } };
t('flat asset goes to assets/<name>', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: false };
  assert.strictEqual(dd.urlToLocalPath('https://example.com/css/a.css', 'text/css', false), 'assets/a.css');
});
t('flat page goes to root', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: false };
  assert.strictEqual(dd.urlToLocalPath('https://example.com/blog/post/', 'text/html', true), 'index.html'.replace('index', 'index'));
});

console.log('\n[collision handling]');
t('same leaf name from two folders gets -2', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: false };
  const p1 = dd.allocatePath('https://example.com/a/logo.png', 'image/png', false);
  const p2 = dd.allocatePath('https://example.com/b/logo.png', 'image/png', false);
  assert.strictEqual(p1, 'assets/logo.png');
  assert.strictEqual(p2, 'assets/logo-2.png');
});
t('same URL always returns the same path', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: true };
  const a = dd.allocatePath('https://example.com/x.js', 'text/javascript', false);
  const b = dd.allocatePath('https://example.com/x.js', 'text/javascript', false);
  assert.strictEqual(a, b);
});
t('collision check is case-insensitive', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: true };
  dd.allocatePath('https://example.com/Logo.png', 'image/png', false);
  const p2 = dd.allocatePath('https://example.com/logo.png', 'image/png', false);
  assert.notStrictEqual(p2.toLowerCase(), 'assets/logo.png');
});

console.log('\n[getFileExtension — host must not count as an extension]');
t('host TLD is not treated as extension', () => assert.strictEqual(d.getFileExtension('https://cdn.example.com/', undefined), 'bin'));
t('path extension is used', () => assert.strictEqual(d.getFileExtension('https://x.com/a/b.WOFF2?v=1', ''), 'woff2'));
t('MIME fallback', () => assert.strictEqual(d.getFileExtension('https://x.com/a', 'image/svg+xml; charset=utf-8'), 'svg'));

console.log('\n[normalizeUrl — skips non-fetchable references]');
t('data: URI rejected', () => assert.strictEqual(d.normalizeUrl('data:image/png;base64,AAAA', 'https://example.com/'), null));
t('javascript: rejected', () => assert.strictEqual(d.normalizeUrl('javascript:void(0)', 'https://example.com/'), null));
t('fragment-only rejected', () => assert.strictEqual(d.normalizeUrl('#top', 'https://example.com/'), null));
t('fragment stripped from real URL', () => assert.strictEqual(d.normalizeUrl('/p#sec', 'https://example.com/a/'), 'https://example.com/p'));
t('ftp rejected', () => assert.strictEqual(d.normalizeUrl('ftp://x.com/a', 'https://example.com/'), null));
t('null input rejected', () => assert.strictEqual(d.normalizeUrl(null, 'https://example.com/'), null));

console.log('\n[rewriteCss — links inside stylesheets point at saved files]');
t('url() and @import rewritten, data: and unknown URLs handled', () => {
  const dd = new T.WebsiteDownloader();
  dd.config = { CREATE_FOLDER_STRUCTURE: true };
  dd.assets.set('https://example.com/css/reset.css', { localPath: 'assets/css/reset.css' });
  dd.assets.set('https://example.com/img/bg.png', { localPath: 'assets/img/bg.png' });
  const css = `@import "../css/reset.css";\nbody{background:url(../img/bg.png)}\n@font-face{src:url('data:font/woff;base64,AAA')}\np{background:url("https://other.com/x.png")}`;
  const out = dd.rewriteCss(css, 'https://example.com/css/main.css', 'assets/css/main.css');
  assert.ok(out.includes('@import "reset.css"'), 'import: ' + out);
  assert.ok(out.includes('url(../img/bg.png)'), 'bg: ' + out);
  assert.ok(out.includes("url('data:font/woff;base64,AAA')"), 'data uri untouched');
  assert.ok(out.includes('url("https://other.com/x.png")'), 'external stays absolute');
});
t('fragment url(#id) left alone', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: true };
  assert.strictEqual(dd.rewriteCss('a{filter:url(#f)}', 'https://example.com/', 'index.html'), 'a{filter:url(#f)}');
});
t('mapped page from a CSS in a sub-folder gets ../', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: true };
  dd.assets.set('https://example.com/a.woff2', { localPath: 'assets/a.woff2' });
  const out = dd.rewriteCss('@font-face{src:url(/a.woff2)}', 'https://example.com/deep/x.css', 'assets/deep/x.css');
  assert.ok(out.includes('url(../a.woff2)'), out);
});
t('quoted url() with parentheses is rewritten and escaped', () => {
  const dd = new T.WebsiteDownloader(); dd.config = { CREATE_FOLDER_STRUCTURE: true };
  dd.assets.set('https://example.com/f(1).png', { localPath: 'assets/f(1).png' });
  const out = dd.rewriteCss('a{background:url("/f(1).png")}', 'https://example.com/', 'index.html');
  assert.ok(out.includes('url("assets/f%281%29.png")'), out);
});

console.log('\n[isHtmlResource — linked PDFs/images are not parsed as pages]');
t('text/html is a page', () => assert.ok(d.isHtmlResource({ contentType: 'text/html; charset=utf-8', data: new Uint8Array() })));
t('application/pdf is not a page', () => assert.ok(!d.isHtmlResource({ contentType: 'application/pdf', data: new Uint8Array() })));
t('image/png is not a page', () => assert.ok(!d.isHtmlResource({ contentType: 'image/png', data: new Uint8Array() })));
t('no content-type + <!doctype html> sniffed as page', () => assert.ok(d.isHtmlResource({ contentType: '', data: new TextEncoder().encode('<!DOCTYPE html><html>') })));
t('no content-type + binary not a page', () => assert.ok(!d.isHtmlResource({ contentType: '', data: new Uint8Array([0x89,0x50,0x4e,0x47]) })));

console.log('\n[base64 / charset / small helpers]');
t('base64 round-trip across chunk boundary (300 KB)', () => {
  const big = new Uint8Array(300000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
  const back = T.base64ToBytes(T.bytesToBase64(big));
  assert.strictEqual(back.length, big.length);
  assert.ok(back.every((v, i) => v === big[i]));
});
t('charsetOf parses header', () => assert.strictEqual(T.charsetOf('text/html; charset="ISO-8859-1"'), 'ISO-8859-1'));
t('charsetOf null when absent', () => assert.strictEqual(T.charsetOf('text/html'), null));
t('capName keeps extension on very long names', () => {
  const name = 'a'.repeat(300) + '.json';
  const out = T.capName(name);
  assert.ok(out.length <= 120 && out.endsWith('.json'), out.length + ' ' + out.slice(-8));
});
t('hashString is deterministic and differs for different input', () => {
  assert.strictEqual(T.hashString('?q=1'), T.hashString('?q=1'));
  assert.notStrictEqual(T.hashString('?q=1'), T.hashString('?q=2'));
});
t('zipFilename adds .zip and strips a typed one', () => {
  const dd = new T.WebsiteDownloader();
  dd.config = { ZIP_FILENAME: 'mysite.zip' }; dd.baseUrl = new URL('https://example.com/');
  assert.strictEqual(dd.zipFilename(), 'mysite.zip');
  dd.config = { ZIP_FILENAME: 'mysite' };
  assert.strictEqual(dd.zipFilename(), 'mysite.zip');
});
t('re-injection guard: second load is a no-op (no redeclaration error)', () => {
  const src = fs.readFileSync('content.js', 'utf8');
  const ctx = { window: { location: { href: 'https://e.com/' } }, chrome: { runtime: { onMessage: { addListener() {} }, sendMessage() {} } }, console, URL, TextEncoder, TextDecoder, atob, btoa, AbortController };
  ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(src, ctx);
  vm.runInContext(src, ctx); // second injection on same "page" must not throw
  assert.ok(true);
});

console.log(`\ncontent.js: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
