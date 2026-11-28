import http.server, socketserver, json, time, sys
LOG = '/tmp/site_requests.jsonl'
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765

PAGE = """<!DOCTYPE html><html><head><title>{t}</title>
<link rel="stylesheet" href="/static/site.css">
</head><body>
<nav>
  <a href="/">Home</a> <a href="/about">About</a> <a href="/docs/">Docs</a>
  <a href="/account">Account</a> <a href="/logout">Log out</a>
</nav>
<main>{body}</main>
<img src="/static/logo.svg" alt="logo">
<script src="/static/app.js"></script>
</body></html>"""

ROUTES = {
  '/': ('Home', '<h1>Home</h1><p>Welcome.</p><a href="/about">About us</a> <a href="/jsnav">Tools</a>'),
  '/jsnav': ('Tools', '<h1>Tools</h1><div id="menu"></div><script>document.getElementById("menu").innerHTML = "<a href=\\"/jsonly\\">JS-only page</a>";</script>'),
  '/jsonly': ('JS only', '<h1>Only reachable through JavaScript navigation</h1>'),
  '/about': ('About', '<h1>About</h1><a href="/docs/intro">Intro</a>'),
  '/docs/': ('Docs', '<h1>Docs</h1><a href="/docs/intro">Introduction</a>'),
  '/docs/intro': ('Intro', '<h1>Intro</h1><p>Docs intro page.</p>'),
}
PROTECTED = {
  '/account': ('Account', '<h1>My account</h1><p>Private account data.</p>'),
  '/private/data': ('Data', '<h1>Private data</h1><p>Only for signed-in users.</p>'),
}
STATIC = {
  '/static/site.css': ('text/css', 'body{font-family:sans-serif;background:url(/static/bg.svg) no-repeat}'),
  '/static/bg.svg': ('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#eee"/></svg>'),
  '/static/logo.svg': ('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="9"/></svg>'),
  '/static/app.js': ('application/javascript', 'console.log("app");'),
}
SITEMAP = """<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>http://127.0.0.1:%d/docs/intro</loc></url>
  <url><loc>http://127.0.0.1:%d/private/data</loc></url>
  <url><loc>http://127.0.0.1:%d/logout</loc></url>
</urlset>"""

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def log_request_line(self, status):
        with open(LOG, 'a') as f:
            f.write(json.dumps({'path': self.path.split('?')[0], 'status': status,
                                'session': 'sessionid=' in (self.headers.get('Cookie') or ''),
                                'ts': time.time()}) + '\n')
    def send(self, status, ctype, body, headers=None):
        data = body.encode()
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)
        self.log_request_line(status)
    def do_GET(self):
        path = self.path.split('?')[0]
        has_session = 'sessionid=' in (self.headers.get('Cookie') or '')
        if path == '/logout':
            # Logging out clears the session, so a crawl that follows this link loses the login
            self.send(200, 'text/html', PAGE.format(t='Bye', body='<p>Logged out</p>'),
                      {'Set-Cookie': 'sessionid=; Path=/; Max-Age=0'})
            return
        if path == '/login':
            self.send(200, 'text/html', PAGE.format(t='Sign in', body='<form><input type="password" name="pw"></form>'))
            return
        if path == '/sitemap.xml':
            self.send(200, 'application/xml', SITEMAP % (PORT, PORT, PORT)); return
        if path in STATIC:
            ct, body = STATIC[path]; self.send(200, ct, body); return
        if path in ROUTES:
            t, b = ROUTES[path]; self.send(200, 'text/html', PAGE.format(t=t, body=b)); return
        if path in PROTECTED:
            if not has_session:
                self.send(302, 'text/html', '', {'Location': '/login?next=' + path}); return
            t, b = PROTECTED[path]; self.send(200, 'text/html', PAGE.format(t=t, body=b)); return
        self.send(404, 'text/html', PAGE.format(t='Not found', body='<h1>404</h1>'))

socketserver.ThreadingTCPServer.allow_reuse_address = True
with socketserver.ThreadingTCPServer(('127.0.0.1', PORT), H) as srv:
    srv.serve_forever()
