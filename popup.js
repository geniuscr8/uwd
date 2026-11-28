// Ultimate Website Downloader - Popup

const $ = (id) => document.getElementById(id);

const RUN_STALE_MS = 120000;
const SESSION_HINT_RE = /sess|sid|auth|token|jwt|remember|login|csrf/i;

// Every control whose value is remembered between sessions, keyed by element id
const SETTING_IDS = [
  'max-depth', 'max-pages', 'use-sitemap', 'path-prefix', 'skip-patterns',
  'zip-mode', 'folder-structure', 'zip-filename',
  'concurrent-requests', 'file-size-limit', 'dynamic-content', 'render-wait', 'memory-optimization',
  'use-cookies', 'custom-headers',
  'use-proxy', 'server-url', 'generate-php', 'user-agent'
];

const PRESETS = {
  single:   { label: 'Single page',      depth: '0', pages: 1,   sitemap: false, dynamic: false, session: true, scope: '' },
  section:  { label: 'This section',     depth: '2', pages: 60,  sitemap: false, dynamic: false, session: true, scope: 'section' },
  full:     { label: 'Full site',        depth: '5', pages: 300, sitemap: true,  dynamic: false, session: true, scope: '' },
  signedin: { label: 'Signed-in area',   depth: '5', pages: 300, sitemap: true,  dynamic: true,  session: true, scope: '' }
};

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return m ? `${m}m ${String(rest).padStart(2, '0')}s` : `${rest}s`;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function kindOf(summary) {
  if (!summary) return 'done';
  if (summary.cancelled) return 'cancelled';
  if (summary.stopped) return 'stopped';
  return 'done';
}

function sanitizeName(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
}

// ── PHP proxy template (kept verbatim from v1.2) ─────────────────────────────
const PHP_PROXY_SOURCE = `<?php
/**
 * Ultimate Website Downloader - Server-Side Proxy
 * Upload to your server and enter the URL in the Server tab.
 *
 * Only http(s) URLs whose host resolves to a public address are fetched.
 * Redirects are followed and are not re-checked against that rule, so for
 * stricter control set CURLOPT_FOLLOWLOCATION to false.
 *
 * Anyone who knows this URL can use the proxy, so restrict access at the web
 * server (e.g. HTTP auth or an IP allow-list) if the site is not private.
 */

header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, OPTIONS');
header('Access-Control-Allow-Headers: *');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit;
}

function fail($code, $message) {
    http_response_code($code);
    header('Content-Type: application/json');
    echo json_encode(['error' => $message]);
    exit;
}

$url = $_GET['url'] ?? '';

if (empty($url) || !filter_var($url, FILTER_VALIDATE_URL)) {
    fail(400, 'Invalid URL');
}

$parts  = parse_url($url);
$scheme = strtolower($parts['scheme'] ?? '');

if (!in_array($scheme, ['http', 'https'], true) || empty($parts['host'])) {
    fail(400, 'Only http and https URLs are allowed');
}

// Refuse loopback, private and reserved addresses
$ip = gethostbyname($parts['host']);
if (!filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
    fail(403, 'Target host is not allowed');
}

// Forward headers sent as X-Custom-<Name>, stripping the prefix
$headers = [];
$ua = null;
foreach ($_SERVER as $key => $value) {
    if (strpos($key, 'HTTP_X_CUSTOM_') === 0) {
        $name = str_replace('_', '-', substr($key, 14));
        if (strtolower($name) === 'user-agent') {
            $ua = $value;
        } else {
            $headers[] = $name . ': ' . $value;
        }
    }
}

$ch = curl_init($url);
curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER  => true,
    CURLOPT_FOLLOWLOCATION  => true,
    CURLOPT_MAXREDIRS       => 5,
    CURLOPT_SSL_VERIFYPEER  => true,
    CURLOPT_TIMEOUT         => 30,
    CURLOPT_USERAGENT       => $ua ?: 'Mozilla/5.0 (compatible; UWD/1.0)',
    CURLOPT_PROTOCOLS       => CURLPROTO_HTTP | CURLPROTO_HTTPS,
    CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
]);

if (!empty($headers)) {
    curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
}

$response = curl_exec($ch);

if ($response === false) {
    $error = curl_error($ch);
    curl_close($ch);
    fail(502, 'Upstream fetch failed: ' . $error);
}

$contentType = curl_getinfo($ch, CURLINFO_CONTENT_TYPE);
$httpCode    = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);

http_response_code($httpCode ?: 502);
if ($contentType) header('Content-Type: ' . $contentType);
echo $response;
?>`;

