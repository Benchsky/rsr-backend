/*
 * Blood-pressure test-results logic shared by the RSR web app and backend
 * tests. Educational pattern description only: no diagnosis, no hypertension
 * staging, no medication advice, no all-clear. Readings live in the browser
 * localStorage; this file performs no network or storage access itself.
 */
(function (global) {
  'use strict';
  var CONTEXTS = ['morning', 'evening', 'before_medication', 'after_medication', 'other'];
  var ARMS = ['left', 'right', 'unknown'];

  // Plausible home-monitor ranges; outside is flagged for checking, not rejected.
  function isPlausible(sys, dia, pulse) {
    if (!Number.isFinite(sys) || sys < 60 || sys > 260) return false;
    if (!Number.isFinite(dia) || dia < 30 || dia > 160) return false;
    if (pulse !== null && pulse !== undefined &&
        (!Number.isFinite(pulse) || pulse < 30 || pulse > 200)) return false;
    return sys > dia;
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
  function groupStats(list) {
    return {
      count: list.length,
      averageSystolic: average(list.map(function (r) { return r.systolic; })),
      averageDiastolic: average(list.map(function (r) { return r.diastolic; })),
      averagePulse: average(list.filter(function (r) { return Number.isFinite(r.pulse); })
        .map(function (r) { return r.pulse; })),
    };
  }

  /*
   * Pattern summary from the user's own readings and the target ceilings the
   * user set (with their doctor). Counts/averages only — wording is the
   * caller's job and must stay descriptive, never diagnostic.
   * target: { systolic: number|null, diastolic: number|null }
   */
  function summariseBloodPressure(readings, target) {
    var sorted = sortedReadings(readings).filter(function (r) {
      return Number.isFinite(r.systolic) && Number.isFinite(r.diastolic);
    });
    var morning = sorted.filter(function (r) {
      return r.context === 'morning' || (r.time && r.time < '12:00' &&
        r.context !== 'evening' && r.context !== 'after_medication');
    });
    var evening = sorted.filter(function (r) {
      return r.context === 'evening' || (r.time && r.time >= '17:00' &&
        r.context !== 'morning' && r.context !== 'before_medication');
    });
    var tSys = target && Number.isFinite(target.systolic) ? target.systolic : null;
    var tDia = target && Number.isFinite(target.diastolic) ? target.diastolic : null;
    function aboveStats(list) {
      if (tSys === null && tDia === null) return null;
      return {
        total: list.length,
        above: list.filter(function (r) {
          return (tSys !== null && r.systolic > tSys) ||
                 (tDia !== null && r.diastolic > tDia);
        }).length,
      };
    }
    var sysValues = sorted.map(function (r) { return r.systolic; });
    var diaValues = sorted.map(function (r) { return r.diastolic; });
    var overall = groupStats(sorted);
    return {
      count: sorted.length,
      firstDate: sorted.length ? sorted[0].date : null,
      lastDate: sorted.length ? sorted[sorted.length - 1].date : null,
      averageSystolic: overall.averageSystolic,
      averageDiastolic: overall.averageDiastolic,
      averagePulse: overall.averagePulse,
      minSystolic: sysValues.length ? Math.min.apply(null, sysValues) : null,
      maxSystolic: sysValues.length ? Math.max.apply(null, sysValues) : null,
      minDiastolic: diaValues.length ? Math.min.apply(null, diaValues) : null,
      maxDiastolic: diaValues.length ? Math.max.apply(null, diaValues) : null,
      // Descriptive spread of the user's own numbers, nothing more.
      systolicSpread: sysValues.length
        ? Math.max.apply(null, sysValues) - Math.min.apply(null, sysValues) : null,
      diastolicSpread: diaValues.length
        ? Math.max.apply(null, diaValues) - Math.min.apply(null, diaValues) : null,
      morning: groupStats(morning),
      evening: groupStats(evening),
      above: aboveStats(sorted),
      morningAbove: aboveStats(morning),
      eveningAbove: aboveStats(evening),
      targetSystolic: tSys,
      targetDiastolic: tDia,
    };
  }

  var api = {
    CONTEXTS: CONTEXTS,
    ARMS: ARMS,
    isPlausible: isPlausible,
    sortedReadings: sortedReadings,
    summariseBloodPressure: summariseBloodPressure,
  };
  global.RSRBloodPressure = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
