/* ═══════════════════════════════════════════════════════════════
   Metabase — direct sync from Metabase via native SQL queries
   ═══════════════════════════════════════════════════════════════
   Pulls per-category seller GMV + swap data straight from
   Metabase, replacing the CSV upload flow. Config (URL, API key,
   database ID) lives in localStorage.
   ═══════════════════════════════════════════════════════════════ */

var Metabase = (function () {
  'use strict';

  var CONFIG_KEY = 'sls-metabase-config';
  var SESSION_KEY = 'sls-metabase-session';

  // All Metabase calls go through the same-origin proxy in
  // server.js so the browser doesn't need direct cross-origin
  // access to the Metabase server. The dashboard server controls
  // the actual upstream URL via the METABASE_URL env var.
  var PROXY_BASE = '/api/metabase';

  // Categories synced by the dashboard. id = item_category_1 value
  // in the warehouse; name = human-readable label shown in tabs.
  var CATEGORIES = [
    { id: 'tennis-racquet-sports', name: 'Tennis' },
    { id: 'hockey',                name: 'Hockey' },
    { id: 'baseball',              name: 'Baseball' },
    { id: 'softball',              name: 'Softball' },
    { id: 'golf',                  name: 'Golf' },
    { id: 'lacrosse',              name: 'Lacrosse' }
  ];

  var VALID_IDS = {};
  CATEGORIES.forEach(function (c) { VALID_IDS[c.id] = c.name; });

  // ─── Config ───
  function getConfig() {
    try {
      var raw = localStorage.getItem(CONFIG_KEY);
      if (!raw) return defaultConfig();
      var c = JSON.parse(raw);
      return {
        authMode:   c.authMode === 'api-key' ? 'api-key' : 'password',
        username:   c.username || '',
        password:   c.password || '',
        apiKey:     c.apiKey || '',
        databaseId: c.databaseId || ''
      };
    } catch (e) {
      return defaultConfig();
    }
  }

  function defaultConfig() {
    return { authMode: 'password', username: '', password: '', apiKey: '', databaseId: '' };
  }

  function setConfig(cfg) {
    var prev = getConfig();
    var clean = {
      authMode:   cfg.authMode === 'api-key' ? 'api-key' : 'password',
      username:   String(cfg.username || '').trim(),
      password:   cfg.password == null ? '' : String(cfg.password),
      apiKey:     String(cfg.apiKey || '').trim(),
      databaseId: String(cfg.databaseId || '').trim()
    };
    localStorage.setItem(CONFIG_KEY, JSON.stringify(clean));
    // Drop any cached session if creds or auth mode changed
    if (prev.authMode !== clean.authMode ||
        prev.username !== clean.username ||
        prev.password !== clean.password) {
      clearSession();
    }
    return clean;
  }

  function isConfigured() {
    var c = getConfig();
    if (!c.databaseId) return false;
    if (c.authMode === 'api-key') return !!c.apiKey;
    return !!(c.username && c.password);
  }

  // ─── Session token (username/password auth) ───
  function getSession() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); }
    catch (e) { return null; }
  }

  function setSession(token) {
    if (!token) { clearSession(); return; }
    localStorage.setItem(SESSION_KEY, JSON.stringify({ token: token, ts: Date.now() }));
  }

  function clearSession() {
    localStorage.removeItem(SESSION_KEY);
  }

  function login() {
    var cfg = getConfig();
    if (!cfg.username || !cfg.password) {
      return Promise.reject(new Error('Metabase username/password not configured'));
    }
    return fetch(PROXY_BASE + '/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: cfg.username, password: cfg.password })
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (txt) {
          throw new Error('Metabase login ' + res.status + ': ' + (txt.slice(0, 200) || res.statusText));
        });
      }
      return res.json();
    }).then(function (json) {
      var token = json && json.id;
      if (!token) throw new Error('Login response missing session id');
      setSession(token);
      return token;
    });
  }

  function authHeaders() {
    var cfg = getConfig();
    if (cfg.authMode === 'api-key') {
      if (!cfg.apiKey) return Promise.reject(new Error('Metabase API key not configured'));
      return Promise.resolve({ 'X-API-Key': cfg.apiKey });
    }
    var sess = getSession();
    if (sess && sess.token) {
      return Promise.resolve({ 'X-Metabase-Session': sess.token });
    }
    return login().then(function (token) { return { 'X-Metabase-Session': token }; });
  }

  // Wraps a fetch call so a stale session triggers a single re-login + retry.
  function authedFetch(makeRequest) {
    return authHeaders().then(function (headers) {
      return makeRequest(headers).then(function (res) {
        if (res.status !== 401 && res.status !== 403) return res;
        var cfg = getConfig();
        if (cfg.authMode !== 'password') return res; // API key is final
        clearSession();
        return login().then(function (token) {
          return makeRequest({ 'X-Metabase-Session': token });
        });
      });
    });
  }

  // ─── SQL templates ───
  // Category is validated against a whitelist before being inlined,
  // so direct substitution is safe and avoids Metabase template-tag
  // plumbing in the API payload.
  function topSellersSQL(category) {
    return (
      "WITH weekly_gmv AS (\n" +
      "    SELECT\n" +
      "        s.seller_id,\n" +
      "        s.item_category_1,\n" +
      "        s.cash_offer_amount,\n" +
      "        FLOOR(DATE_DIFF(CURRENT_DATE(), DATE(s.paid_at), DAY) / 7) + 1 AS week_num\n" +
      "    FROM `rails.exports_swaps` s\n" +
      "    WHERE\n" +
      "        s.item_category_1 = '" + category + "'\n" +
      "        AND DATE(s.paid_at) >= DATE_SUB(CURRENT_DATE(), INTERVAL 8 WEEK)\n" +
      "        AND DATE(s.paid_at) < CURRENT_DATE()\n" +
      "),\n" +
      "seller_weekly AS (\n" +
      "    SELECT\n" +
      "        seller_id,\n" +
      "        item_category_1,\n" +
      "        SUM(cash_offer_amount)                                          AS total_gmv,\n" +
      "        SUM(CASE WHEN week_num = 1 THEN cash_offer_amount ELSE 0 END)  AS week_1,\n" +
      "        SUM(CASE WHEN week_num = 2 THEN cash_offer_amount ELSE 0 END)  AS week_2,\n" +
      "        SUM(CASE WHEN week_num = 3 THEN cash_offer_amount ELSE 0 END)  AS week_3,\n" +
      "        SUM(CASE WHEN week_num = 4 THEN cash_offer_amount ELSE 0 END)  AS week_4,\n" +
      "        SUM(CASE WHEN week_num = 5 THEN cash_offer_amount ELSE 0 END)  AS week_5,\n" +
      "        SUM(CASE WHEN week_num = 6 THEN cash_offer_amount ELSE 0 END)  AS week_6,\n" +
      "        SUM(CASE WHEN week_num = 7 THEN cash_offer_amount ELSE 0 END)  AS week_7,\n" +
      "        SUM(CASE WHEN week_num = 8 THEN cash_offer_amount ELSE 0 END)  AS week_8\n" +
      "    FROM weekly_gmv\n" +
      "    GROUP BY seller_id, item_category_1\n" +
      "),\n" +
      "ranked_sellers AS (\n" +
      "    SELECT\n" +
      "        sw.*,\n" +
      "        ROW_NUMBER() OVER (PARTITION BY item_category_1 ORDER BY total_gmv DESC) AS gmv_rank\n" +
      "    FROM seller_weekly sw\n" +
      ")\n" +
      "SELECT\n" +
      "    r.item_category_1                   AS category,\n" +
      "    r.gmv_rank,\n" +
      "    r.seller_id,\n" +
      "    u.ship_from_state,\n" +
      "    u.ship_from_zip,\n" +
      "    u.trade_in_account,\n" +
      "    u.power_seller,\n" +
      "    u.pro_seller,\n" +
      "    u.pro_plus_seller,\n" +
      "    r.total_gmv,\n" +
      "    r.week_1, r.week_2, r.week_3, r.week_4,\n" +
      "    r.week_5, r.week_6, r.week_7, r.week_8\n" +
      "FROM ranked_sellers r\n" +
      "LEFT JOIN `rails.exports_users` u\n" +
      "    ON r.seller_id = u.user_id\n" +
      "WHERE r.gmv_rank <= 100\n" +
      "ORDER BY r.item_category_1, r.gmv_rank"
    );
  }

  function recentSwapsSQL(category) {
    return (
      "SELECT\n" +
      "    s.paid_at,\n" +
      "    s.buyer_join_date,\n" +
      "    s.buyer_city,\n" +
      "    s.buyer_state,\n" +
      "    s.buyer_purchase_date,\n" +
      "    s.seller_id,\n" +
      "    s.cash_offer_amount,\n" +
      "    s.item_category_2,\n" +
      "    s.item_condition\n" +
      "FROM `rails.exports_swaps` s\n" +
      "WHERE\n" +
      "    s.item_category_1 = '" + category + "'\n" +
      "    AND DATE(s.paid_at) >= DATE_SUB(CURRENT_DATE(), INTERVAL 6 MONTH)\n" +
      "    AND s.seller_id IN (\n" +
      "        SELECT seller_id\n" +
      "        FROM (\n" +
      "            SELECT\n" +
      "                seller_id,\n" +
      "                item_category_1,\n" +
      "                SUM(cash_offer_amount) AS total_gmv,\n" +
      "                ROW_NUMBER() OVER (\n" +
      "                    PARTITION BY item_category_1\n" +
      "                    ORDER BY SUM(cash_offer_amount) DESC\n" +
      "                ) AS gmv_rank\n" +
      "            FROM `rails.exports_swaps`\n" +
      "            WHERE\n" +
      "                item_category_1 = '" + category + "'\n" +
      "                AND DATE(paid_at) >= DATE_SUB(CURRENT_DATE(), INTERVAL 8 WEEK)\n" +
      "                AND DATE(paid_at) < CURRENT_DATE()\n" +
      "            GROUP BY seller_id, item_category_1\n" +
      "        )\n" +
      "        WHERE gmv_rank <= 100\n" +
      "    )\n" +
      "ORDER BY s.paid_at DESC"
    );
  }

  // ─── HTTP helpers ───
  function buildPayload(sql) {
    var cfg = getConfig();
    var dbId = parseInt(cfg.databaseId, 10);
    if (!dbId || isNaN(dbId)) {
      throw new Error('Metabase database ID must be a number');
    }
    return {
      database: dbId,
      type: 'native',
      native: { query: sql }
    };
  }

  // POST /api/dataset returns rows + cols metadata; capped at 2,000
  // rows. Use this for the Top-100 query (always ≤100 rows).
  function runQueryRowsCols(sql) {
    var payload = buildPayload(sql);

    return authedFetch(function (headers) {
      var h = Object.assign({ 'Content-Type': 'application/json' }, headers);
      return fetch(PROXY_BASE + '/api/dataset', {
        method: 'POST',
        headers: h,
        body: JSON.stringify(payload)
      });
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (txt) {
          throw new Error('Metabase ' + res.status + ': ' + (txt.slice(0, 200) || res.statusText));
        });
      }
      return res.json();
    }).then(function (json) {
      if (json && json.error) {
        throw new Error('Metabase query error: ' + json.error);
      }
      var data = (json && json.data) || {};
      var rows = data.rows || [];
      var cols = (data.cols || []).map(function (c) { return c.name; });
      return rowsToObjects(rows, cols);
    });
  }

  // POST /api/dataset/json returns an unbounded JSON array of
  // objects keyed by column name. Used for the swaps query, which
  // can be tens of thousands of rows for a 6-month window.
  function runQueryUnbounded(sql) {
    var body = 'query=' + encodeURIComponent(JSON.stringify(buildPayload(sql)));

    return authedFetch(function (headers) {
      var h = Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, headers);
      return fetch(PROXY_BASE + '/api/dataset/json', {
        method: 'POST',
        headers: h,
        body: body
      });
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (txt) {
          throw new Error('Metabase ' + res.status + ': ' + (txt.slice(0, 200) || res.statusText));
        });
      }
      return res.json();
    }).then(function (rows) {
      if (!Array.isArray(rows)) {
        if (rows && rows.error) throw new Error('Metabase query error: ' + rows.error);
        throw new Error('Unexpected response from /api/dataset/json');
      }
      return rows;
    });
  }

  // Quick connectivity + auth check. Resolves on success, rejects
  // with a useful error on failure.
  function testConnection() {
    return authedFetch(function (headers) {
      return fetch(PROXY_BASE + '/api/user/current', {
        method: 'GET',
        headers: headers
      });
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (txt) {
          throw new Error('Auth check ' + res.status + ': ' + (txt.slice(0, 200) || res.statusText));
        });
      }
      return res.json();
    });
  }

  function rowsToObjects(rows, cols) {
    return rows.map(function (row) {
      var obj = {};
      for (var i = 0; i < cols.length; i++) obj[cols[i]] = row[i];
      return obj;
    });
  }

  // ─── Category sync ───
  function fetchCategoryData(categoryId, onProgress) {
    var progress = onProgress || function () {};
    if (!VALID_IDS[categoryId]) {
      return Promise.reject(new Error('Unknown category: ' + categoryId));
    }

    progress(5, 'Fetching top sellers for ' + categoryId + '...');
    return runQueryRowsCols(topSellersSQL(categoryId)).then(function (sellers) {
      progress(35, 'Fetching last 6 months of swaps for ' + categoryId + '...');
      return runQueryUnbounded(recentSwapsSQL(categoryId)).then(function (swaps) {
        return { sellers: sellers, swaps: swaps };
      });
    });
  }

  // Pulls one category and pipes the data through the importer.
  // Returns the saved sportData object.
  function syncCategory(categoryId, onProgress) {
    var progress = onProgress || function () {};
    var sportName = VALID_IDS[categoryId];
    if (!sportName) return Promise.reject(new Error('Unknown category: ' + categoryId));

    return fetchCategoryData(categoryId, function (pct, msg) {
      progress(Math.round(pct * 0.5), msg);
    }).then(function (data) {
      return Importer.importSportFromArrays(
        sportName, data.sellers, data.swaps,
        function (pct, msg) {
          progress(50 + Math.round(pct * 0.5), msg);
        }
      );
    });
  }

  // Sequentially syncs each requested category. onProgress is
  // called with overall percent + per-category status.
  function syncAll(categoryIds, onProgress) {
    var progress = onProgress || function () {};
    var ids = (categoryIds && categoryIds.length) ? categoryIds : CATEGORIES.map(function (c) { return c.id; });
    var results = [];

    var chain = Promise.resolve();
    ids.forEach(function (id, idx) {
      chain = chain.then(function () {
        var base = Math.round((idx / ids.length) * 100);
        var span = 100 / ids.length;
        return syncCategory(id, function (pct, msg) {
          progress(Math.min(99, base + Math.round(pct * span / 100)),
                   '[' + (idx + 1) + '/' + ids.length + '] ' + (VALID_IDS[id] || id) + ' · ' + msg);
        }).then(function (sport) { results.push(sport); });
      });
    });

    return chain.then(function () {
      progress(100, 'Sync complete — ' + results.length + ' sport' + (results.length !== 1 ? 's' : '') + ' updated');
      return results;
    });
  }

  // Generic native-SQL runner for other tabs (e.g. AOIS Trade-In).
  // Uses the unbounded /api/dataset/json path → array of objects keyed by
  // column name, so it handles result sets of any size. Runs against the
  // configured database id (same BigQuery warehouse as the seller queries).
  function query(sql) {
    return runQueryUnbounded(sql);
  }

  return {
    CATEGORIES: CATEGORIES,
    getConfig: getConfig,
    setConfig: setConfig,
    isConfigured: isConfigured,
    testConnection: testConnection,
    clearSession: clearSession,
    fetchCategoryData: fetchCategoryData,
    syncCategory: syncCategory,
    syncAll: syncAll,
    query: query
  };
})();
