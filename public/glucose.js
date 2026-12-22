/*
 * Glucose test-results logic shared by the RSR web app and backend tests.
 * Educational pattern description only: no diagnosis, no dose advice, no
 * all-clear / good-bad verdict. Readings live in the browser localStorage;
 * this file performs no network or storage access itself.
 */
(function (global) {
  'use strict';
  var MGDL_PER_MMOLL = 18.01559;
  var CONTEXTS = ['fasting', 'before_meal', 'after_meal', 'evening', 'other'];
  var UNITS = ['mg/dl', 'mmol/l'];

  function toMgDl(value, unit) {
    return unit === 'mmol/l' ? value * MGDL_PER_MMOLL : value;
  }
  function fromMgDl(valueMgDl, unit) {
    return unit === 'mmol/l' ? valueMgDl / MGDL_PER_MMOLL : valueMgDl;
  }
  function convertValue(value, fromUnit, toUnit) {
    if (fromUnit === toUnit) return value;
    return fromMgDl(toMgDl(value, fromUnit), toUnit);
  }
  function formatValue(valueMgDl, unit) {
    var v = fromMgDl(valueMgDl, unit);
    return unit === 'mmol/l' ? v.toFixed(1) : String(Math.round(v));
  }
  // Plausible meter range in mg/dl; outside is flagged for checking, not rejected.
  function isPlausibleMgDl(valueMgDl) {
    return Number.isFinite(valueMgDl) && valueMgDl >= 20 && valueMgDl <= 600;
  }
  function readingTime(r) {
    var t = Date.parse((r.date || '') + 'T' + (r.time || '00:00'));
    return Number.isFinite(t) ? t : 0;
  }
  function sortedReadings(readings) {
    return (readings || []).slice().sort(function (a, b) {
      return readingTime(a) - readingTime(b);
    });
  }
  function average(values) {
    if (!values.length) return null;
    return values.reduce(function (s, v) { return s + v; }, 0) / values.length;
  }

  /*
   * Pattern summary computed locally from the user's own readings and the
   * target range the user set (with their doctor). All values in mg/dl;
   * callers convert for display. Returns counts/averages only — wording is
   * the caller's job and must stay descriptive, never diagnostic.
   */
  function summariseGlucose(readings, target) {
    var sorted = sortedReadings(readings).filter(function (r) {
      return Number.isFinite(r.valueMgDl);
    });
    var values = sorted.map(function (r) { return r.valueMgDl; });
    var byContext = {};
    CONTEXTS.forEach(function (c) {
      var vals = sorted.filter(function (r) { return r.context === c; })
        .map(function (r) { return r.valueMgDl; });
      byContext[c] = { count: vals.length, averageMgDl: average(vals) };
    });
    // Morning = fasting context or a time before 10:00.
    var morning = sorted.filter(function (r) {
      return r.context === 'fasting' || (r.time && r.time < '10:00');
    });
    var afterMeal = sorted.filter(function (r) { return r.context === 'after_meal'; });
    var low = target && Number.isFinite(target.lowMgDl) ? target.lowMgDl : null;
    var high = target && Number.isFinite(target.highMgDl) ? target.highMgDl : null;
    function rangeStats(list) {
      if (low === null || high === null) return null;
      return {
        total: list.length,
        below: list.filter(function (r) { return r.valueMgDl < low; }).length,
        within: list.filter(function (r) { return r.valueMgDl >= low && r.valueMgDl <= high; }).length,
        above: list.filter(function (r) { return r.valueMgDl > high; }).length,
      };
    }
    return {
      count: sorted.length,
      averageMgDl: average(values),
      minMgDl: values.length ? Math.min.apply(null, values) : null,
      maxMgDl: values.length ? Math.max.apply(null, values) : null,
      firstDate: sorted.length ? sorted[0].date : null,
      lastDate: sorted.length ? sorted[sorted.length - 1].date : null,
      byContext: byContext,
      morning: {
        count: morning.length,
        averageMgDl: average(morning.map(function (r) { return r.valueMgDl; })),
        range: rangeStats(morning),
      },
      afterMeal: {
        count: afterMeal.length,
        averageMgDl: average(afterMeal.map(function (r) { return r.valueMgDl; })),
        range: rangeStats(afterMeal),
      },
      range: rangeStats(sorted),
      targetLowMgDl: low,
      targetHighMgDl: high,
    };
  }

  var api = {
    MGDL_PER_MMOLL: MGDL_PER_MMOLL,
    CONTEXTS: CONTEXTS,
    UNITS: UNITS,
    toMgDl: toMgDl,
    fromMgDl: fromMgDl,
    convertValue: convertValue,
    formatValue: formatValue,
    isPlausibleMgDl: isPlausibleMgDl,
    sortedReadings: sortedReadings,
    summariseGlucose: summariseGlucose,
  };
  global.RSRGlucose = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
