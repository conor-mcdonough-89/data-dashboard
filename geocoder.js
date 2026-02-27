/* ═══════════════════════════════════════════════════════════════
   Geocoder — zip/postal code resolution
   ═══════════════════════════════════════════════════════════════
   Resolution order (per format):
     1. In-memory cache (this session)
     2. IndexedDB geo-cache (previous sessions)
     3. Bundled CSV lookup (data/us_zips.csv or data/ca_fsa.csv)
     4. Nominatim API fallback (rate-limited 1 req/sec)
   ═══════════════════════════════════════════════════════════════ */

var Geocoder = (function () {
  'use strict';

  // ─── In-memory cache ───
  var memCache = {};

  // ─── Bundled data caches (loaded once from CSVs) ───
  var usZipsLoaded = false;
  var usZips = {};         // { '90210': { lat, lng } }
  var caFsaLoaded = false;
  var caFsas = {};         // { 'M5V': { lat, lng, province } }

  // ─── IndexedDB helpers ───
  var DB_NAME = 'sls-dashboard';
  var GEO_STORE = 'geo-cache';
  // Bump this version whenever the bundled CSV data changes.
  // On load, any cached entries from an older version are purged so
  // corrected coordinates take effect immediately.
  var GEO_DATA_VERSION = 2;  // v1 = original CSV, v2 = 2024 Census Gazetteer
  var GEO_VERSION_KEY = 'sls-geo-data-version';

  function openDB() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains('sports')) {
          db.createObjectStore('sports', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(GEO_STORE)) {
          db.createObjectStore(GEO_STORE, { keyPath: 'code' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  // Purge all geo-cache entries if the bundled data version has changed
  function purgeStaleGeoCache() {
    var stored = localStorage.getItem(GEO_VERSION_KEY);
    if (Number(stored) === GEO_DATA_VERSION) return Promise.resolve();
    return openDB().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(GEO_STORE, 'readwrite');
        tx.objectStore(GEO_STORE).clear();
        tx.oncomplete = function () {
          localStorage.setItem(GEO_VERSION_KEY, String(GEO_DATA_VERSION));
          console.log('Geo cache purged — updated to data version ' + GEO_DATA_VERSION);
          resolve();
        };
        tx.onerror = function () {
          localStorage.setItem(GEO_VERSION_KEY, String(GEO_DATA_VERSION));
          resolve();
        };
      });
    }).catch(function () {
      localStorage.setItem(GEO_VERSION_KEY, String(GEO_DATA_VERSION));
    });
  }

  function idbGet(code) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(GEO_STORE, 'readonly');
        var store = tx.objectStore(GEO_STORE);
        var req = store.get(code);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { resolve(null); };
      });
    });
  }

  function idbPut(code, lat, lng) {
    return openDB().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(GEO_STORE, 'readwrite');
        var store = tx.objectStore(GEO_STORE);
        store.put({ code: code, lat: lat, lng: lng });
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      });
    });
  }

  // ─── Format detection ───
  var RE_CA_FSA = /^[A-Z]\d[A-Z]/i;
  var RE_US_ZIP = /^\d{5}/;

  function detectFormat(raw) {
    var s = String(raw).trim();
    if (RE_CA_FSA.test(s)) return { type: 'ca', code: s.substring(0, 3).toUpperCase() };
    if (RE_US_ZIP.test(s)) return { type: 'us', code: s.substring(0, 5) };
    return { type: 'unknown', code: s };
  }

  // ─── Load bundled CSV files ───
  function loadUSZips() {
    if (usZipsLoaded) return Promise.resolve();
    return fetch('data/us_zips.csv')
      .then(function (r) { return r.text(); })
      .then(function (text) {
        var lines = text.trim().split('\n');
        for (var i = 1; i < lines.length; i++) {
          var parts = lines[i].split(',');
          if (parts.length >= 3) {
            var zip = parts[0].trim();
            var lat = parseFloat(parts[1]);
            var lng = parseFloat(parts[2]);
            if (zip && !isNaN(lat) && !isNaN(lng)) {
              usZips[zip] = { lat: lat, lng: lng };
            }
          }
        }
        usZipsLoaded = true;
      })
      .catch(function (err) {
        console.warn('Could not load data/us_zips.csv:', err);
        usZipsLoaded = true; // don't retry
      });
  }

  function loadCAFsas() {
    if (caFsaLoaded) return Promise.resolve();
    return fetch('data/ca_fsa.csv')
      .then(function (r) { return r.text(); })
      .then(function (text) {
        var lines = text.trim().split('\n');
        for (var i = 1; i < lines.length; i++) {
          var parts = lines[i].split(',');
          if (parts.length >= 3) {
            var fsa = parts[0].trim().toUpperCase();
            var lat = parseFloat(parts[1]);
            var lng = parseFloat(parts[2]);
            if (fsa && !isNaN(lat) && !isNaN(lng)) {
              caFsas[fsa] = { lat: lat, lng: lng, province: (parts[3] || '').trim() };
            }
          }
        }
        caFsaLoaded = true;
      })
      .catch(function (err) {
        console.warn('Could not load data/ca_fsa.csv:', err);
        caFsaLoaded = true;
      });
  }

  function loadBundledData() {
    return purgeStaleGeoCache().then(function () {
      return Promise.all([loadUSZips(), loadCAFsas()]);
    });
  }

  // ─── Nominatim API (rate-limited) ───
  var nominatimQueue = [];
  var nominatimRunning = false;

  function processNominatimQueue() {
    if (nominatimRunning || nominatimQueue.length === 0) return;
    nominatimRunning = true;
    var item = nominatimQueue.shift();
    var country = item.type === 'ca' ? 'CA' : 'US';
    var url = 'https://nominatim.openstreetmap.org/search?postalcode='
      + encodeURIComponent(item.code)
      + '&country=' + country + '&format=json&limit=1';

    fetch(url, { headers: { 'User-Agent': 'SidelineSwap-Dashboard/1.0' } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data && data.length > 0) {
          var lat = parseFloat(data[0].lat);
          var lng = parseFloat(data[0].lon);
          memCache[item.code] = { lat: lat, lng: lng };
          idbPut(item.code, lat, lng);
          item.resolve({ lat: lat, lng: lng });
        } else {
          item.resolve(null);
        }
      })
      .catch(function () { item.resolve(null); })
      .then(function () {
        nominatimRunning = false;
        // Rate limit: 1 request per second
        setTimeout(processNominatimQueue, 1000);
      });
  }

  function nominatimLookup(code, type) {
    return new Promise(function (resolve) {
      nominatimQueue.push({ code: code, type: type, resolve: resolve });
      processNominatimQueue();
    });
  }

  // ─── Main resolve function ───
  // Returns Promise<{ lat, lng } | null>
  function resolve(rawZip) {
    var fmt = detectFormat(rawZip);
    if (fmt.type === 'unknown') {
      console.warn('Unknown zip/postal format:', rawZip);
      return Promise.resolve(null);
    }

    // 1. In-memory cache
    if (memCache[fmt.code]) {
      return Promise.resolve(memCache[fmt.code]);
    }

    // 2. IndexedDB cache → 3. Bundled CSV → 4. Nominatim
    return idbGet(fmt.code).then(function (cached) {
      if (cached) {
        memCache[fmt.code] = { lat: cached.lat, lng: cached.lng };
        return memCache[fmt.code];
      }

      // 3. Bundled CSV lookup
      if (fmt.type === 'us' && usZips[fmt.code]) {
        var c = usZips[fmt.code];
        memCache[fmt.code] = { lat: c.lat, lng: c.lng };
        idbPut(fmt.code, c.lat, c.lng);
        return memCache[fmt.code];
      }
      if (fmt.type === 'ca' && caFsas[fmt.code]) {
        var cf = caFsas[fmt.code];
        memCache[fmt.code] = { lat: cf.lat, lng: cf.lng };
        idbPut(fmt.code, cf.lat, cf.lng);
        return memCache[fmt.code];
      }

      // 4. Nominatim fallback
      return nominatimLookup(fmt.code, fmt.type);
    });
  }

  // ─── Batch resolve ───
  // Resolves an array of raw zip strings, returns { code: { lat, lng } }
  // Calls onProgress(resolved, total) periodically
  function resolveBatch(rawZips, onProgress) {
    var unique = [];
    var seen = {};
    rawZips.forEach(function (z) {
      var fmt = detectFormat(z);
      if (fmt.type !== 'unknown' && !seen[fmt.code]) {
        seen[fmt.code] = true;
        unique.push({ raw: z, code: fmt.code, type: fmt.type });
      }
    });

    var results = {};
    var total = unique.length;
    var done = 0;

    function tick() {
      done++;
      if (onProgress) onProgress(done, total);
    }

    // First pass: resolve from mem + idb + bundled (fast, parallel)
    var needsNominatim = [];
    var fastPromises = unique.map(function (item) {
      // mem
      if (memCache[item.code]) {
        results[item.code] = memCache[item.code];
        tick();
        return Promise.resolve();
      }
      return idbGet(item.code).then(function (cached) {
        if (cached) {
          memCache[item.code] = { lat: cached.lat, lng: cached.lng };
          results[item.code] = memCache[item.code];
          tick();
          return;
        }
        // Bundled
        if (item.type === 'us' && usZips[item.code]) {
          var c = usZips[item.code];
          memCache[item.code] = { lat: c.lat, lng: c.lng };
          results[item.code] = memCache[item.code];
          idbPut(item.code, c.lat, c.lng);
          tick();
          return;
        }
        if (item.type === 'ca' && caFsas[item.code]) {
          var cf = caFsas[item.code];
          memCache[item.code] = { lat: cf.lat, lng: cf.lng };
          results[item.code] = memCache[item.code];
          idbPut(item.code, cf.lat, cf.lng);
          tick();
          return;
        }
        needsNominatim.push(item);
      });
    });

    return Promise.all(fastPromises).then(function () {
      // Sequential Nominatim resolution (rate-limited)
      var chain = Promise.resolve();
      needsNominatim.forEach(function (item) {
        chain = chain.then(function () {
          return nominatimLookup(item.code, item.type).then(function (result) {
            if (result) results[item.code] = result;
            tick();
          });
        });
      });
      return chain.then(function () { return results; });
    });
  }

  // ─── Public API ───
  return {
    openDB: openDB,
    detectFormat: detectFormat,
    loadBundledData: loadBundledData,
    resolve: resolve,
    resolveBatch: resolveBatch,
    GEO_DATA_VERSION: GEO_DATA_VERSION
  };
})();
