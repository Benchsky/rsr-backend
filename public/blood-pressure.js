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
  function weekStartOf(dateStr) {
    var t = Date.parse((dateStr || '') + 'T12:00:00Z');
    if (!Number.isFinite(t)) return null;
    var dow = (new Date(t).getUTCDay() + 6) % 7; // Monday = 0
    return new Date(t - dow * 86400000).toISOString().slice(0, 10);
  }
  function addDays(dateStr, days) {
    var t = Date.parse(dateStr + 'T12:00:00Z');
    return Number.isFinite(t)
      ? new Date(t + days * 86400000).toISOString().slice(0, 10) : null;
  }
  function isMorningBp(r) {
    return r.context === 'morning' || (r.time && r.time < '12:00' &&
      r.context !== 'evening' && r.context !== 'after_medication');
  }
  function isEveningBp(r) {
    return r.context === 'evening' || (r.time && r.time >= '17:00' &&
      r.context !== 'morning' && r.context !== 'before_medication');
  }
  /*
   * Week-by-week comparison (ISO weeks, Monday-Sunday). Only weeks with
   * readings appear; deltas compare with the previous week with readings.
   */
  function weeklyBloodPressure(readings, target) {
    var sorted = sortedReadings(readings).filter(function (r) {
      return Number.isFinite(r.systolic) && Number.isFinite(r.diastolic)
        && weekStartOf(r.date);
    });
    var tSys = target && Number.isFinite(target.systolic) ? target.systolic : null;
    var tDia = target && Number.isFinite(target.diastolic) ? target.diastolic : null;
    var byWeek = {};
    sorted.forEach(function (r) {
      var ws = weekStartOf(r.date);
      (byWeek[ws] = byWeek[ws] || []).push(r);
    });
    var weeks = Object.keys(byWeek).sort().map(function (ws) {
      var list = byWeek[ws];
      var overall = groupStats(list);
      var morning = groupStats(list.filter(isMorningBp));
      var evening = groupStats(list.filter(isEveningBp));
      var above = (tSys === null && tDia === null) ? null
        : list.filter(function (r) {
          return (tSys !== null && r.systolic > tSys)
            || (tDia !== null && r.diastolic > tDia);
        }).length;
      return {
        weekStart: ws, weekEnd: addDays(ws, 6), count: list.length,
        averageSystolic: overall.averageSystolic,
        averageDiastolic: overall.averageDiastolic,
        averagePulse: overall.averagePulse,
        morningCount: morning.count,
        morningAverageSystolic: morning.averageSystolic,
        morningAverageDiastolic: morning.averageDiastolic,
        eveningCount: evening.count,
        eveningAverageSystolic: evening.averageSystolic,
        eveningAverageDiastolic: evening.averageDiastolic,
        abovePercent: above === null ? null
          : Math.round((above / list.length) * 100),
        sparse: list.length < 3,
        deltaSystolic: null, deltaDiastolic: null, previousWeekStart: null,
      };
    });
    weeks.forEach(function (w, i) {
      if (i > 0) {
        w.deltaSystolic = w.averageSystolic - weeks[i - 1].averageSystolic;
        w.deltaDiastolic = w.averageDiastolic - weeks[i - 1].averageDiastolic;
        w.previousWeekStart = weeks[i - 1].weekStart;
      }
    });
    return weeks;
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
   * Named descriptive patterns, minimum-data guards throughout. Thresholds
   * are wording cut-offs only, not medical criteria or staging.
   */
  function detectPatterns(sorted, morning, evening, tSys, tDia) {
    var mStats = groupStats(morning);
    var eStats = groupStats(evening);
    var sysDiff = mStats.averageSystolic !== null && eStats.averageSystolic !== null
      ? mStats.averageSystolic - eStats.averageSystolic : null;
    var diaDiff = mStats.averageDiastolic !== null && eStats.averageDiastolic !== null
      ? mStats.averageDiastolic - eStats.averageDiastolic : null;
    var morningSurge = {
      morningCount: morning.length,
      eveningCount: evening.length,
      morningAverageSystolic: mStats.averageSystolic,
      eveningAverageSystolic: eStats.averageSystolic,
      systolicDifference: sysDiff,
      diastolicDifference: diaDiff,
      detected: morning.length >= 3 && evening.length >= 3
        && ((sysDiff !== null && sysDiff >= 15) || (diaDiff !== null && diaDiff >= 10)),
    };
    var ppValues = sorted.map(function (r) { return r.systolic - r.diastolic; });
    var ppAvg = average(ppValues);
    var ppWide = ppValues.filter(function (v) { return v >= 60; }).length;
    var pulsePressure = {
      count: ppValues.length,
      average: ppAvg,
      wideCount: ppWide,
      detected: ppValues.length >= 4 && ppAvg !== null && ppAvg >= 60 && ppWide >= 2,
    };
    var withPulse = sorted.filter(function (r) { return Number.isFinite(r.pulse); });
    var highPulseList = withPulse.filter(function (r) { return r.pulse >= 100; });
    var highPulse = {
      count: withPulse.length,
      highCount: highPulseList.length,
      averagePulse: average(withPulse.map(function (r) { return r.pulse; })),
      detected: highPulseList.length >= 2,
    };
    var left = groupStats(sorted.filter(function (r) { return r.arm === 'left'; }));
    var right = groupStats(sorted.filter(function (r) { return r.arm === 'right'; }));
    var armDiff = left.averageSystolic !== null && right.averageSystolic !== null
      ? Math.abs(left.averageSystolic - right.averageSystolic) : null;
    var armDifference = {
      leftCount: left.count,
      rightCount: right.count,
      leftAverageSystolic: left.averageSystolic,
      rightAverageSystolic: right.averageSystolic,
      leftAverageDiastolic: left.averageDiastolic,
      rightAverageDiastolic: right.averageDiastolic,
      systolicDifference: armDiff,
      detected: left.count >= 3 && right.count >= 3 && armDiff !== null && armDiff >= 10,
    };

    // Nocturnal dipping only when real night readings exist.
    var night = sorted.filter(function (r) { return r.time && r.time < '06:00'; });
    var daytime = sorted.filter(function (r) {
      return r.time && r.time >= '06:00' && r.time < '22:00';
    });
    var nightSys = average(night.map(function (r) { return r.systolic; }));
    var daySys = average(daytime.map(function (r) { return r.systolic; }));
    var dipPercent = nightSys !== null && daySys ? ((daySys - nightSys) / daySys) * 100 : null;
    var nocturnal = {
      nightCount: night.length,
      daytimeCount: daytime.length,
      nightAverageSystolic: nightSys,
      daytimeAverageSystolic: daySys,
      dipPercent: dipPercent,
      kind: null,
      detected: false,
    };
    if (night.length >= 3 && daytime.length >= 3 && dipPercent !== null) {
      nocturnal.detected = true;
      nocturnal.kind = dipPercent < 0 ? 'reverse'
        : dipPercent < 10 ? 'non_dipping'
        : dipPercent <= 20 ? 'dipping' : 'large_dip';
    }

    // BP load: share of readings above the user's target ceilings.
    var aboveCount = (tSys === null && tDia === null) ? null
      : sorted.filter(function (r) {
        return (tSys !== null && r.systolic > tSys) || (tDia !== null && r.diastolic > tDia);
      }).length;
    var bpLoad = {
      count: sorted.length,
      aboveCount: aboveCount,
      percent: aboveCount !== null && sorted.length
        ? Math.round((aboveCount / sorted.length) * 100) : null,
      detected: aboveCount !== null && sorted.length >= 4,
    };

    // Day-to-day variability of daily systolic averages.
    var byDay = {};
    sorted.forEach(function (r) {
      if (!byDay[r.date]) byDay[r.date] = [];
      byDay[r.date].push(r.systolic);
    });
    var dailyAverages = Object.keys(byDay).map(function (d) { return average(byDay[d]); });
    var dailyMean = average(dailyAverages);
    var dailySd = dailyAverages.length >= 2 && dailyMean
      ? Math.sqrt(dailyAverages.reduce(function (acc, v) {
        return acc + (v - dailyMean) * (v - dailyMean);
      }, 0) / dailyAverages.length) : null;
    var dayToDay = {
      days: dailyAverages.length,
      standardDeviation: dailySd,
      range: dailyAverages.length
        ? Math.max.apply(null, dailyAverages) - Math.min.apply(null, dailyAverages) : null,
      detected: dailyAverages.length >= 5 && dailySd !== null && dailySd >= 10,
    };

    // Weekend vs weekday.
    function isWeekend(r) {
      var d = new Date(r.date + 'T12:00:00Z').getUTCDay();
      return d === 0 || d === 6;
    }
    var weekendList = sorted.filter(isWeekend);
    var weekdayList = sorted.filter(function (r) { return !isWeekend(r); });
    var weekendSys = average(weekendList.map(function (r) { return r.systolic; }));
    var weekdaySys = average(weekdayList.map(function (r) { return r.systolic; }));
    var weekend = {
      weekendCount: weekendList.length,
      weekdayCount: weekdayList.length,
      weekendAverageSystolic: weekendSys,
      weekdayAverageSystolic: weekdaySys,
      difference: weekendSys !== null && weekdaySys !== null ? weekendSys - weekdaySys : null,
      detected: weekendList.length >= 3 && weekdayList.length >= 3
        && Math.abs(weekendSys - weekdaySys) >= 10,
    };

    // First reading of a session higher than repeats (same date, <=30 min apart).
    var sessions = [];
    var current = [];
    sorted.forEach(function (r) {
      if (current.length
        && readingTime(r) - readingTime(current[current.length - 1]) > 30 * 60000) {
        sessions.push(current); current = [];
      }
      current.push(r);
    });
    if (current.length) sessions.push(current);
    var multiSessions = sessions.filter(function (sess) { return sess.length >= 2; });
    var firstHigher = multiSessions.filter(function (sess) {
      var restAvg = average(sess.slice(1).map(function (r) { return r.systolic; }));
      return sess[0].systolic - restAvg >= 10;
    }).length;
    var firstReading = {
      sessions: multiSessions.length,
      firstHigherSessions: firstHigher,
      detected: multiSessions.length >= 3 && firstHigher >= 2
        && firstHigher > multiSessions.length / 2,
    };

    // Systolic above target while diastolic within (descriptive only).
    var isolatedCount = (tSys === null || tDia === null) ? null
      : sorted.filter(function (r) {
        return r.systolic > tSys && r.diastolic <= tDia;
      }).length;
    var isolatedSystolic = {
      count: sorted.length,
      isolatedCount: isolatedCount,
      detected: isolatedCount !== null && isolatedCount >= 3
        && isolatedCount > sorted.length / 2,
    };

    return {
      nocturnal: nocturnal, bpLoad: bpLoad, dayToDay: dayToDay, weekend: weekend,
      firstReading: firstReading, isolatedSystolic: isolatedSystolic,
      morningSurge: morningSurge, pulsePressure: pulsePressure,
      highPulse: highPulse, armDifference: armDifference,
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
    var morning = sorted.filter(isMorningBp);
    var evening = sorted.filter(isEveningBp);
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
      patterns: detectPatterns(sorted, morning, evening, tSys, tDia),
      weekly: weeklyBloodPressure(sorted, { systolic: tSys, diastolic: tDia }),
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
    weeklyBloodPressure: weeklyBloodPressure,
    weekStartOf: weekStartOf,
    detectPatterns: detectPatterns,
  };
  global.RSRBloodPressure = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
