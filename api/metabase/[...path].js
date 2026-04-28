/* ═══════════════════════════════════════════════════════════════
   Vercel serverless proxy: /api/metabase/* → ${METABASE_URL}/*
   ═══════════════════════════════════════════════════════════════
   File-based routing: this file at api/metabase/[...path].js
   handles every request beneath /api/metabase/. It runs on the
   Edge runtime so streaming the (potentially large) swaps response
   doesn't bump into Vercel's serverless function payload limits.

   Configure once in Vercel → Project → Settings → Environment
   Variables:

       METABASE_URL = https://metabase.your-company.com

   Then redeploy.
   ═══════════════════════════════════════════════════════════════ */

export const config = { runtime: 'edge' };

// Hop-by-hop / connection headers that must not be forwarded.
const STRIP_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding',
  'upgrade', 'content-length',
  // Vercel-injected headers that confuse upstream Metabase
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'x-real-ip', 'x-vercel-id', 'x-vercel-deployment-url',
  'x-vercel-forwarded-for', 'x-vercel-ip-city',
  'x-vercel-ip-country', 'x-vercel-ip-country-region',
  'x-vercel-ip-latitude', 'x-vercel-ip-longitude',
  'x-vercel-ip-timezone', 'x-vercel-proxied-for',
  'x-vercel-proxy-signature', 'x-vercel-proxy-signature-ts'
]);

const STRIP_RESPONSE_HEADERS = new Set([
  'transfer-encoding', 'connection', 'keep-alive',
  'content-encoding', 'content-length'
]);

function jsonError(status, message) {
  return new Response(JSON.stringify({ error: message }), {
    status: status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export default async function handler(req) {
  const upstreamBase = (process.env.METABASE_URL || '').replace(/\/+$/, '');
  if (!upstreamBase) {
    return jsonError(500, 'METABASE_URL env var is not set on this deployment.');
  }

  let reqUrl;
  try {
    reqUrl = new URL(req.url);
  } catch (e) {
    return jsonError(400, 'Bad request URL');
  }

  // Strip the /api/metabase prefix to derive the upstream path.
  const tail = reqUrl.pathname.replace(/^\/api\/metabase/, '') || '/';
  const target = upstreamBase + tail + (reqUrl.search || '');

  const fwdHeaders = new Headers();
  req.headers.forEach((value, key) => {
    if (!STRIP_REQUEST_HEADERS.has(key.toLowerCase())) {
      fwdHeaders.set(key, value);
    }
  });

  const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
  const init = {
    method: req.method,
    headers: fwdHeaders,
    redirect: 'manual'
  };
  if (hasBody) {
    // Read fully — request bodies in this app are small (login
    // creds, native SQL payloads), and buffering avoids
    // duplex/streaming inconsistencies across Edge environments.
    init.body = await req.arrayBuffer();
  }

  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch (err) {
    return jsonError(502, 'Upstream Metabase error: ' + (err && err.message ? err.message : String(err)));
  }

  const respHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) {
      respHeaders.set(key, value);
    }
  });

  // Stream the upstream body straight back so large datasets
  // (e.g. the swaps query) don't have to fit in memory.
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders
  });
}
