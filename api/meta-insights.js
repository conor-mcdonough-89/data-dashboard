/* ═══════════════════════════════════════════════════════════════
   Vercel Edge function: /api/meta-insights
   ═══════════════════════════════════════════════════════════════
   Returns the AOIS Meta-ads test group (spend + leads per ad set,
   with store IDs parsed from ad-set names) for the AOIS Trade-In tab.

   The access token stays server-side. Required / optional env vars:
       META_ACCESS_TOKEN   (required)  Graph API token with ads_read
       META_ACCOUNT_ID     (optional)  defaults to 3633431400016059
       META_ADSET_FILTER   (optional)  defaults to "AOIS - Bats"

   Response shape:
     { synced_at, account_id, campaign, adsets: [
         { id, label, stores:["451"], spend, leads, start } ] }
   On missing/failed config it returns { error, adsets: [] } so the
   tab degrades gracefully instead of throwing.
   ═══════════════════════════════════════════════════════════════ */

export const config = { runtime: 'edge' };

const GRAPH = 'https://graph.facebook.com/v21.0';

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

export default async function handler() {
  const token = (process.env.META_ACCESS_TOKEN || '').trim();
  if (!token) {
    return json(200, { error: 'META_ACCESS_TOKEN env var is not set on this deployment.', adsets: [] });
  }
  const acct = (process.env.META_ACCOUNT_ID || '3633431400016059').trim().replace(/^act_/, '');
  const filter = (process.env.META_ADSET_FILTER || 'AOIS - Bats').trim();
  const filterRe = new RegExp('^' + filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*-\\s*');

  const params = new URLSearchParams({
    fields: 'id,name,start_time,insights.date_preset(maximum){spend,actions}',
    filtering: JSON.stringify([{ field: 'name', operator: 'CONTAIN', value: filter }]),
    limit: '200',
    access_token: token
  });
  let url = `${GRAPH}/act_${acct}/adsets?${params}`;
  const adsets = [];
  try {
    while (url) {
      const res = await fetch(url);
      const payload = await res.json();
      if (payload && payload.error) {
        return json(502, { error: 'Meta error: ' + (payload.error.message || JSON.stringify(payload.error)), adsets: [] });
      }
      for (const a of (payload.data || [])) {
        const name = a.name || '';
        if (!name.startsWith(filter)) continue;
        const ins = ((a.insights && a.insights.data) || [{}])[0] || {};
        const spend = parseFloat(ins.spend || 0) || 0;
        let leads = 0;
        for (const key of ['offsite_conversion.fb_pixel_lead', 'lead', 'onsite_conversion.lead_grouped']) {
          const hit = (ins.actions || []).find((x) => x.action_type === key);
          if (hit) { leads = Math.round(parseFloat(hit.value || 0)) || 0; break; }
        }
        const label = name.replace(filterRe, '');
        const stores = label.match(/\d{2,5}/g) || [];
        adsets.push({
          id: a.id, label, stores,
          spend: Math.round(spend * 100) / 100, leads,
          start: (a.start_time || '').slice(0, 10)
        });
      }
      url = (payload.paging && payload.paging.next) || null;
    }
  } catch (e) {
    return json(502, { error: 'Meta request failed: ' + (e && e.message ? e.message : String(e)), adsets: [] });
  }
  adsets.sort((x, y) => y.spend - x.spend);
  return json(200, {
    synced_at: new Date().toISOString().slice(0, 10),
    account_id: acct, campaign: filter, adsets
  });
}
