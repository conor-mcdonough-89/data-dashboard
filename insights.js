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

  return {
    compute: compute,
    getSpecialistCategories: getSpecialistCategories
  };
})();