class DownloaderUI {
  constructor() {
    this.tabUrl = null;
    this.tab = null;
    this.downloadedFiles = new Map();
    this.timer = null;
    this.runStartedAt = 0;
    this.lastPercent = 0;
    this.cancelArmed = false;
    this.cancelTimer = null;
    this.logs = [];

    this.bindEvents();
    this.loadSettings()
      .then(() => this.loadSite())
      .then(() => this.restoreRun());
  }

  // ── Wiring ──────────────────────────────────────────────────────────────

  bindEvents() {
    document.querySelectorAll('.tab-btn').forEach(btn =>
      btn.addEventListener('click', () => this.showTab(btn.dataset.tab)));

    document.querySelectorAll('.preset').forEach(btn =>
      btn.addEventListener('click', () => this.applyPreset(btn.dataset.preset)));

    SETTING_IDS.forEach(id => {
      const el = $(id);
      if (el) el.addEventListener('change', () => this.saveSettings());
    });

    $('max-pages').addEventListener('input', () => this.updateMaxPagesLabel());
    $('zip-mode').addEventListener('change', () => { this.updateFolderLabel(); this.updatePreview(); });
    $('zip-filename').addEventListener('input', () => this.updatePreview());
    $('generate-php').addEventListener('change', () => {
      if ($('generate-php').checked) this.generatePhpScript();
    });
    $('generate-php-btn').addEventListener('click', () => this.generatePhpScript());

    $('start-download').addEventListener('click', () => this.startDownload());
    $('stop-download').addEventListener('click', () => this.control('stop'));
    $('cancel-download').addEventListener('click', () => this.onCancelClick());
    $('skip-zip-download').addEventListener('click', () => this.downloadFilesIndividually());
    $('dismiss-result').addEventListener('click', () => this.dismissResult());
    $('toggle-errors').addEventListener('click', () => this.toggleErrors());
    $('export-logs').addEventListener('click', () => this.exportLogs());

    $('refresh-session').addEventListener('click', () => this.refreshSession());
    $('open-login').addEventListener('click', () => this.openLogin());
    $('apply-cookies').addEventListener('click', () => this.applyCookies());
    $('custom-headers').addEventListener('blur', () => this.validateHeaders(false));

    chrome.runtime.onMessage.addListener((message) => {
      if (message.type === 'progress') this.onProgress(message);
      else if (message.type === 'complete') this.onComplete(message);
      else if (message.type === 'error') this.onError(message.error);
    });
  }

