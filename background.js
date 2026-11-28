// Ultimate Website Downloader - Background Service Worker

// Run-state writes are chained so progress and completion are stored in the order they happened
let runQueue = Promise.resolve();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'start_download':
      handleDownload(message.config, message.tabId, message.url);
      return false;

    case 'control_download':
      controlDownload(message.action);
      return false;

    case 'download_individual':
      downloadIndividualFiles(message.files);
      return false;

    case 'fetch_resource':
      // Must return true to keep the channel open for the async response
      fetchResource(message.url, message.referrer, message.headers, message.options)
        .then(data => sendResponse({ success: true, data }))
        .catch(error => sendResponse({ success: false, error: error.message }));
      return true;

    case 'download_zip':
      // Accepts a base64 string (preferred) or a legacy byte array
      downloadZip(message.zipBase64 ?? message.zipData, message.filename);
      return false;

    case 'progress':
    case 'complete':
    case 'error':
      // The popup gets these directly from the runtime. The background only keeps
      // the run state, so a popup that is reopened mid-download can pick it up.
      if (message.type === 'complete' || message.type === 'error') {
        chrome.action.setBadgeText({ text: '' });
      }
      recordRunState(message);
      return false;
  }
  return false;
});

function forwardToPopup(message) {
  chrome.runtime.sendMessage(message).catch(() => {
    // Popup may be closed — silently ignore "Could not establish connection" errors
  });
}

// ── Run state (survives the popup closing) ──────────────────────────────────

function queueRunWrite(task) {
  runQueue = runQueue.then(task).catch(error => console.error('Run state write failed:', error));
  return runQueue;
}

function recordRunState(msg) {
  return queueRunWrite(() => writeRunState(msg));
}

async function writeRunState(msg) {
  const { uwdRun = {} } = await chrome.storage.session.get('uwdRun');
  const now = Date.now();
  let next;

  if (msg.type === 'progress') {
    next = {
      ...uwdRun,
      state    : 'running',
      phase    : msg.status,
      progress : msg.progress,
      pages    : msg.pages,
      assets   : msg.assets,
      errors   : msg.errors,
      found    : msg.found,
      updatedAt: now
    };
  } else if (msg.type === 'complete') {
    next = {
      ...uwdRun,
      state     : 'finished',
      summary   : pickSummary(msg),
      finishedAt: now,
      updatedAt : now
    };
  } else {
    next = { ...uwdRun, state: 'error', error: msg.error, finishedAt: now, updatedAt: now };
  }

  await chrome.storage.session.set({ uwdRun: next });
}

// Keep the stored summary small: file contents are never stored
function pickSummary(msg) {
  return {
    pages         : msg.pages,
    assets        : msg.assets,
    errors        : msg.errors,
    time          : msg.time,
    cancelled     : !!msg.cancelled,
    stopped       : !!msg.stopped,
    errorList     : msg.errorList || [],
    loginPages    : msg.loginPages || [],
    loginRedirects: msg.loginRedirects || [],
    sitemapCount  : msg.sitemapCount || 0
  };
}

// ── Download lifecycle ──────────────────────────────────────────────────────

async function handleDownload(config, tabId, url) {
  chrome.action.setBadgeBackgroundColor({ color: '#6366f1' });
  chrome.action.setBadgeText({ text: 'On' });
  const now = Date.now();
  queueRunWrite(() => chrome.storage.session.set({
    uwdRun: {
      state: 'starting', tabId, url, startedAt: now, updatedAt: now,
      phase: 'Starting…', progress: 0, pages: 0, assets: 0, errors: 0, found: 0
    }
  }));

  try {
    // jszip.min.js lives at the extension root (flat layout)
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['jszip.min.js']
    });

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });

    // Give the content script time to register its listener
    await new Promise(resolve => setTimeout(resolve, 150));

    await chrome.tabs.sendMessage(tabId, {
      type: 'start_crawl',
      config,
      url
    });

  } catch (error) {
    chrome.action.setBadgeText({ text: '' });
    console.error('Failed to inject content script:', error);
    forwardToPopup({ type: 'error', error: error.message });
    recordRunState({ type: 'error', error: error.message });
  }
}

