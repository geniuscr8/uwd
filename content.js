// Ultimate Website Downloader - Content Script
//
// Runs inside the tab being downloaded, so it shares the page's origin and
// its cookies. Same-origin requests are made from here (not from the service
// worker), which means they carry the session the user is already signed in with.
//
// Everything is wrapped in an IIFE so repeated injection on the same tab is a no-op.

(() => {
  if (window.__UWD_LOADED__) return;
  window.__UWD_LOADED__ = true;

  const BINARY_SCHEME_RE = /^(data|blob|javascript|mailto|tel|about):/i;
  const DEFAULT_SKIP = 'logout, log-out, signout, sign-out, sign_out';
  // Paths that look like a sign-in page
  const LOGIN_PATH_RE = /log[-_]?in|sign[-_]?in|\/auth(\/|$|\?)|session[-_]?expired/i;

  // ── Helpers ───────────────────────────────────────────────────────────────

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function send(message) {
    try {
      const p = chrome.runtime.sendMessage(message);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* extension context gone */ }
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  function decodeBytes(bytes, charset) {
    try {
      return new TextDecoder(charset || 'utf-8').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }

  function charsetOf(contentType) {
    const m = (contentType || '').match(/charset=["']?([^;"'\s]+)/i);
    return m ? m[1] : null;
  }

  function pathOf(url) {
    try { return new URL(url).pathname; } catch { return url; }
  }

  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch { return s; }
  }

  // "style.css" + "-2" → "style-2.css"
  function addSuffix(name, suffix) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(0, dot) + suffix + name.slice(dot) : name + suffix;
  }

  function withSuffix(path, suffix) {
    const slash = path.lastIndexOf('/');
    return path.slice(0, slash + 1) + addSuffix(path.slice(slash + 1), suffix);
  }

  function capName(name, max = 120) {
    if (name.length <= max) return name;
    const m = name.match(/\.[a-z0-9]{1,6}$/i);
    const ext = m ? m[0] : '';
    return name.slice(0, max - ext.length) + ext;
  }

  function hashString(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function relativeHref(fromFile, toFile) {
    const from = fromFile.split('/').slice(0, -1);
    const to = toFile.split('/');
    let i = 0;
    while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
    const parts = [...Array(from.length - i).fill('..'), ...to.slice(i)];
    return parts.map(encodeURIComponent).join('/');
  }

  // encodeURIComponent leaves ( ) ' unescaped, so escape them explicitly
  function encodeCssUrl(s) {
    return s.replace(/[()'"\s]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
  }

  // "logout, /admin" or one per line → ['logout', '/admin'].
  // undefined means "use the defaults"; an empty string means "skip nothing".
  function parseSkipPatterns(text) {
    const userPatterns = (text || '').split(/[,\n]/);
    const allPatterns = [...DEFAULT_SKIP.split(','), ...userPatterns];
    return allPatterns.map(s => s.trim().toLowerCase()).filter(Boolean);
  }

  function normalizePathPrefix(p) {
    const v = String(p || '').trim();
    if (!v || v === '/') return '';
    return v.startsWith('/') ? v : '/' + v;
  }

  function decodeXmlEntities(s) {
    return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  }

  function parseSitemapLocs(xml) {
    const out = [];
    for (const m of xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)) {
      out.push(decodeXmlEntities(m[1]));
    }
    return out;
  }

  function isSitemapIndex(xml) {
    return /<sitemapindex[\s>]/i.test(xml);
  }

  function looksLikeLoginForm(html) {
    return /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html);
  }

  // The server bounced us to a sign-in page we did not ask for
  function isLoginRedirect(requested, finalUrl) {
    if (!finalUrl || finalUrl === requested) return false;
    return LOGIN_PATH_RE.test(pathOf(finalUrl)) && !LOGIN_PATH_RE.test(pathOf(requested));
  }

  // ── Downloader ────────────────────────────────────────────────────────────

  class WebsiteDownloader {
    constructor() {
      this.visited      = new Set();   // URLs already crawled
      this.queued       = new Set();   // URLs already placed in the queue
      this.pagesToVisit = [];
      this.pages        = new Map();   // url → { localPath, html }
      this.assets       = new Map();   // url → { localPath, contentType, isCss, data: Uint8Array }
      this.seen         = new Set();   // asset URLs already attempted
      this.pathByUrl    = new Map();   // url → unique local path
      this.usedPaths    = new Set();   // lower-cased local paths in use
      this.resources    = new Map();   // url → fetched resource (short-lived cache)
      this.errors       = [];
      this.loginPages   = [];          // pages that contain a sign-in form
      this.loginRedirects = [];        // pages that bounced to a sign-in URL
      this.sitemapCount = 0;
      this.downloadedBytes = 0;
      this.config       = null;
      this.baseUrl     = null;
      this.liveUrl     = window.location.href.split('#')[0];
      this.pathPrefix  = '';
      this.skipPatterns = parseSkipPatterns(undefined);
      this.renderWait  = 2000;
      this.control     = null;         // 'stop' (save what we have) | 'cancel' (discard)
      this.finished    = false;
      this.zip         = null;
      this.startTime   = null;
      this.parsedHeaders = {};
    }

    // ── Control ──────────────────────────────────────────────────────────

    requestControl(action) {
      if (this.finished || this.control === 'cancel') return;
      this.control = action === 'cancel' ? 'cancel' : 'stop';
    }

    stopRequested() {
      return this.control !== null;
    }

    // ── Entry point ──────────────────────────────────────────────────────

    async start(config, url) {
      this.config    = config;
      this.baseUrl   = new URL(url);
      this.baseUrl.hash = '';
      this.startTime = Date.now();
      this.pathPrefix   = normalizePathPrefix(config.PATH_PREFIX);
      this.skipPatterns = parseSkipPatterns(config.SKIP_PATTERNS);
      this.renderWait   = Math.max(500, config.RENDER_WAIT_MS || config.WAIT_FOR_RENDER || 2000);

      try {
        const parsed = config.CUSTOM_HEADERS ? JSON.parse(config.CUSTOM_HEADERS) : {};
        this.parsedHeaders = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
      } catch {
        this.parsedHeaders = {};
        console.warn('Invalid CUSTOM_HEADERS JSON — ignored');
      }

      this.queued.add(this.baseUrl.href);
      this.sendProgress('Starting…', 2);

      try {
        if (config.SAVE_AS_ZIP && typeof JSZip === 'undefined') {
          throw new Error('JSZip library failed to load');
        }

        // Start page first: this also confirms the session works before anything else
        await this.crawlPage(this.baseUrl.href, 0);

        if (config.USE_SITEMAP && config.MAX_DEPTH >= 1 && !this.stopRequested()) {
          this.sendProgress('Reading sitemap.xml…', 8);
          const urls = await this.discoverSitemaps();
          this.sitemapCount = urls.length;
          this.addLinksToQueue(urls, 1);
        }

        let processed = 1;
        const totalExpected = Math.min(config.MAX_PAGES, 100);

        while (this.pagesToVisit.length > 0 &&
               this.pages.size < config.MAX_PAGES &&
               !this.stopRequested()) {
          const page = this.pagesToVisit.shift();
          await this.crawlPage(page.url, page.depth);
          processed++;

          const progress = 10 + Math.min(80, (processed / totalExpected) * 80);
          this.sendProgress(`Crawling… ${this.pages.size} pages, ${this.assets.size} files`, progress);

          if (config.MEMORY_OPTIMIZATION && processed % 10 === 0) {
            await sleep(100);
          }
        }

        if (this.control === 'cancel') {
          this.finished = true;
          this.sendProgress('Cancelled', 100);
          send({ type: 'complete', ...this.summary({ cancelled: true }), files: [] });
          return;
        }

        this.sendProgress('Rewriting links…', 90);
        this.rewriteAll();

        let files = [];
        if (config.SAVE_AS_ZIP) {
          await this.generateZip();
        } else {
          files = this.buildFileList();
        }

        this.sendProgress(this.control === 'stop' ? 'Stopped — saved what was collected' : 'Complete!', 100);
        this.finished = true;
        send({ type: 'complete', ...this.summary({ cancelled: false }), files });

      } catch (error) {
        this.finished = true;
        console.error('Download failed:', error);
        send({ type: 'error', error: error.message });
      }
    }

    summary(extra = {}) {
      return {
        pages         : this.pages.size,
        assets        : this.assets.size,
        errors        : this.errors.length,
        time          : Math.floor((Date.now() - this.startTime) / 1000),
        errorList     : this.errors.slice(0, 100).map(e => ({ url: e.url, error: e.error })),
        loginPages    : this.loginPages.slice(0, 50),
        loginRedirects: this.loginRedirects.slice(0, 50),
        sitemapCount  : this.sitemapCount,
        stopped       : this.control === 'stop',
        ...extra
      };
    }

    // ── Scope ────────────────────────────────────────────────────────────

    // Only same-origin, under the path prefix (if any), and not matching a skip pattern
    inScope(url) {
      let u;
      try { u = new URL(url); } catch { return false; }
      if (!this.baseUrl || u.origin !== this.baseUrl.origin) return false;
      if (this.pathPrefix && !u.pathname.startsWith(this.pathPrefix)) return false;
      const lower = url.toLowerCase();
      return !this.skipPatterns.some(p => lower.includes(p));
    }

    // ── Crawl ────────────────────────────────────────────────────────────

    async crawlPage(url, depth) {
      if (this.stopRequested()) return;
      if (depth > this.config.MAX_DEPTH) return;
      if (this.visited.has(url)) return;
      if (this.pages.size >= this.config.MAX_PAGES) return;

      this.visited.add(url);

      try {
        let html;

        if (url === this.liveUrl && this.config.INCLUDE_DYNAMIC_CONTENT) {
          // The tab is already on this page: take its rendered DOM after a short wait
          await sleep(this.renderWait);
          html = document.documentElement.outerHTML;
        } else {
          const resource = await this.fetchResource(url, this.baseUrl.href);
          if (!resource) return;

          if (!this.isHtmlResource(resource)) {
            // A linked file (PDF, image, archive…): keep it as an asset
            await this.processAsset(url, this.baseUrl.href);
            return;
          }

          if (isLoginRedirect(url, resource.finalUrl)) this.loginRedirects.push(url);

          html = decodeBytes(resource.data, charsetOf(resource.contentType));
          this.resources.delete(url);

          if (this.config.INCLUDE_DYNAMIC_CONTENT) {
            // Let scripts build the page, so JavaScript-generated navigation is captured
            const rendered = await this.renderPage(url);
            if (rendered) html = rendered;
          }
        }

        if (looksLikeLoginForm(html)) this.loginPages.push(url);

        const assetUrls = this.extractAssets(html, url);
        await this.processAssets(assetUrls, url);

        await this.extractAndProcessCssAssets(html, url);

        if (depth < this.config.MAX_DEPTH) {
          this.addLinksToQueue(this.extractLinks(html, url), depth + 1);
        }

        this.savePage(url, html);

      } catch (error) {
        console.error(`Error crawling ${url}:`, error);
        this.errors.push({ url, error: error.message });
      }
    }

    // Loads a page in a hidden same-origin iframe and returns the DOM after scripts ran
    renderPage(url) {
      return new Promise(resolve => {
        const frame = document.createElement('iframe');
        frame.setAttribute('aria-hidden', 'true');
        frame.style.cssText =
          'position:fixed;left:-20000px;top:0;width:1280px;height:1000px;border:0;visibility:hidden;pointer-events:none';

        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          frame.remove();
          resolve(value);
        };
        const guard = setTimeout(() => finish(null), this.renderWait + 20000);

        frame.addEventListener('load', () => {
          setTimeout(() => {
            try {
              const doc = frame.contentDocument;
              // Blocked frames (X-Frame-Options, CSP) show an error page: fall back to the fetched HTML
              if (!doc || !doc.documentElement || /^(chrome-error|about):/.test(doc.URL || '')) {
                return finish(null);
              }
              finish('<!DOCTYPE html>\n' + doc.documentElement.outerHTML);
            } catch {
              finish(null);
            }
          }, this.renderWait);
        });
        frame.addEventListener('error', () => finish(null));

        (document.body || document.documentElement).appendChild(frame);
        frame.src = url;
      });
    }

    isHtmlResource(resource) {
      const ct = (resource.contentType || '').toLowerCase();
      if (ct.includes('html')) return true;
      if (ct) return false;

      // No content type: sniff the opening bytes
      const head = decodeBytes(resource.data.subarray(0, 512), 'utf-8').trimStart().toLowerCase();
      return head.startsWith('<!doctype html') || head.startsWith('<html') ||
             head.startsWith('<head') || head.startsWith('<body');
    }

    effectiveBase(doc, pageUrl) {
      const baseEl = doc.querySelector('base[href]');
      if (baseEl) {
        try { return new URL(baseEl.getAttribute('href'), pageUrl).href; } catch { /* fall through */ }
      }
      return pageUrl;
    }

    // Navigation links: <a>, <area>, rel=next/prev/canonical, data-href style attributes,
    // and onclick="location.href='…'" handlers used by many nav bars
    extractLinks(html, baseUrl) {
      const links = new Set();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const base = this.effectiveBase(doc, baseUrl);

      const add = (raw) => {
        const resolved = this.normalizeUrl(raw, base);
        if (resolved && this.inScope(resolved)) links.add(resolved);
      };

      doc.querySelectorAll('a[href], area[href], link[rel~="next"][href], link[rel~="prev"][href], link[rel~="canonical"][href]')
        .forEach(el => add(el.getAttribute('href')));

      const dataAttrs = ['data-href', 'data-url', 'data-link', 'data-route', 'data-path', 'data-to'];
      doc.querySelectorAll(dataAttrs.map(a => `[${a}]`).join(', ')).forEach(el => {
        dataAttrs.forEach(attr => {
          const v = el.getAttribute(attr);
          if (v && !/\s/.test(v) && !BINARY_SCHEME_RE.test(v)) add(v);
        });
      });

      doc.querySelectorAll('[onclick]').forEach(el => {
        const m = (el.getAttribute('onclick') || '').match(
          /(?:location(?:\.href)?\s*=|window\.open\(|location\.assign\()\s*\(?\s*['"]([^'"]+)['"]/
        );
        if (m) add(m[1]);
      });

      return Array.from(links);
    }

    extractAssets(html, baseUrl) {
      const assets = new Set();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const base = this.effectiveBase(doc, baseUrl);

      const selectors = [
        ['link[rel="stylesheet"]', 'href'],
        ['link[rel*="icon"]', 'href'],
        ['link[rel="manifest"]', 'href'],
        ['link[rel~="preload"]', 'href'],
        ['link[rel~="modulepreload"]', 'href'],
        ['script[src]', 'src'],
        ['img', 'src'],
        ['video', 'src'],
        ['video', 'poster'],
        ['audio', 'src'],
        ['source', 'src'],
        ['embed', 'src'],
        ['object', 'data'],
      ];

      selectors.forEach(([sel, attr]) => {
        doc.querySelectorAll(sel).forEach(el => {
          const resolved = this.normalizeUrl(el.getAttribute(attr), base);
          if (resolved) assets.add(resolved);
        });
      });

      doc.querySelectorAll('img[srcset], source[srcset]').forEach(el => {
        el.getAttribute('srcset').split(',').forEach(part => {
          const u = part.trim().split(/\s+/)[0];
          const resolved = this.normalizeUrl(u, base);
          if (resolved) assets.add(resolved);
        });
      });

      return Array.from(assets);
    }

    async extractAndProcessCssAssets(html, baseUrl) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const base = this.effectiveBase(doc, baseUrl);

      const cssTexts = [];
      doc.querySelectorAll('style').forEach(el => cssTexts.push(el.textContent));
      doc.querySelectorAll('[style]').forEach(el => cssTexts.push(el.getAttribute('style')));

      if (cssTexts.length > 0) {
        await this.processCssText(cssTexts.join('\n'), base);
      }
    }

    // Queues every url() and @import reference in a stylesheet
    async processCssText(css, baseUrl) {
      const refs = new Set();
      let m;

      // url("…") and url('…') may contain parentheses; unquoted urls may not
      const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]*))\s*\)/gi;
      while ((m = urlRe.exec(css)) !== null) refs.add(m[1] ?? m[2] ?? m[3]);

      const importRe = /@import\s+(['"])([^'"]+)\1/gi;
      while ((m = importRe.exec(css)) !== null) refs.add(m[2]);

      const resolved = [...refs]
        .map(r => this.normalizeUrl(r, baseUrl))
        .filter(Boolean);

      if (resolved.length > 0) {
        await this.processAssets(resolved, baseUrl);
      }
    }

    addLinksToQueue(links, depth) {
      links.forEach(link => {
        if (this.visited.has(link) || this.queued.has(link) || !this.inScope(link)) return;
        this.queued.add(link);
        this.pagesToVisit.push({ url: link, depth });
      });
    }

    // Sitemap discovery: /sitemap.xml plus any "Sitemap:" lines in robots.txt.
    // Sitemap indexes are followed (up to a limit); only same-origin, in-scope URLs are kept.
    async discoverSitemaps() {
      const origin = this.baseUrl.origin;
      const queue = [origin + '/sitemap.xml'];

      const robots = await this.fetchText(origin + '/robots.txt');
      if (robots) {
        for (const m of robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)) queue.push(m[1]);
      }

      const visitedMaps = new Set();
      const pages = new Set();

      while (queue.length > 0 && visitedMaps.size < 25 && !this.stopRequested()) {
        const mapUrl = this.normalizeUrl(queue.shift(), origin);
        if (!mapUrl || visitedMaps.has(mapUrl)) continue;
        if (new URL(mapUrl).origin !== origin) continue;
        visitedMaps.add(mapUrl);

        const xml = await this.fetchText(mapUrl);
        if (!xml) continue;

        const locs = parseSitemapLocs(xml);
        if (isSitemapIndex(xml)) {
          queue.push(...locs);
        } else {
          locs.forEach(loc => pages.add(loc));
        }
      }

      return [...pages]
        .map(u => this.normalizeUrl(u, origin))
        .filter(u => u && this.inScope(u));
    }

    async fetchText(url) {
      const resource = await this.fetchResource(url, this.baseUrl.href, { quiet: true });
      return resource ? decodeBytes(resource.data, charsetOf(resource.contentType)) : null;
    }

    async processAssets(assetUrls, referrer) {
      const concurrency = this.config.CONCURRENT_REQUESTS || 4;
      const queue = assetUrls.filter(u => !this.seen.has(u));

      for (let i = 0; i < queue.length; i += concurrency) {
        const batch = queue.slice(i, i + concurrency);
        await Promise.allSettled(batch.map(u => this.processAsset(u, referrer)));
      }
    }

    async processAsset(url, referrer) {
      if (this.seen.has(url)) return;
      this.seen.add(url);

      const resource = await this.fetchResource(url, referrer);
      if (!resource) return;

      const isCss = /text\/css/i.test(resource.contentType) || /\.css$/i.test(pathOf(url));
      const localPath = this.allocatePath(url, resource.contentType, false);

      this.assets.set(url, {
        localPath,
        contentType: resource.contentType,
        isCss,
        data: resource.data
      });
      this.resources.delete(url);

      // Stylesheets reference fonts and images of their own; follow them too
      if (isCss) {
        await this.processCssText(decodeBytes(resource.data, charsetOf(resource.contentType)), url);
      }
    }

    savePage(url, html) {
      const localPath = this.allocatePath(url, 'text/html', true);
      this.pages.set(url, { localPath, html });
    }

    allocatePath(url, contentType, isPage) {
      if (this.pathByUrl.has(url)) return this.pathByUrl.get(url);

      const base = this.urlToLocalPath(url, contentType, isPage);
      let candidate = base;
      for (let n = 2; this.usedPaths.has(candidate.toLowerCase()); n++) {
        candidate = withSuffix(base, `-${n}`);
      }

      this.usedPaths.add(candidate.toLowerCase());
      this.pathByUrl.set(url, candidate);
      return candidate;
    }

    urlToLocalPath(url, contentType, isPage) {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        const id = this.generateFileId();
        const ext = this.getFileExtension(url, contentType);
        return isPage ? `page_${id}.html` : `assets/asset_${id}.${ext}`;
      }

      let pathname = parsed.pathname;
      if (isPage && (pathname.endsWith('/') || pathname === '')) pathname += 'index';

      const segments = pathname
        .split('/')
        .filter(Boolean)
        .map(s => this.sanitizeFilename(safeDecode(s)) || '_');

      let file = segments.pop() || 'index';

      if (isPage) {
        if (!/\.x?html?$/i.test(file)) file += '.html';
      } else if (!/\.[a-z0-9]{1,6}$/i.test(file)) {
        const ext = this.getFileExtension(url, contentType);
        if (ext !== 'bin') file += '.' + ext;
      }

      if (parsed.search) file = addSuffix(file, '-q' + hashString(parsed.search));
      file = capName(file);

      const keepFolders = this.config.CREATE_FOLDER_STRUCTURE !== false;

      if (isPage) {
        return keepFolders ? [...segments, file].join('/') : file;
      }
      return keepFolders ? ['assets', ...segments, file].join('/') : `assets/${file}`;
    }

    // ── Link rewriting ───────────────────────────────────────────────────

    localPathFor(url) {
      if (this.pages.has(url)) return this.pages.get(url).localPath;
      if (this.assets.has(url)) return this.assets.get(url).localPath;
      return null;
    }

    rewriteRef(raw, base, fromPath) {
      const value = (raw || '').trim();
      if (!value || value.startsWith('#') || BINARY_SCHEME_RE.test(value)) return raw;

      let target;
      try {
        target = new URL(value, base);
      } catch {
        return raw;
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return raw;

      const hash = target.hash;
      target.hash = '';

      const local = this.localPathFor(target.href);
      return local ? relativeHref(fromPath, local) + hash : target.href + hash;
    }

    rewriteAttr(el, attr, base, pagePath) {
      const original = el.getAttribute(attr);
      const updated = this.rewriteRef(original, base, pagePath);
      if (updated !== original) {
        el.setAttribute(attr, updated);
        // Subresource integrity hashes would no longer match rewritten content
        el.removeAttribute('integrity');
      }
    }

    rewriteCss(css, base, fromPath) {
      const swap = raw => {
        const out = this.rewriteRef(raw, base, fromPath);
        return out === raw ? raw : encodeCssUrl(out);
      };
      return css
        .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]*))\s*\)/gi, (m, dq, sq, bare) => {
          if (dq !== undefined) return `url("${swap(dq)}")`;
          if (sq !== undefined) return `url('${swap(sq)}')`;
          return `url(${swap(bare)})`;
        })
        .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, raw) => `@import ${q}${swap(raw)}${q}`);
    }

    rewritePage(html, pageUrl, pagePath) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const base = this.effectiveBase(doc, pageUrl);

      doc.querySelectorAll('base').forEach(b => b.remove());

      doc.querySelectorAll('[href],[src],[poster],[data],[srcset],[style]').forEach(el => {
        ['href', 'src', 'poster'].forEach(attr => {
          if (el.hasAttribute(attr)) this.rewriteAttr(el, attr, base, pagePath);
        });

        if (el.tagName === 'OBJECT' && el.hasAttribute('data')) {
          this.rewriteAttr(el, 'data', base, pagePath);
        }

        if (el.hasAttribute('srcset')) {
          const rewritten = el.getAttribute('srcset')
            .split(',')
            .map(p => p.trim())
            .filter(Boolean)
            .map(candidate => {
              const [u, ...descriptor] = candidate.split(/\s+/);
              return [this.rewriteRef(u, base, pagePath), ...descriptor].join(' ');
            });
          el.setAttribute('srcset', rewritten.join(', '));
        }

        if (el.hasAttribute('style')) {
          el.setAttribute('style', this.rewriteCss(el.getAttribute('style'), base, pagePath));
        }
      });

      doc.querySelectorAll('style').forEach(s => {
        s.textContent = this.rewriteCss(s.textContent, base, pagePath);
      });

      return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
    }

    rewriteAll() {
      for (const [url, page] of this.pages) {
        page.html = this.rewritePage(page.html, url, page.localPath);
      }

      for (const [url, asset] of this.assets) {
        if (!asset.isCss) continue;
        const text = decodeBytes(asset.data, 'utf-8');
        const rewritten = this.rewriteCss(text, url, asset.localPath);
        if (rewritten !== text) {
          asset.data = new TextEncoder().encode(rewritten);
        }
      }
    }

    // ── Output ───────────────────────────────────────────────────────────

    zipFilename() {
      const custom = (this.config.ZIP_FILENAME || '').trim().replace(/\.zip$/i, '');
      const base = custom
        ? this.sanitizeFilename(custom)
        : `${this.sanitizeFilename(this.baseUrl.hostname)}_${new Date().toISOString().slice(0, 10)}`;
      return `${base}.zip`;
    }

    async generateZip() {
      this.zip = new JSZip();

      for (const page of this.pages.values()) {
        this.zip.file(page.localPath, page.html, { createFolders: false });
      }
      for (const asset of this.assets.values()) {
        this.zip.file(asset.localPath, asset.data, { binary: true, createFolders: false });
      }

      this.sendProgress('Generating ZIP…', 92);

      const zipData = await this.zip.generateAsync({
        type               : 'uint8array',
        compression        : 'DEFLATE',
        compressionOptions : { level: 6 },
        onUpdate           : meta => this.sendProgress(
          `Compressing… ${meta.percent.toFixed(0)}%`,
          92 + Math.floor(meta.percent * 0.06)
        )
      });

      this.sendProgress('Sending ZIP to background…', 98);

      send({
        type      : 'download_zip',
        zipBase64 : bytesToBase64(zipData),
        filename  : this.zipFilename()
      });
    }

    buildFileList() {
      const encoder = new TextEncoder();
      const files = [];

      for (const page of this.pages.values()) {
        files.push({
          filename   : page.localPath,
          contentType: 'text/html',
          base64     : bytesToBase64(encoder.encode(page.html))
        });
      }
      for (const asset of this.assets.values()) {
        files.push({
          filename   : asset.localPath,
          contentType: asset.contentType,
          base64     : bytesToBase64(asset.data)
        });
      }

      return files;
    }

    // ── Network ──────────────────────────────────────────────────────────

    // Same-origin: fetched from the page's own context, so the browser attaches
    // the user's session cookies exactly as it would for normal browsing.
    async fetchDirect(url, sizeLimit) {
      const controller = new AbortController();
      const timeoutMs = this.config.TIMEOUT || 30000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(url, {
          credentials: this.config.USE_COOKIES !== false ? 'include' : 'omit',
          headers: this.parsedHeaders,
          signal: controller.signal
        });

        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const declared = parseInt(response.headers.get('Content-Length') || '', 10);
        if (Number.isFinite(declared) && declared > sizeLimit) {
          return { tooLarge: true, contentLength: declared };
        }

        const data = new Uint8Array(await response.arrayBuffer());
        if (data.byteLength > sizeLimit) {
          return { tooLarge: true, contentLength: data.byteLength };
        }

        return {
          data,
          contentType: response.headers.get('Content-Type') || '',
          finalUrl: response.url || url
        };
      } catch (error) {
        if (error.name === 'AbortError') throw new Error(`Timed out after ${timeoutMs} ms`);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    // Cross-origin: through the service worker, which can use host permissions
    fetchViaBackground(url, referrer, sizeLimit) {
      const options = {
        useCookies    : this.config.USE_COOKIES !== false,
        timeoutMs     : this.config.TIMEOUT || 30000,
        sizeLimitBytes: sizeLimit,
        proxyUrl      : (this.config.USE_PROXY && this.config.PROXY_URL) ? this.config.PROXY_URL : null,
        userAgent     : this.config.USER_AGENT || null
      };

      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({
          type    : 'fetch_resource',
          url,
          referrer,
          headers : this.parsedHeaders,
          options
        }, res => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!res || !res.success) return reject(new Error(res?.error || 'Fetch failed'));

          const payload = res.data;
          if (payload.tooLarge) return resolve({ tooLarge: true, contentLength: payload.contentLength });

          resolve({
            data        : base64ToBytes(payload.base64),
            contentType : payload.contentType || '',
            finalUrl    : payload.finalUrl || url
          });
        });
      });
    }

    async fetchResource(url, referrer, opts = {}) {
      if (this.resources.has(url)) return this.resources.get(url);

      const sizeLimit = (this.config.FILE_SIZE_LIMIT_MB || 10) * 1024 * 1024;
      const sameOrigin = (() => {
        try { return new URL(url).origin === this.baseUrl.origin; } catch { return false; }
      })();

      let result;
      try {
        result = sameOrigin
          ? await this.fetchDirect(url, sizeLimit)
          : await this.fetchViaBackground(url, referrer, sizeLimit);
      } catch (error) {
        if (!opts.quiet) this.errors.push({ url, error: error.message });
        return null;
      }

      if (result.tooLarge) {
        console.warn(`Skipped ${url} — exceeds size limit (${(result.contentLength / 1048576).toFixed(1)} MB)`);
        return null;
      }

      const resource = {
        data        : result.data,
        contentType : result.contentType,
        finalUrl    : result.finalUrl,
        url,
        size        : result.data.byteLength
      };

      this.resources.set(url, resource);
      this.downloadedBytes += resource.size;
      return resource;
    }

    sendProgress(status, progress) {
      send({
        type    : 'progress',
        status,
        progress: Math.floor(progress),
        pages   : this.pages.size,
        assets  : this.assets.size,
        errors  : this.errors.length,
        bytes   : this.downloadedBytes,
        found   : this.queued.size
      });
    }

    // ── Utilities ────────────────────────────────────────────────────────

    normalizeUrl(url, base = window.location.href) {
      if (!url) return null;
      const value = String(url).trim();
      if (!value || value.startsWith('#') || BINARY_SCHEME_RE.test(value)) return null;

      try {
        const parsed = new URL(value, base);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        parsed.hash = '';
        return parsed.href;
      } catch {
        return null;
      }
    }

    sanitizeFilename(name) {
      return (name || '')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .replace(/(^\.+|\.+$)/g, '')
        .substring(0, 100) || 'file';
    }

    generateFileId() {
      return Math.random().toString(36).substring(2, 8);
    }

    getFileExtension(url, contentType) {
      const match = pathOf(url).match(/\.([a-zA-Z0-9]{1,6})$/);
      if (match) return match[1].toLowerCase();

      const mimeMap = {
        'text/html'               : 'html',
        'text/css'                : 'css',
        'text/javascript'         : 'js',
        'application/javascript'  : 'js',
        'image/jpeg'              : 'jpg',
        'image/png'               : 'png',
        'image/gif'               : 'gif',
        'image/svg+xml'           : 'svg',
        'image/webp'              : 'webp',
        'image/avif'              : 'avif',
        'image/x-icon'            : 'ico',
        'image/vnd.microsoft.icon': 'ico',
        'font/woff'               : 'woff',
        'font/woff2'              : 'woff2',
        'font/ttf'                : 'ttf',
        'font/otf'                : 'otf',
        'application/json'        : 'json',
        'application/pdf'         : 'pdf',
        'video/mp4'               : 'mp4',
        'audio/mpeg'              : 'mp3'
      };

      const mime = (contentType || '').split(';')[0].trim().toLowerCase();
      return mimeMap[mime] || 'bin';
    }
  }

  // ── Messages from the background worker ──────────────────────────────────

  let activeRun = null;

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'start_crawl') {
      activeRun = new WebsiteDownloader();
      activeRun.start(message.config, message.url);
    } else if (message.type === 'control' && activeRun) {
      activeRun.requestControl(message.action);
    }
  });

  console.log('Ultimate Website Downloader content script loaded');
})();