  showTab(name) {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.dataset.tab === name));
  }

  // ── Settings ────────────────────────────────────────────────────────────

  async loadSettings() {
    const { downloader_settings: saved = {} } = await chrome.storage.local.get('downloader_settings');

    SETTING_IDS.forEach(id => {
      const el = $(id);
      if (!el || !(id in saved)) return;
      if (el.type === 'checkbox') el.checked = !!saved[id];
      else el.value = saved[id];
    });

    this.updateFolderLabel();
    this.updateMaxPagesLabel();
    this.updatePreview();
  }

  async saveSettings() {
    const settings = {};
    SETTING_IDS.forEach(id => {
      const el = $(id);
      if (el) settings[id] = el.type === 'checkbox' ? el.checked : el.value;
    });
    await chrome.storage.local.set({ downloader_settings: settings });
    this.updateFolderLabel();
    this.updatePreview();
  }

  setValue(id, value) { $(id).value = value; }
  setChecked(id, value) { $(id).checked = !!value; }

  getConfig() {
    const int = (id) => parseInt($(id).value, 10);
    const checked = (id) => $(id).checked;
    return {
      MAX_DEPTH              : int('max-depth'),
      MAX_PAGES              : int('max-pages'),
      USE_SITEMAP            : checked('use-sitemap'),
      PATH_PREFIX            : $('path-prefix').value.trim(),
      SKIP_PATTERNS          : $('skip-patterns').value,
      SAVE_AS_ZIP            : checked('zip-mode'),
      CREATE_FOLDER_STRUCTURE: checked('folder-structure'),
      ZIP_FILENAME           : $('zip-filename').value,
      INCLUDE_DYNAMIC_CONTENT: checked('dynamic-content'),
      RENDER_WAIT_MS         : int('render-wait'),
      WAIT_FOR_RENDER        : int('render-wait'),
      MEMORY_OPTIMIZATION    : checked('memory-optimization'),
      CONCURRENT_REQUESTS    : int('concurrent-requests'),
      FILE_SIZE_LIMIT_MB     : int('file-size-limit'),
      USE_COOKIES            : checked('use-cookies'),
      CUSTOM_HEADERS         : $('custom-headers').value,
      USER_AGENT             : $('user-agent').value.trim(),
      USE_PROXY              : checked('use-proxy'),
      PROXY_URL              : $('server-url').value.trim(),
      SERVER_URL             : $('server-url').value.trim(),
      TIMEOUT                : 30000
    };
  }

  // ── Site and session ────────────────────────────────────────────────────

  async loadSite() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    this.tab = tab || null;
    this.tabUrl = tab && /^https?:\/\//.test(tab.url || '') ? tab.url : null;

    if (!this.tabUrl) {
      $('site-host').textContent = 'Open a website to start';
      $('session-pill').classList.add('hidden');
      $('start-download').disabled = true;
      return;
    }

    $('site-host').textContent = new URL(this.tabUrl).host;
    if (tab.favIconUrl) {
      $('site-icon').src = tab.favIconUrl;
      $('site-icon').classList.remove('hidden');
    }

    await this.refreshSession();
  }

  async refreshSession() {
    if (!this.tabUrl) return;

    const cookies = await chrome.cookies.getAll({ url: this.tabUrl });
    const list = $('cookie-list');
    list.textContent = '';

    cookies.forEach(c => {
      const chip = document.createElement('span');
      chip.className = 'chip' + (SESSION_HINT_RE.test(c.name) ? ' key' : '');
      chip.textContent = c.name;
      list.appendChild(chip);
    });

    $('cookie-count').textContent = cookies.length
      ? `${plural(cookies.length, 'cookie')}`
      : 'No cookies for this site';

    const pill = $('session-pill');
    pill.classList.remove('ok', 'warn', 'hidden');
    const likely = cookies.some(c => SESSION_HINT_RE.test(c.name));

    if (!cookies.length) {
      pill.textContent = 'No session';
      pill.classList.add('warn');
      pill.title = 'Sign in on the site first, or import cookies in the Session tab';
    } else if (likely) {
      pill.textContent = 'Session found';
      pill.classList.add('ok');
      pill.title = 'Session-looking cookies are present; downloads will use them';
    } else {
      pill.textContent = plural(cookies.length, 'cookie');
      pill.title = 'No obvious session cookie. The site may not need one.';
    }
  }

  openLogin() {
    if (this.tabUrl) chrome.tabs.create({ url: this.tabUrl });
  }

  async applyCookies() {
    const raw = $('import-cookies').value.trim();
    if (!raw || !this.tabUrl) {
      this.showNotification('Paste cookies as name=value pairs, e.g. sessionid=abc; csrftoken=xyz', 'error');
      return;
    }

    const origin = new URL(this.tabUrl).origin;
    const secure = origin.startsWith('https:');
    const pairs = raw.split(';')
      .map(p => p.trim())
      .filter(Boolean)
      .map(p => {
        const i = p.indexOf('=');
        return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : null;
      })
      .filter(Boolean);

    let added = 0;
    for (const [name, value] of pairs) {
      try {
        await chrome.cookies.set({ url: origin, name, value, path: '/', secure });
        added++;
      } catch (error) {
        console.warn('Cookie not set:', name, error);
      }
    }

    $('import-cookies').value = '';   // don't leave tokens sitting in the textarea
    await this.refreshSession();

    const ok = added > 0 && added === pairs.length;
    this.showNotification(
      pairs.length === 0
        ? 'No valid name=value pairs found'
        : `${added} of ${pairs.length} cookie${pairs.length === 1 ? '' : 's'} added for ${new URL(origin).host}`,
      ok ? 'success' : 'error'
    );
  }

  // ── Presets ─────────────────────────────────────────────────────────────

  sectionPrefix() {
    if (!this.tabUrl) return '';
    const dir = new URL(this.tabUrl).pathname.replace(/[^/]*$/, '');
    return dir === '/' ? '' : dir;
  }

  applyPreset(name) {
    const p = PRESETS[name];
    if (!p) return;

    const scope = p.scope === 'section' ? this.sectionPrefix() : '';
    this.setValue('max-depth', p.depth);
    this.setValue('max-pages', String(p.pages));
    this.setChecked('use-sitemap', p.sitemap);
    this.setChecked('dynamic-content', p.dynamic);
    this.setChecked('use-cookies', p.session);
    this.setValue('path-prefix', scope);

    this.updateMaxPagesLabel();
    this.updatePreview();
    document.querySelectorAll('.preset').forEach(b => b.classList.toggle('active', b.dataset.preset === name));
    this.saveSettings();

    let message = `${p.label} preset applied`;
    if (name === 'section' && !scope) message += ' (you are on the home page, so this covers the whole site)';
    this.showNotification(message, 'info');
  }

  // ── Output labels ───────────────────────────────────────────────────────

  updateFolderLabel() {
    const span = $('folder-structure-label');
    // The first child is the text node; the <small> hint is kept intact
    if (!span || !span.firstChild) return;
    span.firstChild.nodeValue = $('zip-mode').checked
      ? 'Preserve folder structure (ZIP only)'
      : 'Preserve folder structure (individual files)';
  }

  updatePreview() {
    const name = $('zip-filename').value.trim().replace(/\.zip$/i, '');
    $('output-preview').textContent = $('zip-mode').checked
      ? `→ ${name ? sanitizeName(name) : 'hostname_date'}.zip`
      : '→ individual files, saved to your Downloads folder';
  }

  updateMaxPagesLabel() {
    const v = parseInt($('max-pages').value, 10);
    $('max-pages-label').textContent = v >= 500 ? '500 (maximum)' : `${v} pages`;
  }

  // ── Validation ──────────────────────────────────────────────────────────

  // Returns the parsed headers object, {} when empty, or null when invalid
  validateHeaders(showError = true) {
    const el = $('custom-headers');
    const raw = el.value.trim();
    if (!raw) {
      el.style.borderColor = '';
      return {};
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        el.style.borderColor = '';
        return parsed;
      }
      throw new Error('not an object');
    } catch {
      el.style.borderColor = 'var(--red)';
      if (showError) this.showNotification('Extra headers must be a JSON object, e.g. {"X-Token": "abc"}', 'error');
      return null;
    }
  }

  // ── Starting, controlling and restoring a run ───────────────────────────

  isRunning() {
    return !$('run-card').classList.contains('hidden');
  }

  async startDownload() {
    if (this.isRunning()) return;

    const maxPages = parseInt($('max-pages').value, 10);
    if (!(maxPages >= 1)) {
      this.showNotification('Choose at least one page', 'error');
      this.showTab('crawl');
      return;
    }

    if (this.validateHeaders(true) === null) {
      this.showTab('session');
      return;
    }

    if ($('use-proxy').checked) {
      try {
        const u = new URL($('server-url').value.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
      } catch {
        this.showNotification('Enter a valid proxy URL in the Proxy tab, or turn the proxy off', 'error');
        this.showTab('proxy');
        return;
      }
    }

    if (!this.tabUrl || !this.tab) {
      this.showNotification('Open a website (http or https) first', 'error');
      return;
    }

    const config = this.getConfig();
    this.downloadedFiles.clear();
    this.hideResult();
    this.showRun({ phase: 'Starting…', progress: 0, pages: 0, found: 0, assets: 0, errors: 0 }, Date.now());

    chrome.runtime.sendMessage({
      type  : 'start_download',
      config,
      tabId : this.tab.id,
      url   : this.tabUrl
    });
  }

  control(action) {
    if (action === 'stop') {
      $('stop-download').disabled = true;
      $('stop-download').textContent = 'Stopping…';
    }
    chrome.runtime.sendMessage({ type: 'control_download', action });
  }

  // Cancelling discards everything, so it takes two clicks
  onCancelClick() {
    const btn = $('cancel-download');
    if (!this.cancelArmed) {
      this.cancelArmed = true;
      btn.classList.add('armed');
      btn.textContent = 'Tap again to discard';
      this.cancelTimer = setTimeout(() => this.disarmCancel(), 3000);
      return;
    }
    this.disarmCancel();
    this.control('cancel');
    $('cancel-download').textContent = 'Cancelling…';
    $('cancel-download').disabled = true;
  }

  disarmCancel() {
    clearTimeout(this.cancelTimer);
    this.cancelArmed = false;
    const btn = $('cancel-download');
    btn.classList.remove('armed');
    btn.textContent = 'Cancel';
    btn.disabled = false;
  }

  showRun(state, startedAt) {
    this.hideResult();
    $('run-card').classList.remove('hidden');
    $('start-download').disabled = true;
    $('start-download').textContent = '⏳ Downloading…';

    $('stop-download').disabled = false;
    $('stop-download').textContent = '⏸ Stop & save';
    this.disarmCancel();

    this.runStartedAt = startedAt || Date.now();
    this.renderRun(state);

    clearInterval(this.timer);
    this.timer = setInterval(() => this.tickTiming(), 1000);
  }

  renderRun(s) {
    const pct = Math.max(0, Math.min(100, Math.round(s.progress ?? s.percent ?? 0)));
    this.lastPercent = pct;

    $('run-phase').textContent = s.phase || s.status || 'Working…';
    $('run-phase').title = $('run-phase').textContent;
    $('run-percent').textContent = `${pct}%`;
    $('run-bar').style.width = `${pct}%`;
    $('run-pages').textContent = s.pages ?? 0;
    $('run-found').textContent = s.found ?? 0;
    $('run-assets').textContent = s.assets ?? 0;
    $('run-errors').textContent = s.errors ?? 0;

    this.tickTiming();
  }

  tickTiming() {
    const elapsed = (Date.now() - this.runStartedAt) / 1000;
    $('run-elapsed').textContent = fmtDuration(elapsed);

    const p = this.lastPercent;
    $('run-eta').textContent = (p >= 5 && elapsed > 3)
      ? `About ${fmtDuration(elapsed * (100 - p) / p)} left`
      : 'Estimating time…';
  }

  stopRunUI() {
    clearInterval(this.timer);
    this.timer = null;
    $('run-card').classList.add('hidden');
    $('start-download').disabled = false;
    $('start-download').textContent = '🚀 Download site';
    this.disarmCancel();
  }

  onProgress(message) {
    if (!this.isRunning()) {
      this.showRun(message, Date.now());
      return;
    }
    this.renderRun(message);
  }

  onComplete(message) {
    this.stopRunUI();
    this.addLog('Download complete', 'info');

    // Files only reach the popup in individual-files mode, and only if it stayed open
    if (message.files && message.files.length > 0) {
      this.downloadedFiles = new Map(message.files.map(f => [f.filename, f]));
    }

    const kind = kindOf(message);
    this.showSummary(kind, message, this.downloadedFiles.size);

    if (kind === 'done') {
      const pages = plural(message.pages, 'page');
      const files = plural(message.assets, 'file');
      const needsSignIn = (message.loginRedirects || []).length + (message.loginPages || []).length > 0;
      if (needsSignIn) {
        this.showNotification(`Saved ${pages} and ${files}, but some pages need a sign-in. See the warnings below.`, 'info');
      } else {
        this.showNotification(`Saved ${pages} and ${files}`, 'success');
      }
    }
  }

  onError(error) {
    this.stopRunUI();
    this.addLog(`Download failed: ${error}`, 'error');
    this.showSummary('error', { error }, 0);
  }

  // Rebuilds the right panel if the popup was closed during a download
  async restoreRun() {
    const { uwdRun } = await chrome.storage.session.get('uwdRun');
    if (!uwdRun) return;

    const age = Date.now() - (uwdRun.updatedAt || 0);

    if (uwdRun.state === 'starting' || uwdRun.state === 'running') {
      if (age > RUN_STALE_MS) {
        this.showSummary('error', {
          error: `No progress for ${fmtDuration(age / 1000)}. The download was probably interrupted. Reload the page and try again.`
        }, 0);
        return;
      }
      this.showRun({
        phase: uwdRun.phase, progress: uwdRun.progress, pages: uwdRun.pages,
        found: uwdRun.found, assets: uwdRun.assets, errors: uwdRun.errors
      }, uwdRun.startedAt);
      return;
    }

    if (uwdRun.state === 'finished') {
      this.showSummary(kindOf(uwdRun.summary), uwdRun.summary || {}, 0);
    } else if (uwdRun.state === 'error') {
      this.showSummary('error', { error: uwdRun.error }, 0);
    }
  }

  async dismissResult() {
    this.hideResult();
    this.downloadedFiles.clear();
    await chrome.storage.session.remove('uwdRun');
  }

  // ── Result panel ────────────────────────────────────────────────────────

  hideResult() {
    $('result-card').classList.add('hidden');
  }

  showSummary(kind, data, fileCount) {
    const titles = {
      done: '✅ Download complete',
      stopped: '⏸ Stopped · saved what was collected',
      cancelled: 'Cancelled',
      error: '❌ Download failed'
    };
    $('result-title').textContent = titles[kind] || 'Finished';

    const summary = $('result-summary');
    if (kind === 'error') {
      summary.textContent = data.error || 'Something went wrong.';
    } else if (kind === 'cancelled') {
      summary.textContent = 'Nothing was saved.';
    } else {
      const parts = [plural(data.pages || 0, 'page'), plural(data.assets || 0, 'file')];
      if (data.errors) parts.push(plural(data.errors, 'error'));
      if (data.time !== undefined) parts.push(fmtDuration(data.time));
      summary.textContent = parts.join(' · ');
    }

    this.renderWarnings(kind === 'error' || kind === 'cancelled' ? [] : data);

    const errors = (kind === 'error' || kind === 'cancelled') ? [] : (data.errorList || []);
    this.renderErrors(errors, data.errors || errors.length);

    $('skip-zip-download').classList.toggle('hidden', !(kind !== 'error' && fileCount > 0));
    $('skip-zip-download').textContent = `Save ${plural(fileCount, 'file')} individually`;

    $('result-card').classList.remove('hidden');
  }

  renderWarnings(data) {
    const list = $('result-warnings');
    list.textContent = '';

    const add = (text) => {
      const li = document.createElement('li');
      li.textContent = text;
      list.appendChild(li);
    };

    if (data.loginRedirects && data.loginRedirects.length) {
      add(`${plural(data.loginRedirects.length, 'page')} redirected to a sign-in page. Your session may have expired: sign in again and download once more.`);
    }
    if (data.loginPages && data.loginPages.length) {
      add(`${plural(data.loginPages.length, 'page')} show a sign-in form, so they may have been saved while logged out.`);
    }

    list.classList.toggle('hidden', list.children.length === 0);
  }

  renderErrors(errors, total) {
    const toggle = $('toggle-errors');
    const box = $('error-list');
    box.textContent = '';

    if (!errors.length) {
      toggle.classList.add('hidden');
      box.classList.add('hidden');
      return;
    }

    errors.forEach(e => {
      const row = document.createElement('div');
      row.className = 'err-item';
      const u = document.createElement('div');
      u.className = 'u';
      u.textContent = e.url;
      const m = document.createElement('div');
      m.className = 'm';
      m.textContent = e.error;
      row.append(u, m);
      box.appendChild(row);
    });

    toggle.classList.remove('hidden');
    toggle.textContent = `Show ${plural(total, 'error')}`;
    box.classList.add('hidden');
  }

  toggleErrors() {
    const box = $('error-list');
    const open = box.classList.toggle('hidden') === false;
    $('toggle-errors').textContent = open ? 'Hide errors' : `Show ${$('error-list').children.length} error(s)`;
  }

  // ── Notifications ───────────────────────────────────────────────────────

  addLog(message, type = 'info') {
    const ts = new Date().toLocaleTimeString();
    this.logs.push(`[${ts}] ${type.toUpperCase()}: ${message}`);
    const display = $('log-display');
    if (display) {
      display.value = this.logs.join('\n');
      display.scrollTop = display.scrollHeight;
    }
  }

  exportLogs() {
    const blob = new Blob([this.logs.join('\n')], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'crawl_logs.md';
    a.click();
    URL.revokeObjectURL(url);
  }

  showNotification(text, type = 'info') {
    const bar = $('notification-bar');
    $('notification-text').textContent = text;
    bar.className = `notice ${type}`;
    clearTimeout(this.noticeTimer);
    if (type !== 'error') {
      this.noticeTimer = setTimeout(() => bar.classList.add('hidden'), 6000);
    }
  }

  // ── Files and PHP ───────────────────────────────────────────────────────

  downloadFilesIndividually() {
    if (this.downloadedFiles.size === 0) {
      this.showNotification('No files to save. Run a download first.', 'error');
      return;
    }
    this.showNotification(`Saving ${plural(this.downloadedFiles.size, 'file')} individually…`, 'info');
    chrome.runtime.sendMessage({
      type : 'download_individual',
      files: Array.from(this.downloadedFiles.values())
    });
  }

  generatePhpScript() {
    const blob = new Blob([PHP_PROXY_SOURCE], { type: 'application/x-php' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'downloader-proxy.php';
    a.click();
    URL.revokeObjectURL(url);

    this.showNotification('PHP proxy downloaded. Upload it to your server, then paste its URL in the Proxy tab.', 'success');
  }
}

// ── Start ───────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => new DownloaderUI());
