/* ═══════════════════════════════════════════════════════════════
   Tiny static + Metabase proxy server (zero dependencies).
   ═══════════════════════════════════════════════════════════════
   Serves the dashboard files and forwards /api/metabase/* requests
   to METABASE_URL so the browser doesn't need cross-origin access
   to Metabase. Run with:

       METABASE_URL=https://metabase.example.com node server.js

   Optional env vars:
       PORT          (default 8080)
       BIND_ADDR     (default 127.0.0.1)
   ═══════════════════════════════════════════════════════════════ */

'use strict';

const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const url   = require('url');

const PORT          = parseInt(process.env.PORT || '8080', 10);
const BIND_ADDR     = process.env.BIND_ADDR || '127.0.0.1';
const METABASE_URL  = (process.env.METABASE_URL || '').replace(/\/+$/, '');
const PROXY_PREFIX  = '/api/metabase';
const STATIC_DIR    = __dirname;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.ico':  'image/x-icon',
  '.txt':  'text/plain; charset=utf-8'
};

// ─── Static files ───
function serveStatic(req, res) {
  let pathname = url.parse(req.url).pathname || '/';
  if (pathname === '/') pathname = '/index.html';

  // Resolve safely inside STATIC_DIR
  const filePath = path.normalize(path.join(STATIC_DIR, pathname));
  if (!filePath.startsWith(STATIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

// ─── Metabase proxy ───
const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'
]);

function proxyToMetabase(req, res) {
  if (!METABASE_URL) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: 'METABASE_URL env var is not set on the dashboard server.'
    }));
    return;
  }

  const tail = req.url.slice(PROXY_PREFIX.length) || '/';
  let target;
  try {
    target = new URL(METABASE_URL + tail);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid METABASE_URL: ' + e.message }));
    return;
  }

  const headers = {};
  for (const k of Object.keys(req.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = req.headers[k];
  }
  // Force the upstream host header to match the target
  headers.host = target.host;

  const lib = target.protocol === 'https:' ? https : http;
  const opts = {
    method: req.method,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    path: target.pathname + target.search,
    headers
  };

  const upstream = lib.request(opts, (upRes) => {
    const respHeaders = {};
    for (const k of Object.keys(upRes.headers)) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) respHeaders[k] = upRes.headers[k];
    }
    res.writeHead(upRes.statusCode || 502, respHeaders);
    upRes.pipe(res);
  });

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'Upstream Metabase error: ' + err.message }));
  });

  req.pipe(upstream);
}

// ─── Server ───
const server = http.createServer((req, res) => {
  if (req.url === PROXY_PREFIX || req.url.startsWith(PROXY_PREFIX + '/')) {
    proxyToMetabase(req, res);
  } else {
    serveStatic(req, res);
  }
});

server.listen(PORT, BIND_ADDR, () => {
  console.log(`Dashboard listening on http://${BIND_ADDR}:${PORT}`);
  if (METABASE_URL) {
    console.log(`Proxying ${PROXY_PREFIX}/* → ${METABASE_URL}`);
  } else {
    console.warn('WARNING: METABASE_URL is not set — Sync will fail until you set it.');
  }
});