// Stop (save what we have) or cancel (discard), routed to the tab that is crawling
async function controlDownload(action) {
  if (action === 'cancel' || action === 'stop') {
    chrome.action.setBadgeText({ text: '' });
  }
  const { uwdRun } = await chrome.storage.session.get('uwdRun');
  const active = uwdRun && (uwdRun.state === 'starting' || uwdRun.state === 'running');
  if (!active || uwdRun.tabId === undefined) return;

  try {
    await chrome.tabs.sendMessage(uwdRun.tabId, { type: 'control', action });
  } catch (error) {
    forwardToPopup({ type: 'error', error: 'Could not reach the page: ' + error.message });
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

// Converts a byte array to base64 in chunks to avoid call-stack overflow on large inputs
function bytesToBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// ── Network ─────────────────────────────────────────────────────────────────

async function fetchResource(url, referrer, customHeaders = {}, options = {}) {
  const {
    useCookies = true,
    timeoutMs = 30000,
    sizeLimitBytes = Infinity,
    proxyUrl = null,
    userAgent = null
  } = options;

  let requestUrl = url;
  let headers;

  if (proxyUrl) {
    // Route through the PHP proxy. Custom headers are forwarded with an
    // X-Custom- prefix, which the proxy script strips before calling the target.
    requestUrl = proxyUrl + (proxyUrl.includes('?') ? '&' : '?') + 'url=' + encodeURIComponent(url);
    headers = {};
    for (const [name, value] of Object.entries(customHeaders || {})) {
      headers['X-Custom-' + name] = String(value);
    }
    if (userAgent) {
      headers['X-Custom-User-Agent'] = userAgent;
    }
  } else {
    // Note: Chrome silently drops Referer on fetch(); it is kept for parity.
    headers = { 'Referer': referrer, ...(customHeaders || {}) };
    if (userAgent) {
      headers['User-Agent'] = userAgent;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(requestUrl, {
      headers,
      credentials: (useCookies && !proxyUrl) ? 'include' : 'omit',
      signal: controller.signal
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    // Reject oversized bodies early when the server declares a length
    const declared = parseInt(response.headers.get('Content-Length') || '', 10);
    if (Number.isFinite(declared) && declared > sizeLimitBytes) {
      return { tooLarge: true, contentLength: declared };
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > sizeLimitBytes) {
      return { tooLarge: true, contentLength: bytes.byteLength };
    }

    return {
      base64: bytesToBase64(bytes),
      contentType: response.headers.get('Content-Type') || '',
      contentLength: bytes.byteLength,
      // Where the request actually ended up after redirects (used to spot sign-in bounces)
      finalUrl: response.url || url
    };

  } catch (error) {
    if (error.name === 'AbortError') throw new Error(`Timed out after ${timeoutMs} ms`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ── Downloads ───────────────────────────────────────────────────────────────

// Downloads files one at a time using data URIs (URL.createObjectURL is unavailable in MV3 service workers)
async function downloadIndividualFiles(files) {
  for (const file of files) {
    try {
      const base64 = file.base64 ?? bytesToBase64(new Uint8Array(file.data));
      const mime = (file.contentType || 'application/octet-stream').split(';')[0].trim();

      await chrome.downloads.download({
        url: `data:${mime};base64,${base64}`,
        filename: file.filename,
        saveAs: false
      });

      // Small gap between consecutive downloads
      await new Promise(r => setTimeout(r, 200));
    } catch (error) {
      console.error(`Failed to download ${file.filename}:`, error);
    }
  }
}

async function downloadZip(zipPayload, filename) {
  try {
    const base64 = typeof zipPayload === 'string'
      ? zipPayload
      : bytesToBase64(new Uint8Array(zipPayload));

    await chrome.downloads.download({
      url: `data:application/zip;base64,${base64}`,
      filename,
      saveAs: true
    });

  } catch (error) {
    console.error('Failed to download ZIP:', error);
    forwardToPopup({ type: 'error', error: 'Failed to download ZIP: ' + error.message });
  }
}

console.log('Ultimate Website Downloader background service worker loaded');
