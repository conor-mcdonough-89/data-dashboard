/* ═══════════════════════════════════════════════════════════════
   Dashboard — all rendering logic (table, map, chart, insights)
   Ported from the single-file HTML template, now multi-sport.
   ═══════════════════════════════════════════════════════════════ */

var Dashboard = (function () {
  'use strict';

  // ─── State ───
  var allSports = [];       // array of sportData objects
  var activeSportId = null;  // current sport id
  var activeSport = null;    // current sportData reference
  var adView = false;        // true when the cross-sport Ad Candidates tab is active
  var adCache = null;        // { sportId: candidatesArray } cached per session
  var adFilter = 'ALL';      // active sport filter chip ('ALL' or sportId)

  // Combined (cross-sport) map state
  var combinedView = false;          // true when the Combined Map tab is active
  var combinedMap = null;            // Leaflet instance for the combined map
  var combinedMarkers = [];          // L.circleMarker objects on the combined map
  var combinedVisibility = {};       // { sportId: true/false }
  var combinedTooltipPinned = false;

  // Hardcoded sport color map for the Ad Candidates badges
  var SPORT_COLORS = {
    tennis: '#e8c84a',
    hockey: '#4a8fe8',
    baseball: '#4ae89a',
    softball: '#e84a6a',
    golf: '#a86fd6',
    lacrosse: '#e89a4a'
  };
  // Fallback palette so sports without a defined color still get distinct hues
  var FALLBACK_PALETTE = ['#5ad1c8', '#d65a9a', '#9ad64a', '#d6a14a', '#7a8ff0', '#e0e04a'];

  function sportColor(sport) {
    var key = (sport.detectedSport || sport.id || '').toLowerCase();
    return SPORT_COLORS[key] || '#6b7280';
  }

  // Combined-map color: known sports use SPORT_COLORS, others get a palette hue by index
  function combinedSportColor(sport, idx) {
    var key = (sport.detectedSport || sport.id || '').toLowerCase();
    return SPORT_COLORS[key] || FALLBACK_PALETTE[idx % FALLBACK_PALETTE.length];
  }

  // Per-sport rendering state (reset on sport switch)
  var sortCol = 'gmv_rank';
  var sortDir = 1;
  var leafletMap = null;
  var mapMarkers = [];
  var tooltipPinned = false;
  var chart = null;
  var chartBuilt = false;
  var mapBuilt = false;
  var trendingBuilt = false;
  var activeInsight = 'trajectory';
  var activeDashTab = 'table';
  var hideTradeIn = false;
  var buyersSortAsc = false;

  var ADMIN_URL_BASE = 'https://admin.sidelineswap.com/admin/users/';
  function adminUrl(id) { return ADMIN_URL_BASE + id; }

  // ─── Helpers ───
  function fmtMoney(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
  function fmtCat(c) {
    return c.replace(/-/g, ' ').split(' ').map(function (w) {
      return w.charAt(0).toUpperCase() + w.slice(1);
    }).join(' ');
  }

  function escapeHtml(str) {
    var div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ─── Sport icon map ───
  var SPORT_ICONS = {
    baseball: '\u26BE',
    softball: '\u{1F94E}',
    hockey: '\u{1F3D2}',
    golf: '\u26F3',
    lacrosse: '\u{1F94D}',
    football: '\u{1F3C8}',
    basketball: '\u{1F3C0}',
    soccer: '\u26BD',
    tennis: '\u{1F3BE}',
    volleyball: '\u{1F3D0}',
    skiing: '\u26F7',
    snowboarding: '\u{1F3C2}',
    default: '\u{1F3C6}'
  };

  function sportIcon(name) {
    var key = (name || '').toLowerCase().trim();
    return SPORT_ICONS[key] || SPORT_ICONS['default'];
  }

  // ══════════════════════════════════════════════
  // SPORT TABS & NAVIGATION
  // ══════════════════════════════════════════════

  function renderSportTabs() {
    var container = document.getElementById('sport-tabs');
    // Insert sport tabs before the Ad Candidates button (or fall back to the + button)
    var insertRef = document.getElementById('btn-ad-candidates') ||
                    document.getElementById('btn-add-sport');

    // Remove existing sport tabs (keep the special buttons)
    var existing = container.querySelectorAll('.sport-tab');
    existing.forEach(function (el) { el.remove(); });

    allSports.forEach(function (sport) {
      var btn = document.createElement('button');
      btn.className = 'sport-tab' + (sport.id === activeSportId ? ' active' : '');
      btn.setAttribute('data-sport', sport.id);

      var imported = sport.importedAt
        ? new Date(sport.importedAt).toLocaleDateString()
        : '';

      var canSync = sport.detectedSport && SyncUI.isKnownCategory(sport.detectedSport);
      var syncSpan = canSync
        ? ' <span class="sport-sync" title="Resync from Metabase">&#x21BB;</span>'
        : '';

      btn.innerHTML = sportIcon(sport.name) + ' ' + escapeHtml(sport.name) +
        (imported ? ' <span class="sport-meta">' + imported + '</span>' : '') +
        syncSpan +
        ' <span class="sport-export" title="Export snapshot">&#8681;</span>' +
        ' <span class="sport-delete" title="Delete sport">&times;</span>';

      // Click to switch
      btn.addEventListener('click', function (e) {
        if (e.target.classList.contains('sport-delete')) {
          e.stopPropagation();
          confirmDeleteSport(sport.id, sport.name);
          return;
        }
        if (e.target.classList.contains('sport-export')) {
          e.stopPropagation();
          Importer.exportSport(sport.id);
          return;
        }
        if (e.target.classList.contains('sport-sync')) {
          e.stopPropagation();
          SyncUI.open([sport.detectedSport]);
          return;
        }
        switchSport(sport.id);
      });

      container.insertBefore(btn, insertRef);
    });
  }

  function switchSport(sportId) {
    if (adView) {
      adView = false;
      var adBtn = document.getElementById('btn-ad-candidates');
      if (adBtn) adBtn.classList.remove('active');
      document.getElementById('header-pills').style.display = '';
    }
    if (combinedView) {
      combinedView = false;
      var cmBtnX = document.getElementById('btn-combined-map');
      if (cmBtnX) cmBtnX.classList.remove('active');
      document.getElementById('header-pills').style.display = '';
      // If returning to the already-active sport, the early return below would
      // skip restoring the dashboard, leaving the combined panel visible.
      if (activeSportId === sportId && activeSport) {
        renderSportTabs();
        updateHeader();
        showDashboard();
        switchDashTab(activeDashTab);
        return;
      }
    }
    if (activeSportId === sportId) return;

    activeSportId = sportId;
    activeSport = allSports.find(function (s) { return s.id === sportId; }) || null;

    // Persist
    try { localStorage.setItem('sls-active-sport', sportId); } catch (e) {}

    // Reset rendering state
    resetRenderState();

    // Update UI
    renderSportTabs();
    updateHeader();

    if (activeSport) {
      showDashboard();
      switchDashTab(activeDashTab);
    } else {
      showEmptyState();
    }
  }

  function resetRenderState() {
    sortCol = 'gmv_rank';
    sortDir = 1;
    chartBuilt = false;
    mapBuilt = false;
    trendingBuilt = false;
    activeInsight = 'trajectory';

    // Destroy chart
    if (chart) { chart.destroy(); chart = null; }

    // Destroy map
    if (leafletMap) {
      leafletMap.remove();
      leafletMap = null;
    }
    mapMarkers = [];
    tooltipPinned = false;
  }

  function updateHeader() {
    if (!activeSport) {
      document.getElementById('header-logo').textContent = 'SidelineSwap';
      document.getElementById('header-subtitle').textContent = 'Seller Dashboard';
      document.getElementById('total-sellers').textContent = '0';
      document.getElementById('total-gmv').textContent = '\u2014';
      document.getElementById('total-states').textContent = '\u2014';
      return;
    }

    var sellers = activeSport.sellers;
    var totalGMV = sellers.reduce(function (s, r) { return s + (r.total_gmv || 0); }, 0);
    var statesSet = {};
    sellers.forEach(function (r) { if (r.ship_from_state) statesSet[r.ship_from_state] = true; });
    var statesCount = Object.keys(statesSet).length;

    document.getElementById('header-logo').textContent =
      sportIcon(activeSport.name) + ' ' + activeSport.name + ' Sellers';
    document.getElementById('header-subtitle').textContent =
      'SidelineSwap \u00B7 ' + activeSport.numWeeks + '-Week Analysis';
    document.getElementById('total-sellers').textContent = sellers.length;
    document.getElementById('total-gmv').textContent = '$' + (totalGMV / 1e6).toFixed(2) + 'M';
    document.getElementById('total-states').textContent = statesCount;
  }

  function showDashboard() {
    document.getElementById('panel-empty').classList.remove('active');
    document.getElementById('dashboard-tabs').style.display = '';
    document.getElementById('header-pills').style.display = '';
  }

  function showEmptyState() {
    document.getElementById('dashboard-tabs').style.display = 'none';
    // Hide all panels
    document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
    document.getElementById('panel-empty').classList.add('active');
  }

  // ─── Dashboard sub-tabs ───
  function switchDashTab(name) {
    activeDashTab = name;

    document.querySelectorAll('#dashboard-tabs .tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-tab') === name);
    });

    document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
    var panel = document.getElementById('panel-' + name);
    if (panel) panel.classList.add('active');

    if (!activeSport) return;

    if (name === 'table') {
      buildTable();
    } else if (name === 'map') {
      // Small delay to ensure DOM is visible for Leaflet
      setTimeout(function () {
        buildMap();
        if (leafletMap) leafletMap.invalidateSize();
      }, 50);
    } else if (name === 'chart' && !chartBuilt) {
      buildStateFilters();
      buildChart('ALL');
      chartBuilt = true;
    } else if (name === 'trending' && !trendingBuilt) {
      buildTrending();
      trendingBuilt = true;
    }
  }

  // ─── Delete sport ───
  function confirmDeleteSport(sportId, sportName) {
    var overlay = document.getElementById('confirm-overlay');
    document.getElementById('confirm-message').textContent =
      'Delete all data for "' + sportName + '"? This cannot be undone.';
    overlay.classList.add('visible');

    var yesBtn = document.getElementById('confirm-yes');
    var noBtn = document.getElementById('confirm-no');

    function cleanup() {
      overlay.classList.remove('visible');
      yesBtn.removeEventListener('click', onYes);
      noBtn.removeEventListener('click', onNo);
    }

    function onYes() {
      cleanup();
      Importer.deleteSport(sportId).then(function () {
        allSports = allSports.filter(function (s) { return s.id !== sportId; });
        invalidateAdCache();
        if (adFilter === sportId) adFilter = 'ALL';
        delete combinedVisibility[sportId];
        if (adView) {
          // Stay on the Ad view; just re-render with updated sports
          if (activeSportId === sportId) {
            activeSportId = null;
            activeSport = null;
            resetRenderState();
          }
          renderAdView();
          return;
        }
        if (combinedView) {
          // Stay on the Combined Map; drop the deleted sport and re-render
          if (activeSportId === sportId) {
            activeSportId = null;
            activeSport = null;
            resetRenderState();
          }
          renderSportTabs();
          renderCombinedToggles();
          addCombinedMarkers();
          return;
        }
        if (activeSportId === sportId) {
          activeSportId = null;
          activeSport = null;
          resetRenderState();
          if (allSports.length > 0) {
            switchSport(allSports[0].id);
          } else {
            renderSportTabs();
            updateHeader();
            showEmptyState();
          }
        } else {
          renderSportTabs();
        }
      });
    }

    function onNo() { cleanup(); }

    yesBtn.addEventListener('click', onYes);
    noBtn.addEventListener('click', onNo);
  }

  // ─── Called by importer on success ───
  function onSportImported(sportData) {
    var idx = allSports.findIndex(function (s) { return s.id === sportData.id; });
    if (idx >= 0) allSports[idx] = sportData;
    else allSports.push(sportData);

    invalidateAdCache();
    if (adView) {
      renderAdView();
      return;
    }
    if (combinedView) {
      renderCombinedToggles();
      addCombinedMarkers();
      return;
    }

    // If we're refreshing the currently-active sport, force a rebuild
    // (switchSport short-circuits when the id matches).
    if (activeSportId === sportData.id) {
      activeSport = sportData;
      resetRenderState();
      renderSportTabs();
      updateHeader();
      showDashboard();
      switchDashTab(activeDashTab);
    } else {
      switchSport(sportData.id);
    }
  }

  // ─── Called by SyncUI after batch sync completes ───
  function onSportsSynced(sportDataArray) {
    if (!sportDataArray || !sportDataArray.length) return;
    sportDataArray.forEach(function (sportData) {
      var idx = allSports.findIndex(function (s) { return s.id === sportData.id; });
      if (idx >= 0) allSports[idx] = sportData;
      else allSports.push(sportData);
    });

    invalidateAdCache();
    if (adView) {
      renderAdView();
      return;
    }
    if (combinedView) {
      renderCombinedToggles();
      addCombinedMarkers();
      return;
    }

    var target = sportDataArray[0];
    var stillActive = activeSportId && allSports.some(function (s) { return s.id === activeSportId; });
    var nextId = stillActive ? activeSportId : target.id;

    if (activeSportId === nextId) {
      activeSport = allSports.find(function (s) { return s.id === nextId; }) || null;
      resetRenderState();
      renderSportTabs();
      updateHeader();
      showDashboard();
      switchDashTab(activeDashTab);
    } else {
      activeSportId = null; // force switchSport to run
      switchSport(nextId);
    }
  }

  // ══════════════════════════════════════════════
  // TABLE
  // ══════════════════════════════════════════════

  function buildTable() {
    if (!activeSport) return;
    var sellers = activeSport.sellers;
    var numWeeks = activeSport.numWeeks;
    var thead = document.getElementById('table-head');

    var th = '<tr>' +
      '<th onclick="Dashboard.sortTable(\'gmv_rank\')">Rank \u21C5</th>' +
      '<th onclick="Dashboard.sortTable(\'seller_id\')" style="text-align:left">Seller ID \u21C5</th>' +
      '<th onclick="Dashboard.sortTable(\'ship_from_state\')" style="text-align:left">State \u21C5</th>' +
      '<th onclick="Dashboard.sortTable(\'total_gmv\')">Total GMV \u21C5</th>';

    for (var w = 1; w <= numWeeks; w++) {
      th += '<th onclick="Dashboard.sortTable(\'week_' + w + '\')">W' + w + ' \u21C5</th>';
    }
    th += '</tr>';
    thead.innerHTML = th;

    renderTableRows(sellers);
  }

  function sortTable(col) {
    if (sortCol === col) { sortDir *= -1; }
    else { sortCol = col; sortDir = 1; }
    var sorted = activeSport.sellers.slice().sort(function (a, b) {
      var av = a[col], bv = b[col];
      return typeof av === 'number' ? (av - bv) * sortDir : String(av).localeCompare(String(bv)) * sortDir;
    });
    renderTableRows(sorted);
  }

  function heatClass(val, max) {
    if (val === 0) return 'week-heat-0';
    var r = val / max;
    if (r < 0.05) return 'week-heat-1';
    if (r < 0.15) return 'week-heat-2';
    if (r < 0.30) return 'week-heat-3';
    if (r < 0.60) return 'week-heat-4';
    return 'week-heat-5';
  }

  function renderTableRows(data) {
    if (!activeSport) return;
    var sellers = activeSport.sellers;
    var numWeeks = activeSport.numWeeks;
    var search = (document.getElementById('table-search').value || '').toLowerCase();

    var filtered = data.filter(function (r) {
      return !search ||
        String(r.seller_id).includes(search) ||
        String(r.ship_from_state || '').toLowerCase().includes(search);
    });

    document.getElementById('table-info').textContent = filtered.length + ' of ' + sellers.length + ' sellers';

    var maxByWeek = {};
    for (var w = 1; w <= numWeeks; w++) {
      maxByWeek[w] = Math.max.apply(null, sellers.map(function (r) { return r['week_' + w] || 0; }));
    }

    var tbody = document.getElementById('table-body');
    tbody.innerHTML = filtered.map(function (r) {
      var rankBadge = r.gmv_rank <= 3
        ? '<span class="rank-badge top3">' + r.gmv_rank + '</span>'
        : '<span class="rank-badge">' + r.gmv_rank + '</span>';

      var weekCells = '';
      for (var w = 1; w <= numWeeks; w++) {
        var v = r['week_' + w] || 0;
        var cls = heatClass(v, maxByWeek[w]);
        weekCells += '<td class="' + cls + '">' +
          (v > 0 ? '$' + v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 }) : '\u2014') +
          '</td>';
      }

      var isTradeIn = !!r.trade_in_account;
      var sellerClass = 'seller-link' + (isTradeIn ? ' trade-in' : '');
      var tradeInEmoji = isTradeIn ? ' <span class="trade-in-badge">\u267B\uFE0F</span>' : '';

      return '<tr>' +
        '<td>' + rankBadge + '</td>' +
        '<td><a class="' + sellerClass + '" href="' + adminUrl(r.seller_id) + '" target="_blank">' + r.seller_id + tradeInEmoji + '</a></td>' +
        '<td>' + escapeHtml(r.ship_from_state || '') + '</td>' +
        '<td class="total-col">$' + (r.total_gmv || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + '</td>' +
        weekCells +
        '</tr>';
    }).join('');
  }

  function filterTable() {
    if (!activeSport) return;
    var sorted = activeSport.sellers.slice().sort(function (a, b) {
      var av = a[sortCol], bv = b[sortCol];
      return typeof av === 'number' ? (av - bv) * sortDir : String(av).localeCompare(String(bv)) * sortDir;
    });
    renderTableRows(sorted);
  }

  // ══════════════════════════════════════════════
  // MAP
  // ══════════════════════════════════════════════

  function unpinTooltip() {
    tooltipPinned = false;
    var tt = document.getElementById('map-tooltip');
    tt.classList.remove('visible', 'pinned');
  }

  function showLeafletTooltip(zip, group, containerX, containerY) {
    var tooltip = document.getElementById('map-tooltip');
    var container = document.getElementById('map-container');
    var topSeller = group.slice().sort(function (a, b) { return a.gmv_rank - b.gmv_rank; })[0];
    var lastWeek = topSeller['week_' + activeSport.numWeeks] || 0;

    var multiInfo = '';
    if (group.length > 1) {
      multiInfo = '<div class="tt-row"><span class="tt-label">Sellers here</span><span class="tt-val">' + group.length + '</span></div>';
      group.slice(0, 6).forEach(function (s) {
        multiInfo += '<div class="tt-row"><span class="tt-label">#' + s.gmv_rank + '</span>' +
          '<span class="tt-val"><a class="tt-link" href="' + adminUrl(s.seller_id) + '" target="_blank">' + s.seller_id + '</a></span></div>';
      });
    }

    document.getElementById('tt-title-text').textContent = 'ZIP ' + zip + ' \u00B7 ' + (topSeller.ship_from_state || '');
    document.getElementById('tt-body').innerHTML =
      '<div class="tt-row"><span class="tt-label">Seller ID</span><span class="tt-val"><a class="tt-link" href="' + adminUrl(topSeller.seller_id) + '" target="_blank">' + topSeller.seller_id + '</a></span></div>' +
      '<div class="tt-row"><span class="tt-label">GMV Rank</span><span class="tt-val">#' + topSeller.gmv_rank + '</span></div>' +
      '<div class="tt-row"><span class="tt-label">Total GMV</span><span class="tt-val">$' + (topSeller.total_gmv || 0).toLocaleString('en-US', { maximumFractionDigits: 0 }) + '</span></div>' +
      '<div class="tt-row"><span class="tt-label">Last Wk GMV</span><span class="tt-val">$' + lastWeek.toLocaleString('en-US', { maximumFractionDigits: 0 }) + '</span></div>' +
      multiInfo;

    var ttW = 230, ttH = 180;
    var x = Math.min(containerX + 14, container.clientWidth - ttW - 10);
    var y = Math.min(containerY + 14, container.clientHeight - ttH - 10);
    tooltip.style.left = x + 'px';
    tooltip.style.top = y + 'px';
    tooltip.classList.add('visible');
  }

  function buildMap() {
    if (!activeSport) return;

    // If map already exists for this sport, just invalidate
    if (leafletMap && mapBuilt) {
      leafletMap.invalidateSize();
      return;
    }

    var config = activeSport.mapConfig || { center: [38.5, -96.5], zoom: 4 };

    // Populate settings inputs
    document.getElementById('map-center-lat').value = config.center[0];
    document.getElementById('map-center-lng').value = config.center[1];
    document.getElementById('map-zoom').value = config.zoom;

    leafletMap = L.map('leaflet-map', {
      center: config.center,
      zoom: config.zoom,
      minZoom: 3,
      maxZoom: 13,
      zoomControl: true
    });

    L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/">CARTO</a>',
      subdomains: 'abcd',
      maxZoom: 19
    }).addTo(leafletMap);

    addMapMarkers();

    leafletMap.on('click', function () { unpinTooltip(); });
    mapBuilt = true;
  }

  function applyMapSettings() {
    if (!leafletMap) return;
    var lat = parseFloat(document.getElementById('map-center-lat').value);
    var lng = parseFloat(document.getElementById('map-center-lng').value);
    var zoom = parseInt(document.getElementById('map-zoom').value, 10);
    if (!isNaN(lat) && !isNaN(lng) && !isNaN(zoom)) {
      leafletMap.setView([lat, lng], zoom);
      // Persist override
      if (activeSport) {
        activeSport.mapConfig = { center: [lat, lng], zoom: zoom };
      }
    }
  }

  function resetMapSettings() {
    if (!activeSport) return;
    var config = Importer.getMapConfig(activeSport.name);
    activeSport.mapConfig = config;
    document.getElementById('map-center-lat').value = config.center[0];
    document.getElementById('map-center-lng').value = config.center[1];
    document.getElementById('map-zoom').value = config.zoom;
    if (leafletMap) leafletMap.setView(config.center, config.zoom);
  }

  function addMapMarkers() {
    if (!activeSport || !leafletMap) return;

    // Remove existing markers
    mapMarkers.forEach(function (m) { leafletMap.removeLayer(m); });
    mapMarkers = [];

    var sellers = activeSport.sellers;
    if (hideTradeIn) {
      sellers = sellers.filter(function (s) { return !s.trade_in_account; });
    }
    var zipCoords = activeSport.zipCoords || {};

    // Group sellers by normalized zip/fsa
    var byZip = {};
    sellers.forEach(function (s) {
      var fmt = Geocoder.detectFormat(s.ship_from_zip);
      if (fmt.type === 'unknown') return;
      if (!byZip[fmt.code]) byZip[fmt.code] = [];
      byZip[fmt.code].push(s);
    });

    var maxGMV = Math.max.apply(null, sellers.map(function (s) { return s.total_gmv || 0; }).concat([1]));
    var container = document.getElementById('map-container');
    var tooltip = document.getElementById('map-tooltip');

    Object.keys(byZip).forEach(function (zip) {
      var group = byZip[zip];
      var coords = zipCoords[zip];
      if (!coords) return;

      var topSeller = group.slice().sort(function (a, b) { return a.gmv_rank - b.gmv_rank; })[0];
      var rankColor = topSeller.gmv_rank <= 3 ? '#e8c84a'
        : topSeller.gmv_rank <= 10 ? '#4a8fe8'
        : '#4ae89a';

      var radius = Math.max(8, Math.min(28, Math.sqrt((topSeller.total_gmv || 0) / maxGMV) * 52));

      var circle = L.circleMarker([coords.lat, coords.lng], {
        radius: radius,
        color: rankColor,
        weight: 1.5,
        opacity: 0.9,
        fillColor: rankColor,
        fillOpacity: 0.18
      }).addTo(leafletMap);

      mapMarkers.push(circle);

      circle.on('mouseover', function (e) {
        if (tooltipPinned) return;
        var rect = container.getBoundingClientRect();
        showLeafletTooltip(zip, group, e.originalEvent.clientX - rect.left, e.originalEvent.clientY - rect.top);
        this.setStyle({ fillOpacity: 0.35, weight: 2 });
      });

      circle.on('mouseout', function () {
        if (!tooltipPinned) tooltip.classList.remove('visible');
        this.setStyle({ fillOpacity: 0.18, weight: 1.5 });
      });

      circle.on('click', function (e) {
        L.DomEvent.stopPropagation(e);
        tooltipPinned = false;
        var rect = container.getBoundingClientRect();
        showLeafletTooltip(zip, group, e.originalEvent.clientX - rect.left, e.originalEvent.clientY - rect.top);
        tooltipPinned = true;
        tooltip.classList.add('pinned');
        this.setStyle({ fillOpacity: 0.4, weight: 2.5, color: rankColor });
      });
    });
  }

  function toggleTradeIn(hide) {
    hideTradeIn = hide;
    if (leafletMap && mapBuilt) {
      unpinTooltip();
      addMapMarkers();
    }
  }

  function toggleBuyersSort() {
    buyersSortAsc = !buyersSortAsc;
    renderInsight('buyers');
  }

  // ══════════════════════════════════════════════
  // COMBINED (CROSS-SPORT) MAP
  // ══════════════════════════════════════════════

  function showCombinedMap(toggle) {
    if (toggle === false) {
      // Leaving the Combined Map: restore the active sport (or empty state)
      combinedView = false;
      var offBtn = document.getElementById('btn-combined-map');
      if (offBtn) offBtn.classList.remove('active');
      document.getElementById('header-pills').style.display = '';
      if (activeSport) {
        showDashboard();
        switchDashTab(activeDashTab);
      } else {
        showEmptyState();
      }
      return false;
    }

    combinedView = true;
    // Default every sport to visible the first time it's seen
    allSports.forEach(function (s) {
      if (!(s.id in combinedVisibility)) combinedVisibility[s.id] = true;
    });

    // Visually deactivate sport tabs + the Ad Candidates tab
    document.querySelectorAll('.sport-tab').forEach(function (t) { t.classList.remove('active'); });
    var adBtn = document.getElementById('btn-ad-candidates');
    if (adBtn) adBtn.classList.remove('active');
    var btn = document.getElementById('btn-combined-map');
    if (btn) btn.classList.add('active');

    // Hide per-sport tab strip + empty state, show only the Combined Map panel
    document.getElementById('dashboard-tabs').style.display = 'none';
    document.getElementById('panel-empty').classList.remove('active');
    document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
    document.getElementById('panel-combined-map').classList.add('active');

    // Update header
    document.getElementById('header-logo').textContent = '\u{1F5FA} Combined Map';
    document.getElementById('header-subtitle').textContent = 'Cross-sport · Seller locations by sport';
    document.getElementById('header-pills').style.display = 'none';

    renderCombinedToggles();
    buildCombinedMap();
    return true;
  }

  function buildCombinedMap() {
    // Defer so Leaflet measures the now-visible container correctly
    setTimeout(function () {
      if (combinedMap) {
        combinedMap.invalidateSize();
        addCombinedMarkers();
        return;
      }

      combinedMap = L.map('combined-leaflet-map', {
        center: [45, -96],
        zoom: 3,
        minZoom: 3,
        maxZoom: 13,
        zoomControl: true
      });

      L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/">CARTO</a>',
        subdomains: 'abcd',
        maxZoom: 19
      }).addTo(combinedMap);

      combinedMap.on('click', function () { unpinCombinedTooltip(); });
      combinedMap.invalidateSize();
      addCombinedMarkers();
    }, 50);
  }

  function renderCombinedToggles() {
    var row = document.getElementById('combined-toggle-row');
    if (!row) return;
    row.innerHTML = '';

    if (!allSports.length) {
      row.innerHTML = '<span class="combined-empty">No sports loaded — import or sync a sport first.</span>';
      return;
    }

    allSports.forEach(function (sport, idx) {
      var color = combinedSportColor(sport, idx);
      var on = combinedVisibility[sport.id] !== false;

      var label = document.createElement('label');
      label.className = 'combined-toggle' + (on ? '' : ' off');

      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = on;
      cb.addEventListener('change', function () {
        combinedVisibility[sport.id] = cb.checked;
        label.classList.toggle('off', !cb.checked);
        unpinCombinedTooltip();
        addCombinedMarkers();
      });

      var swatch = document.createElement('span');
      swatch.className = 'combined-swatch';
      swatch.style.background = color;

      var name = document.createElement('span');
      name.textContent = sportIcon(sport.name) + ' ' + sport.name;

      label.appendChild(cb);
      label.appendChild(swatch);
      label.appendChild(name);
      row.appendChild(label);
    });
  }

  function addCombinedMarkers() {
    if (!combinedMap) return;

    // Remove existing markers
    combinedMarkers.forEach(function (m) { combinedMap.removeLayer(m); });
    combinedMarkers = [];

    var container = document.getElementById('combined-map-container');
    var tooltip = document.getElementById('combined-map-tooltip');

    // Global GMV max across all visible sports → comparable bubble sizes
    var maxGMV = 1;
    allSports.forEach(function (sport) {
      if (combinedVisibility[sport.id] === false) return;
      (sport.sellers || []).forEach(function (s) {
        if (s.total_gmv > maxGMV) maxGMV = s.total_gmv;
      });
    });

    // Collect one drawable bubble per (sport, zip), then draw largest first
    var bubbles = [];
    allSports.forEach(function (sport, idx) {
      if (combinedVisibility[sport.id] === false) return;
      var color = combinedSportColor(sport, idx);
      var zipCoords = sport.zipCoords || {};

      var byZip = {};
      (sport.sellers || []).forEach(function (s) {
        var fmt = Geocoder.detectFormat(s.ship_from_zip);
        if (fmt.type === 'unknown') return;
        if (!byZip[fmt.code]) byZip[fmt.code] = [];
        byZip[fmt.code].push(s);
      });

      Object.keys(byZip).forEach(function (zip) {
        var coords = zipCoords[zip];
        if (!coords) return;
        var group = byZip[zip];
        var topSeller = group.slice().sort(function (a, b) { return a.gmv_rank - b.gmv_rank; })[0];
        bubbles.push({ sport: sport, color: color, zip: zip, group: group, coords: coords, topGMV: topSeller.total_gmv || 0 });
      });
    });

    bubbles.sort(function (a, b) { return b.topGMV - a.topGMV; });

    bubbles.forEach(function (b) {
      var radius = Math.max(8, Math.min(28, Math.sqrt(b.topGMV / maxGMV) * 52));

      var circle = L.circleMarker([b.coords.lat, b.coords.lng], {
        radius: radius,
        color: b.color,
        weight: 1.5,
        opacity: 0.9,
        fillColor: b.color,
        fillOpacity: 0.18
      }).addTo(combinedMap);

      combinedMarkers.push(circle);

      circle.on('mouseover', function (e) {
        if (combinedTooltipPinned) return;
        var rect = container.getBoundingClientRect();
        showCombinedTooltip(b.sport, b.zip, b.group, e.originalEvent.clientX - rect.left, e.originalEvent.clientY - rect.top);
        this.setStyle({ fillOpacity: 0.35, weight: 2 });
      });

      circle.on('mouseout', function () {
        if (!combinedTooltipPinned) tooltip.classList.remove('visible');
        this.setStyle({ fillOpacity: 0.18, weight: 1.5 });
      });

      circle.on('click', function (e) {
        L.DomEvent.stopPropagation(e);
        combinedTooltipPinned = false;
        var rect = container.getBoundingClientRect();
        showCombinedTooltip(b.sport, b.zip, b.group, e.originalEvent.clientX - rect.left, e.originalEvent.clientY - rect.top);
        combinedTooltipPinned = true;
        tooltip.classList.add('pinned');
        this.setStyle({ fillOpacity: 0.4, weight: 2.5, color: b.color });
      });
    });
  }

  function unpinCombinedTooltip() {
    combinedTooltipPinned = false;
    var tt = document.getElementById('combined-map-tooltip');
    if (tt) tt.classList.remove('visible', 'pinned');
  }

  function showCombinedTooltip(sport, zip, group, containerX, containerY) {
    var tooltip = document.getElementById('combined-map-tooltip');
    var container = document.getElementById('combined-map-container');
    var topSeller = group.slice().sort(function (a, b) { return a.gmv_rank - b.gmv_rank; })[0];
    var lastWeek = topSeller['week_' + sport.numWeeks] || 0;

    var multiInfo = '';
    if (group.length > 1) {
      multiInfo = '<div class="tt-row"><span class="tt-label">Sellers here</span><span class="tt-val">' + group.length + '</span></div>';
      group.slice(0, 6).forEach(function (s) {
        multiInfo += '<div class="tt-row"><span class="tt-label">#' + s.gmv_rank + '</span>' +
          '<span class="tt-val"><a class="tt-link" href="' + adminUrl(s.seller_id) + '" target="_blank">' + s.seller_id + '</a></span></div>';
      });
    }

    document.getElementById('combined-tt-title').textContent =
      sportIcon(sport.name) + ' ' + sport.name + ' · ' + zip + ' · ' + (topSeller.ship_from_state || '');
    document.getElementById('combined-tt-body').innerHTML =
      '<div class="tt-row"><span class="tt-label">Seller ID</span><span class="tt-val"><a class="tt-link" href="' + adminUrl(topSeller.seller_id) + '" target="_blank">' + topSeller.seller_id + '</a></span></div>' +
      '<div class="tt-row"><span class="tt-label">GMV Rank</span><span class="tt-val">#' + topSeller.gmv_rank + '</span></div>' +
      '<div class="tt-row"><span class="tt-label">Total GMV</span><span class="tt-val">$' + (topSeller.total_gmv || 0).toLocaleString('en-US', { maximumFractionDigits: 0 }) + '</span></div>' +
      '<div class="tt-row"><span class="tt-label">Last Wk GMV</span><span class="tt-val">$' + lastWeek.toLocaleString('en-US', { maximumFractionDigits: 0 }) + '</span></div>' +
      multiInfo;

    var ttW = 230, ttH = 180;
    var x = Math.min(containerX + 14, container.clientWidth - ttW - 10);
    var y = Math.min(containerY + 14, container.clientHeight - ttH - 10);
    tooltip.style.left = x + 'px';
    tooltip.style.top = y + 'px';
    tooltip.classList.add('visible');
  }

  // ══════════════════════════════════════════════
  // CHART
  // ══════════════════════════════════════════════

  function sellerColor(idx, total) {
    var hue = (idx * 360 / Math.max(total, 1)) % 360;
    return 'hsl(' + hue + ',70%,62%)';
  }

  function buildChart(filterState) {
    if (!activeSport) return;
    var sellers = activeSport.sellers;
    var numWeeks = activeSport.numWeeks;

    var filtered = filterState === 'ALL'
      ? sellers.slice(0, 20)
      : sellers.filter(function (s) { return s.ship_from_state === filterState; });

    var labels = [];
    for (var i = 1; i <= numWeeks; i++) labels.push('W' + i);

    var datasets = filtered
      .slice().sort(function (a, b) { return a.gmv_rank - b.gmv_rank; })
      .map(function (s, idx) {
        var color = sellerColor(idx, filtered.length);
        var weekData = [];
        for (var w = 1; w <= numWeeks; w++) weekData.push(s['week_' + w] || 0);
        return {
          label: '#' + s.gmv_rank + ' \u00B7 ' + s.seller_id + ' (' + (s.ship_from_state || '') + ')',
          data: weekData,
          borderColor: color,
          backgroundColor: color.replace('hsl(', 'hsla(').replace(')', ',0.08)'),
          borderWidth: filterState === 'ALL' ? 1.5 : 2,
          pointRadius: filterState === 'ALL' ? 2 : 3,
          pointHoverRadius: 5,
          tension: 0.4,
          fill: false
        };
      });

    var ctx = document.getElementById('gmv-chart').getContext('2d');
    if (chart) chart.destroy();

    var subtitle = filterState === 'ALL'
      ? 'Showing top 20 sellers across all states \u2014 select a state to see all sellers in that state'
      : filtered.length + ' seller' + (filtered.length !== 1 ? 's' : '') + ' in ' + filterState;
    document.getElementById('chart-subtitle-text').textContent = subtitle;

    chart = new Chart(ctx, {
      type: 'line',
      data: { labels: labels, datasets: datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            display: filtered.length <= 15,
            labels: {
              color: '#6b7280',
              font: { family: "'DM Mono', monospace", size: 10 },
              boxWidth: 10,
              padding: 10
            }
          },
          tooltip: {
            backgroundColor: '#1c2030',
            borderColor: '#252a3a',
            borderWidth: 1,
            titleColor: '#e8c84a',
            bodyColor: '#e8eaf0',
            titleFont: { family: "'DM Mono', monospace", size: 11 },
            bodyFont: { family: "'DM Mono', monospace", size: 10 },
            maxHeight: 320,
            callbacks: {
              label: function (ctx) {
                var v = ctx.parsed.y;
                return v > 0 ? ctx.dataset.label + ': $' + v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : null;
              },
              filter: function (item) { return item.parsed.y > 0; }
            }
          }
        },
        scales: {
          x: {
            grid: { color: '#181c28' },
            ticks: { color: '#6b7280', font: { family: "'DM Mono', monospace", size: 10 } }
          },
          y: {
            grid: { color: '#181c28' },
            ticks: {
              color: '#6b7280',
              font: { family: "'DM Mono', monospace", size: 10 },
              callback: function (v) { return '$' + (v >= 1000 ? (v / 1000).toFixed(0) + 'k' : v); }
            }
          }
        }
      }
    });
  }

  function buildStateFilters() {
    if (!activeSport) return;
    var sellers = activeSport.sellers;

    var statesSet = {};
    sellers.forEach(function (r) { if (r.ship_from_state) statesSet[r.ship_from_state] = true; });
    var states = Object.keys(statesSet);

    var wrap = document.getElementById('state-filters');
    wrap.innerHTML = '';

    var allBtn = document.createElement('button');
    allBtn.className = 'state-btn all active';
    allBtn.textContent = 'ALL STATES';
    allBtn.onclick = function () {
      wrap.querySelectorAll('.state-btn').forEach(function (b) { b.classList.remove('active'); });
      allBtn.classList.add('active');
      buildChart('ALL');
    };
    wrap.appendChild(allBtn);

    // Sort states by GMV descending
    var statesByGMV = states.slice().sort(function (a, b) {
      var ga = sellers.filter(function (s) { return s.ship_from_state === a; })
        .reduce(function (sum, r) { return sum + (r.total_gmv || 0); }, 0);
      var gb = sellers.filter(function (s) { return s.ship_from_state === b; })
        .reduce(function (sum, r) { return sum + (r.total_gmv || 0); }, 0);
      return gb - ga;
    });

    statesByGMV.forEach(function (st) {
      var btn = document.createElement('button');
      btn.className = 'state-btn';
      btn.textContent = st;
      btn.onclick = function () {
        wrap.querySelectorAll('.state-btn').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        buildChart(st);
      };
      wrap.appendChild(btn);
    });
  }

  // ══════════════════════════════════════════════
  // INSIGHTS
  // ══════════════════════════════════════════════

  function sparkSVG(weeks, color) {
    var max = Math.max.apply(null, weeks.concat([1]));
    var pts = weeks.map(function (v, i) {
      return (i * 72 / Math.max(weeks.length - 1, 1)) + ',' + (50 - (v / max) * 46);
    }).join(' ');
    var fill = pts + ' 72,50 0,50';
    var gid = 'sg' + Math.random().toString(36).slice(2);
    return '<svg viewBox="0 0 72 52" width="100%" height="52" preserveAspectRatio="none">' +
      '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + color + '" stop-opacity="0.3"/>' +
      '<stop offset="100%" stop-color="' + color + '" stop-opacity="0"/>' +
      '</linearGradient></defs>' +
      '<polygon points="' + fill + '" fill="url(#' + gid + ')"/>' +
      '<polyline points="' + pts + '" fill="none" stroke="' + color + '" stroke-width="1.5" stroke-linejoin="round"/>' +
      '</svg>';
  }

  function insCard(s, badgeText, badgeColor, bodyHTML) {
    var isTradeIn = !!s.trade_in;
    var tradeInStyle = isTradeIn ? ' style="color:#02C874"' : '';
    var tradeInEmoji = isTradeIn ? ' <span class="trade-in-badge">\u267B\uFE0F</span>' : '';
    return '<div class="ins-card">' +
      '<div class="ins-card-header"><div>' +
      '<div class="ins-seller-id"><a href="' + adminUrl(s.sid) + '" target="_blank"' + tradeInStyle + '>' + s.sid + tradeInEmoji + '</a></div>' +
      '<div class="ins-meta">Rank #' + s.rank + ' \u00B7 ' + s.state + ' \u00B7 ' + s.n + ' txns</div>' +
      '</div><div class="ins-badge" style="color:' + badgeColor + ';border-color:' + badgeColor + '">' + badgeText + '</div></div>' +
      bodyHTML +
      '</div>';
  }

  function statsRow3(a, b, c) {
    function cell(p) {
      return '<div class="ins-stat"><div class="ins-stat-l">' + p[0] + '</div>' +
        '<div class="ins-stat-v"' + (p[2] ? ' style="color:' + p[2] + '"' : '') + '>' + (p[1] || '\u2014') + '</div></div>';
    }
    return '<div class="ins-stats-row">' + cell(a) + cell(b) + cell(c) + '</div>';
  }

  function barRow(val, maxVal, color) {
    var w = Math.min(100, val / maxVal * 100).toFixed(1);
    return '<div class="ins-bar-wrap"><div class="ins-bar" style="width:' + w + '%;background:' + color + '22;border-right:2px solid ' + color + '"></div></div>';
  }

  function switchInsight(name) {
    activeInsight = name;
    document.querySelectorAll('#insights-tabs .ins-tab').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-insight') === name);
    });
    renderInsight(name);
  }

  function renderInsight(name) {
    if (!activeSport) return;
    var INSIGHTS_DATA = activeSport.insights || {};
    var all = Object.values(INSIGHTS_DATA);
    var el = document.getElementById('insights-content');

    if (name === 'trajectory') {
      var trajList = all.filter(function (s) { return s.n >= 5 && s.active_wks >= 3; })
        .sort(function (a, b) { return b.traj - a.traj; }).slice(0, 20);

      el.innerHTML = '<p class="ins-desc">Recent weeks avg vs early weeks avg. Above 1.0x = accelerating. Min 5 transactions.</p>' +
        '<div class="ins-grid">' +
        trajList.map(function (s) {
          var pct = ((s.traj - 1) * 100).toFixed(0);
          var label = (s.traj >= 1 ? '+' : '') + pct + '%';
          var col = s.traj >= 1.5 ? 'var(--green)' : s.traj >= 0.85 ? 'var(--accent)' : 'var(--red)';
          return insCard(s, label, col,
            '<div class="ins-spark">' + sparkSVG(s.weeks, col) + '</div>' +
            statsRow3(['Early Avg', fmtMoney(s.early)], ['Recent Avg', fmtMoney(s.late), col], ['Swaps GMV', fmtMoney(s.gmv)]));
        }).join('') +
        '</div>';

    } else if (name === 'aov') {
      var aovList = all.filter(function (s) { return s.n >= 10; })
        .sort(function (a, b) { return b.aov - a.aov; }).slice(0, 20);
      var sorted = all.filter(function (s) { return s.n >= 5; })
        .map(function (s) { return s.aov; })
        .sort(function (a, b) { return a - b; });
      var med = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : 0;

      el.innerHTML = '<p class="ins-desc">Average transaction value. Cohort median: ' + fmtMoney(med) + '. Min 10 transactions.</p>' +
        '<div class="ins-grid">' +
        aovList.map(function (s) {
          var tier = s.aov > med * 2 ? { l: 'Premium', c: '#e8c84a' } :
            s.aov > med * 1.2 ? { l: 'Mid-High', c: '#4a8fe8' } :
            { l: 'Mid', c: '#4ae89a' };
          var cond = s.new_pct > 0.6 ? 'Mostly New' : s.new_pct > 0.3 ? 'Mixed' : 'Mostly Used';
          return insCard(s, tier.l, tier.c,
            barRow(s.aov, 800, tier.c) +
            '<div style="text-align:right;font-family:DM Mono,monospace;font-size:14px;font-weight:600;color:' + tier.c + ';margin:-4px 0 8px">' + fmtMoney(s.aov) + '</div>' +
            statsRow3(['Top Category', fmtCat(s.top_cat)], ['Condition', cond], ['Swaps GMV', fmtMoney(s.gmv)]));
        }).join('') +
        '</div>';

    } else if (name === 'buyers') {
      var buyerList = all.filter(function (s) { return s.n >= 10; })
        .sort(function (a, b) {
          var aN = 1 - a.ret, bN = 1 - b.ret;
          return buyersSortAsc ? aN - bN : bN - aN;
        });

      var sortArrow = buyersSortAsc ? '\u25B2' : '\u25BC';

      function mixRow(s, idx) {
        var isTradeIn = !!s.trade_in;
        var sellerStyle = isTradeIn ? ' style="color:#02C874"' : '';
        var tradeInEmoji = isTradeIn ? ' <span class="trade-in-badge">\u267B\uFE0F</span>' : '';
        var newW = Math.round((1 - s.ret) * 100);
        var retW = 100 - newW;
        return '<div class="mix-row">' +
          '<span class="mix-rank">' + (idx + 1) + '</span>' +
          '<a href="' + adminUrl(s.sid) + '" target="_blank" class="mix-seller"' + sellerStyle + '>' + s.sid + tradeInEmoji + '</a>' +
          '<span class="mix-state">' + escapeHtml(s.state) + '</span>' +
          '<div class="thermo-bar">' +
            (newW > 0 ? '<div class="thermo-new" style="width:' + newW + '%"></div>' : '') +
            (retW > 0 ? '<div class="thermo-ret" style="width:' + retW + '%"></div>' : '') +
          '</div>' +
          '<span class="mix-pct">' + newW + '%</span>' +
          '</div>';
      }

      var out = '<div class="mix-header">' +
        '<p class="ins-desc">New vs returning buyer mix per seller. Min 10 transactions.</p>' +
        '<div class="mix-legend">' +
          '<span class="mix-legend-item"><span class="mix-legend-dot" style="background:var(--green)"></span>New</span>' +
          '<span class="mix-legend-item"><span class="mix-legend-dot" style="background:var(--accent2)"></span>Returning</span>' +
        '</div>' +
        '</div>' +
        '<div class="mix-table">' +
        '<div class="mix-header-row">' +
          '<span>#</span><span>Seller</span><span>State</span>' +
          '<span class="mix-h-bar">New \u25C0\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u25B6 Returning</span>' +
          '<span class="mix-h-pct" onclick="Dashboard.toggleBuyersSort()">New % ' + sortArrow + '</span>' +
        '</div>';
      buyerList.forEach(function (s, i) { out += mixRow(s, i); });
      out += '</div>';
      el.innerHTML = out;

    } else if (name === 'consistency') {
      var consList = all.filter(function (s) { return s.active_wks >= 5; })
        .sort(function (a, b) { return b.cons - a.cons; }).slice(0, 20);

      el.innerHTML = '<p class="ins-desc">Stability of week-over-week GMV. Score 0\u2013100; low variance = high score. Min 5 active weeks.</p>' +
        '<div class="ins-grid">' +
        consList.map(function (s) {
          var col = s.cons > 0.7 ? 'var(--green)' : s.cons > 0.5 ? 'var(--accent)' : 'var(--accent2)';
          return insCard(s, (s.cons * 100).toFixed(0) + ' / 100', col,
            '<div class="ins-spark">' + sparkSVG(s.weeks, col) + '</div>' +
            statsRow3(['Active Wks', s.active_wks + '/' + activeSport.numWeeks], ['Repeat Rate', (s.ret * 100).toFixed(0) + '%'], ['AOV', fmtMoney(s.aov)]));
        }).join('') +
        '</div>';

    } else if (name === 'specialists') {
      // Use categories detected from the actual swaps data
      var cats = activeSport.specialistCats || [];
      var out = '<p class="ins-desc">Sellers where \u226550% of transactions are in one sub-category. Min 10 transactions.</p><div class="specialists-wrap">';

      cats.forEach(function (cat) {
        var specs = all.filter(function (s) {
          return s.n >= 10 && (s.cats[cat] || 0) / s.n >= 0.5;
        }).sort(function (a, b) { return b.gmv - a.gmv; }).slice(0, 8);

        if (!specs.length) return;
        out += '<div class="spec-group"><div class="spec-cat-title">' + fmtCat(cat) + '</div><div class="spec-list">';

        specs.forEach(function (s) {
          var pct = Math.round((s.cats[cat] || 0) / s.n * 100);
          var col = pct > 90 ? '#e8c84a' : '#4a8fe8';
          var specTradeIn = !!s.trade_in;
          var specStyle = specTradeIn ? ' style="color:#02C874"' : '';
          var specEmoji = specTradeIn ? ' <span class="trade-in-badge">\u267B\uFE0F</span>' : '';
          out += '<div class="spec-row">' +
            '<a href="' + adminUrl(s.sid) + '" target="_blank" class="spec-id"' + specStyle + '>' + s.sid + specEmoji + '</a>' +
            '<span class="spec-meta">#' + s.rank + ' \u00B7 ' + s.state + '</span>' +
            '<div class="spec-bar-wrap"><div class="spec-bar" style="width:' + pct + '%;background:' + col + '33;border-right:2px solid ' + col + '"></div></div>' +
            '<span class="spec-pct" style="color:' + col + '">' + pct + '%</span>' +
            '<span class="spec-aov">' + fmtMoney(s.aov) + ' AOV</span>' +
            '</div>';
        });

        out += '</div></div>';
      });

      out += '</div>';
      el.innerHTML = out;

    } else if (name === 'subscriptions') {
      var proPlus = all.filter(function (s) { return s.pro_plus; })
        .sort(function (a, b) { return b.gmv - a.gmv; });
      var proOnly = all.filter(function (s) { return s.pro_seller && !s.pro_plus; })
        .sort(function (a, b) { return b.gmv - a.gmv; });
      var noSub = all.filter(function (s) { return !s.pro_seller && !s.pro_plus; })
        .sort(function (a, b) { return b.gmv - a.gmv; });

      function subRow(s, idx) {
        var isTradeIn = !!s.trade_in;
        var sellerStyle = isTradeIn ? ' style="color:#02C874"' : '';
        var tradeInEmoji = isTradeIn ? ' <span class="trade-in-badge">\u267B\uFE0F</span>' : '';
        return '<div class="sub-row">' +
          '<span class="sub-rank">' + (idx + 1) + '</span>' +
          '<a href="' + adminUrl(s.sid) + '" target="_blank" class="sub-seller"' + sellerStyle + '>' + s.sid + tradeInEmoji + '</a>' +
          '<span class="sub-state">' + escapeHtml(s.state) + '</span>' +
          '<span class="sub-gmv">' + fmtMoney(s.gmv) + '</span>' +
          '<span class="sub-aov">' + fmtMoney(s.aov) + '</span>' +
          '<span class="sub-txns">' + s.n + '</span>' +
          '</div>';
      }

      function subTable(title, list, color, collapsed) {
        var cls = 'sub-group' + (collapsed ? ' collapsed' : '');
        var out = '<div class="' + cls + '">' +
          '<div class="sub-title" style="color:' + color + '" onclick="this.parentElement.classList.toggle(\'collapsed\')">' +
          '<span class="sub-chevron">\u25B6</span> ' +
          title + ' <span class="sub-count">(' + list.length + ')</span></div>';
        out += '<div class="sub-body">';
        if (!list.length) {
          out += '<p class="ins-desc">No sellers in this tier.</p>';
        } else {
          out += '<div class="sub-table">' +
            '<div class="sub-header-row">' +
            '<span>#</span><span>Seller</span><span>State</span><span>Total GMV</span><span>AOV</span><span>Txns</span>' +
            '</div>';
          list.forEach(function (s, i) { out += subRow(s, i); });
          out += '</div>';
        }
        out += '</div></div>';
        return out;
      }

      el.innerHTML = '<p class="ins-desc">Sellers grouped by subscription tier, ranked by total GMV.</p>' +
        subTable('Pro Plus', proPlus, '#e8c84a', true) +
        subTable('Pro', proOnly, '#4a8fe8', true) +
        subTable('No Subscription', noSub, '#6b7280', false);
    }
  }

  function buildTrending() {
    renderInsight('trajectory');
  }

  // ══════════════════════════════════════════════
  // AD CANDIDATES (cross-sport)
  // ══════════════════════════════════════════════

  function computeAdCandidatesForAllSports() {
    if (adCache) return adCache;
    var out = {};
    allSports.forEach(function (sport) {
      // Older sports imported before swaps were persisted will have no
      // swap rows — surface a friendly message rather than throwing.
      if (!sport.swaps || !sport.swaps.length) {
        out[sport.id] = { needsReimport: true, list: [] };
        return;
      }
      var list = Insights.computeAdCandidates(sport.sellers, sport.swaps, {
        numWeeks: sport.numWeeks,
        limit: 20
      });
      out[sport.id] = { needsReimport: false, list: list };
    });
    adCache = out;
    return adCache;
  }

  function invalidateAdCache() { adCache = null; }

  function renderAdChips() {
    var row = document.getElementById('ad-chip-row');
    if (!row) return;
    row.innerHTML = '';

    var allBtn = document.createElement('button');
    allBtn.className = 'ad-chip all' + (adFilter === 'ALL' ? ' active' : '');
    allBtn.textContent = 'ALL SPORTS';
    allBtn.onclick = function () { adFilter = 'ALL'; renderAdView(); };
    row.appendChild(allBtn);

    allSports.forEach(function (sport) {
      var chip = document.createElement('button');
      chip.className = 'ad-chip' + (adFilter === sport.id ? ' active' : '');
      chip.style.setProperty('--chip-color', sportColor(sport));
      chip.innerHTML = sportIcon(sport.name) + ' ' + escapeHtml(sport.name);
      chip.onclick = function () { adFilter = sport.id; renderAdView(); };
      row.appendChild(chip);
    });
  }

  function adSubBar(label, val) {
    var pct = Math.max(0, Math.min(1, val || 0)) * 100;
    return '<div class="ad-sub">' +
      '<div class="ad-sub-label">' + label + '</div>' +
      '<div class="ad-sub-track"><div class="ad-sub-fill" style="width:' + pct.toFixed(1) + '%"></div></div>' +
      '<div class="ad-sub-val">' + (val || 0).toFixed(2) + '</div>' +
      '</div>';
  }

  function adCard(cand, sport) {
    var color = sportColor(sport);
    var subs = cand.subscores;
    var st = cand.stats;

    var subBars =
      adSubBar('Premium-in-Cat', subs.premiumInCategory) +
      adSubBar('Niche', subs.niche) +
      adSubBar('Premium', subs.premium) +
      adSubBar('Depth', subs.depth) +
      adSubBar('Individual', subs.individual) +
      adSubBar('Diversity', subs.diversity);

    var badges = '';
    if (cand.pro_plus_seller) badges += '<span class="ad-tag pro-plus">PRO+</span>';
    else if (cand.pro_seller) badges += '<span class="ad-tag pro">PRO</span>';
    if (cand.power_seller) badges += '<span class="ad-tag power">POWER</span>';

    var ratioStr = (st.medianPremiumRatio || 0).toFixed(1) + 'x';
    var stateStr = cand.ship_from_state ? ' · ' + escapeHtml(cand.ship_from_state) : '';

    var topCats = (st.topCategories || []).map(function (tc) {
      var condTag = tc.dominantCondition
        ? '<span class="ad-topcat-cond">' + escapeHtml(tc.dominantCondition) + '</span>'
        : '';
      return '<div class="ad-topcat">' +
        '<span class="ad-topcat-name">' + escapeHtml(fmtCat(tc.cat)) + condTag + '</span>' +
        '<span class="ad-topcat-prices">' +
        fmtMoney(tc.sellerMedianAOV) + ' vs ' + fmtMoney(tc.pairMedianAOV) +
        '</span></div>';
    }).join('');

    return '<div class="ad-card" data-sport-id="' + escapeHtml(sport.id) + '">' +
      '<div class="ad-card-top">' +
        '<span class="ad-sport-badge" style="background:' + color + '22;color:' + color + ';border-color:' + color + '">' +
          sportIcon(sport.name) + ' ' + escapeHtml(sport.name) +
        '</span>' +
        '<div class="ad-score" style="color:' + color + '">' + (cand.adScore || 0).toFixed(2) + '</div>' +
      '</div>' +
      '<div class="ad-id-row">' +
        '<a class="ad-seller-id" href="' + adminUrl(cand.seller_id) + '" target="_blank" onclick="event.stopPropagation()">' +
          escapeHtml(String(cand.seller_id)) +
        '</a>' +
        '<span class="ad-rank">#' + cand.gmv_rank + stateStr + '</span>' +
      '</div>' +
      (badges ? '<div class="ad-tags">' + badges + '</div>' : '') +
      '<div class="ad-headline">' +
        '<span class="ad-ratio">' + ratioStr + '</span> for-condition median · ' +
        fmtMoney(st.medianAOV) + ' median AOV · ' +
        st.swapCount + ' swaps · ' +
        st.activeWeeks + ' active wks · ' +
        st.uniqueCategories + ' cats' +
      '</div>' +
      '<div class="ad-subs">' + subBars + '</div>' +
      (topCats ? '<div class="ad-topcats">' + topCats + '</div>' : '') +
      '</div>';
  }

  function renderAdView() {
    var resultsEl = document.getElementById('ad-results');
    if (!resultsEl) return;

    renderAdChips();

    if (!allSports.length) {
      resultsEl.innerHTML = '<div class="ad-empty">No sports imported yet — use the <strong>+</strong> tab to import data.</div>';
      return;
    }

    var perSport = computeAdCandidatesForAllSports();

    var sportsToRender = adFilter === 'ALL'
      ? allSports.slice()
      : allSports.filter(function (s) { return s.id === adFilter; });

    // Build entries: { cand, sport } for sorting/interleaving
    var entries = [];
    var emptyMessages = [];
    var reimportSports = [];

    sportsToRender.forEach(function (sport) {
      var bucket = perSport[sport.id];
      if (!bucket) return;
      if (bucket.needsReimport) {
        reimportSports.push(sport);
        return;
      }
      if (!bucket.list.length) {
        emptyMessages.push('<div class="ad-empty-row">No candidates in <strong>' +
          escapeHtml(sport.name) + '</strong> — try importing more recent data.</div>');
        return;
      }
      bucket.list.forEach(function (c) { entries.push({ cand: c, sport: sport }); });
    });

    // Sort interleaved (ALL sports view) by adScore desc
    entries.sort(function (a, b) { return b.cand.adScore - a.cand.adScore; });

    var html = '';

    if (reimportSports.length) {
      html += '<div class="ad-reimport-banner">' +
        'These sports were imported before per-swap data was persisted: ' +
        reimportSports.map(function (s) { return '<strong>' + escapeHtml(s.name) + '</strong>'; }).join(', ') +
        '. Re-sync or re-import to see them here.' +
        '</div>';
    }

    if (entries.length) {
      html += '<div class="ad-grid">' + entries.map(function (e) { return adCard(e.cand, e.sport); }).join('') + '</div>';
    } else if (!reimportSports.length) {
      html += '<div class="ad-empty">No ad candidates to show yet.</div>';
    }

    html += emptyMessages.join('');

    resultsEl.innerHTML = html;

    // Card click → leave Ad view and switch to that seller's sport
    resultsEl.querySelectorAll('.ad-card').forEach(function (card) {
      card.addEventListener('click', function () {
        var sportId = card.getAttribute('data-sport-id');
        if (!sportId) return;
        adView = false;
        var btn = document.getElementById('btn-ad-candidates');
        if (btn) btn.classList.remove('active');
        document.getElementById('header-pills').style.display = '';
        if (activeSportId === sportId) {
          // Same sport already active under the hood — just re-show the dashboard
          showDashboard();
          switchDashTab(activeDashTab);
          renderSportTabs();
          updateHeader();
        } else {
          activeSportId = null; // force switchSport to run
          switchSport(sportId);
        }
      });
    });
  }

  function showAdCandidates(toggle) {
    if (toggle === false) {
      // Leaving the Ad view: restore the active sport (or empty state)
      adView = false;
      var btn = document.getElementById('btn-ad-candidates');
      if (btn) btn.classList.remove('active');
      if (activeSport) {
        showDashboard();
        switchDashTab(activeDashTab);
      } else {
        showEmptyState();
      }
      return false;
    }

    adView = true;
    // Visually deactivate sport tabs
    document.querySelectorAll('.sport-tab').forEach(function (t) { t.classList.remove('active'); });
    var btn = document.getElementById('btn-ad-candidates');
    if (btn) btn.classList.add('active');

    // Hide per-sport tab strip + empty state, show only the Ad panel
    document.getElementById('dashboard-tabs').style.display = 'none';
    document.getElementById('panel-empty').classList.remove('active');
    document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
    document.getElementById('panel-ad-candidates').classList.add('active');

    // Update header
    document.getElementById('header-logo').textContent = 'Ad Candidates';
    document.getElementById('header-subtitle').textContent = 'Cross-sport · Premium / hard-to-find inventory';
    document.getElementById('header-pills').style.display = 'none';

    renderAdView();
    return true;
  }

  // ══════════════════════════════════════════════
  // METABASE SYNC UI
  // ══════════════════════════════════════════════

  var SyncUI = (function () {
    var overlay, userEl, passEl, keyEl, dbEl, listEl;
    var progressEl, progressBarEl, progressTextEl, runBtn, configEl;
    var authToggleEl, authPasswordFieldsEl, authKeyFieldsEl;
    var authMode = 'password';
    var syncing = false;

    function isKnownCategory(catId) {
      if (!catId) return false;
      return Metabase.CATEGORIES.some(function (c) { return c.id === catId; });
    }

    function setAuthMode(mode) {
      authMode = (mode === 'api-key') ? 'api-key' : 'password';
      authToggleEl.querySelectorAll('.auth-mode-btn').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-mode') === authMode);
      });
      authPasswordFieldsEl.style.display = (authMode === 'password') ? '' : 'none';
      authKeyFieldsEl.style.display = (authMode === 'api-key') ? '' : 'none';
    }

    function loadConfigIntoForm() {
      var c = Metabase.getConfig();
      userEl.value = c.username || '';
      passEl.value = c.password || '';
      keyEl.value = c.apiKey || '';
      dbEl.value = c.databaseId || '';
      setAuthMode(c.authMode);
    }

    function saveConfigFromForm() {
      Metabase.setConfig({
        authMode: authMode,
        username: userEl.value,
        password: passEl.value,
        apiKey: keyEl.value,
        databaseId: dbEl.value
      });
    }

    function renderCategoryList(preselect) {
      var preset = {};
      (preselect || []).forEach(function (id) { preset[id] = true; });

      // Default = select all when no preselection given
      var selectAll = !preselect || !preselect.length;

      listEl.innerHTML = '';
      Metabase.CATEGORIES.forEach(function (cat) {
        var checked = preset[cat.id] || selectAll;
        var label = document.createElement('label');
        label.className = 'sync-cat';
        label.innerHTML =
          '<input type="checkbox" value="' + cat.id + '"' + (checked ? ' checked' : '') + '>' +
          '<span class="sync-cat-name">' + cat.name + '</span>' +
          '<span class="sync-cat-id">' + cat.id + '</span>';
        listEl.appendChild(label);
      });
    }

    function selectedCategoryIds() {
      return Array.prototype.slice.call(listEl.querySelectorAll('input[type=checkbox]:checked'))
        .map(function (i) { return i.value; });
    }

    function setProgress(pct, msg) {
      progressEl.classList.add('visible');
      progressBarEl.style.width = pct + '%';
      progressBarEl.style.background = '';
      progressTextEl.textContent = msg;
    }

    function setError(msg) {
      progressEl.classList.add('visible');
      progressBarEl.style.width = '100%';
      progressBarEl.style.background = 'var(--red)';
      progressTextEl.textContent = msg;
    }

    function open(preselect) {
      overlay.classList.add('visible');
      loadConfigIntoForm();
      renderCategoryList(preselect);
      progressEl.classList.remove('visible');
      progressBarEl.style.width = '0%';
      progressBarEl.style.background = '';
      configEl.open = !Metabase.isConfigured();
      runBtn.disabled = false;
    }

    function close() {
      if (syncing) return;
      overlay.classList.remove('visible');
    }

    function runSync() {
      if (syncing) return;

      // Persist any inline edits before kicking off the run
      saveConfigFromForm();

      if (!Metabase.isConfigured()) {
        configEl.open = true;
        setError('Fill in Metabase credentials and database ID first.');
        return;
      }

      var cats = selectedCategoryIds();
      if (!cats.length) {
        setError('Select at least one category to sync.');
        return;
      }

      syncing = true;
      runBtn.disabled = true;
      setProgress(2, 'Starting sync...');

      Metabase.syncAll(cats, function (pct, msg) {
        setProgress(pct, msg);
      }).then(function (sports) {
        syncing = false;
        runBtn.disabled = false;
        onSportsSynced(sports);
        setTimeout(function () { overlay.classList.remove('visible'); }, 600);
      }).catch(function (err) {
        console.error('Sync error:', err);
        syncing = false;
        runBtn.disabled = false;
        setError('Error: ' + (err && err.message ? err.message : err));
      });
    }

    function init() {
      overlay = document.getElementById('sync-overlay');
      userEl = document.getElementById('sync-mb-user');
      passEl = document.getElementById('sync-mb-pass');
      keyEl = document.getElementById('sync-mb-key');
      dbEl = document.getElementById('sync-mb-db');
      listEl = document.getElementById('sync-cat-list');
      progressEl = document.getElementById('sync-progress');
      progressBarEl = document.getElementById('sync-progress-bar');
      progressTextEl = document.getElementById('sync-progress-text');
      runBtn = document.getElementById('btn-sync-run');
      configEl = document.getElementById('sync-config-details');
      authToggleEl = document.getElementById('sync-auth-toggle');
      authPasswordFieldsEl = document.getElementById('auth-fields-password');
      authKeyFieldsEl = document.getElementById('auth-fields-api-key');

      authToggleEl.querySelectorAll('.auth-mode-btn').forEach(function (b) {
        b.addEventListener('click', function () { setAuthMode(b.getAttribute('data-mode')); });
      });

      document.getElementById('btn-header-sync').addEventListener('click', function () { open(); });
      var btnEmptySync = document.getElementById('btn-empty-sync');
      if (btnEmptySync) btnEmptySync.addEventListener('click', function () { open(); });

      document.getElementById('btn-sync-cancel').addEventListener('click', close);
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) close();
      });

      document.getElementById('btn-sync-save-config').addEventListener('click', function () {
        saveConfigFromForm();
        configEl.open = false;
        progressEl.classList.add('visible');
        progressBarEl.style.width = '100%';
        progressBarEl.style.background = 'var(--green)';
        progressTextEl.textContent = 'Connection saved.';
        setTimeout(function () { progressEl.classList.remove('visible'); }, 1200);
      });

      document.getElementById('btn-sync-test-config').addEventListener('click', function () {
        saveConfigFromForm();
        if (!Metabase.isConfigured()) {
          setError('Fill in credentials and database ID first.');
          return;
        }
        setProgress(40, 'Testing Metabase connection...');
        Metabase.testConnection().then(function (user) {
          progressBarEl.style.width = '100%';
          progressBarEl.style.background = 'var(--green)';
          progressTextEl.textContent = 'Connected as ' +
            (user.email || user.common_name || 'unknown') + '.';
        }).catch(function (err) {
          setError('Connection failed: ' + (err && err.message ? err.message : err));
        });
      });

      document.getElementById('btn-sync-all-cats').addEventListener('click', function () {
        listEl.querySelectorAll('input[type=checkbox]').forEach(function (cb) { cb.checked = true; });
      });
      document.getElementById('btn-sync-no-cats').addEventListener('click', function () {
        listEl.querySelectorAll('input[type=checkbox]').forEach(function (cb) { cb.checked = false; });
      });

      runBtn.addEventListener('click', runSync);
    }

    return { init: init, open: open, isKnownCategory: isKnownCategory };
  })();

  // ══════════════════════════════════════════════
  // INITIALIZATION
  // ══════════════════════════════════════════════

  function init() {
    // Wire dashboard sub-tabs
    document.querySelectorAll('#dashboard-tabs .tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        switchDashTab(tab.getAttribute('data-tab'));
      });
    });

    // Wire cross-sport Ad Candidates tab
    var adBtn = document.getElementById('btn-ad-candidates');
    if (adBtn) adBtn.addEventListener('click', function () { showAdCandidates(true); });

    // Wire cross-sport Combined Map tab
    var cmBtn = document.getElementById('btn-combined-map');
    if (cmBtn) cmBtn.addEventListener('click', function () { showCombinedMap(true); });

    // Wire insight sub-tabs
    document.querySelectorAll('#insights-tabs .ins-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        switchInsight(tab.getAttribute('data-insight'));
      });
    });

    // Initialize importer + sync UIs
    Importer.init();
    SyncUI.init();

    // Load all sports from IndexedDB
    Importer.loadAllSports().then(function (sports) {
      allSports = sports;
      renderSportTabs();

      // Restore last active sport
      var lastSport = null;
      try { lastSport = localStorage.getItem('sls-active-sport'); } catch (e) {}

      if (lastSport && allSports.some(function (s) { return s.id === lastSport; })) {
        switchSport(lastSport);
      } else if (allSports.length > 0) {
        switchSport(allSports[0].id);
      } else {
        showEmptyState();
      }
    });
  }

  // ─── Public API ───
  return {
    init: init,
    onSportImported: onSportImported,
    onSportsSynced: onSportsSynced,
    sortTable: sortTable,
    filterTable: filterTable,
    unpinTooltip: unpinTooltip,
    applyMapSettings: applyMapSettings,
    resetMapSettings: resetMapSettings,
    switchInsight: switchInsight,
    toggleTradeIn: toggleTradeIn,
    toggleBuyersSort: toggleBuyersSort,
    switchSport: switchSport,
    showCombinedMap: showCombinedMap,
    unpinCombinedTooltip: unpinCombinedTooltip
  };
})();

// ─── Boot ───
document.addEventListener('DOMContentLoaded', Dashboard.init);
