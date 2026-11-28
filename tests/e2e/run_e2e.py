import time, json, zipfile, os, sys, shutil
from playwright.sync_api import sync_playwright

SITE = 'http://127.0.0.1:8765/'
EXT = '/tmp/ext'
PROFILE = '/tmp/uwd-e2e-profile'
LOG = '/tmp/site_requests.jsonl'
results = []

def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (('  -- ' + str(detail)) if (detail and not cond) else ''))

def server_log():
    if not os.path.exists(LOG): return []
    return [json.loads(l) for l in open(LOG) if l.strip()]

def clear_log():
    if os.path.exists(LOG): os.remove(LOG)

def wait_result(pop, timeout=120000):
    pop.wait_for_selector('#result-card:not(.hidden)', timeout=timeout)
    pop.wait_for_timeout(300)

def zip_entries(path):
    with zipfile.ZipFile(path) as z:
        return sorted(z.namelist()), {n: z.read(n).decode('utf-8', 'replace') for n in z.namelist() if n.endswith(('.html', '.css'))}

shutil.rmtree(PROFILE, ignore_errors=True)
clear_log()

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        PROFILE, channel='chromium', headless=True,
        args=['--disable-extensions-except=' + EXT, '--load-extension=' + EXT])
    time.sleep(2)
    sw = ctx.service_workers[0]
    ext_id = sw.url.split('/')[2]

    # A signed-in browser: the session cookie belongs to the site, as it would after a real login
    ctx.add_cookies([{'name': 'sessionid', 'value': 'abc123', 'url': SITE}])

    site = ctx.new_page()
    site.goto(SITE)
    site.bring_to_front()

    # Open the popup in a background tab so the site tab stays the "active tab", as it would for a user
    pop = ctx.new_page()
    pop.goto(f'chrome-extension://{ext_id}/popup.html')
    site.bring_to_front()          # make the site tab the active one again
    pop.reload()                   # the popup reads the active tab when it loads
    pop.wait_for_timeout(800)
    pop.set_viewport_size({'width': 420, 'height': 640})

    # ── Initial state ────────────────────────────────────────────────────
    check('site card shows the host', pop.inner_text('#site-host') == '127.0.0.1:8765', pop.inner_text('#site-host'))
    check('session pill reports the browser session', 'Session found' in pop.inner_text('#session-pill'), pop.inner_text('#session-pill'))
    check('cookie chips list the session cookie', 'sessionid' in pop.inner_text('#cookie-list'))
    pop.screenshot(path='/tmp/shots/01-initial.png')

    # ── Run 1: signed-in full crawl from the Full site preset ───────────
    pop.click('.preset[data-preset="full"]')
    pop.click('#start-download')
    wait_result(pop)
    title = pop.inner_text('#result-title')
    summary = pop.inner_text('#result-summary')
    check('run 1 completes', 'Download complete' in title, title)
    pop.screenshot(path='/tmp/shots/02-result-signed-in.png')

    log1 = server_log()
    paths1 = sorted({r['path'] for r in log1})
    check('crawler never requested /logout (skip rule held)', '/logout' not in paths1, paths1)
    protected = [r for r in log1 if r['path'] in ('/account', '/private/data')]
    check('protected pages were requested', len(protected) >= 2, protected)
    check('protected pages were served with the session (no 302 to login)',
          protected and all(r['session'] and r['status'] == 200 for r in protected), protected)
    check('the sitemap was read', '/sitemap.xml' in paths1, paths1)

    # Find the zip the background saved
    time.sleep(1.5)
    downloads = sw.evaluate("chrome.downloads.search({orderBy: ['-startTime']})")
    zips = [d for d in downloads if d.get('mime') == 'application/zip' or (d.get('finalUrl') or '').startswith('data:application/zip')]
    check('a ZIP was saved', len(zips) >= 1 and zips[0].get('state') == 'complete', [(d.get('mime'), d.get('state')) for d in downloads][:5])
    if zips:
        zpath = zips[0]['filename']
        names, texts = zip_entries(zpath)
        print('     zip entries:', names)
        for expected in ['index.html', 'about.html', 'docs/index.html', 'docs/intro.html',
                         'account.html', 'private/data.html', 'assets/static/site.css']:
            check(f'zip has {expected}', expected in names, names)
        check('logout page is not in the zip', not any(n.startswith('logout') for n in names))
        home = texts.get('index.html', '')
        check('home page links to saved About page locally', 'href="about.html"' in home, home[:300])
        check('home page stylesheet points at the local copy', 'assets/static/site.css' in home)
        check('logout link stays absolute (it was deliberately not followed)', f'href="{SITE}logout"' in home)
        css = texts.get('assets/static/site.css', '')
        check('CSS background image was downloaded and rewritten locally', 'url(bg.svg)' in css, css)
        check('account page content is saved (signed-in copy)', 'My account' in texts.get('account.html', ''))

    # ── Run 2: signed out. Protected pages should be flagged, not silently saved as logged-in ──
    ctx.clear_cookies()
    site.reload()
    site.bring_to_front()
    pop.reload(); pop.wait_for_timeout(800)
    pop.wait_for_selector('#session-pill')
    check('after clearing cookies the session pill says No session',
          'No session' in pop.inner_text('#session-pill'), pop.inner_text('#session-pill'))
    pop.click('.preset[data-preset="full"]')
    clear_log()
    pop.click('#start-download')
    wait_result(pop)
    warnings = pop.inner_text('#result-warnings') if pop.is_visible('#result-warnings') else ''
    check('run 2 shows a sign-in warning', 'sign-in' in warnings.lower(), warnings)
    pop.screenshot(path='/tmp/shots/03-result-signed-out.png')
    pop.click('#toggle-errors') if pop.is_visible('#toggle-errors') else None

    # ── Run 3: Signed-in area preset renders JavaScript pages (JS-only nav link) ─
    ctx.add_cookies([{'name': 'sessionid', 'value': 'abc123', 'url': SITE}])
    site.reload(); site.bring_to_front(); pop.reload(); pop.wait_for_timeout(800)
    pop.click('.preset[data-preset="signedin"]')
    check('signed-in preset turns JavaScript rendering on', pop.is_checked('#dynamic-content'))
    clear_log()
    pop.click('#start-download')
    pop.wait_for_selector('#run-card:not(.hidden)', timeout=20000)
    pop.wait_for_timeout(4000)
    pop.screenshot(path='/tmp/shots/04-run-in-progress.png')
    check('live run panel appeared while the crawl was running', pop.is_visible('#run-card'))
    wait_result(pop, timeout=240000)
    check('run 3 completes', 'Download complete' in pop.inner_text('#result-title'), pop.inner_text('#result-title'))
    time.sleep(1.5)
    downloads = sw.evaluate("chrome.downloads.search({orderBy: ['-startTime']})")
    zips = [d for d in downloads if d.get('mime') == 'application/zip' or (d.get('finalUrl') or '').startswith('data:application/zip')]
    if zips:
        names, texts = zip_entries(zips[0]['filename'])
        print('     run 3 zip entries:', names)
        check('JavaScript-only page was discovered and saved', 'jsonly.html' in names, names)
    else:
        check('run 3 ZIP saved', False, 'none')
    pop.screenshot(path='/tmp/shots/05-result-rendered.png')

    ctx.close()

passed = sum(1 for _, ok in results if ok)
print(f'\nend-to-end: {passed} passed, {len(results) - passed} failed')
sys.exit(0 if passed == len(results) else 1)
