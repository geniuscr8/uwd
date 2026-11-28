# Ultimate Website Downloader — 1.3.0

## Signed-in crawling
- Same-origin pages and assets are now fetched from the page itself, so they carry the browser session (cookies, including HttpOnly). Previously these went through the service worker, where first-party session cookies were not reliably sent.
- "Use my browser session" now controls this directly: off means requests are sent without cookies.
- New Session tab: lists the cookies for the current site, flags session-looking names, opens the site in a new tab so you can sign in, and adds cookies you paste (`name=value; name2=value2`) to the browser for that site. Pasted values are never saved by the extension.
- Pages that show a sign-in form are reported after the run.
- Pages that redirect to a sign-in URL are reported as a likely expired session.

## Finding all pages
- Reads `/sitemap.xml` and `Sitemap:` lines from `robots.txt`, following sitemap indexes. Toggle with "Find pages via sitemap.xml".
- Follows navigation links from `<a>` and `<area>`, `rel=next/prev/canonical`, `data-href`, `data-url`, `data-link`, `data-route`, `data-path`, `data-to`, and `onclick="location.href='…'"` handlers.
- "Render JavaScript pages": loads each page in a hidden same-origin frame and waits for scripts, so menus built in JavaScript are followed. Wait time is configurable.
- Scope controls: "Only follow paths starting with" and "Skip links containing". Logout links are skipped by default so a crawl does not sign you out.

## Control and feedback
- Stop & save: ends the crawl early and saves what was collected.
- Cancel: discards everything (two taps to confirm).
- Live run panel with pages found and crawled, file and error counts, elapsed time and a rough time-left estimate.
- Result panel with a summary, sign-in warnings, and the list of failed URLs with their errors.
- Run state is kept in session storage, so reopening the popup during a download shows its progress.
- A download that stops reporting progress for two minutes is shown as interrupted.

## Popup redesign
- Current site card with the host, favicon and session status.
- Presets: Single page, This section (current folder), Full site, Signed-in area.
- Five focused tabs: Crawl, Output, Session, Advanced, Proxy.
- Output preview shows the file name that will be saved.
- Settings are stored by control id. The cookie import box is never stored.

## Fixes
- ZIP output no longer contains empty folder entries.
- Background worker now records and forwards Stop/Cancel to the crawling tab.
- Background fetch results include the final URL after redirects.

## Testing
- `tests/test_logic.js`, `tests/test_crawl.js`, `tests/test_background.js`, `tests/test_popup.js`: 139 unit tests (run with Node 18+ from the extension folder).
- `tests/e2e/`: end-to-end run in headless Chromium against a local test site (sign-in, logout, sitemap, JavaScript-only navigation). Requires Playwright for Python and the `chromium` channel. Run `python3 tests/e2e/test_site_server.py 8765` in one terminal and `python3 tests/e2e/run_e2e.py` in another. Paths are set to `/tmp`; adjust `EXT` and `LOG` if needed.

## Known limitations
- Chrome's runtime message size limit (about 64 MiB) still caps very large ZIPs. An offscreen document would remove this limit.
- Rendering uses a same-origin frame. Sites that block framing (X-Frame-Options, frame-ancestors) fall back to the plain HTML.
- Rendering runs each page's scripts, which can submit forms or trigger side effects on some sites. Keep it off unless you need it.
- Cookies for cross-site asset hosts are not attached; those requests carry no session.
- The cookie import sets cookies for the current site's origin only.

# Ultimate Website Downloader — 1.2.0

## Fixes that stopped the extension from working
- Manifest icon paths pointed at `icons/`, which doesn't exist; now point at the root files.
- Background injected `lib/jszip.min.js`, a path that doesn't exist, so every download failed; now `jszip.min.js`.
- Popup looked up `#proxy-url`, which isn't in the HTML. The resulting null broke the constructor and no buttons worked. The Server tab's URL field is now used.
- `content.js` declared top-level classes, so a second download on the same tab threw "already declared". The script is now wrapped and guarded.
- Progress, complete and error events reached the popup twice (once directly, once re-forwarded by the background). The background no longer re-forwards them.

## Crawl and output fixes
- Linked non-HTML files (PDF, images, archives) were decoded as text and saved as `.html`; they are now saved as assets.
- Pages were never saved in "individual files" mode; they are now.
- Saved pages linked to the live site, so the copy didn't work offline. Links in HTML, `srcset`, inline styles and CSS are rewritten to local relative paths. Unmapped links become absolute.
- `url()` and `@import` references inside downloaded stylesheets (fonts, background images) are now followed.
- `data:`, `javascript:`, `mailto:` and fragment-only references are no longer treated as files.
- URLs that differ only by query string no longer overwrite each other; name collisions get `-2`, `-3`, … suffixes.
- "Preserve folder structure" now actually flattens assets into `assets/` when turned off.
- Extensionless files get an extension from their MIME type; the host name is no longer mistaken for an extension.
- `<base href>` is honoured.
- Duplicate queue entries are suppressed; each asset is attempted once.
- Charset from the Content-Type header is used when decoding pages.
- Files with an unfamiliar or missing content type are sniffed before being treated as pages.
- ZIP names get a `.zip` extension if missing.

## Settings that were previously ignored
- "Send cookies" now controls request credentials.
- Timeout (30 s) is enforced with an abort controller.
- "Use server proxy" routes fetches through the PHP proxy, with custom headers forwarded as `X-Custom-*`.
- "Auto-generate script" generates the PHP proxy when ticked.
- Custom headers JSON is validated before a download starts.

## Performance and robustness
- Large byte arrays are no longer passed through `String.fromCharCode(...bytes)`, which could overflow the call stack.
- Binary payloads move as base64 instead of JSON number arrays (much smaller and faster).
- Declared `Content-Length` is checked before the body is downloaded.

## PHP proxy
- Only http/https URLs whose host resolves to a public address are fetched.
- SSL verification is on (was off).
- Errors return a proper status and JSON body instead of an empty response.
- Header forwarding works whether or not `getallheaders()` is available.

## Known limitations
- Chrome's runtime message size limit (about 64 MiB) caps very large ZIPs and individual-file transfers. An offscreen document would remove this limit.
- Chrome drops the `Referer` header on `fetch()`; it is still sent as before but may not reach the server.
- Redirects through the PHP proxy are not re-checked against the private-address rule.
- The `cookies` permission in the manifest is no longer used and can be removed.
