/* ═══════════════════════════════════════════════════════════════
   Importer — CSV parsing, geocoding pipeline, IndexedDB storage
   ═══════════════════════════════════════════════════════════════ */

var Importer = (function () {
  'use strict';

  var DB_NAME = 'sls-dashboard';
  var SPORTS_STORE = 'sports';

  // ─── IndexedDB helpers ───
  function openDB() {
    return Geocoder.openDB(); // reuse same DB and upgrade logic
  }

  function saveSport(sportData) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(SPORTS_STORE, 'readwrite');
        var store = tx.objectStore(SPORTS_STORE);
        store.put(sportData);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  function loadSport(sportId) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(SPORTS_STORE, 'readonly');
        var store = tx.objectStore(SPORTS_STORE);
        var req = store.get(sportId);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { resolve(null); };
      });
    });
  }

  function loadAllSports() {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(SPORTS_STORE, 'readonly');
        var store = tx.objectStore(SPORTS_STORE);
        var req = store.getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      });
    }).then(function (sports) {
      // Check if any saved sports have stale geo coordinates
      var stale = sports.filter(function (s) {
        return (s.geoDataVersion || 0) < Geocoder.GEO_DATA_VERSION;
      });
      if (stale.length === 0) return sports;

      // Re-resolve coordinates from updated CSV for stale sports
      return Geocoder.loadBundledData().then(function () {
        var refreshPromises = stale.map(function (sport) {
          var zips = sport.sellers.map(function (s) { return s.ship_from_zip; });
          return Geocoder.resolveBatch(zips).then(function (geoResults) {
            var zipCoords = {};
            sport.sellers.forEach(function (s) {
              var fmt = Geocoder.detectFormat(s.ship_from_zip);
              if (fmt.type !== 'unknown' && geoResults[fmt.code]) {
                zipCoords[fmt.code] = geoResults[fmt.code];
              }
            });
            sport.zipCoords = zipCoords;
            sport.geoDataVersion = Geocoder.GEO_DATA_VERSION;
            return saveSport(sport);
          });
        });
        return Promise.all(refreshPromises).then(function () {
          console.log('Refreshed coordinates for ' + stale.length + ' sport(s)');
          return sports;
        });
      });
    });
  }

  function deleteSport(sportId) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(SPORTS_STORE, 'readwrite');
        var store = tx.objectStore(SPORTS_STORE);
        store.delete(sportId);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  // ─── CSV parsing with PapaParse ───
  function parseCSV(file) {
    return new Promise(function (resolve, reject) {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        dynamicTyping: true,
        complete: function (results) {
          if (results.errors.length > 0) {
            console.warn('CSV parse warnings:', results.errors);
          }
          resolve(results.data);
        },
        error: function (err) {
          reject(err);
        }
      });
    });
  }

  // ─── Detect number of week columns ───
  function detectWeekCount(sellers) {
    var max = 0;
    if (sellers.length > 0) {
      var row = sellers[0];
      Object.keys(row).forEach(function (k) {
        var m = k.match(/^week_(\d+)$/);
        if (m) {
          var n = parseInt(m[1], 10);
          if (n > max) max = n;
        }
      });
    }
    return max || 8;
  }

  // ─── Detect sport from category column ───
  function detectSport(sellers) {
    var cats = {};
    sellers.forEach(function (s) {
      var c = (s.category || '').toLowerCase().trim();
      if (c) cats[c] = (cats[c] || 0) + 1;
    });
    var best = '';
    var bestCount = 0;
    Object.keys(cats).forEach(function (c) {
      if (cats[c] > bestCount) {
        best = c;
        bestCount = cats[c];
      }
    });
    return best;
  }

  // ─── Map config per sport ───
  var MAP_CONFIGS = {
    hockey:  { center: [47, -95], zoom: 3 },
    default: { center: [38.5, -96.5], zoom: 4 }
  };

  function getMapConfig(sportName) {
    var key = (sportName || '').toLowerCase().trim();
    return MAP_CONFIGS[key] || MAP_CONFIGS['default'];
  }

  // ─── Normalize a parsed seller row ───
  function normalizeSellerRow(row) {
    var clean = {};
    Object.keys(row).forEach(function (k) {
      var v = row[k];
      if (k === 'seller_id' || k === 'ship_from_state' || k === 'ship_from_zip' || k === 'category') {
        clean[k] = String(v == null ? '' : v).trim();
      } else if (k === 'trade_in_account' || k === 'pro_seller' || k === 'pro_plus_seller' || k === 'power_seller') {
        clean[k] = !!v;
      } else {
        clean[k] = typeof v === 'number' ? v : parseFloat(v) || 0;
      }
    });
    clean.seller_id = String(clean.seller_id || row.seller_id || '');
    clean.ship_from_state = String(clean.ship_from_state || row.ship_from_state || '');
    clean.ship_from_zip = String(clean.ship_from_zip || row.ship_from_zip || '');
    return clean;
  }

  // ─── Pipeline from already-parsed arrays (CSV or Metabase) ───
  function importSportFromArrays(sportName, sellersRaw, swapsRaw, onProgress) {
    var progress = onProgress || function () {};
    var sportId = sportName.toLowerCase().replace(/[^a-z0-9]+/g, '-');

    var sellers = (sellersRaw || []).map(normalizeSellerRow);
    var swaps = swapsRaw || [];

    var numWeeks = detectWeekCount(sellers);
    var detectedSport = detectSport(sellers);

    progress(10, 'Computing insights...');

    var insights = Insights.compute(sellers, swaps, numWeeks);
    var specialistCats = Insights.getSpecialistCategories(swaps);

    progress(25, 'Loading bundled geo data...');

    return Geocoder.loadBundledData().then(function () {
      progress(35, 'Resolving zip codes...');
      var zips = sellers.map(function (s) { return s.ship_from_zip; });
      return Geocoder.resolveBatch(zips, function (done, total) {
        var pct = 35 + Math.round((done / Math.max(total, 1)) * 55);
        progress(pct, 'Geocoding: ' + done + ' / ' + total + ' zip codes...');
      });
    }).then(function (geoResults) {
      var zipCoords = {};
      sellers.forEach(function (s) {
        var fmt = Geocoder.detectFormat(s.ship_from_zip);
        if (fmt.type !== 'unknown' && geoResults[fmt.code]) {
          zipCoords[fmt.code] = geoResults[fmt.code];
        }
      });

      progress(95, 'Saving to IndexedDB...');

      var sportData = {
        id: sportId,
        name: sportName,
        detectedSport: detectedSport,
        sellers: sellers,
        swaps: swaps,
        numWeeks: numWeeks,
        insights: insights,
        specialistCats: specialistCats,
        zipCoords: zipCoords,
        mapConfig: getMapConfig(sportName),
        geoDataVersion: Geocoder.GEO_DATA_VERSION,
        importedAt: new Date().toISOString()
      };

      return saveSport(sportData).then(function () {
        progress(100, 'Import complete!');
        return sportData;
      });
    });
  }

  // ─── Full CSV import pipeline ───
  function importSport(sportName, gmvFile, swapsFile, onProgress) {
    var progress = onProgress || function () {};

    progress(2, 'Parsing GMV CSV...');
    return parseCSV(gmvFile).then(function (sellers) {
      progress(6, 'Parsing Swaps CSV...');
      return parseCSV(swapsFile).then(function (swaps) {
        return importSportFromArrays(sportName, sellers, swaps, function (pct, msg) {
          // Reserve the first 8% for parsing; map the array pipeline into 8–100%
          progress(8 + Math.round(pct * 0.92), msg);
        });
      });
    });
  }

  // ─── JSON export / import ───
  function exportSport(sportId) {
    return loadSport(sportId).then(function (sport) {
      if (!sport) throw new Error('Sport not found: ' + sportId);
      var json = JSON.stringify(sport, null, 2);
      var blob = new Blob([json], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = sport.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-dashboard.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  }

  function importFromJSON(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var sport = JSON.parse(reader.result);
          if (!sport.id || !sport.name || !sport.sellers) {
            throw new Error('Invalid snapshot — missing required fields');
          }
          resolve(sport);
        } catch (e) { reject(e); }
      };
      reader.onerror = function () { reject(reader.error); };
      reader.readAsText(file);
    }).then(function (sport) {
      return saveSport(sport).then(function () { return sport; });
    });
  }

  // ─── UI wiring ───
  function init() {
    var overlay = document.getElementById('importer-overlay');
    var btnAdd = document.getElementById('btn-add-sport');
    var btnEmptyImport = document.getElementById('btn-empty-import');
    var btnImport = document.getElementById('btn-import');
    var btnCancel = document.getElementById('btn-cancel-import');

    var dropGmv = document.getElementById('drop-gmv');
    var dropSwaps = document.getElementById('drop-swaps');
    var fileGmv = document.getElementById('file-gmv');
    var fileSwaps = document.getElementById('file-swaps');
    var sportNameInput = document.getElementById('import-sport-name');

    var gmvFile = null;
    var swapsFile = null;

    function openImporter() {
      overlay.classList.add('visible');
      gmvFile = null;
      swapsFile = null;
      sportNameInput.value = '';
      document.getElementById('drop-gmv-text').innerHTML = 'Drop GMV CSV here or click to browse';
      document.getElementById('drop-swaps-text').innerHTML = 'Drop Swaps CSV here or click to browse';
      dropGmv.classList.remove('has-file');
      dropSwaps.classList.remove('has-file');
      document.getElementById('import-progress').classList.remove('visible');
      btnImport.disabled = true;
    }

    function closeImporter() {
      overlay.classList.remove('visible');
    }

    function checkReady() {
      btnImport.disabled = !(gmvFile && swapsFile && sportNameInput.value.trim());
    }

    // Wire open buttons
    btnAdd.addEventListener('click', openImporter);
    if (btnEmptyImport) btnEmptyImport.addEventListener('click', openImporter);
    btnCancel.addEventListener('click', closeImporter);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeImporter();
    });

    sportNameInput.addEventListener('input', checkReady);

    // Drop zone helpers
    function setupDropZone(zone, fileInput, setFile, textEl) {
      zone.addEventListener('click', function () { fileInput.click(); });

      zone.addEventListener('dragover', function (e) {
        e.preventDefault();
        zone.classList.add('dragover');
      });

      zone.addEventListener('dragleave', function () {
        zone.classList.remove('dragover');
      });

      zone.addEventListener('drop', function (e) {
        e.preventDefault();
        zone.classList.remove('dragover');
        if (e.dataTransfer.files.length > 0) {
          setFile(e.dataTransfer.files[0]);
        }
      });

      fileInput.addEventListener('change', function () {
        if (fileInput.files.length > 0) {
          setFile(fileInput.files[0]);
        }
      });
    }

    setupDropZone(dropGmv, fileGmv, function (f) {
      gmvFile = f;
      document.getElementById('drop-gmv-text').innerHTML =
        '<span class="filename">' + f.name + '</span>';
      dropGmv.classList.add('has-file');
      checkReady();
    }, document.getElementById('drop-gmv-text'));

    setupDropZone(dropSwaps, fileSwaps, function (f) {
      swapsFile = f;
      document.getElementById('drop-swaps-text').innerHTML =
        '<span class="filename">' + f.name + '</span>';
      dropSwaps.classList.add('has-file');
      checkReady();
    }, document.getElementById('drop-swaps-text'));

    // Import button
    btnImport.addEventListener('click', function () {
      var name = sportNameInput.value.trim();
      if (!name || !gmvFile || !swapsFile) return;

      btnImport.disabled = true;
      var progressEl = document.getElementById('import-progress');
      var progressBar = document.getElementById('progress-bar');
      var progressText = document.getElementById('progress-text');
      progressEl.classList.add('visible');

      importSport(name, gmvFile, swapsFile, function (pct, msg) {
        progressBar.style.width = pct + '%';
        progressText.textContent = msg;
      }).then(function (sportData) {
        closeImporter();
        Dashboard.onSportImported(sportData);
      }).catch(function (err) {
        console.error('Import error:', err);
        progressText.textContent = 'Error: ' + (err.message || err);
        progressBar.style.width = '100%';
        progressBar.style.background = 'var(--red)';
        btnImport.disabled = false;
      });
    });

    // ─── Snapshot (JSON) import ───
    var dropSnapshot = document.getElementById('drop-snapshot');
    var fileSnapshot = document.getElementById('file-snapshot');

    function handleSnapshot(file) {
      var progressEl = document.getElementById('import-progress');
      var progressBar = document.getElementById('progress-bar');
      var progressText = document.getElementById('progress-text');
      progressEl.classList.add('visible');
      progressBar.style.width = '50%';
      progressBar.style.background = '';
      progressText.textContent = 'Loading snapshot...';

      importFromJSON(file).then(function (sportData) {
        progressBar.style.width = '100%';
        progressText.textContent = 'Snapshot loaded!';
        setTimeout(function () {
          closeImporter();
          Dashboard.onSportImported(sportData);
        }, 400);
      }).catch(function (err) {
        console.error('Snapshot import error:', err);
        progressText.textContent = 'Error: ' + (err.message || err);
        progressBar.style.width = '100%';
        progressBar.style.background = 'var(--red)';
      });
    }

    dropSnapshot.addEventListener('click', function () { fileSnapshot.click(); });
    dropSnapshot.addEventListener('dragover', function (e) {
      e.preventDefault();
      dropSnapshot.classList.add('dragover');
    });
    dropSnapshot.addEventListener('dragleave', function () {
      dropSnapshot.classList.remove('dragover');
    });
    dropSnapshot.addEventListener('drop', function (e) {
      e.preventDefault();
      dropSnapshot.classList.remove('dragover');
      if (e.dataTransfer.files.length > 0) handleSnapshot(e.dataTransfer.files[0]);
    });
    fileSnapshot.addEventListener('change', function () {
      if (fileSnapshot.files.length > 0) handleSnapshot(fileSnapshot.files[0]);
    });
  }

  return {
    init: init,
    loadAllSports: loadAllSports,
    loadSport: loadSport,
    deleteSport: deleteSport,
    importSport: importSport,
    importSportFromArrays: importSportFromArrays,
    exportSport: exportSport,
    importFromJSON: importFromJSON,
    getMapConfig: function (name) {
      var MAP_CONFIGS = {
        hockey: { center: [47, -95], zoom: 3 },
        default: { center: [38.5, -96.5], zoom: 4 }
      };
      var key = (name || '').toLowerCase().trim();
      return MAP_CONFIGS[key] || MAP_CONFIGS['default'];
    }
  };
})();
