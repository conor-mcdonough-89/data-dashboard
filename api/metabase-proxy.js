/* ═══════════════════════════════════════════════════════════════
   Vercel serverless proxy: /api/metabase/* → ${METABASE_URL}/*
   ═══════════════════════════════════════════════════════════════
   Wired up via vercel.json:

       /api/metabase/(.*)  →  /api/metabase-proxy?p=$1

   This avoids bracket-filename catch-alls (which can be flaky in
   some Vercel deployments) and uses a normal filename plus an
   explicit rewrite rule.

   Required Vercel env var:
       METABASE_URL = https://metabase.your-company.com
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

  // The vercel.json rewrite drops the matched path into ?p=...
  // Forward any other query params unchanged.
  const params = reqUrl.searchParams;
  const tail = params.get('p') || '';
  params.delete('p');
  const queryStr = params.toString();
  const target = upstreamBase + '/' + tail.replace(/^\/+/, '') + (queryStr ? '?' + queryStr : '');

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

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders
  });
}
