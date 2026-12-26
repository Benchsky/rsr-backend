/*
 * Backup export/import for the glucose + blood-pressure diaries.
 * The file stays with the user: this code performs no network or storage
 * access. It contains health data, so the UI warns the user to keep it safe.
 */
(function (global) {
  'use strict';
  var APP = 'rsr-test-results';
  var VERSION = 1;
  var MAX_READINGS = 5000;
  var G_CONTEXTS = ['fasting', 'before_meal', 'after_meal', 'evening', 'other'];
  var G_TAGS = ['exercise', 'alcohol', 'illness', 'steroid', 'fatty_meal',
    'period', 'night_shift', 'injection_site'];
  var BP_CONTEXTS = ['morning', 'evening', 'before_medication',
    'after_medication', 'other'];
  var BP_ARMS = ['left', 'right', 'unknown'];

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }
  function validDate(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var d = new Date(s + 'T12:00:00Z');
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }
  function validTime(s) {
    return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  }
  function cleanNote(v) {
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined;
  }
  function cleanId(v, fallback) {
    return typeof v === 'string' && v && v.length <= 80 ? v : fallback;
  }
  // Family profile id on a reading; only kept when present so older
  // backups/readings stay byte-for-byte the same shape.
  function cleanPersonId(v) {
    return typeof v === 'string' && v.trim() && v.trim().length <= 64
      ? v.trim() : null;
  }
  var RELATIONSHIPS = ['son', 'daughter', 'husband', 'wife', 'father',
    'mother', 'grandmother', 'grandfather', 'cat', 'dog', 'other'];
  var AGE_GROUPS = ['junior', 'adult', 'senior'];
  function cleanProfile(p) {
    if (!isObj(p)) return null;
    var ageGroup = AGE_GROUPS.indexOf(p.ageGroup) !== -1 ? p.ageGroup : 'adult';
    if (p.isUser === true || p.id === 'me') {
      return { id: 'me', name: typeof p.name === 'string' ? p.name.trim().slice(0, 60) : '',
        relationship: 'me', ageGroup: ageGroup, isUser: true };
    }
    var name = typeof p.name === 'string' ? p.name.trim().slice(0, 60) : '';
    if (!name || typeof p.id !== 'string' || !p.id || p.id.length > 64) return null;
    return { id: p.id, name: name,
      relationship: RELATIONSHIPS.indexOf(p.relationship) !== -1 ? p.relationship : 'other',
      ageGroup: ageGroup, isUser: false };
  }
  // User profile ('me') always first when profiles are present at all;
  // an empty/missing list stays empty so importing an old backup does
  // not wipe current profiles.
  function cleanProfiles(list) {
    var user = null; var others = []; var seen = { me: true }; var skipped = 0;
    (Array.isArray(list) ? list.slice(0, 100) : []).forEach(function (item) {
      var profile = cleanProfile(item);
      if (!profile) { skipped += 1; return; }
      if (profile.isUser) { if (!user) user = profile; return; }
      if (seen[profile.id]) return;
      seen[profile.id] = true; others.push(profile);
    });
    var profiles = user || others.length
      ? [user || { id: 'me', name: '', relationship: 'me', ageGroup: 'adult', isUser: true }]
        .concat(others)
      : [];
    return { profiles: profiles, skipped: skipped };
  }
  function cleanPeriodEntry(r, i) {
    if (!isObj(r) || !validDate(r.startDate)) return null;
    return {
      id: cleanId(r.id, 'imported-period-' + i + '-' + r.startDate),
      personId: cleanPersonId(r.personId) || 'me',
      startDate: r.startDate,
      endDate: validDate(r.endDate) && r.endDate >= r.startDate ? r.endDate : '',
      note: typeof r.note === 'string' ? r.note.trim().slice(0, 300) : '',
    };
  }
  function cleanPeriod(list) {
    var entries = []; var skipped = 0;
    (Array.isArray(list) ? list.slice(0, MAX_READINGS) : []).forEach(function (r, i) {
      var c = cleanPeriodEntry(r, i);
      if (c) entries.push(c); else skipped += 1;
    });
    return { entries: entries, skipped: skipped };
  }

  // Scan calendar entries: heading + summary only, never a photo.
  function cleanScanEntry(r, i) {
    if (!isObj(r) || !validDate(r.date)) return null;
    var heading = typeof r.heading === 'string' ? r.heading.trim().slice(0, 120) : '';
    if (!heading) return null;
    return {
      id: cleanId(r.id, 'imported-scan-' + i + '-' + r.date),
      personId: cleanPersonId(r.personId) || 'me',
      date: r.date, time: validTime(r.time) ? r.time : '',
      heading: heading,
      summary: typeof r.summary === 'string' ? r.summary.trim().slice(0, 600) : '',
      scanType: typeof r.scanType === 'string' ? r.scanType.trim().slice(0, 40) : '',
      historyId: typeof r.historyId === 'string' ? r.historyId.trim().slice(0, 64) : '',
    };
  }
  function cleanScans(list) {
    var entries = []; var skipped = 0;
    (Array.isArray(list) ? list.slice(0, MAX_READINGS) : []).forEach(function (r, i) {
      var c = cleanScanEntry(r, i);
      if (c) entries.push(c); else skipped += 1;
    });
    return { entries: entries, skipped: skipped };
  }
  // Quick calendar notes: free text with a date, local only.
  function cleanNoteEntry(r, i) {
    if (!isObj(r) || !validDate(r.date)) return null;
    var text = typeof r.text === 'string' ? r.text.trim().slice(0, 4000) : '';
    if (!text) return null;
    return {
      id: cleanId(r.id, 'imported-note-' + i + '-' + r.date),
      personId: cleanPersonId(r.personId) || 'me',
      date: r.date, time: validTime(r.time) ? r.time : '', text: text,
    };
  }
  function cleanNotes(list) {
    var entries = []; var skipped = 0;
    (Array.isArray(list) ? list.slice(0, MAX_READINGS) : []).forEach(function (r, i) {
      var c = cleanNoteEntry(r, i);
      if (c) entries.push(c); else skipped += 1;
    });
    return { entries: entries, skipped: skipped };
  }
  // Diet meal notes: date, optional time, meal type, free text.
  var MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack', 'other'];
  function cleanMealEntry(r, i) {
    if (!isObj(r) || !validDate(r.date)) return null;
    var text = typeof r.text === 'string' ? r.text.trim().slice(0, 300) : '';
    if (!text) return null;
    return {
      id: cleanId(r.id, 'imported-meal-' + i + '-' + r.date),
      personId: cleanPersonId(r.personId) || 'me',
      date: r.date, time: validTime(r.time) ? r.time : '',
      mealType: MEAL_TYPES.indexOf(r.mealType) !== -1 ? r.mealType : 'other',
      calories: isFinite(parseFloat(r.calories)) ? Math.max(0, Math.min(10000, parseFloat(r.calories))) : null,
      text: text,
    };
  }
  function cleanMeals(list) {
    var entries = []; var skipped = 0;
    (Array.isArray(list) ? list.slice(0, MAX_READINGS) : []).forEach(function (r, i) {
      var c = cleanMealEntry(r, i);
      if (c) entries.push(c); else skipped += 1;
    });
    return { entries: entries, skipped: skipped };
  }
  function cleanGlucoseReading(r, i) {
    if (!isObj(r) || !validDate(r.date) || !validTime(r.time)) return null;
    var v = num(r.valueMgDl);
    if (v === null || v < 10 || v > 1000) return null;
    var tags = Array.isArray(r.tags)
      ? G_TAGS.filter(function (t) { return r.tags.indexOf(t) !== -1; }) : [];
    var out = {
      id: cleanId(r.id, 'imported-g-' + i + '-' + r.date + '-' + r.time),
      date: r.date, time: r.time, valueMgDl: v,
      context: G_CONTEXTS.indexOf(r.context) !== -1 ? r.context : 'other',
    };
    if (r.calendarVisible === false) out.calendarVisible = false;
    var gPerson = cleanPersonId(r.personId);
    if (gPerson) out.personId = gPerson;
    if (tags.length) out.tags = tags;
    var note = cleanNote(r.note);
    if (note) out.note = note;
    return out;
  }
  function cleanBpReading(r, i) {
    if (!isObj(r) || !validDate(r.date) || !validTime(r.time)) return null;
    var sys = num(r.systolic); var dia = num(r.diastolic);
    if (sys === null || dia === null || sys < 40 || sys > 300
      || dia < 20 || dia > 200 || sys <= dia) return null;
    var pulse = num(r.pulse);
    var out = {
      id: cleanId(r.id, 'imported-bp-' + i + '-' + r.date + '-' + r.time),
      date: r.date, time: r.time, systolic: sys, diastolic: dia,
      pulse: pulse !== null && pulse >= 20 && pulse <= 250 ? pulse : null,
      context: BP_CONTEXTS.indexOf(r.context) !== -1 ? r.context : 'other',
      arm: BP_ARMS.indexOf(r.arm) !== -1 ? r.arm : 'unknown',
    };
    if (r.calendarVisible === false) out.calendarVisible = false;
    var bpPerson = cleanPersonId(r.personId);
    if (bpPerson) out.personId = bpPerson;
    var note = cleanNote(r.note);
    if (note) out.note = note;
    return out;
  }
  function cleanList(list, cleaner) {
    var readings = []; var skipped = 0;
    (Array.isArray(list) ? list.slice(0, MAX_READINGS) : []).forEach(function (r, i) {
      var c = cleaner(r, i);
      if (c) readings.push(c); else skipped += 1;
    });
    if (Array.isArray(list) && list.length > MAX_READINGS) {
      skipped += list.length - MAX_READINGS;
    }
    return { readings: readings, skipped: skipped };
  }
  function cleanGlucoseSettings(s) {
    s = isObj(s) ? s : {};
    var low = num(s.targetLowMgDl); var high = num(s.targetHighMgDl);
    return {
      unit: s.unit === 'mmol/l' ? 'mmol/l' : 'mg/dl',
      targetLowMgDl: low !== null && low > 0 && low < 1000 ? low : null,
      targetHighMgDl: high !== null && high > 0 && high < 1000 ? high : null,
    };
  }
  function cleanBpSettings(s) {
    s = isObj(s) ? s : {};
    var sys = num(s.targetSystolic); var dia = num(s.targetDiastolic);
    return {
      targetSystolic: sys !== null && sys >= 40 && sys <= 300 ? sys : null,
      targetDiastolic: dia !== null && dia >= 20 && dia <= 200 ? dia : null,
    };
  }

  function buildBackup(data, exportedAt) {
    data = data || {};
    var g = cleanList(data.glucoseReadings, cleanGlucoseReading);
    var bp = cleanList(data.bpReadings, cleanBpReading);
    return {
      app: APP, version: VERSION,
      exportedAt: exportedAt || new Date().toISOString(),
      glucose: { readings: g.readings, settings: cleanGlucoseSettings(data.glucoseSettings) },
      bloodPressure: { readings: bp.readings, settings: cleanBpSettings(data.bpSettings) },
      profiles: cleanProfiles(data.profiles).profiles,
      period: cleanPeriod(data.period || data.periods).entries,
      scans: cleanScans(data.scans).entries,
      notes: cleanNotes(data.notes).entries,
      meals: cleanMeals(data.meals).entries,
    };
  }

  /* Returns {ok:true, backup, skipped} or {ok:false, error}. */
  function parseBackup(input) {
    var obj = input;
    if (typeof input === 'string') {
      try { obj = JSON.parse(input); } catch (e) { return { ok: false, error: 'invalid_json' }; }
    }
    if (!isObj(obj) || obj.app !== APP || !isObj(obj.glucose)
      || !isObj(obj.bloodPressure)) {
      return { ok: false, error: 'not_backup' };
    }
    if (obj.version !== VERSION) return { ok: false, error: 'unsupported_version' };
    var g = cleanList(obj.glucose.readings, cleanGlucoseReading);
    var bp = cleanList(obj.bloodPressure.readings, cleanBpReading);
    var profiles = cleanProfiles(obj.profiles);
    var period = cleanPeriod(obj.period || obj.periods);
    var scans = cleanScans(obj.scans);
    var notes = cleanNotes(obj.notes);
    var meals = cleanMeals(obj.meals);
    return {
      ok: true,
      skipped: g.skipped + bp.skipped + profiles.skipped + period.skipped + scans.skipped + notes.skipped + meals.skipped,
      backup: {
        app: APP, version: VERSION,
        exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : null,
        glucose: { readings: g.readings, settings: cleanGlucoseSettings(obj.glucose.settings) },
        bloodPressure: { readings: bp.readings, settings: cleanBpSettings(obj.bloodPressure.settings) },
        profiles: profiles.profiles,
        period: period.entries,
        scans: scans.entries,
        notes: notes.entries,
        meals: meals.entries,
      },
    };
  }

  function glucoseKey(r) {
    return [r.date, r.time, r.valueMgDl, r.context,
      (r.tags || []).slice().sort().join('+'), r.note || '',
      r.personId || 'me'].join('|');
  }
  function bpKey(r) {
    return [r.date, r.time, r.systolic, r.diastolic,
      r.pulse == null ? '' : r.pulse, r.context, r.arm, r.note || '',
      r.personId || 'me'].join('|');
  }
  function mergeReadings(existing, incoming, keyFn) {
    var seen = {};
    var out = [];
    (existing || []).forEach(function (r) { seen[keyFn(r)] = true; out.push(r); });
    var added = 0; var duplicates = 0;
    (incoming || []).forEach(function (r) {
      if (seen[keyFn(r)]) { duplicates += 1; return; }
      seen[keyFn(r)] = true; out.push(r); added += 1;
    });
    out.sort(function (a, b) {
      return (a.date + a.time) < (b.date + b.time) ? -1 : 1;
    });
    return { readings: out, added: added, duplicates: duplicates };
  }
  function mergeBackup(current, backup) {
    var g = mergeReadings(current.glucoseReadings, backup.glucose.readings, glucoseKey);
    var bp = mergeReadings(current.bpReadings, backup.bloodPressure.readings, bpKey);
    // Profiles merge by id (imported copy wins); period entries merge
    // by id. A backup without them leaves the current ones untouched.
    var incomingProfiles = cleanProfiles(backup.profiles).profiles;
    var profiles = cleanProfiles(current.profiles).profiles;
    if (incomingProfiles.length) {
      var byId = {};
      profiles.forEach(function (p) { byId[p.id] = p; });
      incomingProfiles.forEach(function (p) { byId[p.id] = p; });
      profiles = cleanProfiles(Object.keys(byId).map(function (id) { return byId[id]; })).profiles;
    }
    var periodById = {};
    cleanPeriod(current.period || current.periods).entries
      .forEach(function (e) { periodById[e.id] = e; });
    cleanPeriod(backup.period || backup.periods).entries
      .forEach(function (e) { periodById[e.id] = e; });
    var period = Object.keys(periodById).map(function (id) { return periodById[id]; })
      .sort(function (a, b) { return a.startDate < b.startDate ? -1 : 1; });
    var scanById = {};
    cleanScans(current.scans).entries.forEach(function (e) { scanById[e.id] = e; });
    cleanScans(backup.scans).entries.forEach(function (e) { scanById[e.id] = e; });
    var scans = Object.keys(scanById).map(function (id) { return scanById[id]; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var noteById = {};
    cleanNotes(current.notes).entries.forEach(function (e) { noteById[e.id] = e; });
    cleanNotes(backup.notes).entries.forEach(function (e) { noteById[e.id] = e; });
    var notes = Object.keys(noteById).map(function (id) { return noteById[id]; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    var mealById = {};
    cleanMeals(current.meals).entries.forEach(function (e) { mealById[e.id] = e; });
    cleanMeals(backup.meals).entries.forEach(function (e) { mealById[e.id] = e; });
    var meals = Object.keys(mealById).map(function (id) { return mealById[id]; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    return {
      glucoseReadings: g.readings, bpReadings: bp.readings,
      glucoseSettings: backup.glucose.settings, bpSettings: backup.bloodPressure.settings,
      profiles: profiles, period: period, scans: scans, notes: notes, meals: meals,
      added: g.added + bp.added, duplicates: g.duplicates + bp.duplicates,
    };
  }

  function csvCell(v) {
    var s = v === null || v === undefined ? '' : String(v);
    return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function csv(rows) {
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
  }
  function glucoseCsv(readings, unit) {
    var rows = [['date', 'time', 'value', 'unit', 'value_mg_dl', 'context', 'tags', 'note']];
    (readings || []).slice().sort(function (a, b) {
      return (a.date + a.time) < (b.date + b.time) ? -1 : 1;
    }).forEach(function (r) {
      var v = unit === 'mmol/l' ? (r.valueMgDl / 18.01559).toFixed(1)
        : String(Math.round(r.valueMgDl));
      rows.push([r.date, r.time, v, unit === 'mmol/l' ? 'mmol/l' : 'mg/dl',
        Math.round(r.valueMgDl * 10) / 10, r.context,
        (r.tags || []).join('+'), r.note || '']);
    });
    return csv(rows);
  }
  function bloodPressureCsv(readings) {
    var rows = [['date', 'time', 'systolic_mmHg', 'diastolic_mmHg', 'pulse_bpm',
      'context', 'arm', 'note']];
    (readings || []).slice().sort(function (a, b) {
      return (a.date + a.time) < (b.date + b.time) ? -1 : 1;
    }).forEach(function (r) {
      rows.push([r.date, r.time, r.systolic, r.diastolic,
        r.pulse == null ? '' : r.pulse, r.context, r.arm, r.note || '']);
    });
    return csv(rows);
  }

  var api = {
    APP: APP, VERSION: VERSION, buildBackup: buildBackup, parseBackup: parseBackup,
    mergeBackup: mergeBackup, mergeReadings: mergeReadings,
    glucoseKey: glucoseKey, bpKey: bpKey,
    glucoseCsv: glucoseCsv, bloodPressureCsv: bloodPressureCsv,
  };
  global.RSRBackup = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
