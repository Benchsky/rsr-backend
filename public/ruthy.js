/*
 * Ruthy (Routine) logic shared by the RSR web app and backend tests.
 * Care-routine diary only: reminders list, calendar grouping, care checks
 * (teeth colour/smile, skin, nails) and sleep/weight/mood entries.
 * Everything stays on the user's device/browser; this file performs no
 * network or storage access itself. Educational/cosmetic framing only:
 * no diagnosis, no medication or dose advice. Reminders are an in-app
 * list only in v1 — no push notifications are sent.
 */
(function (global) {
  'use strict';
  var REMINDER_KINDS = ['medication', 'measurement', 'water', 'walk', 'exercise', 'stretch', 'other'];
  // Family profiles: the user is always first (id 'me'); other profiles
  // are family members or pets (cat/dog). Entries carry personId,
  // default 'me' for older/missing values.
  var RELATIONSHIPS = ['me', 'son', 'daughter', 'husband', 'wife', 'father',
    'mother', 'grandmother', 'grandfather', 'cat', 'dog', 'other'];
  var AGE_GROUPS = ['junior', 'adult', 'senior'];
  var MED_CATEGORIES = ['medication', 'contraceptive'];
  var MED_FREQUENCIES = ['daily', 'weekdays', 'weekly', 'every_other_day', 'every_n_days'];
  var CARE_TYPES = ['teeth', 'skin', 'nails'];
  var MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack', 'other'];
  var DOCTOR_TYPES = ['gp', 'diabetologist', 'cardiologist', 'dermatologist',
    'dentist', 'ophthalmologist', 'radiologist', 'endocrinologist',
    'neurologist', 'physiotherapist', 'gynaecologist', 'urologist',
    'orthopaedist', 'ent', 'psychiatrist_psychologist', 'dietitian',
    'xray', 'ct', 'mri', 'ultrasound', 'mammogram', 'blood_test',
    'vaccination', 'other'];
  // Examination types are shown as examinations in the calendar,
  // the rest as doctor visits.
  var EXAMINATION_TYPES = ['xray', 'ct', 'mri', 'ultrasound', 'mammogram',
    'blood_test', 'vaccination'];
  function appointmentKind(doctorType) {
    return EXAMINATION_TYPES.indexOf(doctorType) >= 0 ? 'examination' : 'visit';
  }

  function isDateString(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    var p = v.split('-'); var d = new Date(Date.UTC(+p[0], +p[1]-1, +p[2]));
    return d.getUTCFullYear() === +p[0] && d.getUTCMonth() === +p[1]-1 && d.getUTCDate() === +p[2];
  }
  function isTimeString(v) {
    return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  }
  function cleanText(v, max) {
    return typeof v === 'string' ? v.trim().slice(0, max || 120) : '';
  }
  function validDays(days) {
    if (!Array.isArray(days)) return [];
    var seen = {};
    return days.filter(function (d) {
      var ok = Number.isInteger(d) && d >= 0 && d <= 6 && !seen[d];
      if (ok) seen[d] = true;
      return ok;
    }).sort(function (a, b) { return a - b; });
  }

  function cleanPersonId(v) {
    return cleanText(v, 64) || 'me';
  }
  function normaliseProfile(input) {
    if (!input || typeof input !== 'object') return null;
    var ageGroup = AGE_GROUPS.indexOf(input.ageGroup) >= 0 ? input.ageGroup : 'adult';
    if (input.isUser === true || cleanText(input.id, 64) === 'me') {
      return {
        id: 'me', name: cleanText(input.name, 60), relationship: 'me',
        ageGroup: ageGroup, isUser: true,
        sex: input.sex === 'woman' || input.sex === 'man' ? input.sex : '',
        heightCm: numOrNull(input.heightCm, 50, 250), weightKg: numOrNull(input.weightKg, 20, 400),
      };
    }
    var name = cleanText(input.name, 60);
    if (!name) return null;
    return {
      id: cleanText(input.id, 64) || ('p' + Date.now()),
      name: name,
      relationship: RELATIONSHIPS.indexOf(input.relationship) >= 0 &&
        input.relationship !== 'me' ? input.relationship : 'other',
      ageGroup: ageGroup, isUser: false,
      sex: input.sex === 'woman' || input.sex === 'man' ? input.sex : '',
      heightCm: numOrNull(input.heightCm, 50, 250), weightKg: numOrNull(input.weightKg, 20, 400),
    };
  }
  // The user profile is always first and always present; duplicate ids
  // and extra 'me' entries are dropped.
  function normaliseProfiles(list) {
    var user = null;
    var others = [];
    var seen = { me: true };
    (Array.isArray(list) ? list : []).forEach(function (item) {
      var profile = normaliseProfile(item);
      if (!profile) return;
      if (profile.isUser) { if (!user) user = profile; return; }
      if (seen[profile.id]) return;
      seen[profile.id] = true;
      others.push(profile);
    });
    if (!user) {
      user = { id: 'me', name: '', relationship: 'me', ageGroup: 'adult', isUser: true };
    }
    return [user].concat(others);
  }

  function normaliseReminder(input) {
    if (!input || typeof input !== 'object') return null;
    var label = cleanText(input.label, 80);
    if (!label || !isTimeString(input.time)) return null;
    return {
      id: cleanText(input.id, 64) || ('r' + Date.now()),
      kind: REMINDER_KINDS.indexOf(input.kind) >= 0 ? input.kind : 'other',
      label: label,
      time: input.time,
      days: validDays(input.days),
      personId: cleanPersonId(input.personId),
    };
  }
  function normaliseCareCheck(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    return {
      id: cleanText(input.id, 64) || ('c' + Date.now()),
      date: input.date,
      type: CARE_TYPES.indexOf(input.type) >= 0 ? input.type : 'teeth',
      note: cleanText(input.note, 300),
      // Optional local photo reference only (data URL on web, file URI on
      // mobile). Never uploaded by Ruthy.
      photo: typeof input.photo === 'string' && input.photo.length <= 2000000
        ? input.photo : null,
      personId: cleanPersonId(input.personId),
    };
  }
  function numOrNull(v, min, max) {
    var n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
    return isFinite(n) && n >= min && n <= max ? n : null;
  }
  // Scan result saved to the calendar at the user's request: date,
  // image-kind heading and summary only. The photo itself is never
  // stored in the calendar entry.
  function normaliseScan(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    var heading = cleanText(input.heading, 120);
    if (!heading) return null;
    return {
      id: cleanText(input.id, 64) || ('s' + Date.now()),
      date: input.date,
      time: isTimeString(input.time) ? input.time : '',
      heading: heading,
      summary: cleanText(input.summary, 600),
      scanType: cleanText(input.scanType, 40),
      historyId: cleanText(input.historyId, 64),
      personId: cleanPersonId(input.personId),
    };
  }
  // Quick note saved to the calendar at the user's request: free text
  // with a date (and optional time), local only, never uploaded.
  function normaliseNote(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    var text = cleanText(input.text, 4000);
    if (!text) return null;
    return {
      id: cleanText(input.id, 64) || ('n' + Date.now()),
      date: input.date,
      time: isTimeString(input.time) ? input.time : '',
      text: text,
      personId: cleanPersonId(input.personId),
    };
  }
  // Diet: simple meal notes in the calendar (what and when). No diet
  // advice of any kind; local only under 'rsr-ruthy-meals-v1'.
  function normaliseMeal(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    var text = cleanText(input.text, 300);
    if (!text) return null;
    return {
      id: cleanText(input.id, 64) || ('f' + Date.now()),
      date: input.date,
      time: isTimeString(input.time) ? input.time : '',
      mealType: MEAL_TYPES.indexOf(input.mealType) >= 0 ? input.mealType : 'other',
      calories: numOrNull(input.calories, 0, 10000),
      text: text,
      personId: cleanPersonId(input.personId),
    };
  }
  function normaliseDailyEntry(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    var mood = numOrNull(input.mood, 1, 5);
    return {
      id: cleanText(input.id, 64) || ('d' + Date.now()),
      date: input.date,
      sleepHours: numOrNull(input.sleepHours, 0, 24),
      weightKg: numOrNull(input.weightKg, 20, 400),
      heightCm: numOrNull(input.heightCm, 50, 250),
      sex: input.sex === 'woman' || input.sex === 'man' ? input.sex : '',
      mood: mood === null ? null : Math.round(mood),
      note: cleanText(input.note, 300),
      personId: cleanPersonId(input.personId),
    };
  }

  function sortedReminders(list) {
    return (Array.isArray(list) ? list : [])
      .map(normaliseReminder).filter(Boolean)
      .sort(function (a, b) { return a.time.localeCompare(b.time) || a.label.localeCompare(b.label); });
  }
  // Reminders due on a JS weekday (0 = Sunday). Empty days = every day.
  function remindersForDay(list, weekday) {
    return sortedReminders(list).filter(function (r) {
      return r.days.length === 0 || r.days.indexOf(weekday) >= 0;
    });
  }

  /*
   * Group glucose readings, blood-pressure readings, care checks and daily
   * entries by calendar day, newest day first. Readings keep their own
   * shape; only their `date` field is read here.
   */
  function groupByDay(input) {
    var src = input || {};
    var byDate = {};
    function bucket(date) {
      if (!byDate[date]) byDate[date] = { date: date, glucose: [], bloodPressure: [], care: [], daily: [], doses: [], appointments: [], activities: [], period: [], scans: [], notes: [], meals: [] };
      return byDate[date];
    }
    // Only readings the user agreed to show appear in the calendar;
    // older readings without the flag stay visible.
    (src.glucose || []).forEach(function (r) {
      if (r && r.calendarVisible !== false && isDateString(r.date)) {
        var g = {}; Object.keys(r).forEach(function (k) { g[k] = r[k]; });
        g.personId = cleanPersonId(r.personId);
        bucket(r.date).glucose.push(g);
      }
    });
    (src.bloodPressure || []).forEach(function (r) {
      if (r && r.calendarVisible !== false && isDateString(r.date)) {
        var b = {}; Object.keys(r).forEach(function (k) { b[k] = r[k]; });
        b.personId = cleanPersonId(r.personId);
        bucket(r.date).bloodPressure.push(b);
      }
    });
    (src.care || []).forEach(function (r) {
      var c = normaliseCareCheck(r); if (c) bucket(c.date).care.push(c);
    });
    (src.doses || []).forEach(function (r) {
      var x = normaliseDoseLog(r); if (x) bucket(x.date).doses.push(x);
    });
    (src.appointments || []).forEach(function (r) {
      var a = normaliseAppointment(r); if (a) bucket(a.date).appointments.push(a);
    });
    (src.activities || []).forEach(function (r) {
      var a = normaliseActivity(r); if (a) bucket(a.date).activities.push(a);
    });
    (src.daily || []).forEach(function (r) {
      var d = normaliseDailyEntry(r); if (d) bucket(d.date).daily.push(d);
    });
    (src.scans || []).forEach(function (r) {
      var sc = normaliseScan(r); if (sc) bucket(sc.date).scans.push(sc);
    });
    (src.notes || []).forEach(function (r) {
      var n = normaliseNote(r); if (n) bucket(n.date).notes.push(n);
    });
    (src.meals || []).forEach(function (r) {
      var m = normaliseMeal(r); if (m) bucket(m.date).meals.push(m);
    });
    // Period entries appear on every day they cover (capped in
    // periodDays), so calendar dots and day lists include them.
    (src.period || src.periods || []).forEach(function (r) {
      var p = normalisePeriod(r); if (!p) return;
      periodDays(p).forEach(function (date) {
        var entry = {}; Object.keys(p).forEach(function (k) { entry[k] = p[k]; });
        entry.date = date;
        bucket(date).period.push(entry);
      });
    });
    return Object.keys(byDate).sort().reverse().map(function (date) {
      var b = byDate[date];
      var byTime = function (a, c) { return String(a.time || '').localeCompare(String(c.time || '')); };
      b.glucose.sort(byTime); b.bloodPressure.sort(byTime);
      return b;
    });
  }

  /*
   * Medication calendar: the user's own schedule and stock only.
   * No dose advice and no medical recommendations. Marking a dose taken
   * decrements the stock count; unmarking restores it.
   */
  /*
   * Medication frequency: daily (default, also for older entries without
   * a frequency), specific weekdays, once a week on a chosen day, every
   * other day, or every N days. Interval schedules count from startDate
   * (the first due day, chosen when adding; today by default in the UI).
   */
  function normaliseMedication(input) {
    if (!input || typeof input !== 'object') return null;
    var name = cleanText(input.name, 80);
    if (!name) return null;
    var times = Array.isArray(input.times)
      ? input.times.filter(isTimeString).filter(function (v, i, a) { return a.indexOf(v) === i; }).sort()
      : [];
    if (times.length === 0) return null;
    var stockValue = numOrNull(input.stock, 0, 100000);
    var stock = Math.floor(stockValue || 0);
    // Stock is optional (e.g. dictated without a quantity): unknown
    // stock must not block saving or trigger low-stock warnings.
    var stockKnown = input.stockKnown !== false && stockValue !== null;
    var threshold = Math.floor(numOrNull(input.lowThreshold, 0, 1000) || 10);
    var frequency = MED_FREQUENCIES.indexOf(input.frequency) >= 0 ? input.frequency : 'daily';
    var days = validDays(input.days);
    if (frequency === 'weekdays' && days.length === 0) frequency = 'daily';
    if (frequency === 'weekly') days = [days.length ? days[0] : 1];
    if (frequency === 'daily') days = [];
    var intervalDays = frequency === 'every_other_day' ? 2
      : frequency === 'every_n_days'
        ? Math.min(365, Math.max(1, Math.floor(numOrNull(input.intervalDays, 1, 365) || 2)))
        : 1;
    var startDate = isDateString(input.startDate) ? input.startDate : '';
    // Duration: "for a week" = durationDays 7 from startDate, so the
    // calendar shows the medication only in that period. An explicit
    // endDate (last day) wins; duration is derived from it if missing.
    var durationDays = Math.floor(numOrNull(input.durationDays, 1, 3650) || 0) || null;
    var endDate = isDateString(input.endDate) &&
      (!startDate || input.endDate >= startDate) ? input.endDate : '';
    if (!endDate && durationDays && startDate) endDate = addDays(startDate, durationDays - 1);
    if (!durationDays && endDate && startDate) {
      durationDays = dayNumber(endDate) - dayNumber(startDate) + 1;
    }
    return {
      id: cleanText(input.id, 64) || ('m' + Date.now()),
      name: name,
      doseText: cleanText(input.doseText, 80),
      times: times,
      stock: stock,
      stockKnown: stockKnown,
      lowThreshold: threshold,
      frequency: frequency,
      days: days,
      intervalDays: intervalDays,
      startDate: startDate,
      endDate: endDate,
      durationDays: durationDays,
      category: MED_CATEGORIES.indexOf(input.category) >= 0 ? input.category : 'medication',
      personId: cleanPersonId(input.personId),
    };
  }
  function dayNumber(date) {
    return Math.floor(Date.parse(date + 'T12:00:00Z') / 86400000);
  }
  // Is this medication due on the given date, per its frequency?
  function medicationDueOnDate(med, date) {
    var m = normaliseMedication(med);
    if (!m || !isDateString(date)) return false;
    if (m.startDate && date < m.startDate) return false;
    if (m.endDate && date > m.endDate) return false;
    if (m.frequency === 'daily') return true;
    if (m.frequency === 'weekdays' || m.frequency === 'weekly') {
      var wd = new Date(date + 'T12:00:00Z').getUTCDay();
      return m.days.indexOf(wd) >= 0;
    }
    // every_other_day / every_n_days, counted from startDate.
    var anchor = m.startDate ? dayNumber(m.startDate) : 0;
    var diff = dayNumber(date) - anchor;
    return ((diff % m.intervalDays) + m.intervalDays) % m.intervalDays === 0;
  }
  function normaliseDoseLog(input) {
    if (!input || typeof input !== 'object') return null;
    if (!isDateString(input.date) || !isTimeString(input.time)) return null;
    var medId = cleanText(input.medId, 64);
    if (!medId) return null;
    return {
      id: cleanText(input.id, 64) || ('x' + Date.now()),
      medId: medId, date: input.date, time: input.time,
      taken: input.taken === true,
      personId: cleanPersonId(input.personId),
    };
  }
  // Days of stock left at the current schedule (whole days, floor),
  // taking the frequency into account.
  function stockDaysLeft(med) {
    var m = normaliseMedication(med);
    if (!m || m.times.length === 0 || !m.stockKnown) return null;
    var perDay = m.times.length;
    if (m.frequency === 'weekdays') perDay = m.times.length * m.days.length / 7;
    else if (m.frequency === 'weekly') perDay = m.times.length / 7;
    else if (m.frequency === 'every_other_day' || m.frequency === 'every_n_days') {
      perDay = m.times.length / m.intervalDays;
    }
    return Math.floor(m.stock / perDay);
  }
  function isLowStock(med) {
    var m = normaliseMedication(med);
    if (!m || !m.stockKnown) return false;
    var days = stockDaysLeft(m);
    return m.stock <= m.lowThreshold || (days !== null && days <= 7);
  }
  /*
   * Dose status for one date: for each medication and scheduled time,
   * taken (marked), missed (past date, not marked) or pending (today or
   * future, not marked yet).
   */
  function doseStatusForDate(meds, log, date, today) {
    var entries = (Array.isArray(log) ? log : []).map(normaliseDoseLog).filter(Boolean)
      .filter(function (e) { return e.date === date; });
    var out = [];
    (Array.isArray(meds) ? meds : []).map(normaliseMedication).filter(Boolean)
      .filter(function (m) { return medicationDueOnDate(m, date); })
      .forEach(function (m) {
        m.times.forEach(function (time) {
          var hit = entries.filter(function (e) { return e.medId === m.id && e.time === time; })[0];
          out.push({
            medId: m.id, name: m.name, doseText: m.doseText, date: date, time: time,
            personId: m.personId, category: m.category,
            status: hit && hit.taken ? 'taken' : (date < today ? 'missed' : 'pending'),
          });
        });
      });
    return out.sort(function (a, b) { return a.time.localeCompare(b.time) || a.name.localeCompare(b.name); });
  }
  // Apply taken/unmark to stock, never below zero.
  function applyDoseToStock(med, taken) {
    var m = normaliseMedication(med);
    if (!m) return null;
    if (m.stockKnown) m.stock = Math.max(0, m.stock + (taken ? -1 : 1));
    return m;
  }

  function normaliseAppointment(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    var title = cleanText(input.title, 100);
    if (!title) return null;
    return {
      id: cleanText(input.id, 64) || ('a' + Date.now()),
      date: input.date,
      time: isTimeString(input.time) ? input.time : '',
      title: title,
      doctorType: DOCTOR_TYPES.indexOf(input.doctorType) >= 0 ? input.doctorType : 'other',
      kind: appointmentKind(DOCTOR_TYPES.indexOf(input.doctorType) >= 0 ? input.doctorType : 'other'),
      place: cleanText(input.place, 120),
      alertMinutes: isFinite(parseFloat(input.alertMinutes)) ? Math.max(0, Math.min(10080, parseFloat(input.alertMinutes))) : 0,
      travelMinutes: isFinite(parseFloat(input.travelMinutes)) ? Math.max(0, Math.min(1440, parseFloat(input.travelMinutes))) : 0,
      note: cleanText(input.note, 300),
      personId: cleanPersonId(input.personId),
    };
  }
  // Walk / Fit is an Activity, not a doctor appointment.
  function normaliseActivity(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    var title = cleanText(input.title, 100);
    if (!title) return null;
    return {
      id: cleanText(input.id, 64) || ('act' + Date.now()),
      personId: cleanPersonId(input.personId),
      date: input.date,
      time: isTimeString(input.time) ? input.time : '',
      title: title,
      note: cleanText(input.note, 300),
      alertMinutes: isFinite(parseFloat(input.alertMinutes)) ? Math.max(0, Math.min(10080, parseFloat(input.alertMinutes))) : 0,
      travelMinutes: isFinite(parseFloat(input.travelMinutes)) ? Math.max(0, Math.min(1440, parseFloat(input.travelMinutes))) : 0,
      endTime: isTimeString(input.endTime) ? input.endTime : '',
      category: 'fit',
    };
  }
  function sortedAppointments(list) {
    return (Array.isArray(list) ? list : []).map(normaliseAppointment).filter(Boolean)
      .sort(function (a, b) {
        return a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.title.localeCompare(b.title);
      });
  }
  function upcomingAppointments(list, today) {
    return sortedAppointments(list).filter(function (a) { return a.date >= today; });
  }

  /*
   * Period diary: dates the user records, nothing more. The cycle
   * estimate is a plain average of past start dates, shown for
   * education/overview only — never fertility or contraception advice.
   */
  function normalisePeriod(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.startDate)) return null;
    var endDate = isDateString(input.endDate) && input.endDate >= input.startDate
      ? input.endDate : '';
    return {
      id: cleanText(input.id, 64) || ('per' + Date.now()),
      personId: cleanPersonId(input.personId),
      startDate: input.startDate,
      endDate: endDate,
      note: cleanText(input.note, 300),
    };
  }
  // Every date covered, start..end, capped at 31 days; just the start
  // date when there is no (valid) end date.
  function periodDays(period) {
    var p = normalisePeriod(period);
    if (!p) return [];
    if (!p.endDate) return [p.startDate];
    var span = Math.min(31, dayNumber(p.endDate) - dayNumber(p.startDate) + 1);
    var out = [];
    for (var i = 0; i < span; i++) out.push(addDays(p.startDate, i));
    return out;
  }
  // Average days between sorted start dates for one person, and a plain
  // estimate of the next start (last start + average). Nulls when fewer
  // than two periods are recorded.
  function cycleEstimate(periods) {
    var starts = (Array.isArray(periods) ? periods : [])
      .map(normalisePeriod).filter(Boolean)
      .map(function (p) { return p.startDate; })
      .filter(function (d, i, a) { return a.indexOf(d) === i; })
      .sort();
    if (starts.length < 2) {
      return {
        averageDays: null, avgDays: null, averageCycleDays: null,
        nextStartEstimate: null,
        lastStart: starts.length ? starts[0] : null, count: starts.length,
      };
    }
    var total = 0;
    for (var i = 1; i < starts.length; i++) {
      total += dayNumber(starts[i]) - dayNumber(starts[i - 1]);
    }
    var average = total / (starts.length - 1);
    return {
      averageDays: average, avgDays: average, averageCycleDays: average,
      nextStartEstimate: addDays(starts[starts.length - 1], Math.round(average)),
      lastStart: starts[starts.length - 1], count: starts.length,
    };
  }

  // Month grid for the calendar view: whole weeks covering the month,
  // weekStart is a JS weekday (1 = Monday, the European convention).
  // Cells carry adjacent-month days so the grid is always rectangular.
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function dateString(y, m, d) { return y + '-' + pad2(m) + '-' + pad2(d); }
  function addDays(date, n) {
    if (!isDateString(date)) return date;
    var dt = new Date(date + 'T12:00:00Z');
    dt.setUTCDate(dt.getUTCDate() + n);
    return dateString(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  function shiftMonth(month, n) {
    var m = /^(\d{4})-(\d{2})$/.exec(month || '');
    if (!m) return month;
    var total = parseInt(m[1], 10) * 12 + (parseInt(m[2], 10) - 1) + n;
    return dateString(Math.floor(total / 12), (total % 12) + 1, 1).slice(0, 7);
  }
  function monthGrid(year, month, weekStart) {
    var start = weekStart === undefined ? 1 : weekStart;
    var first = new Date(Date.UTC(year, month - 1, 1, 12));
    var lead = (first.getUTCDay() - start + 7) % 7;
    var daysInMonth = new Date(Date.UTC(year, month, 0, 12)).getUTCDate();
    var cells = Math.ceil((lead + daysInMonth) / 7) * 7;
    var out = [];
    for (var i = 0; i < cells; i++) {
      var dt = new Date(Date.UTC(year, month - 1, 1 - lead + i, 12));
      out.push({
        date: dateString(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()),
        day: dt.getUTCDate(),
        weekday: dt.getUTCDay(),
        inMonth: dt.getUTCMonth() === month - 1,
      });
    }
    return out;
  }

  /*
   * Quick calendar preview for the home Ruthy frame: today's items,
   * the next appointment and next medication after today, and the
   * entry types per day for the current month grid (coloured dots).
   * Pure data only — the UI adds localised labels. Local data only,
   * no advice of any kind.
   */
  function homePreview(input, today) {
    var src = input || {};
    if (!isDateString(today)) today = new Date().toISOString().slice(0, 10);
    var meds = (src.meds || []).map(normaliseMedication).filter(Boolean);
    var doses = src.doses || [];
    var reminders = sortedReminders(src.reminders || []);
    var appts = sortedAppointments(src.appointments || []);
    var activities = (src.activities || []).map(normaliseActivity).filter(Boolean)
      .sort(function (a, b) { return a.date.localeCompare(b.date) || a.time.localeCompare(b.time); });
    var days = groupByDay(src);
    var dayByDate = {};
    days.forEach(function (d) { dayByDate[d.date] = d; });
    function typesFor(date) {
      var seen = [];
      function add(type) { if (seen.indexOf(type) < 0) seen.push(type); }
      var day = dayByDate[date];
      if (day) {
        if (day.glucose.length) add('glucose');
        if (day.bloodPressure.length) add('bp');
        if (day.appointments.length) add('appointments');
        if (day.activities && day.activities.length) add('activity');
        if (day.care.length) add('care');
        if (day.daily.length) add('daily');
        if (day.period.length) add('period');
        if (day.scans.length) add('scan');
        if (day.notes && day.notes.length) add('notes');
        if (day.meals && day.meals.length) add('diet');
      }
      if (doseStatusForDate(meds, doses, date, today).filter(function(d){ return !(src.doseExcluded||[]).some(function(x){ return x === d.medId+'|'+d.date+'|'+d.time || (x && x.medId===d.medId && x.date===d.date && x.time===d.time); }); }).length) add('meds');
      var wd = new Date(date + 'T12:00:00Z').getUTCDay();
      if (remindersForDay(reminders, wd).length) add('reminders');
      return seen;
    }
    var excluded = {}; (src.doseExcluded || []).forEach(function (x) { if (typeof x === 'string') excluded[x] = true; else if (x) excluded[x.medId + '|' + x.date + '|' + x.time] = true; });
    function notExcluded(d) { return !excluded[d.medId + '|' + d.date + '|' + d.time]; }
    var items = [];
    doseStatusForDate(meds, doses, today, today).filter(notExcluded).forEach(function (d) {
      items.push({ type: 'meds', time: d.time, label: d.name, personId: d.personId, status: d.status });
    });
    var wdToday = new Date(today + 'T12:00:00Z').getUTCDay();
    remindersForDay(reminders, wdToday).forEach(function (r) {
      items.push({ type: 'reminders', time: r.time, label: r.label, personId: r.personId });
    });
    appts.filter(function (a) { return a.date === today; }).forEach(function (a) {
      items.push({ type: 'appointments', time: a.time, label: a.title, personId: a.personId, doctorType: a.doctorType });
    });
    activities.filter(function (a) { return a.date === today; }).forEach(function (a) {
      items.push({ type: 'activity', time: a.time, label: a.title, personId: a.personId });
    });
    var day = dayByDate[today];
    if (day) {
      day.glucose.forEach(function (r) {
        items.push({ type: 'glucose', time: r.time || '', label: Math.round(r.valueMgDl) + ' mg/dl', personId: cleanPersonId(r.personId) });
      });
      day.bloodPressure.forEach(function (r) {
        items.push({ type: 'bp', time: r.time || '', label: r.systolic + '/' + r.diastolic, personId: cleanPersonId(r.personId) });
      });
      (day.notes || []).forEach(function (n) {
        items.push({ type: 'notes', time: n.time, label: n.text, personId: n.personId });
      });
      (day.meals || []).forEach(function (m) {
        items.push({ type: 'diet', time: m.time, label: m.text + (m.calories != null ? ' · ' + Math.round(m.calories) + ' kcal' : ''), personId: m.personId, mealType: m.mealType });
      });
      (day.care || []).forEach(function (c) {
        items.push({ type: 'care', time: '', label: c.type + (c.note ? ' · ' + c.note : ''), personId: c.personId });
      });
      (day.daily || []).forEach(function (d) {
        var bits = [];
        if (d.sleepHours !== null) bits.push(d.sleepHours + 'h');
        if (d.weightKg !== null) bits.push(d.weightKg + 'kg');
        if (d.mood !== null) bits.push('mood ' + d.mood + '/5');
        if (d.note) bits.push(d.note);
        items.push({ type: 'daily', time: '', label: bits.join(' · '), personId: d.personId });
      });
      (day.scans || []).forEach(function (sc) {
        items.push({ type: 'scan', time: sc.time || '', label: sc.heading, personId: sc.personId });
      });
      (day.period || []).forEach(function (pe) {
        items.push({ type: 'period', time: '', label: pe.startDate + (pe.endDate ? ' – ' + pe.endDate : ''), personId: pe.personId });
      });
    }
    items.sort(function (a, b) { return String(a.time || '').localeCompare(String(b.time || '')) || String(a.label || '').localeCompare(String(b.label || '')); });
    var nextAppt = appts.filter(function (a) { return a.date > today; })[0] || null;
    var nextMed = null;
    for (var i = 1; i <= 31 && !nextMed; i++) {
      var date = addDays(today, i);
      var due = doseStatusForDate(meds, doses, date, today).filter(notExcluded);
      if (due.length) nextMed = { date: date, time: due[0].time, label: due[0].name, personId: due[0].personId };
    }
    var year = parseInt(today.slice(0, 4), 10);
    var month = parseInt(today.slice(5, 7), 10);
    var dots = {};
    monthGrid(year, month).forEach(function (cell) {
      var types = typesFor(cell.date);
      if (types.length) dots[cell.date] = types;
    });
    return {
      today: items,
      nextAppointment: nextAppt ? { date: nextAppt.date, time: nextAppt.time, label: nextAppt.title, personId: nextAppt.personId, doctorType: nextAppt.doctorType } : null,
      nextMed: nextMed,
      dots: dots,
    };
  }

  var api = {
    REMINDER_KINDS: REMINDER_KINDS,
    RELATIONSHIPS: RELATIONSHIPS,
    AGE_GROUPS: AGE_GROUPS,
    MED_CATEGORIES: MED_CATEGORIES,
    cleanPersonId: cleanPersonId,
    normaliseProfile: normaliseProfile,
    normaliseProfiles: normaliseProfiles,
    normalisePeriod: normalisePeriod,
    periodDays: periodDays,
    cycleEstimate: cycleEstimate,
    CARE_TYPES: CARE_TYPES,
    MEAL_TYPES: MEAL_TYPES,
    DOCTOR_TYPES: DOCTOR_TYPES,
    EXAMINATION_TYPES: EXAMINATION_TYPES,
    appointmentKind: appointmentKind,
    isDateString: isDateString,
    isTimeString: isTimeString,
    normaliseReminder: normaliseReminder,
    normaliseCareCheck: normaliseCareCheck,
    normaliseDailyEntry: normaliseDailyEntry,
    normaliseScan: normaliseScan,
    normaliseNote: normaliseNote,
    normaliseMeal: normaliseMeal,
    sortedReminders: sortedReminders,
    remindersForDay: remindersForDay,
    groupByDay: groupByDay,
    MED_FREQUENCIES: MED_FREQUENCIES,
    normaliseMedication: normaliseMedication,
    medicationDueOnDate: medicationDueOnDate,
    normaliseDoseLog: normaliseDoseLog,
    stockDaysLeft: stockDaysLeft,
    isLowStock: isLowStock,
    doseStatusForDate: doseStatusForDate,
    applyDoseToStock: applyDoseToStock,
    normaliseAppointment: normaliseAppointment,
    normaliseActivity: normaliseActivity,
    sortedAppointments: sortedAppointments,
    upcomingAppointments: upcomingAppointments,
    addDays: addDays,
    shiftMonth: shiftMonth,
    monthGrid: monthGrid,
    homePreview: homePreview,
  };
  global.RSRRuthy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
