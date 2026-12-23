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
  var REMINDER_KINDS = ['medication', 'measurement', 'water', 'other'];
  var CARE_TYPES = ['teeth', 'skin', 'nails'];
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
    return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
      !isNaN(Date.parse(v + 'T00:00:00Z'));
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
    };
  }
  function numOrNull(v, min, max) {
    var n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
    return isFinite(n) && n >= min && n <= max ? n : null;
  }
  function normaliseDailyEntry(input) {
    if (!input || typeof input !== 'object' || !isDateString(input.date)) return null;
    var mood = numOrNull(input.mood, 1, 5);
    return {
      id: cleanText(input.id, 64) || ('d' + Date.now()),
      date: input.date,
      sleepHours: numOrNull(input.sleepHours, 0, 24),
      weightKg: numOrNull(input.weightKg, 20, 400),
      mood: mood === null ? null : Math.round(mood),
      note: cleanText(input.note, 300),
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
      if (!byDate[date]) byDate[date] = { date: date, glucose: [], bloodPressure: [], care: [], daily: [], doses: [], appointments: [] };
      return byDate[date];
    }
    // Only readings the user agreed to show appear in the calendar;
    // older readings without the flag stay visible.
    (src.glucose || []).forEach(function (r) {
      if (r && r.calendarVisible !== false && isDateString(r.date)) bucket(r.date).glucose.push(r);
    });
    (src.bloodPressure || []).forEach(function (r) {
      if (r && r.calendarVisible !== false && isDateString(r.date)) bucket(r.date).bloodPressure.push(r);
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
    (src.daily || []).forEach(function (r) {
      var d = normaliseDailyEntry(r); if (d) bucket(d.date).daily.push(d);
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
  function normaliseMedication(input) {
    if (!input || typeof input !== 'object') return null;
    var name = cleanText(input.name, 80);
    if (!name) return null;
    var times = Array.isArray(input.times)
      ? input.times.filter(isTimeString).filter(function (v, i, a) { return a.indexOf(v) === i; }).sort()
      : [];
    if (times.length === 0) return null;
    var stock = Math.floor(numOrNull(input.stock, 0, 100000) || 0);
    var threshold = Math.floor(numOrNull(input.lowThreshold, 0, 1000) || 10);
    return {
      id: cleanText(input.id, 64) || ('m' + Date.now()),
      name: name,
      doseText: cleanText(input.doseText, 80),
      times: times,
      stock: stock,
      lowThreshold: threshold,
    };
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
    };
  }
  // Days of stock left at the current schedule (whole days, floor).
  function stockDaysLeft(med) {
    var m = normaliseMedication(med);
    if (!m || m.times.length === 0) return null;
    return Math.floor(m.stock / m.times.length);
  }
  function isLowStock(med) {
    var m = normaliseMedication(med);
    if (!m) return false;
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
      .forEach(function (m) {
        m.times.forEach(function (time) {
          var hit = entries.filter(function (e) { return e.medId === m.id && e.time === time; })[0];
          out.push({
            medId: m.id, name: m.name, doseText: m.doseText, date: date, time: time,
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
    m.stock = Math.max(0, m.stock + (taken ? -1 : 1));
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
      note: cleanText(input.note, 300),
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

  var api = {
    REMINDER_KINDS: REMINDER_KINDS,
    CARE_TYPES: CARE_TYPES,
    DOCTOR_TYPES: DOCTOR_TYPES,
    EXAMINATION_TYPES: EXAMINATION_TYPES,
    appointmentKind: appointmentKind,
    isDateString: isDateString,
    isTimeString: isTimeString,
    normaliseReminder: normaliseReminder,
    normaliseCareCheck: normaliseCareCheck,
    normaliseDailyEntry: normaliseDailyEntry,
    sortedReminders: sortedReminders,
    remindersForDay: remindersForDay,
    groupByDay: groupByDay,
    normaliseMedication: normaliseMedication,
    normaliseDoseLog: normaliseDoseLog,
    stockDaysLeft: stockDaysLeft,
    isLowStock: isLowStock,
    doseStatusForDate: doseStatusForDate,
    applyDoseToStock: applyDoseToStock,
    normaliseAppointment: normaliseAppointment,
    sortedAppointments: sortedAppointments,
    upcomingAppointments: upcomingAppointments,
    addDays: addDays,
    shiftMonth: shiftMonth,
    monthGrid: monthGrid,
  };
  global.RSRRuthy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
