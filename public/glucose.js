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
  var TAGS = ['exercise', 'alcohol', 'illness', 'steroid', 'fatty_meal',
    'period', 'night_shift', 'injection_site'];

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
  // Monday (ISO week start) of the week containing a YYYY-MM-DD date.
  function weekStartOf(dateStr) {
    var t = Date.parse((dateStr || '') + 'T12:00:00Z');
    if (!Number.isFinite(t)) return null;
    var d = new Date(t);
    var dow = (d.getUTCDay() + 6) % 7; // Monday = 0
    return new Date(t - dow * 86400000).toISOString().slice(0, 10);
  }
  function addDays(dateStr, days) {
    var t = Date.parse(dateStr + 'T12:00:00Z');
    return Number.isFinite(t)
      ? new Date(t + days * 86400000).toISOString().slice(0, 10) : null;
  }
  /*
   * Week-by-week comparison (ISO weeks, Monday-Sunday). Only weeks with
   * readings appear; deltaAverageMgDl compares with the previous week
   * that has readings. Descriptive only.
   */
  function weeklyGlucose(readings, target) {
    var sorted = sortedReadings(readings).filter(function (r) {
      return Number.isFinite(r.valueMgDl) && weekStartOf(r.date);
    });
    var low = target && Number.isFinite(target.lowMgDl) ? target.lowMgDl : null;
    var high = target && Number.isFinite(target.highMgDl) ? target.highMgDl : null;
    var byWeek = {};
    sorted.forEach(function (r) {
      var ws = weekStartOf(r.date);
      (byWeek[ws] = byWeek[ws] || []).push(r);
    });
    var weeks = Object.keys(byWeek).sort().map(function (ws) {
      var list = byWeek[ws];
      var values = list.map(function (r) { return r.valueMgDl; });
      var morning = list.filter(isMorningReading);
      var evening = list.filter(isEveningReading);
      var inRange = (low === null || high === null) ? null
        : list.filter(function (r) { return r.valueMgDl >= low && r.valueMgDl <= high; }).length;
      return {
        weekStart: ws, weekEnd: addDays(ws, 6), count: list.length,
        averageMgDl: average(values),
        minMgDl: Math.min.apply(null, values), maxMgDl: Math.max.apply(null, values),
        timeInRangePercent: inRange === null ? null
          : Math.round((inRange / list.length) * 100),
        morningCount: morning.length,
        morningAverageMgDl: average(morning.map(function (r) { return r.valueMgDl; })),
        eveningCount: evening.length,
        eveningAverageMgDl: average(evening.map(function (r) { return r.valueMgDl; })),
        sparse: list.length < 3,
        deltaAverageMgDl: null, previousWeekStart: null,
      };
    });
    weeks.forEach(function (w, i) {
      if (i > 0) {
        w.deltaAverageMgDl = w.averageMgDl - weeks[i - 1].averageMgDl;
        w.previousWeekStart = weeks[i - 1].weekStart;
      }
    });
    return weeks;
  }


  function nextDate(dateStr) {
    var t = Date.parse(dateStr + 'T00:00:00Z');
    if (!Number.isFinite(t)) return null;
    return new Date(t + 86400000).toISOString().slice(0, 10);
  }
  function isMorningReading(r) {
    return r.context === 'fasting' || (r.time && r.time < '10:00');
  }
  function isEveningReading(r) {
    return r.context === 'evening' || (r.time && r.time >= '18:00');
  }
  function isNightReading(r) {
    return r.time && (r.time >= '22:00' || r.time < '06:00');
  }

  /*
   * Named descriptive patterns. Minimum-data guards throughout: no pattern
   * is claimed from a single reading. Thresholds are descriptive cut-offs
   * for wording only, not medical criteria.
   */
  function detectPatterns(sorted, low, high) {
    // Dawn phenomenon: evening reading paired with next-morning fasting.
    var eveningByDate = {};
    var morningByDate = {};
    sorted.forEach(function (r) {
      if (isEveningReading(r)) {
        if (!eveningByDate[r.date] || r.time > eveningByDate[r.date].time) eveningByDate[r.date] = r;
      }
      if (isMorningReading(r)) {
        if (!morningByDate[r.date] || r.time < morningByDate[r.date].time) morningByDate[r.date] = r;
      }
    });
    var rises = [];
    Object.keys(eveningByDate).forEach(function (date) {
      var nd = nextDate(date);
      if (nd && morningByDate[nd]) {
        rises.push(morningByDate[nd].valueMgDl - eveningByDate[date].valueMgDl);
      }
    });
    var dawnRises = rises.filter(function (d) { return d >= 20; });
    var dawn = {
      pairs: rises.length,
      risePairs: dawnRises.length,
      averageRiseMgDl: average(dawnRises),
      detected: dawnRises.length >= 2 && dawnRises.length > rises.length / 2,
      insufficientData: rises.length < 2,
    };

    // Post-meal rises vs fasting / before-meal baseline.
    var baseline = sorted.filter(function (r) {
      return r.context === 'fasting' || r.context === 'before_meal';
    }).map(function (r) { return r.valueMgDl; });
    var after = sorted.filter(function (r) { return r.context === 'after_meal'; })
      .map(function (r) { return r.valueMgDl; });
    var baseAvg = average(baseline);
    var afterAvg = average(after);
    var afterHigh = baseAvg === null ? 0
      : after.filter(function (v) { return v >= baseAvg + 40; }).length;
    var postMeal = {
      baselineCount: baseline.length,
      afterMealCount: after.length,
      baselineAverageMgDl: baseAvg,
      afterMealAverageMgDl: afterAvg,
      differenceMgDl: baseAvg !== null && afterAvg !== null ? afterAvg - baseAvg : null,
      highCount: afterHigh,
      detected: baseline.length >= 3 && after.length >= 3
        && afterAvg - baseAvg >= 40 && afterHigh >= 2,
    };

    // Low readings relative to the user's own target low only.
    var belowList = low === null ? [] : sorted.filter(function (r) { return r.valueMgDl < low; });
    var lowest = sorted.map(function (r) { return r.valueMgDl; })
      .sort(function (a, b) { return a - b; }).slice(0, 3);
    var lows = {
      hasTarget: low !== null,
      count: low === null ? null : belowList.length,
      morningOrNightCount: low === null ? null : belowList.filter(function (r) {
        return isMorningReading(r) || isNightReading(r);
      }).length,
      lowestMgDl: lowest,
      detected: low !== null && belowList.length >= 2,
    };

    // Variability: coefficient of variation.
    var values = sorted.map(function (r) { return r.valueMgDl; });
    var mean = average(values);
    var sd = null;
    if (values.length >= 2 && mean) {
      sd = Math.sqrt(values.reduce(function (acc, v) {
        return acc + (v - mean) * (v - mean);
      }, 0) / values.length);
    }
    var variability = {
      count: values.length,
      standardDeviationMgDl: sd,
      cvPercent: sd !== null && mean ? (sd / mean) * 100 : null,
      rangeMgDl: values.length ? Math.max.apply(null, values) - Math.min.apply(null, values) : null,
      detected: values.length >= 6 && sd !== null && mean > 0 && (sd / mean) * 100 > 36,
    };

    // Trend: first half vs second half over at least a week.
    var spanDays = sorted.length >= 2
      ? (readingTime(sorted[sorted.length - 1]) - readingTime(sorted[0])) / 86400000 : 0;
    var half = Math.floor(values.length / 2);
    var firstAvg = average(values.slice(0, half));
    var secondAvg = average(values.slice(values.length - half));
    var trendDiff = firstAvg !== null && secondAvg !== null ? secondAvg - firstAvg : null;
    var trend = {
      count: values.length,
      spanDays: spanDays,
      firstAverageMgDl: firstAvg,
      secondAverageMgDl: secondAvg,
      differenceMgDl: trendDiff,
      direction: null,
      detected: false,
    };
    if (values.length >= 6 && spanDays >= 7 && trendDiff !== null) {
      trend.detected = true;
      trend.direction = trendDiff >= 15 ? 'rising' : trendDiff <= -15 ? 'falling' : 'stable';
    }


    // Rebound after a low evening/night then a high morning (sometimes
    // called the Somogyi effect) — kept separate from dawn rises above by
    // excluding low-evening pairs from the dawn count.
    var lowThreshold = low !== null ? low : 70;
    var highThreshold = high !== null ? high : 140;
    var reboundPairs = 0;
    var lowEveningPairs = 0;
    Object.keys(eveningByDate).forEach(function (date) {
      var nd = nextDate(date);
      if (!nd || !morningByDate[nd]) return;
      var ev = eveningByDate[date];
      var mo = morningByDate[nd];
      if (ev.valueMgDl < lowThreshold) {
        lowEveningPairs += 1;
        if (mo.valueMgDl >= highThreshold && mo.valueMgDl - ev.valueMgDl >= 50) reboundPairs += 1;
      }
    });
    var rebound = {
      lowEveningPairs: lowEveningPairs,
      reboundPairs: reboundPairs,
      lowThresholdMgDl: lowThreshold,
      highThresholdMgDl: highThreshold,
      detected: reboundPairs >= 2,
    };
    // Recompute dawn excluding low-evening (rebound-type) pairs.
    var dawnOnly = [];
    Object.keys(eveningByDate).forEach(function (date) {
      var nd = nextDate(date);
      if (nd && morningByDate[nd] && eveningByDate[date].valueMgDl >= lowThreshold) {
        dawnOnly.push(morningByDate[nd].valueMgDl - eveningByDate[date].valueMgDl);
      }
    });
    var dawnOnlyRises = dawnOnly.filter(function (d) { return d >= 20; });
    dawn.pairs = dawnOnly.length;
    dawn.risePairs = dawnOnlyRises.length;
    dawn.averageRiseMgDl = average(dawnOnlyRises);
    dawn.detected = dawnOnlyRises.length >= 2 && dawnOnlyRises.length > dawnOnly.length / 2;
    dawn.insufficientData = dawnOnly.length < 2 && reboundPairs < 2;

    // Consistently high fasting mornings / high evenings vs user's target.
    function highGroup(list) {
      var above = high === null ? null
        : list.filter(function (r) { return r.valueMgDl > high; }).length;
      return {
        count: list.length,
        averageMgDl: average(list.map(function (r) { return r.valueMgDl; })),
        aboveCount: above,
        detected: high !== null && list.length >= 3 && above >= 2 && above > list.length / 2,
      };
    }
    var highFasting = highGroup(sorted.filter(isMorningReading));
    var highEvening = highGroup(sorted.filter(isEveningReading));

    // Time in target range (share of readings, descriptive).
    var inRange = (low === null || high === null) ? null
      : sorted.filter(function (r) { return r.valueMgDl >= low && r.valueMgDl <= high; }).length;
    var timeInRange = {
      count: sorted.length,
      inRangeCount: inRange,
      percent: inRange !== null && sorted.length ? Math.round((inRange / sorted.length) * 100) : null,
      detected: inRange !== null && sorted.length >= 3,
    };

    // Weekend vs weekday averages.
    function isWeekend(r) {
      var d = new Date(r.date + 'T12:00:00Z').getUTCDay();
      return d === 0 || d === 6;
    }
    var weekendVals = sorted.filter(isWeekend).map(function (r) { return r.valueMgDl; });
    var weekdayVals = sorted.filter(function (r) { return !isWeekend(r); })
      .map(function (r) { return r.valueMgDl; });
    var weekendAvg = average(weekendVals);
    var weekdayAvg = average(weekdayVals);
    var weekend = {
      weekendCount: weekendVals.length,
      weekdayCount: weekdayVals.length,
      weekendAverageMgDl: weekendAvg,
      weekdayAverageMgDl: weekdayAvg,
      differenceMgDl: weekendAvg !== null && weekdayAvg !== null ? weekendAvg - weekdayAvg : null,
      detected: weekendVals.length >= 3 && weekdayVals.length >= 3
        && Math.abs(weekendAvg - weekdayAvg) >= 20,
    };


    // Shares above / below the user's range (with time-in-range above).
    var rangePercents = {
      count: sorted.length,
      belowPercent: low === null || !sorted.length ? null
        : Math.round((sorted.filter(function (r) { return r.valueMgDl < low; }).length / sorted.length) * 100),
      abovePercent: high === null || !sorted.length ? null
        : Math.round((sorted.filter(function (r) { return r.valueMgDl > high; }).length / sorted.length) * 100),
      detected: sorted.length >= 3 && (low !== null || high !== null),
    };

    // Breakfast post-meal vs other post-meal readings.
    var breakfast = sorted.filter(function (r) {
      return r.context === 'after_meal' && r.time && r.time < '11:00';
    }).map(function (r) { return r.valueMgDl; });
    var otherMeals = sorted.filter(function (r) {
      return r.context === 'after_meal' && r.time && r.time >= '11:00';
    }).map(function (r) { return r.valueMgDl; });
    var breakfastAvg = average(breakfast);
    var otherMealsAvg = average(otherMeals);
    var breakfastPattern = {
      breakfastCount: breakfast.length,
      otherCount: otherMeals.length,
      breakfastAverageMgDl: breakfastAvg,
      otherAverageMgDl: otherMealsAvg,
      differenceMgDl: breakfastAvg !== null && otherMealsAvg !== null
        ? breakfastAvg - otherMealsAvg : null,
      detected: breakfast.length >= 3 && otherMeals.length >= 3
        && Math.abs(breakfastAvg - otherMealsAvg) >= 30,
    };

    // Delayed low 3-5 hours after a high post-meal reading.
    var delayedLowCount = 0;
    var highPostMealCount = 0;
    sorted.forEach(function (r, i) {
      if (r.context !== 'after_meal' || r.valueMgDl < highThreshold) return;
      highPostMealCount += 1;
      var t0 = readingTime(r);
      var found = sorted.slice(i + 1).some(function (later) {
        var hours = (readingTime(later) - t0) / 3600000;
        return hours >= 3 && hours <= 5 && later.valueMgDl < lowThreshold;
      });
      if (found) delayedLowCount += 1;
    });
    var delayedLow = {
      highPostMealCount: highPostMealCount,
      count: delayedLowCount,
      detected: delayedLowCount >= 2,
    };

    // Flat overnight: evening to next morning within 30 mg/dl (neutral note).
    var overnightDiffs = [];
    Object.keys(eveningByDate).forEach(function (date) {
      var nd = nextDate(date);
      if (nd && morningByDate[nd]) {
        overnightDiffs.push(Math.abs(morningByDate[nd].valueMgDl - eveningByDate[date].valueMgDl));
      }
    });
    var flatPairs = overnightDiffs.filter(function (d) { return d <= 30; }).length;
    var flatOvernight = {
      pairs: overnightDiffs.length,
      flatPairs: flatPairs,
      detected: overnightDiffs.length >= 3 && flatPairs > overnightDiffs.length / 2
        && !dawn.detected && !rebound.detected,
    };

    // Morning-high education: three common possibilities (dawn phenomenon,
    // rebound after a night low, insufficient basal insulin effect) and,
    // when night readings exist, which shape the nights resemble. Wording
    // stays descriptive: possibilities to discuss, never a conclusion.
    var wakingByDate = {};
    var nightByDate = {};
    sorted.forEach(function (r) {
      if (!r.time) return;
      if (r.time < '06:00') {
        (nightByDate[r.date] = nightByDate[r.date] || []).push(r);
      }
      var isWaking = (r.time >= '06:00' && r.time < '10:00')
        || (r.context === 'fasting' && r.time >= '05:00' && r.time < '10:00');
      if (isWaking && (!wakingByDate[r.date] || r.time < wakingByDate[r.date].time)) {
        wakingByDate[r.date] = r;
      }
    });
    var wakingHighCount = 0;
    var reboundNights = 0;
    var dawnRiseNights = 0;
    var highAllNightNights = 0;
    Object.keys(wakingByDate).forEach(function (date) {
      var waking = wakingByDate[date];
      if (waking.valueMgDl < highThreshold) return;
      wakingHighCount += 1;
      var night = nightByDate[date] || [];
      if (!night.length) return;
      if (night.some(function (r) { return r.valueMgDl < lowThreshold; })) {
        reboundNights += 1;
        return;
      }
      var preDawn = night.filter(function (r) { return r.time >= '04:00'; })
        .sort(function (a, b) { return a.time < b.time ? 1 : -1; })[0];
      if (preDawn && waking.valueMgDl - preDawn.valueMgDl >= 20) {
        dawnRiseNights += 1;
      } else if (night.length >= 2
        && night.every(function (r) { return r.valueMgDl >= highThreshold; })) {
        highAllNightNights += 1;
      }
    });
    var classifiedNights = reboundNights + dawnRiseNights + highAllNightNights;
    var nightsWithNightReadings = Object.keys(nightByDate).length;
    var insufficientOvernightData = nightsWithNightReadings < 2;
    function nightShape(count) {
      return count >= 2 && count > classifiedNights / 2;
    }
    var morningHigh = {
      wakingHighCount: wakingHighCount,
      nightReadingCount: sorted.filter(function (r) {
        return r.time && r.time < '06:00';
      }).length,
      nightsWithNightReadings: nightsWithNightReadings,
      classifiedNights: classifiedNights,
      reboundNights: reboundNights,
      dawnRiseNights: dawnRiseNights,
      highAllNightNights: highAllNightNights,
      reboundNightDetected: nightShape(reboundNights),
      dawnRiseNightDetected: nightShape(dawnRiseNights),
      highAllNightDetected: nightShape(highAllNightNights),
      insufficientOvernightData: insufficientOvernightData,
      showEducation: dawn.detected || rebound.detected || highFasting.detected
        || nightShape(reboundNights) || nightShape(dawnRiseNights)
        || nightShape(highAllNightNights)
        || (wakingHighCount >= 2 && insufficientOvernightData),
    };


    // Additional named patterns; tag-based ones only fire when the user
    // tagged readings, timestamp ones only with supporting times.
    function hasTag(r, tag) { return Array.isArray(r.tags) && r.tags.indexOf(tag) !== -1; }
    function hoursBetween(a, b) { return (readingTime(b) - readingTime(a)) / 3600000; }

    // Foot-on-the-floor: waking in range, rise within ~2h before food.
    var footFloorCount = 0;
    var footFloorDays = 0;
    Object.keys(wakingByDate).forEach(function (date) {
      var waking = wakingByDate[date];
      if (waking.valueMgDl < lowThreshold || waking.valueMgDl > highThreshold) return;
      footFloorDays += 1;
      var risen = sorted.some(function (r) {
        var h = hoursBetween(waking, r);
        return h >= 0.5 && h <= 2.5 && r.context !== 'after_meal'
          && r.valueMgDl - waking.valueMgDl >= 30 && r.valueMgDl >= highThreshold;
      });
      if (risen) footFloorCount += 1;
    });
    var footOnFloor = { days: footFloorDays, count: footFloorCount,
      detected: footFloorCount >= 2 };

    // Pizza effect: post-meal high, dip, second rise 3-6h after the meal.
    // Delayed post-meal rise: modest post-meal, high 3-5h later.
    var pizzaCount = 0;
    var pizzaFattyCount = 0;
    var delayedMealRiseCount = 0;
    sorted.forEach(function (meal, i) {
      if (meal.context !== 'after_meal') return;
      var later = sorted.slice(i + 1);
      if (meal.valueMgDl >= highThreshold) {
        var dip = later.filter(function (r) {
          var h = hoursBetween(meal, r);
          return h >= 1 && h <= 3 && r.valueMgDl <= meal.valueMgDl - 30;
        })[0];
        if (dip && later.some(function (r) {
          var h = hoursBetween(meal, r);
          return h >= 3 && h <= 6 && readingTime(r) > readingTime(dip)
            && r.valueMgDl >= dip.valueMgDl + 30 && r.valueMgDl >= highThreshold;
        })) {
          pizzaCount += 1;
          if (hasTag(meal, 'fatty_meal')) pizzaFattyCount += 1;
        }
      } else if (later.some(function (r) {
        var h = hoursBetween(meal, r);
        return h >= 3 && h <= 5 && r.valueMgDl >= highThreshold
          && r.valueMgDl - meal.valueMgDl >= 40;
      })) {
        delayedMealRiseCount += 1;
      }
    });
    var pizzaEffect = { count: pizzaCount, fattyMealCount: pizzaFattyCount,
      detected: pizzaCount >= 2 };
    var delayedMealRise = { count: delayedMealRiseCount,
      detected: delayedMealRiseCount >= 2 };

    // Delayed low after exercise / night low after alcohol (tags required).
    function taggedThenLow(tag, minHours, maxHours) {
      var tagged = 0;
      var followed = 0;
      sorted.forEach(function (r, i) {
        if (!hasTag(r, tag)) return;
        tagged += 1;
        if (sorted.slice(i + 1).some(function (later) {
          var h = hoursBetween(r, later);
          return h >= minHours && h <= maxHours && later.valueMgDl < lowThreshold;
        })) followed += 1;
      });
      return { taggedCount: tagged, count: followed, detected: followed >= 2 };
    }
    var exerciseLow = taggedThenLow('exercise', 2, 12);
    var alcoholLow = taggedThenLow('alcohol', 0.5, 12);

    // Tagged-day comparisons: average on tagged readings vs the rest.
    function tagCompare(tag, keep, threshold, oneSided) {
      var taggedVals = sorted.filter(function (r) {
        return hasTag(r, tag) && keep(r);
      }).map(function (r) { return r.valueMgDl; });
      var otherVals = sorted.filter(function (r) {
        return !hasTag(r, tag) && keep(r);
      }).map(function (r) { return r.valueMgDl; });
      var taggedAvg = average(taggedVals);
      var otherAvg = average(otherVals);
      var diff = taggedAvg !== null && otherAvg !== null ? taggedAvg - otherAvg : null;
      return {
        taggedCount: taggedVals.length, otherCount: otherVals.length,
        taggedAverageMgDl: taggedAvg, otherAverageMgDl: otherAvg,
        differenceMgDl: diff,
        detected: taggedVals.length >= 3 && otherVals.length >= 3 && diff !== null
          && (oneSided ? diff >= threshold : Math.abs(diff) >= threshold),
      };
    }
    var steroid = tagCompare('steroid', function (r) {
      return r.time && r.time >= '12:00';
    }, 30, true);
    var illness = tagCompare('illness', function () { return true; }, 30, true);
    var period = tagCompare('period', function () { return true; }, 20, false);
    var nightShift = tagCompare('night_shift', function () { return true; }, 20, false);
    var injectionSite = tagCompare('injection_site', function () { return true; }, 30, false);
    // Educational only: high variability alongside site-change tags.
    if (!injectionSite.detected && injectionSite.taggedCount >= 2
      && variability.detected) {
      injectionSite.detected = true;
      injectionSite.variabilityLinked = true;
    }

    return { dawn: dawn, rebound: rebound, morningHigh: morningHigh,
      footOnFloor: footOnFloor, pizzaEffect: pizzaEffect,
      delayedMealRise: delayedMealRise, exerciseLow: exerciseLow,
      alcoholLow: alcoholLow, steroid: steroid, illness: illness,
      period: period, nightShift: nightShift, injectionSite: injectionSite, rangePercents: rangePercents,
      breakfast: breakfastPattern, delayedLow: delayedLow, flatOvernight: flatOvernight, highFasting: highFasting, highEvening: highEvening,
      timeInRange: timeInRange, weekend: weekend, postMeal: postMeal, lows: lows,
      variability: variability, trend: trend };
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
      patterns: detectPatterns(sorted, low, high),
      weekly: weeklyGlucose(sorted, { lowMgDl: low, highMgDl: high }),
      targetLowMgDl: low,
      targetHighMgDl: high,
    };
  }

  var api = {
    MGDL_PER_MMOLL: MGDL_PER_MMOLL,
    CONTEXTS: CONTEXTS,
    UNITS: UNITS,
    TAGS: TAGS,
    toMgDl: toMgDl,
    fromMgDl: fromMgDl,
    convertValue: convertValue,
    formatValue: formatValue,
    isPlausibleMgDl: isPlausibleMgDl,
    sortedReadings: sortedReadings,
    summariseGlucose: summariseGlucose,
    weeklyGlucose: weeklyGlucose,
    weekStartOf: weekStartOf,
    detectPatterns: detectPatterns,
  };
  global.RSRGlucose = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
