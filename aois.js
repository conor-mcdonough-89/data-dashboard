/* ═══════════════════════════════════════════════════════════════
   AOIS Trade-In tab
   ═══════════════════════════════════════════════════════════════
   Self-contained panel: DSG Always-On in-store bat trade-ins.
   • Initial render from the bundled snapshot (aois-data.js / aois-stores.js
     / aois-states.js / aois-testgroup.js).
   • "Sync" pulls live data: trade-ins via the shared Metabase proxy
     (Metabase.query, same auth/DB as the seller tabs — rails + datawarehouse
     + item_importer all live in the same BigQuery database) and the Meta
     test group via /api/meta-insights.
   Renders into #panel-aois. All DOM ids are prefixed "aois-"; CSS is scoped
   under .aois-root (see aois.css).
   ═══════════════════════════════════════════════════════════════ */

var AOIS = (function () {
  'use strict';

  var DATA   = window.__AOIS_DATA__   || { totals: {}, stores: [], store_day: [], recent: [], monthly: [] };
  var STORES = window.__AOIS_STORES__ || {};
  var TOPO   = window.__AOIS_STATES__ || null;
  var TG     = window.__AOIS_TG__     || { adsets: [] };

  var inited = false;
  var statesFeat, meshFeat, mapSvg, trendSvg, tip;
  var MIND, MAXD, winFrom, winTo;
  var sortKey = 'tx', sortDir = -1, search = '', hlId = null, testSince = null, AGG;

  var $ = function (id) { return document.getElementById('aois-' + id); };
  var fmt  = function (n) { return d3.format(',')(Math.round(n)); };
  var usd  = function (n) { return '$' + d3.format(',')(Math.round(n)); };
  var usd2 = function (n) { return '$' + d3.format(',.2f')(n || 0); };

  // ─── canonical queries (BigQuery; same dialect as metabase.js) ───
  var TIQ =
    'WITH tiq AS (\n' +
    '  SELECT DISTINCT listing_id, quote_id, event_name, quote_completed_at, listing_created_at\n' +
    '  FROM datawarehouse.trade_in_quotes\n' +
    "  WHERE UPPER(partner_name) LIKE 'DICK%' AND event_type='AOIS_PROGRAM'\n" +
    "    AND quote_status='COMPLETED' AND listing_status IN ('accepted','audited'))";
  var JOINQL =
    'FROM tiq LEFT JOIN item_importer.public_quote_listing ql\n' +
    '  ON ql.quote_id = tiq.quote_id AND ql.listing_id = tiq.listing_id';
  var SID =
    "COALESCE(REGEXP_EXTRACT(tiq.event_name, r'Store #(\\d+)'), REGEXP_EXTRACT(tiq.event_name, r'#(\\d+)'))";
  var SID_AV =
    "COALESCE(REGEXP_EXTRACT(ANY_VALUE(tiq.event_name), r'Store #(\\d+)'), REGEXP_EXTRACT(ANY_VALUE(tiq.event_name), r'#(\\d+)'))";
  var DSG = 'ROUND(SUM(SAFE_CAST(ql.cash_offer_amount AS FLOAT64)),2)';
  var SLS = 'ROUND(SUM(SAFE_CAST(ql.latest_cash_offer_amount AS FLOAT64)),2)';

  var SQL_AGG = TIQ + '\nSELECT ' + SID + ' AS store_id, ANY_VALUE(tiq.event_name) AS sample_event_name,\n' +
    '  COUNT(DISTINCT tiq.quote_id) AS transactions, COUNT(*) AS bats,\n' +
    '  ' + DSG + ' AS dsg_value, ' + SLS + ' AS sls_value,\n' +
    '  CAST(MIN(tiq.quote_completed_at) AS STRING) AS first_trade,\n' +
    '  CAST(MAX(tiq.quote_completed_at) AS STRING) AS last_trade\n' + JOINQL +
    '\nGROUP BY store_id ORDER BY transactions DESC';

  var SQL_SD = TIQ + '\nSELECT ' + SID + ' AS store_id,\n' +
    "  FORMAT_DATE('%Y-%m-%d', COALESCE(DATE(tiq.quote_completed_at), DATE(tiq.listing_created_at))) AS d,\n" +
    '  COUNT(DISTINCT tiq.quote_id) AS t, COUNT(*) AS b, ' + DSG + ' AS v\n' + JOINQL +
    '\nWHERE ' + SID + ' IS NOT NULL\nGROUP BY store_id, d ORDER BY d';

  var SQL_RECENT = TIQ + '\nSELECT ' + SID_AV + ' AS store_id,\n' +
    '  CAST(MAX(tiq.quote_completed_at) AS STRING) AS completed_at,\n' +
    '  COUNT(*) AS bats, ' + DSG + ' AS value\n' + JOINQL +
    '\nWHERE tiq.quote_completed_at IS NOT NULL\nGROUP BY tiq.quote_id ORDER BY completed_at DESC LIMIT 20';

  var SQL_MONTH = TIQ + '\nSELECT CAST(DATE_TRUNC(DATE(tiq.quote_completed_at), MONTH) AS STRING) AS month,\n' +
    '  COUNT(DISTINCT tiq.quote_id) AS transactions, COUNT(*) AS bats, ' + DSG + ' AS dsg_value\n' + JOINQL +
    '\nGROUP BY month ORDER BY month';

  // ─── date window ───
  var shiftDays = function (iso, n) { var d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  var clampDay  = function (iso) { return !iso ? MIND : (iso < MIND ? MIND : (iso > MAXD ? MAXD : iso)); };
  var isAllTime = function () { return winFrom <= MIND && winTo >= MAXD; };
  var monthInWin = function (ym) { return (ym + '-31') >= winFrom && (ym + '-01') <= winTo; };
  var QUICK = [
    { key: 'all', label: 'All-time',  range: function () { return [MIND, MAXD]; } },
    { key: 'ytd', label: 'YTD',       range: function () { return [MAXD.slice(0, 4) + '-01-01', MAXD]; } },
    { key: 'mtd', label: 'MTD',       range: function () { return [MAXD.slice(0, 7) + '-01', MAXD]; } },
    { key: 'd7',  label: 'Last 7D',   range: function () { return [shiftDays(MAXD, -6), MAXD]; } },
    { key: 'yes', label: 'Yesterday', range: function () { return [MAXD, MAXD]; } }
  ];

  function recomputeBounds() {
    var days = DATA.store_day.map(function (r) { return r.d; });
    MIND = days.reduce(function (a, b) { return a < b ? a : b; }, days[0]);
    MAXD = days.reduce(function (a, b) { return a > b ? a : b; }, days[0]);
    winFrom = MIND; winTo = MAXD;
  }

  function aggregate() {
    var per = new Map(), tx = 0, bats = 0, val = 0;
    if (isAllTime()) {
      DATA.stores.forEach(function (s) {
        per.set(s.store_id, { tx: s.transactions, bats: s.bats, val: s.dsg || 0 });
        tx += s.transactions; bats += s.bats; val += s.dsg || 0;
      });
    } else {
      DATA.store_day.forEach(function (r) {
        if (r.d < winFrom || r.d > winTo) return;
        var e = per.get(r.id) || { tx: 0, bats: 0, val: 0 };
        e.tx += r.t; e.bats += r.b; e.val += r.v || 0; per.set(r.id, e);
        tx += r.t; bats += r.b; val += r.v || 0;
      });
    }
    var stores = [];
    per.forEach(function (o, id) {
      if (o.tx > 0 || o.bats > 0) {
        var ref = STORES[id] || {};
        stores.push({ id: id, tx: o.tx, bats: o.bats, val: o.val,
          name: ref.name || ('Store #' + id), rank: ref.rank, lat: ref.lat, lng: ref.lng });
      }
    });
    return { per: per, stores: stores, totals: { tx: tx, bats: bats, val: val, stores: stores.length } };
  }

  // ─── KPIs ───
  function renderKPIs() {
    var t = AGG.totals, allTime = isAllTime();
    var txV   = allTime ? DATA.totals.transactions : t.tx;
    var batsV = allTime ? DATA.totals.bats : t.bats;
    var valV  = allTime ? (DATA.totals.dsg_value || 0) : t.val;
    var cards = [
      { label: 'Transactions', value: fmt(txV), sub: 'customer trade-in visits', accent: true },
      { label: 'Bats accepted', value: fmt(batsV), sub: 'individual bats traded in' },
      { label: 'DSG value paid', value: usd(valV), sub: 'store credit issued', accent: true },
      { label: 'Avg $ / visit', value: usd(txV ? valV / txV : 0), sub: 'avg credit per transaction' },
      { label: 'Active stores', value: fmt(t.stores), sub: 'stores with ≥1 trade-in' }
    ];
    $('kpis').innerHTML = cards.map(function (c) {
      return '<div class="card kpi ' + (c.accent ? 'accent' : '') + '"><div class="label">' + c.label +
        '</div><div class="value">' + c.value + '</div><div class="sub">' + c.sub + '</div></div>';
    }).join('');
    var um = DATA.unmapped_bucket;
    var pl = function (n, w) { return fmt(n) + ' ' + w + (n === 1 ? '' : 's'); };
    $('unmappedNote').textContent = um
      ? 'Note: ' + pl(um.transactions, 'transaction') + ' (' + pl(um.bats, 'bat') + ') couldn’t be tied to a specific store ID and are excluded from the map & leaderboard.'
      : '';
    $('rangeNote').textContent = (allTime ? 'all dates · ' : '') + winFrom + ' → ' + winTo;
  }

  // ─── map (D3 AlbersUSA) ───
  function renderMap() {
    var wrap = $('mapwrap'); if (!wrap) return;
    var W = wrap.clientWidth || 820, H = Math.max(360, W * 0.62);
    if (!W) return;
    mapSvg.attr('viewBox', '0 0 ' + W + ' ' + H).selectAll('*').remove();
    var proj = d3.geoAlbersUsa().fitSize([W, H - 30], statesFeat);
    var path = d3.geoPath(proj);
    mapSvg.append('g').selectAll('path').data(statesFeat.features).join('path').attr('class', 'state').attr('d', path);
    mapSvg.append('path').datum(meshFeat).attr('fill', 'none').attr('stroke', 'var(--border)').attr('stroke-width', 0.75).attr('d', path);

    var maxTx = d3.max(AGG.stores, function (d) { return d.tx; }) || 1;
    var r = d3.scaleSqrt().domain([0, maxTx]).range([0, 26]);
    var byLoc = d3.group(AGG.stores.filter(function (d) { return d.lat != null; }), function (d) { return d.lat + ',' + d.lng; });
    var pts = [];
    byLoc.forEach(function (arr) {
      arr.forEach(function (d, i) {
        var p = proj([d.lng, d.lat]); if (!p) return;
        var x = p[0], y = p[1];
        if (arr.length > 1) { var a = (i / arr.length) * 2 * Math.PI; x += Math.cos(a) * 6; y += Math.sin(a) * 6; }
        pts.push(Object.assign({ x: x, y: y }, d));
      });
    });
    pts.sort(function (a, b) { return b.tx - a.tx; });
    mapSvg.append('g').selectAll('circle').data(pts).join('circle')
      .attr('class', function (d) { return 'bubble' + (d.id === hlId ? ' hl' : ''); })
      .attr('cx', function (d) { return d.x; }).attr('cy', function (d) { return d.y; })
      .attr('r', function (d) { return Math.max(2.2, r(d.tx)); })
      .on('mousemove', function (e, d) {
        tip.html('<b>' + d.name + '</b> · #' + d.id + '<br><span class="k">Transactions</span> <b>' + fmt(d.tx) + '</b>' +
          '<br><span class="k">Bats</span> <b>' + fmt(d.bats) + '</b>' +
          '<br><span class="k">DSG value</span> <b>' + usd(d.val || 0) + '</b>' +
          (d.rank ? '<br><span class="k">Program rank</span> #' + d.rank : '')).style('opacity', 1);
        var wr = wrap.getBoundingClientRect();
        tip.style('left', (e.clientX - wr.left + 12) + 'px').style('top', (e.clientY - wr.top + 12) + 'px');
      })
      .on('mouseleave', function () { tip.style('opacity', 0); })
      .on('click', function (e, d) {
        hlId = (hlId === d.id ? null : d.id); renderMap(); renderLeaderboard();
        var row = document.querySelector('#aois-lbBody tr[data-id="' + d.id + '"]'); if (row && hlId) row.scrollIntoView({ block: 'center' });
      });

    var legVals = [maxTx, Math.round(maxTx / 3), Math.max(1, Math.round(maxTx / 12))].filter(function (v, i, a) { return a.indexOf(v) === i; });
    var ly = H - 12, leg = mapSvg.append('g').attr('class', 'legend'), gx = 22;
    legVals.forEach(function (v) {
      var rr = Math.max(2.2, r(v));
      leg.append('circle').attr('cx', gx + rr).attr('cy', ly - rr).attr('r', rr);
      leg.append('text').attr('x', gx + rr).attr('y', ly + 12).attr('text-anchor', 'middle').text(fmt(v));
      gx += rr * 2 + 34;
    });
    leg.append('text').attr('x', 22).attr('y', ly - 46).text('transactions');
  }

  // ─── trend ───
  function renderTrend() {
    var wrap = $('trendwrap'); if (!wrap) return;
    var W = wrap.clientWidth || 420, H = 300, m = { t: 14, r: 38, b: 34, l: 40 };
    if (!W) return;
    trendSvg.attr('viewBox', '0 0 ' + W + ' ' + H).selectAll('*').remove();
    var data = DATA.monthly.map(function (d) { return { ym: d.month.slice(0, 7), tx: d.transactions, bats: d.bats, dsg: d.dsg || 0 }; });
    var x = d3.scaleBand().domain(data.map(function (d) { return d.ym; })).range([m.l, W - m.r]).padding(0.18);
    var yT = d3.scaleLinear().domain([0, d3.max(data, function (d) { return d.tx; }) * 1.1 || 1]).range([H - m.b, m.t]);
    var yB = d3.scaleLinear().domain([0, d3.max(data, function (d) { return d.bats; }) * 1.1 || 1]).range([H - m.b, m.t]);
    trendSvg.append('g').selectAll('rect').data(data).join('rect')
      .attr('class', function (d) { return 'barT' + (monthInWin(d.ym) ? '' : ' dim'); })
      .attr('x', function (d) { return x(d.ym); }).attr('width', x.bandwidth())
      .attr('y', function (d) { return yT(d.tx); }).attr('height', function (d) { return H - m.b - yT(d.tx); })
      .append('title').text(function (d) { return d.ym + '\n' + fmt(d.tx) + ' transactions\n' + fmt(d.bats) + ' bats\n' + usd(d.dsg) + ' DSG value'; });
    trendSvg.append('path').datum(data).attr('class', 'lineB')
      .attr('d', d3.line().x(function (d) { return x(d.ym) + x.bandwidth() / 2; }).y(function (d) { return yB(d.bats); }));
    var tickEvery = Math.ceil(data.length / 6);
    trendSvg.append('g').attr('class', 'axis').attr('transform', 'translate(0,' + (H - m.b) + ')')
      .call(d3.axisBottom(x).tickValues(data.map(function (d) { return d.ym; }).filter(function (_, i) { return i % tickEvery === 0; })).tickSizeOuter(0));
    trendSvg.append('g').attr('class', 'axis').attr('transform', 'translate(' + m.l + ',0)').call(d3.axisLeft(yT).ticks(4).tickSizeOuter(0));
    var lg = trendSvg.append('g').attr('font-size', '10.5').attr('fill', 'var(--muted-foreground)');
    lg.append('rect').attr('x', m.l).attr('y', 2).attr('width', 9).attr('height', 9).attr('class', 'barT');
    lg.append('text').attr('x', m.l + 13).attr('y', 10).text('transactions');
    lg.append('line').attr('x1', m.l + 92).attr('x2', m.l + 108).attr('y1', 6).attr('y2', 6).attr('class', 'lineB');
    lg.append('text').attr('x', m.l + 112).attr('y', 10).text('bats');
  }

  // ─── leaderboard ───
  function sortedRows() {
    var rows = AGG.stores.slice();
    if (search) { var q = search.toLowerCase(); rows = rows.filter(function (d) { return d.name.toLowerCase().indexOf(q) >= 0 || String(d.id).indexOf(q) >= 0; }); }
    rows.sort(function (a, b) {
      var av = a[sortKey], bv = b[sortKey];
      if (sortKey === 'name') return sortDir * String(av).localeCompare(String(bv));
      if (sortKey === 'id') { av = +a.id; bv = +b.id; }
      if (av == null) return 1; if (bv == null) return -1;
      return sortDir * (av - bv);
    });
    return rows;
  }
  function renderLeaderboard() {
    var rows = sortedRows();
    $('lbCount').textContent = fmt(rows.length) + ' stores' + (search ? ' matching' : '');
    $('lbBody').innerHTML = rows.map(function (d) {
      return '<tr data-id="' + d.id + '" class="' + (d.id === hlId ? 'hl' : '') + '">' +
        '<td class="rankcell">' + (d.rank ? '#' + d.rank : '—') + '</td>' +
        '<td class="idcell">' + d.id + '</td><td>' + d.name + '</td>' +
        '<td class="num">' + fmt(d.tx) + '</td><td class="num">' + fmt(d.bats) + '</td>' +
        '<td class="num">' + usd(d.val) + '</td></tr>';
    }).join('');
    document.querySelectorAll('#aois-lb thead th').forEach(function (th) {
      var a = th.querySelector('.arr'); if (!a) return;
      a.textContent = th.dataset.k === sortKey ? (sortDir < 0 ? '▼' : '▲') : '';
    });
    document.querySelectorAll('#aois-lbBody tr').forEach(function (tr) {
      tr.onclick = function () { hlId = (hlId === tr.dataset.id ? null : tr.dataset.id); renderMap(); renderLeaderboard(); };
    });
  }

  // ─── latest trade-ins ───
  function fmtWhen(s) {
    try { return new Date(String(s).replace(' ', 'T').replace('+00', 'Z')).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
    catch (e) { return s; }
  }
  function renderRecent() {
    $('recentBody').innerHTML = (DATA.recent || []).map(function (r) {
      var ref = STORES[r.id] || {};
      return '<tr><td>' + fmtWhen(r.at) + '</td><td>' + (ref.name || ('Store #' + r.id)) +
        ' <span class="muted">#' + r.id + '</span></td><td class="num">' + fmt(r.b) + '</td><td class="num">' + usd(r.v || 0) + '</td></tr>';
    }).join('');
  }

  // ─── test group (live Meta → post-launch trade-ins) ───
  function txSince(storeIds, fromISO) {
    var set = new Set(storeIds), tx = 0, bats = 0, val = 0;
    DATA.store_day.forEach(function (r) { if (r.d >= fromISO && set.has(r.id)) { tx += r.t; bats += r.b; val += r.v || 0; } });
    return { tx: tx, bats: bats, val: val };
  }
  function renderTestGroup() {
    var body = $('tgBody'), foot = $('tgFoot'), sinceEl = $('tgSince');
    if (!TG || !TG.adsets || !TG.adsets.length) {
      body.innerHTML = '<tr><td colspan="8" class="muted" style="padding:16px">No Meta test data loaded.</td></tr>';
      foot.innerHTML = ''; return;
    }
    var flightStart = TG.adsets.reduce(function (m, a) { return (a.start && a.start < m) ? a.start : m; }, TG.adsets[0].start);
    if (testSince === null) {
      testSince = flightStart;
      sinceEl.value = flightStart; sinceEl.min = flightStart; sinceEl.max = MAXD;
      sinceEl.onchange = function () { testSince = sinceEl.value || flightStart; renderTestGroup(); };
    }
    $('tgSynced').textContent = ' · Meta synced ' + (TG.synced_at || '—');
    var sSpend = 0, sLeads = 0, sTx = 0, sVal = 0;
    body.innerHTML = TG.adsets.map(function (a) {
      var from = (a.start && a.start > testSince) ? a.start : testSince;
      var r = txSince(a.stores, from);
      sSpend += a.spend; sLeads += a.leads; sTx += r.tx; sVal += r.val;
      var names = a.stores.map(function (id) { return (STORES[id] && STORES[id].name) || ('#' + id); }).join(' + ');
      return '<tr><td>' + a.label + '<br><span class="muted" style="font-size:11.5px">' + names + ' · since ' + from + '</span></td>' +
        '<td class="num">' + usd2(a.spend) + '</td><td class="num">' + fmt(a.leads) + '</td>' +
        '<td class="num">' + (a.leads ? usd2(a.spend / a.leads) : '—') + '</td>' +
        '<td class="num">' + fmt(r.tx) + '</td><td class="num">' + usd(r.val) + '</td>' +
        '<td class="num">' + (r.tx ? usd2(a.spend / r.tx) : '—') + '</td>' +
        '<td class="num"><span class="tbd" title="Methodology TBD — test vs. matched-control or pre/post baseline.">TBD</span></td></tr>';
    }).join('');
    foot.innerHTML = '<tr style="font-weight:700"><td>Total · ' + TG.adsets.length + ' ad sets</td>' +
      '<td class="num">' + usd2(sSpend) + '</td><td class="num">' + fmt(sLeads) + '</td>' +
      '<td class="num">' + (sLeads ? usd2(sSpend / sLeads) : '—') + '</td>' +
      '<td class="num">' + fmt(sTx) + '</td><td class="num">' + usd(sVal) + '</td>' +
      '<td class="num">' + (sTx ? usd2(sSpend / sTx) : '—') + '</td>' +
      '<td class="num"><span class="tbd" title="Methodology TBD">TBD</span></td></tr>';
  }

  // ─── chrome ───
  function renderSynced() {
    var s = DATA.synced_at || '';
    try { s = new Date(DATA.synced_at).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (e) {}
    $('syncedAt').textContent = s;
    $('footer').innerHTML = 'Source: <b>datawarehouse.trade_in_quotes</b> (BigQuery via Metabase) · partner = DICK’S SPORTING GOODS · ' +
      'event_type = AOIS_PROGRAM · quote_status = COMPLETED · listing_status ∈ {accepted, audited}. $ values join item_importer.public_quote_listing. ' +
      'Geocoded to city centroids (US Census Gazetteer). Sync uses your Metabase connection (set via the header ↻ Sync).';
  }
  function markQuick() {
    document.querySelectorAll('#aois-quick button').forEach(function (b) {
      var q = QUICK.find(function (x) { return x.key === b.dataset.k; }), rng = q.range();
      b.classList.toggle('active', clampDay(rng[0]) === winFrom && clampDay(rng[1]) === winTo);
    });
  }
  function applyWindow() {
    AGG = aggregate(); markQuick();
    renderKPIs(); renderMap(); renderTrend(); renderLeaderboard(); renderTestGroup();
  }
  function buildDateControls() {
    var f = $('dFrom'), t = $('dTo');
    f.min = MIND; f.max = MAXD; t.min = MIND; t.max = MAXD; f.value = winFrom; t.value = winTo;
    $('quick').innerHTML = QUICK.map(function (q) { return '<button data-k="' + q.key + '">' + q.label + '</button>'; }).join('');
    f.onchange = function () { winFrom = clampDay(f.value); if (winFrom > winTo) { winTo = winFrom; t.value = winTo; } f.value = winFrom; applyWindow(); };
    t.onchange = function () { winTo = clampDay(t.value); if (winTo < winFrom) { winFrom = winTo; f.value = winFrom; } t.value = winTo; applyWindow(); };
    document.querySelectorAll('#aois-quick button').forEach(function (b) {
      b.onclick = function () { var rng = QUICK.find(function (x) { return x.key === b.dataset.k; }).range(); winFrom = clampDay(rng[0]); winTo = clampDay(rng[1]); f.value = winFrom; t.value = winTo; applyWindow(); };
    });
    markQuick();
  }
  function renderAll() { renderSynced(); renderKPIs(); renderMap(); renderTrend(); renderLeaderboard(); renderRecent(); renderTestGroup(); }

  var toastTimer;
  function toast(msg, err) {
    var t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.className = 'toast' + (err ? ' err' : ''); }, 4600);
  }

  // ─── live sync ───
  function num(x) { x = parseFloat(x); return isFinite(x) ? x : 0; }
  function assembleData(agg, sd, recent, monthly) {
    var stores = [], unmapped = null, totTx = 0, totBats = 0, totDsg = 0, totSls = 0;
    agg.forEach(function (r) {
      var sid = (r.store_id == null || r.store_id === '') ? null : String(r.store_id);
      var tx = Math.round(num(r.transactions)), bats = Math.round(num(r.bats)), dsg = num(r.dsg_value), sls = num(r.sls_value);
      totTx += tx; totBats += bats; totDsg += dsg; totSls += sls;
      var rec = { store_id: sid, transactions: tx, bats: bats, dsg: Math.round(dsg * 100) / 100, sls: Math.round(sls * 100) / 100,
        first_trade: r.first_trade, last_trade: r.last_trade, event_name: r.sample_event_name };
      if (sid === null) unmapped = rec; else stores.push(rec);
    });
    return {
      synced_at: new Date().toISOString(),
      totals: { transactions: totTx, bats: totBats, stores: stores.length, dsg_value: Math.round(totDsg * 100) / 100, sls_value: Math.round(totSls * 100) / 100 },
      unmapped_bucket: unmapped, stores: stores,
      store_day: sd.filter(function (r) { return r.store_id != null && r.store_id !== ''; }).map(function (r) {
        return { id: String(r.store_id), d: r.d, t: Math.round(num(r.t)), b: Math.round(num(r.b)), v: Math.round(num(r.v) * 100) / 100 };
      }),
      recent: recent.map(function (r) { return { id: String(r.store_id), at: r.completed_at, b: Math.round(num(r.bats)), v: Math.round(num(r.value) * 100) / 100 }; }),
      monthly: monthly.map(function (r) { return { month: String(r.month).slice(0, 10), transactions: Math.round(num(r.transactions)), bats: Math.round(num(r.bats)), dsg: Math.round(num(r.dsg_value) * 100) / 100 }; })
    };
  }
  function fetchMeta() {
    return fetch('/api/meta-insights').then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.adsets && j.adsets.length) { TG = j; window.__AOIS_TG__ = j; testSince = null; renderTestGroup(); return j.adsets.length + ' ad sets'; }
      return null; // keep snapshot / no token
    }).catch(function () { return null; });
  }
  function sync() {
    if (typeof Metabase === 'undefined' || !Metabase.isConfigured || !Metabase.isConfigured()) {
      toast('Connect Metabase first — open the header ↻ Sync and enter your connection.', true);
      return;
    }
    var btn = $('syncBtn'), lbl = btn.querySelector('.lbl'), old = lbl.textContent;
    btn.disabled = true; btn.classList.add('busy'); lbl.textContent = 'Syncing…';
    Promise.all([Metabase.query(SQL_AGG), Metabase.query(SQL_SD), Metabase.query(SQL_RECENT), Metabase.query(SQL_MONTH)])
      .then(function (res) {
        DATA = assembleData(res[0], res[1], res[2], res[3]); window.__AOIS_DATA__ = DATA;
        recomputeBounds(); testSince = null; buildDateControls(); AGG = aggregate(); renderAll();
        return fetchMeta();
      })
      .then(function (metaMsg) {
        toast('Synced — ' + fmt(DATA.totals.transactions) + ' transactions' + (metaMsg ? (' · ' + metaMsg) : ''));
      })
      .catch(function (e) { toast('Sync failed: ' + (e && e.message ? e.message : e), true); })
      .finally(function () { btn.disabled = false; btn.classList.remove('busy'); lbl.textContent = old; });
  }

  // ─── markup + init ───
  function buildMarkup() {
    document.getElementById('panel-aois').innerHTML =
      '<div class="aois-root">' +
        '<div class="aois-head"><div><h1>Always-On Trade-In Program</h1>' +
          '<p>DICK’S SPORTING GOODS · in-store baseball/softball bat trade-ins</p></div>' +
          '<div class="spacer"></div><div class="synced">Last synced<br><b id="aois-syncedAt">—</b></div>' +
          '<button class="aois-sync" id="aois-syncBtn"><span class="dot"></span><span class="lbl">Sync</span></button></div>' +
        '<div class="container">' +
          '<div class="filterbar"><div class="daterange"><span class="drlabel">From</span>' +
            '<input type="date" id="aois-dFrom"><span class="drlabel">to</span><input type="date" id="aois-dTo"></div>' +
            '<div class="segmented" id="aois-quick"></div>' +
            '<span class="pill"><span class="sq"></span>DICK’S only · AOIS program · completed trade-ins</span>' +
            '<span class="muted" id="aois-rangeNote" style="font-size:12px"></span></div>' +
          '<div class="kpis" id="aois-kpis"></div>' +
          '<div class="row2"><section class="card"><div class="panel-h"><h2>Trade-ins by store</h2>' +
            '<span class="hint">circle size = transactions · plotted by city</span></div>' +
            '<div class="map-wrap" id="aois-mapwrap"><svg id="aois-map"></svg><div class="tooltip" id="aois-tip"></div></div>' +
            '<div class="note" id="aois-unmappedNote"></div></section>' +
            '<section class="card"><div class="panel-h"><h2>Trade-ins over time</h2><span class="hint">monthly</span></div>' +
            '<div class="trend-wrap" id="aois-trendwrap"><svg id="aois-trend"></svg></div></section></div>' +
          '<div class="row2"><section class="card"><div class="panel-h"><h2>Store leaderboard</h2>' +
            '<span class="hint" id="aois-lbCount"></span></div>' +
            '<div class="lb-tools"><input id="aois-lbSearch" placeholder="Search store name or ID…" autocomplete="off">' +
            '<span class="muted" style="font-size:12px">Click a column to sort · click a row to highlight on map</span></div>' +
            '<div class="scroll"><table id="aois-lb"><thead><tr>' +
              '<th data-k="rank">Prog. rank <span class="arr"></span></th><th data-k="id">Store ID <span class="arr"></span></th>' +
              '<th data-k="name">Location <span class="arr"></span></th><th data-k="tx" class="num">Transactions <span class="arr">▼</span></th>' +
              '<th data-k="bats" class="num">Bats <span class="arr"></span></th><th data-k="val" class="num">DSG value <span class="arr"></span></th>' +
            '</tr></thead><tbody id="aois-lbBody"></tbody></table></div></section>' +
            '<section class="card"><div class="panel-h"><h2>Latest trade-ins</h2><span class="hint">20 most recent · all dates</span></div>' +
            '<div class="scroll"><table id="aois-recent"><thead><tr><th>When</th><th>Store</th><th class="num">Bats</th><th class="num">Value</th></tr></thead>' +
            '<tbody id="aois-recentBody"></tbody></table></div>' +
            '<p class="note">Value = DSG store credit issued (gift card). Bat condition isn’t recorded at trade time.</p></section></div>' +
          '<section class="card"><div class="panel-h"><h2>Test group — Meta ads <span class="badge live">Live</span></h2>' +
            '<span class="hint">Trade-ins since <input type="date" class="tgsince" id="aois-tgSince"> · post-launch, not tied to the filter above<span id="aois-tgSynced" class="muted"></span></span></div>' +
            '<div class="scroll" style="max-height:none"><table id="aois-tg"><thead><tr>' +
              '<th>Ad set · store(s)</th><th class="num">Ad spend</th><th class="num">Leads</th><th class="num">Cost / lead</th>' +
              '<th class="num">Trade-ins</th><th class="num">DSG value</th><th class="num">Cost / trade-in</th><th class="num">Incremental</th>' +
            '</tr></thead><tbody id="aois-tgBody"></tbody><tfoot id="aois-tgFoot"></tfoot></table></div>' +
            '<p class="testnote"><b>Live</b> from Meta Ads (account <code>02_SidelineSwap</code>, campaign <code>AOIS - Bats</code>): ' +
            'ad-set names are parsed for store #s and joined to trade-ins (one ad set covers two stores: Oklahoma City 1592 &amp; Moore 1080). ' +
            '<b>Leads</b> = Meta pixel lead events. <b>Trade-ins / DSG value</b> count only completed trade-ins at the mapped store(s) ' +
            '<b>on/after the ad set launched</b> (the "since" date above) — independent of the date filter, so pre-launch trade-ins are never credited. ' +
            '<b>Incremental</b> stays <span class="tbd" title="Methodology TBD">TBD</span> until we lock the lift methodology.</p></section>' +
          '<div class="aois-footer" id="aois-footer"></div>' +
        '</div><div class="toast" id="aois-toast"></div></div>';
  }

  function init() {
    if (inited) return;
    if (typeof d3 === 'undefined' || typeof topojson === 'undefined' || !TOPO) {
      document.getElementById('panel-aois').innerHTML = '<div style="padding:40px;color:#888">AOIS tab could not load D3/topology assets.</div>';
      inited = true; return;
    }
    inited = true;
    buildMarkup();
    recomputeBounds();
    statesFeat = topojson.feature(TOPO, TOPO.objects.states);
    meshFeat = topojson.mesh(TOPO, TOPO.objects.states, function (a, b) { return a !== b; });
    mapSvg = d3.select('#aois-map'); trendSvg = d3.select('#aois-trend'); tip = d3.select('#aois-tip');
    $('syncBtn').onclick = sync;
    document.querySelectorAll('#aois-lb thead th').forEach(function (th) {
      th.onclick = function () {
        var k = th.dataset.k;
        if (k === sortKey) sortDir *= -1; else { sortKey = k; sortDir = (k === 'name' || k === 'id') ? 1 : -1; }
        renderLeaderboard();
      };
    });
    var st; $('lbSearch').oninput = function (e) { clearTimeout(st); st = setTimeout(function () { search = e.target.value.trim(); renderLeaderboard(); }, 120); };
    var rt; window.addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(function () { if ($('mapwrap') && $('mapwrap').clientWidth) { renderMap(); renderTrend(); } }, 150); });
    AGG = aggregate();
    buildDateControls();
    renderAll();
  }

  // Called by dashboard.js when the tab becomes visible (re-renders the
  // width-dependent charts now that the panel is no longer display:none).
  function show() {
    if (!inited) init();
    renderMap(); renderTrend();
  }

  return { init: init, show: show };
})();
