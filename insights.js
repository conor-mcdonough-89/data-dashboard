/* ═══════════════════════════════════════════════════════════════
   Insights — compute per-seller analytics from swaps data
   ═══════════════════════════════════════════════════════════════
   Input: sellers array (from GMV CSV), swaps array (from swaps CSV)
   Output: INSIGHTS object keyed by seller_id
   ═══════════════════════════════════════════════════════════════ */

var Insights = (function () {
  'use strict';

  /**
   * Compute insights for all sellers.
   *
   * @param {Array} sellers  - parsed GMV rows
   * @param {Array} swaps    - parsed swaps rows
   * @param {number} numWeeks - number of week columns
   * @returns {Object} keyed by seller_id → insight object
   */
  function compute(sellers, swaps, numWeeks) {
    // Build lookup for seller GMV data
    var sellerMap = {};
    sellers.forEach(function (s) {
      sellerMap[s.seller_id] = s;
    });

    // ─── Aggregate swaps per seller ───
    var swapsBySeller = {};
    swaps.forEach(function (row) {
      var sid = row.seller_id;
      if (!swapsBySeller[sid]) {
        swapsBySeller[sid] = {
          transactions: [],
          cats: {},
          buyerStates: {},
          buyerHistory: {},
          conditions: { new: 0, used: 0 }
        };
      }
      var agg = swapsBySeller[sid];
      agg.transactions.push(row);

      // Category counts
      var cat = String(row.item_category_2 || '').toLowerCase().trim();
      if (cat) {
        agg.cats[cat] = (agg.cats[cat] || 0) + 1;
      }

      // Buyer states
      var bstate = String(row.buyer_state || '').toUpperCase().trim();
      if (bstate) {
        agg.buyerStates[bstate] = (agg.buyerStates[bstate] || 0) + 1;
      }

      // Buyer purchase history (for repeat rate)
      var buyerId = row.buyer_id || row.buyer_purchase_date || '';
      if (buyerId) {
        var purchaseDate = row.buyer_purchase_date || '';
        var paidAt = row.paid_at || '';
        // If buyer_purchase_date is before paid_at, this buyer is returning
        if (purchaseDate && paidAt && purchaseDate < paidAt) {
          agg.buyerHistory[buyerId] = true;
        } else if (!agg.buyerHistory[buyerId]) {
          agg.buyerHistory[buyerId] = false;
        }
      }

      // Condition
      var cond = String(row.item_condition || '').toLowerCase().trim();
      if (cond.indexOf('new') >= 0) {
        agg.conditions.new++;
      } else {
        agg.conditions.used++;
      }
    });

    // ─── Build insight per seller ───
    var insights = {};

    sellers.forEach(function (seller) {
      var sid = seller.seller_id;
      var agg = swapsBySeller[sid];
      var n = agg ? agg.transactions.length : 0;

      // Weekly GMV array
      var weeks = [];
      for (var w = 1; w <= numWeeks; w++) {
        weeks.push(seller['week_' + w] || 0);
      }

      // Active weeks (non-zero)
      var activeWks = weeks.filter(function (v) { return v > 0; }).length;

      // Total GMV from the seller row
      var gmv = seller.total_gmv || 0;

      // AOV
      var aov = n > 0 ? gmv / n : 0;

      // Trajectory: compare recent vs early
      // Split weeks into early (first 75%) and late (last 25%)
      var splitIdx = Math.max(1, Math.floor(numWeeks * 0.75));
      var earlyWeeks = weeks.slice(0, splitIdx);
      var lateWeeks = weeks.slice(splitIdx);

      var earlyActive = earlyWeeks.filter(function (v) { return v > 0; });
      var lateActive = lateWeeks.filter(function (v) { return v > 0; });

      var earlyAvg = earlyActive.length > 0
        ? earlyActive.reduce(function (a, b) { return a + b; }, 0) / earlyActive.length
        : 0;
      var lateAvg = lateActive.length > 0
        ? lateActive.reduce(function (a, b) { return a + b; }, 0) / lateActive.length
        : 0;

      var traj = earlyAvg > 0 ? lateAvg / earlyAvg : (lateAvg > 0 ? 2.0 : 0);

      // Consistency: coefficient of variation inverted to 0–1 score
      var activeVals = weeks.filter(function (v) { return v > 0; });
      var cons = 0;
      if (activeVals.length >= 2) {
        var mean = activeVals.reduce(function (a, b) { return a + b; }, 0) / activeVals.length;
        var variance = activeVals.reduce(function (a, v) {
          return a + (v - mean) * (v - mean);
        }, 0) / activeVals.length;
        var sd = Math.sqrt(variance);
        var cv = mean > 0 ? sd / mean : 0;
        cons = Math.max(0, Math.min(1, 1 - cv));
      }

      // Buyer stats from swaps
      var ret = 0;
      var states = 0;
      var newPct = 0;
      var topCat = '';
      var cats = {};

      if (agg) {
        cats = agg.cats;

        // Return rate
        var totalBuyers = Object.keys(agg.buyerHistory).length;
        var returningBuyers = Object.values(agg.buyerHistory).filter(function (v) { return v; }).length;
        ret = totalBuyers > 0 ? returningBuyers / totalBuyers : 0;

        // Buyer states count
        states = Object.keys(agg.buyerStates).length;

        // New percentage
        var totalCond = agg.conditions.new + agg.conditions.used;
        newPct = totalCond > 0 ? agg.conditions.new / totalCond : 0;

        // Top category
        var maxCatCount = 0;
        Object.keys(cats).forEach(function (c) {
          if (cats[c] > maxCatCount) {
            maxCatCount = cats[c];
            topCat = c;
          }
        });
      }

      insights[sid] = {
        sid: sid,
        n: n,
        aov: aov,
        gmv: gmv,
        ret: ret,
        states: states,
        new_pct: newPct,
        top_cat: topCat,
        cats: cats,
        traj: traj,
        cons: cons,
        active_wks: activeWks,
        early: earlyAvg,
        late: lateAvg,
        weeks: weeks,
        rank: seller.gmv_rank || 0,
        state: seller.ship_from_state || '',
        total_gmv: gmv,
        trade_in: !!seller.trade_in_account,
        pro_seller: !!seller.pro_seller,
        pro_plus: !!seller.pro_plus_seller
      };
    });

    return insights;
  }

  /**
   * Get distinct item_category_2 values from swaps that appear
   * frequently enough for the Specialists tab.
   */
  function getSpecialistCategories(swaps) {
    var counts = {};
    swaps.forEach(function (row) {
      var cat = String(row.item_category_2 || '').toLowerCase().trim();
      if (cat) counts[cat] = (counts[cat] || 0) + 1;
    });
    // Return categories sorted by frequency, top 10
    return Object.keys(counts)
      .sort(function (a, b) { return counts[b] - counts[a]; })
      .slice(0, 10);
  }

  /* ─── Ad Candidates ──────────────────────────────────────────────
     Identify sellers who'd be good candidates to ask to shoot ads of
     their inventory. Per-sport scoring; cross-sport aggregation is
     handled by the caller.

     Manual-test checklist:
     - Trade-in seller is excluded
     - Seller with 5 swaps is excluded (depth floor)
     - Seller selling new tennis-balls at retail prices does NOT score
       high on PremiumInCategory (their prices are typical for new
       tennis-balls)
     - Seller selling used ice-hockey-skates at new-skate prices DOES
       score high on PremiumInCategory (the pro-stock signal —
       premium-for-condition)
     - Seller with mid-priced items in a rare category gets high Niche
       but mid PremiumInCategory
     - Seller with 50 swaps all in one category gets low Diversity;
       seller with 50 swaps across 25 categories gets high Diversity
       (raw value capped at 0.6 before normalization)
     - Pro+ seller with 200 swaps/week gets a meaningfully reduced
       IndividualScore but isn't excluded
     - All six sub-scores in [0, 1]; final adScore in [0, 1]
     - (cat, cond) pairs with <5 swaps fall back to category-wide
       median; categories with <5 swaps fall back to sport-wide
       median; no NaN/Infinity
     - item_condition string variants ("New", "new", "new_with_tags",
       "new-with-tags") all bucket together
     - Empty swaps array, single-swap sport, all-trade-in sellers all
       return [] without errors
     ─────────────────────────────────────────────────────────────── */

  function normalizeCondition(cond) {
    return String(cond || '').toLowerCase().trim().replace(/_/g, '-');
  }

  function median(arr) {
    if (!arr || !arr.length) return 0;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function minMax(values) {
    if (!values.length) return values;
    var mn = Infinity, mx = -Infinity;
    values.forEach(function (v) {
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    });
    var range = mx - mn;
    return values.map(function (v) {
      return range > 0 ? (v - mn) / range : 0;
    });
  }

  /**
   * Per-cohort percentile rank in [0, 1]. Ties resolve to lower bound.
   * Single-element cohort returns 0 (no relative position).
   */
  function percentileRank(sortedAsc, val) {
    if (sortedAsc.length <= 1) return 0;
    var lo = 0, hi = sortedAsc.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (sortedAsc[mid] < val) lo = mid + 1;
      else hi = mid;
    }
    return lo / (sortedAsc.length - 1);
  }

  /**
   * Compute ad-candidate scores for one sport.
   *
   * @param {Array} sellers - top-100 seller rows for the sport
   * @param {Array} swaps   - swap rows for the sport
   * @param {Object} options - { numWeeks?: number, limit?: number }
   * @returns {Array} per-seller objects sorted by adScore desc
   */
  function computeAdCandidates(sellers, swaps, options) {
    options = options || {};
    var numWeeks = options.numWeeks || 8;
    var limit = options.limit || 20;

    sellers = sellers || [];
    swaps = swaps || [];

    if (!sellers.length) return [];

    // Only score sellers in the top-100 list
    var sellerMap = {};
    sellers.forEach(function (s) { sellerMap[s.seller_id] = s; });

    // Sport-wide aggregates
    var catCounts = {};       // cat -> swap count
    var catPrices = {};       // cat -> [prices]
    var pairPrices = {};      // "cat||cond" -> [prices]
    var allPrices = [];

    swaps.forEach(function (sw) {
      var price = Number(sw.cash_offer_amount);
      var hasPrice = isFinite(price) && price > 0;
      var cat = String(sw.item_category_2 || '').toLowerCase().trim();
      var cond = normalizeCondition(sw.item_condition);

      if (cat) catCounts[cat] = (catCounts[cat] || 0) + 1;
      if (hasPrice) {
        allPrices.push(price);
        if (cat) {
          if (!catPrices[cat]) catPrices[cat] = [];
          catPrices[cat].push(price);
          if (cond) {
            var pairKey = cat + '||' + cond;
            if (!pairPrices[pairKey]) pairPrices[pairKey] = [];
            pairPrices[pairKey].push(price);
          }
        }
      }
    });

    var sportMedian = median(allPrices);
    if (!(sportMedian > 0)) sportMedian = 1;

    var pairMedians = {};
    Object.keys(pairPrices).forEach(function (k) {
      pairMedians[k] = median(pairPrices[k]);
    });
    var catMedians = {};
    Object.keys(catPrices).forEach(function (c) {
      catMedians[c] = median(catPrices[c]);
    });

    // Reference median for one swap, with the (pair → cat → sport) fallback chain
    function referenceMedian(cat, cond) {
      if (cat && cond) {
        var key = cat + '||' + cond;
        if (pairPrices[key] && pairPrices[key].length >= 5) return pairMedians[key];
      }
      if (cat && catPrices[cat] && catPrices[cat].length >= 5) return catMedians[cat];
      return sportMedian;
    }

    // Group swaps by seller (only for sellers in the top-100 list)
    var swapsBySeller = {};
    swaps.forEach(function (sw) {
      var sid = sw.seller_id;
      if (!sellerMap[sid]) return;
      if (!swapsBySeller[sid]) swapsBySeller[sid] = [];
      swapsBySeller[sid].push(sw);
    });

    // Apply hard filters and compute raw stats per surviving seller
    var cohort = [];

    sellers.forEach(function (seller) {
      if (seller.trade_in_account === true) return;

      var sid = seller.seller_id;
      var swList = swapsBySeller[sid] || [];
      var n = swList.length;
      if (n < 10) return;

      var activeWeeks = 0;
      for (var w = 1; w <= numWeeks; w++) {
        if (Number(seller['week_' + w]) > 0) activeWeeks++;
      }
      if (activeWeeks < 3) return;

      var prices = [];
      var logRatios = [];
      var rawRatios = [];
      var rarityWeights = [];
      var conditionCounts = {};
      var perCat = {};
      var uniqueCats = {};

      swList.forEach(function (sw) {
        var price = Number(sw.cash_offer_amount);
        var hasPrice = isFinite(price) && price > 0;
        var cat = String(sw.item_category_2 || '').toLowerCase().trim();
        var cond = normalizeCondition(sw.item_condition);

        if (hasPrice) prices.push(price);

        if (hasPrice) {
          var refMed = referenceMedian(cat, cond);
          if (refMed > 0) {
            var ratio = price / refMed;
            rawRatios.push(ratio);
            logRatios.push(Math.log(ratio));
          }
        }

        if (cat) {
          var freq = catCounts[cat] || 0;
          rarityWeights.push(1 / Math.log(2 + freq));
          uniqueCats[cat] = true;
          if (!perCat[cat]) perCat[cat] = { count: 0, prices: [], conditions: {} };
          perCat[cat].count++;
          if (hasPrice) perCat[cat].prices.push(price);
          if (cond) perCat[cat].conditions[cond] = (perCat[cat].conditions[cond] || 0) + 1;
        }

        if (cond) conditionCounts[cond] = (conditionCounts[cond] || 0) + 1;
      });

      var medianAOV = median(prices);
      var medianLogRatio = logRatios.length ? median(logRatios) : 0;
      var medianPremiumRatio = rawRatios.length ? median(rawRatios) : 0;
      var meanRarity = rarityWeights.length
        ? rarityWeights.reduce(function (a, b) { return a + b; }, 0) / rarityWeights.length
        : 0;
      var swapsPerActiveWeek = activeWeeks > 0 ? n / activeWeeks : 0;
      var uniqueCategoriesCount = Object.keys(uniqueCats).length;
      var diversityRaw = Math.min(0.6, uniqueCategoriesCount / Math.max(n, 1));

      var conditionMix = {};
      Object.keys(conditionCounts).forEach(function (c) {
        conditionMix[c] = conditionCounts[c] / n;
      });

      var topCategories = Object.keys(perCat)
        .sort(function (a, b) { return perCat[b].count - perCat[a].count; })
        .slice(0, 3)
        .map(function (cat) {
          var info = perCat[cat];
          var dominantCondition = '';
          var maxC = 0;
          Object.keys(info.conditions).forEach(function (c) {
            if (info.conditions[c] > maxC) {
              maxC = info.conditions[c];
              dominantCondition = c;
            }
          });
          return {
            cat: cat,
            count: info.count,
            sellerMedianAOV: median(info.prices),
            pairMedianAOV: referenceMedian(cat, dominantCondition),
            dominantCondition: dominantCondition
          };
        });

      cohort.push({
        seller_id: sid,
        gmv_rank: seller.gmv_rank || 0,
        total_gmv: seller.total_gmv || 0,
        ship_from_state: seller.ship_from_state || '',
        power_seller: !!seller.power_seller,
        pro_seller: !!seller.pro_seller,
        pro_plus_seller: !!seller.pro_plus_seller,
        _picRaw: medianLogRatio,
        _nicheRaw: meanRarity,
        _premiumRaw: medianAOV,
        _depthRaw: Math.log(1 + n) * (activeWeeks / Math.max(numWeeks, 1)),
        _swapsPerActiveWeek: swapsPerActiveWeek,
        _diversityRaw: diversityRaw,
        stats: {
          swapCount: n,
          activeWeeks: activeWeeks,
          medianAOV: medianAOV,
          swapsPerActiveWeek: swapsPerActiveWeek,
          medianPremiumRatio: medianPremiumRatio,
          uniqueCategories: uniqueCategoriesCount,
          conditionMix: conditionMix,
          topCategories: topCategories
        }
      });
    });

    if (!cohort.length) return [];

    // Min-max normalize the cohort-relative sub-scores
    var picNorm = minMax(cohort.map(function (c) { return c._picRaw; }));
    var nicheNorm = minMax(cohort.map(function (c) { return c._nicheRaw; }));
    var premiumNorm = minMax(cohort.map(function (c) { return c._premiumRaw; }));
    var depthNorm = minMax(cohort.map(function (c) { return c._depthRaw; }));
    var diversityNorm = minMax(cohort.map(function (c) { return c._diversityRaw; }));

    // IndividualScore: anti-B&M soft penalty (already in [0,1], no min-max)
    var sortedSPAW = cohort.map(function (c) { return c._swapsPerActiveWeek; })
      .sort(function (a, b) { return a - b; });

    cohort.forEach(function (c, i) {
      var pct = percentileRank(sortedSPAW, c._swapsPerActiveWeek);
      var indiv = 1.0 - 0.5 * pct;
      if (c.pro_plus_seller) indiv -= 0.15;
      indiv = Math.max(0, Math.min(1, indiv));

      c.subscores = {
        premiumInCategory: picNorm[i],
        niche: nicheNorm[i],
        premium: premiumNorm[i],
        depth: depthNorm[i],
        individual: indiv,
        diversity: diversityNorm[i]
      };
      c.adScore = 0.35 * c.subscores.premiumInCategory
                + 0.10 * c.subscores.niche
                + 0.15 * c.subscores.premium
                + 0.20 * c.subscores.depth
                + 0.12 * c.subscores.individual
                + 0.08 * c.subscores.diversity;

      delete c._picRaw;
      delete c._nicheRaw;
      delete c._premiumRaw;
      delete c._depthRaw;
      delete c._swapsPerActiveWeek;
      delete c._diversityRaw;
    });

    cohort.sort(function (a, b) { return b.adScore - a.adScore; });
    return cohort.slice(0, limit);
  }

  return {
    compute: compute,
    getSpecialistCategories: getSpecialistCategories,
    computeAdCandidates: computeAdCandidates
  };
})();
