export const SCAN_TYPES = [
  'chest_xray', 'brain_mri', 'kidney_ct', 'breast_mammography', 'ultrasound',
  'liver_ct', 'liver_ultrasound', 'pancreas_ct', 'other_medical',
];
export const DETECTED_TYPES = [...SCAN_TYPES, 'not_a_scan', 'uncertain'];
export const STYLES = ['plain', 'student', 'systematic'];
export const LANGUAGES = ['en', 'pl', 'ga'];
export const CONFIDENCE = ['low', 'medium', 'high'];
export const VERDICTS = ['possible_finding', 'nothing_detected', 'unclear', 'not_a_scan'];

export const KAGGLE_CLASSES = {
  chest_xray: ['NORMAL', 'PNEUMONIA'],
  brain_mri: ['glioma', 'meningioma', 'pituitary', 'no tumour'],
  kidney_ct: ['cyst', 'normal', 'stone', 'tumour'],
  // CBIS-DDSM (Kaggle awsaf49/cbis-ddsm-breast-cancer-image-dataset):
  // abnormality type x pathology. No "normal" class exists in that
  // dataset, so an unremarkable mammogram must map to "uncertain".
  // These labels are visual-similarity classes for education only and
  // must never be presented as a cancer (or no-cancer) diagnosis.
  breast_mammography: ['benign mass', 'malignant mass', 'benign calcification', 'malignant calcification'],
  // BUSI Breast Ultrasound Images Dataset (Kaggle
  // aryashah2k/breast-ultrasound-images-dataset): 780 breast ultrasound
  // images labelled normal / benign / malignant. Those classes only
  // apply to breast ultrasound; ultrasound of another body part must
  // map to "uncertain". Labels are visual similarity for education
  // only, never a cancer (or no-cancer) diagnosis.
  ultrasound: ['normal', 'benign', 'malignant'],
  // LiTS Liver Tumor Segmentation Benchmark (130 CT scans with liver /
  // tumour segmentation masks). Classes here are a coarse educational
  // mapping of that segmentation basis: a slice with no marked focal
  // liver change, a slice with a focal area worth a closer look, or
  // uncertain. Never a cancer present/absent determination.
  liver_ct: ['normal', 'tumour', 'uncertain'],
  // Dataset of B-mode fatty liver ultrasound images (Byra et al.):
  // 55 images, 17 normal / 38 fatty. Small catalogue basis; classes are
  // visual similarity for education only, never a fatty-liver diagnosis.
  liver_ultrasound: ['normal', 'fatty', 'uncertain'],
  // Pancreatic CT Images (Kaggle jayaprakashpondy/pancreatic-ct-images):
  // 1411 axial pancreas CT slices labelled tumour / non-tumour. Labels
  // are visual similarity for education only, never a cancer diagnosis.
  pancreas_ct: ['normal', 'tumour', 'uncertain'],
  // Generic fallback for any other medical image: no Kaggle class set
  // applies, so the only allowed closestClass is "uncertain" (handled
  // in normaliseClass) and the description itself says what the image
  // appears to be.
  other_medical: ['uncertain'],
};

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// Extra provider keys are ignored (the returned object is built field by
// field below, so nothing unvalidated reaches the app), and missing
// prose/list keys are normalised with safe defaults. Safety-relevant
// fields are NOT defaulted into existence: verdict and detectedType must
// be valid enums, a non-empty closestClass must be on the Kaggle
// allow-list, and finding coordinates/highlight size must be valid.

/**
 * Models occasionally return a perfectly usable description whose prose is
 * simply longer than the app's display caps (seen live with a Polish
 * other_medical dental description whose summary exceeded 1200 chars).
 * Rejecting that with a 502 loses the whole result, so overlong prose is
 * shortened deterministically instead: prefer ending at a sentence
 * boundary, otherwise at a word boundary, and mark a mid-sentence cut with
 * an ellipsis. This never relaxes the safety-relevant checks (verdict,
 * Kaggle class allow-list, finding coordinates, safety sentence) — those
 * still reject, and the server then asks the provider to repair its JSON.
 */
export function truncateText(value, max) {
  const text = value.trim();
  const chars = Array.from(text); // code points: never split a surrogate pair
  if (chars.length <= max) return text;
  const limit = Math.max(1, max - 1); // leave room for the ellipsis
  const head = chars.slice(0, limit).join('');
  // Sentence boundary reasonably close to the cap: cleanest ending.
  const sentenceEnd = Math.max(
    head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '),
    head.lastIndexOf('.\n'), head.lastIndexOf('!\n'), head.lastIndexOf('?\n'),
  );
  if (sentenceEnd >= limit * 0.6) return head.slice(0, sentenceEnd + 1).trim();
  const wordEnd = head.lastIndexOf(' ');
  const cut = wordEnd >= limit * 0.6 ? head.slice(0, wordEnd) : head;
  return `${cut.trimEnd()}…`;
}

function reqString(value, label, max = 2000, { truncate = true } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0 || (!truncate && value.trim().length > max)) {
    throw new HttpError(502, 'invalid_provider_response', `${label} must be a non-empty string (max ${max} chars).`);
  }
  return truncate ? truncateText(value, max) : value.trim();
}

function reqEnum(value, allowed, label) {
  if (!allowed.includes(value)) {
    throw new HttpError(502, 'invalid_provider_response', `${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value;
}

/**
 * Best-effort prose extraction: a non-empty string (or an array of strings,
 * which models occasionally return instead of one string) truncated to the
 * cap, otherwise null. Live failure 2026-12-13: an English other_medical
 * dental description 502'd with "summary must be a non-empty string
 * (max 1200 chars)" even after truncation and one repair retry — the
 * summary was empty/missing, not overlong. Empty prose is recoverable
 * from the rest of the model's own output (see validateDescription), so
 * it must not discard an otherwise valid, safety-checked description.
 */
function cleanText(value, max) {
  const raw = Array.isArray(value)
    ? value.filter((item) => typeof item === 'string').join(' ')
    : value;
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  return truncateText(raw, max);
}

/** String list with safe defaults: missing/non-list becomes [], a single
 * string becomes a one-item list, empty/non-string items are dropped. */
function cleanStringArray(value, maxItems = 12) {
  const items = Array.isArray(value) ? value : [value];
  return items
    .map((item) => cleanText(item, 500))
    .filter(Boolean)
    .slice(0, maxItems);
}

// Safe generic fallbacks, used only when the model supplied no usable
// prose at all. They assert nothing about the image or the person.
const FALLBACK_TEXT = {
  en: {
    summary: 'This image is described below in educational terms only; a qualified specialist must review the real image.',
    modalityView: 'Medical image described in educational terms.',
    detectMessage: 'The image type was detected automatically.',
    findingTitle: 'Area worth a closer look',
    findingLocation: 'Marked area on the image',
    findingAppearance: 'The marked area may be worth a closer look by a specialist.',
  },
  pl: {
    summary: 'Obraz jest opisany poniżej wyłącznie w celach edukacyjnych; prawdziwe zdjęcie musi ocenić wykwalifikowany specjalista.',
    modalityView: 'Zdjęcie medyczne opisane w celach edukacyjnych.',
    detectMessage: 'Typ zdjęcia został wykryty automatycznie.',
    findingTitle: 'Miejsce warte bliższego obejrzenia',
    findingLocation: 'Zaznaczone miejsce na zdjęciu',
    findingAppearance: 'Zaznaczone miejsce może być warte bliższego obejrzenia przez specjalistę.',
  },
  ga: {
    summary: 'Déantar cur síos oideachais ar an íomhá thíos; caithfidh speisialtóir cáilithe an íomhá fhíor a athbhreithniú.',
    modalityView: 'Íomhá leighis a ndéantar cur síos oideachais uirthi.',
    detectMessage: 'Braithadh cineál na híomhá go huathoibríoch.',
    findingTitle: 'Áit ar fiú breathnú níos géire uirthi',
    findingLocation: 'An áit mharcáilte ar an íomhá',
    findingAppearance: 'D’fhéadfadh sé a bheith fiú breathnú níos géire ar an áit mharcáilte ag speisialtóir.',
  },
};
const fallbackText = (language) => FALLBACK_TEXT[language] ?? FALLBACK_TEXT.en;

export function normaliseClass(value, scanType) {
  // Missing/empty/non-string class safely means "uncertain"; a non-empty
  // class outside the allow-list still rejects below.
  if (typeof value !== 'string' || value.trim().length === 0) return 'uncertain';
  const raw = reqString(value, 'closestClass', 80, { truncate: false });
  const lowered = raw.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (['uncertain', 'not applicable', 'n/a', 'unknown'].includes(lowered)) return 'uncertain';
  const aliases = {
    'no tumor': 'no tumour',
    'no tumour': 'no tumour',
    tumor: 'tumour',
    tumour: 'tumour',
  };
  const candidate = aliases[lowered] ?? lowered;
  const match = KAGGLE_CLASSES[scanType].find((c) => c.toLowerCase() === candidate);
  if (!match) {
    throw new HttpError(502, 'invalid_provider_response',
      `closestClass "${raw}" is not a Kaggle class for ${scanType}: ${KAGGLE_CLASSES[scanType].join(', ')}, or "uncertain".`);
  }
  return match;
}

export function validateDetectResult(value, language = 'en') {
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', 'Detection result must be a JSON object.');
  return {
    detectedType: reqEnum(value.detectedType, DETECTED_TYPES, 'detectedType'),
    // Presumed kind/method of image (e.g. "Endoscopy"), shown as the result
    // heading for other_medical instead of the generic category name.
    imageKind: cleanText(value.imageKind, 80),
    // Missing/invalid confidence conservatively becomes "low".
    confidence: CONFIDENCE.includes(value.confidence) ? value.confidence : 'low',
    message: cleanText(value.message, 500) ?? fallbackText(language).detectMessage,
  };
}

function validateFinding(value, index, scanType, language = 'en') {
  const label = `findings[${index}]`;
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', `${label} must be an object.`);
  const coords = {};
  for (const key of ['x', 'y', 'width', 'height']) {
    const n = value[key];
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      throw new HttpError(502, 'invalid_provider_response', `${label}.${key} must be a finite number.`);
    }
    coords[key] = n;
  }
  if (coords.width <= 0 || coords.height <= 0) {
    throw new HttpError(502, 'invalid_provider_response',
      `${label} highlight width and height must be positive percentages.`);
  }
  // The model reports x/y as the CENTRE of the ellipse (live tests
  // 2026-12-22: ellipses were systematically offset when the model was
  // asked for the top-left corner — it evidently answered with the centre).
  // Clients render x/y as top-left, so convert here. Oversized ellipses
  // are clamped to 35% around their centre instead of failing the whole
  // analysis (live hand X-ray 2026-12-22: height 40 discarded a usable
  // description). The centre is clamped so the ellipse stays in-image.
  const width = Math.min(coords.width, 35);
  const height = Math.min(coords.height, 35);
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const centreX = clamp(coords.x, width / 2, 100 - width / 2);
  const centreY = clamp(coords.y, height / 2, 100 - height / 2);
  const box = {
    x: Math.round((centreX - width / 2) * 10) / 10,
    y: Math.round((centreY - height / 2) * 10) / 10,
    width,
    height,
  };
  const fb = fallbackText(language);
  const title = cleanText(value.title, 160);
  const location = cleanText(value.location, 240);
  const appearance = cleanText(value.appearance, 600);
  const id = cleanText(value.id, 40);
  return {
    // Prose/id/confidence defaults only label the model's own highlight;
    // they never create a finding (coordinates above remain mandatory).
    id: id && id.length <= 40 ? id : `f${index + 1}`,
    title: title ?? appearance ?? location ?? fb.findingTitle,
    location: location ?? fb.findingLocation,
    appearance: appearance ?? title ?? fb.findingAppearance,
    closestClass: normaliseClass(value.closestClass, scanType),
    confidence: CONFIDENCE.includes(value.confidence) ? value.confidence : 'low',
    ...box,
  };
}

const SAFETY_SENTENCE =
  'Educational prototype description only; this does not rule anything in or out and is not a diagnosis. A qualified specialist must review the real image.';
const SAFETY_SENTENCE_PL =
  'Opis wyłącznie prototypu edukacyjnego; niczego nie potwierdza ani nie wyklucza i nie jest diagnozą. Prawdziwe zdjęcie musi ocenić wykwalifikowany specjalista.';
const SAFETY_SENTENCE_GA =
  'Tuairisc fhréamhshamhlach oideachais amháin; ní chuireann sé seo aon rud san áireamh ná as an áireamh agus ní diagnóis é. Caithfidh speisialtóir cáilithe an íomhá fhíor a athbhreithniú.';
const SAFETY_SENTENCES = { en: SAFETY_SENTENCE, pl: SAFETY_SENTENCE_PL, ga: SAFETY_SENTENCE_GA };

export function validateDescription(value, scanType, language = 'en') {
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', 'Description must be a JSON object.');
  // Missing findings safely means none were marked; a single finding
  // object is wrapped. Anything else still rejects.
  const rawFindings = value.findings === undefined || value.findings === null
    ? []
    : isRecord(value.findings) ? [value.findings] : value.findings;
  if (!Array.isArray(rawFindings)) {
    throw new HttpError(502, 'invalid_provider_response', 'findings must be an array.');
  }
  // More highlights than the app can show: keep the first 8 rather than
  // discarding the whole description. Kept findings are still fully
  // validated (class allow-list and in-image coordinates included).
  const findings = rawFindings.slice(0, 8).map((f, i) => validateFinding(f, i, scanType, language));
  let verdict = reqEnum(value.verdict, VERDICTS, 'verdict');
  // Consistency: naming a medical image kind while claiming the image is
  // not a medical scan is contradictory (live panoramic dental X-ray
  // 2026-12-22: imageKind "Panoramic dental X-ray" + verdict not_a_scan,
  // twice). Reject so the server repair-retries with that named; a truly
  // non-medical image names no medical kind and passes as not_a_scan.
  const kindText = cleanText(value.imageKind, 80);
  if (verdict === 'not_a_scan' && kindText &&
      /x-?ray|mri|\bct\b|ultrasound|sonogram|mammogram|endoscop|oct|dental|radiograph|scan|skin photo|zdjęcie|rtg|usg|tomograf|rezonans|endoskop|skóry/i.test(kindText)) {
    throw new HttpError(502, 'invalid_provider_response',
      `verdict "not_a_scan" contradicts imageKind "${kindText}": this is a medical image, describe it instead of rejecting it.`);
  }
  // Findings discipline (live kidney CT + endoscopy retest 2026-12-22:
  // the aorta, IVC and a smooth normal bowel wall were listed as
  // "possible worrying findings"). A finding must be an area worth a
  // closer look: reject a finding that is just a named normal organ /
  // vessel, or whose own text calls it normal / unremarkable, so the
  // server repair-retries naming the problem. Normal anatomy belongs
  // in visibleStructures, never in findings.
  for (const f of findings) {
    if (/^(left|right)?\s*(kidney|liver|pancreas|spleen|aorta|inferior vena cava|ivc|vertebra|vertebral body|lung|breast|bowel|inner lining|nerka|wątroba|trzustka|śledziona|tętnica|żyła główna|kręg|płuco|pierś|jelito)$/i.test(f.title.trim())) {
      throw new HttpError(502, 'invalid_provider_response',
        `finding title "${f.title}" is just a normal anatomical structure: findings must list only areas worth a closer look, normal anatomy belongs in visibleStructures.`);
    }
    if (/normal appearance|appearing normal|appears normal|no obvious abnormalit|no abnormalit(y|ies) (noted|seen|visible)|unremarkable|normal and possibly abnormal|prawidłowy wygląd|wygląda prawidłowo|bez (wyraźnych )?nieprawidłowości/i.test(`${f.title} ${f.appearance}`)) {
      throw new HttpError(502, 'invalid_provider_response',
        `finding "${f.title}" describes itself as normal/unremarkable: remove it from findings (normal anatomy belongs in visibleStructures) or describe the actual area worth a closer look.`);
    }
    // Visible-only findings (live hand X-ray 2026-12-22: "Wrist joint —
    // clearly visible", "Finger joints — are visible", both low
    // confidence). A structure merely being visible/outlined names no
    // abnormality, so reject for repair — unless the text also names a
    // specific possible abnormality (a visible fracture, mass, darker
    // area etc. must still pass).
    const findingText = `${f.title} ${f.appearance}`;
    const visibleOnly = /clearly visible|is visible|are visible|outlined|widoczny|widoczna|widoczne|widoczni/i.test(findingText);
    const namesAbnormality = /fracture|broken|mass|lesion|nodule|cyst|tumou?r|opacity|darker|brighter|density|signal|asymmetr|distortion|calcification|swelling|enlarg|narrow|irregular|abnormal|dislocat|erosion|effusion|fluid|shadow|złaman|zmiana|guz|torbiel|ciemniejsz|jaśniejsz|gęstoś|asymetri|obrzęk|powiększ|zwęż|nieregular|nieprawidł|płyn|cień/i.test(findingText);
    if (visibleOnly && !namesAbnormality) {
      throw new HttpError(502, 'invalid_provider_response',
        `finding "${f.title}" only says a structure is visible/outlined and names no specific possible abnormality: remove it from findings (normal anatomy belongs in visibleStructures) or describe the actual area worth a closer look.`);
    }
  }
  // No reassurance wording (live chest retest 2026-12-22: summary said
  // "normal heart size ... does not suggest any signs of pneumonia").
  // The app must never state normality or absence of disease; reject
  // such phrasing in the summary for repair.
  const summaryRaw = cleanText(value.summary, 1200);
  if (summaryRaw && /no signs of|does not suggest|doesn't suggest|no evidence of|normal heart|appears healthy|looks healthy|all clear|brak oznak|nie sugeruje|nie ma oznak|prawidłowy rozmiar serca|wygląda zdrowo/i.test(summaryRaw)) {
    throw new HttpError(502, 'invalid_provider_response',
      'summary contains reassurance wording (normal / no signs of disease): never state normality or absence of disease; say only that no obvious area was marked and that this does not rule anything out.');
  }
  // Deterministic consistency reconciliation (never hide a finding, never
  // claim a finding that has no highlight):
  if (findings.length > 0 && (verdict === 'nothing_detected' || verdict === 'not_a_scan')) verdict = 'possible_finding';
  if (findings.length === 0 && verdict === 'possible_finding') verdict = 'unclear';

  const fb = fallbackText(language);
  const visibleStructures = cleanStringArray(value.visibleStructures);
  const notableFeatures = cleanStringArray(value.notableFeatures);
  const modalityView = cleanText(value.modalityView, 800);
  // Empty/missing summary (the live 2026-12-13 dental 502) is rebuilt from
  // the model's own words — modalityView, then a notable feature, then
  // the first finding — and only then from a generic educational sentence
  // in the requested language. No finding is invented by this fallback.
  const firstFinding = findings[0];
  const summary = cleanText(value.summary, 1200)
    ?? modalityView
    ?? notableFeatures[0]
    ?? (firstFinding
      ? truncateText(`${firstFinding.title} — ${firstFinding.location}. ${firstFinding.appearance}`, 1200)
      : null)
    ?? fb.summary;

  // The safety sentence is mandatory, so an overlong uncertainty text is
  // shortened with room reserved for it; the final text stays within the
  // 1200-char cap instead of growing past it when the sentence is appended.
  // Missing/empty uncertainty becomes the safety sentence alone.
  const safetySentence = SAFETY_SENTENCES[language] ?? SAFETY_SENTENCE;
  const hasSafetyWording = (text) => /not a diagnosis|nie jest diagnoz|ní diagnóis é/i.test(text);
  let uncertainty = cleanText(value.uncertainty, 1200);
  if (!uncertainty) {
    uncertainty = safetySentence;
  } else if (!hasSafetyWording(uncertainty)) {
    const room = 1200 - safetySentence.length - 1;
    uncertainty = `${truncateText(uncertainty, room)} ${safetySentence}`;
  }

  return {
    verdict,
    imageKind: cleanText(value.imageKind, 80),
    summary,
    modalityView: modalityView ?? fb.modalityView,
    visibleStructures,
    notableFeatures,
    closestClass: normaliseClass(value.closestClass, scanType),
    uncertainty,
    findings,
  };
}

export const GLUCOSE_CONTEXTS = ['fasting', 'before_meal', 'after_meal', 'evening', 'other'];
export const GLUCOSE_UNITS = ['mg/dl', 'mmol/l'];
export const GLUCOSE_TAGS = ['exercise', 'alcohol', 'illness', 'steroid',
  'fatty_meal', 'period', 'night_shift', 'injection_site'];
export const MAX_EXTRACTED_READINGS = 100;
const MGDL_PER_MMOLL = 18.01559;

function glucoseDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(502, 'invalid_provider_response', 'reading date must be YYYY-MM-DD or null.');
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new HttpError(502, 'invalid_provider_response', `reading date "${value}" is not a real calendar date.`);
  }
  return value;
}

function glucoseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new HttpError(502, 'invalid_provider_response', 'reading time must be HH:MM (24h) or null.');
  }
  return value;
}

/**
 * Validate glucose readings extracted from a photo of a handwritten note.
 * Strict shape, capped count; values are never invented or corrected here —
 * an implausible value is flagged (plausible:false) for the user's
 * confirmation table, where they can edit or drop it before saving.
 * Personal data has no field to land in: only date/time/value/unit/
 * context/confidence survive validation.
 */
export function validateGlucoseExtract(value) {
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', 'Glucose extraction must be a JSON object.');
  if (!Array.isArray(value.readings)) {
    throw new HttpError(502, 'invalid_provider_response', 'readings must be an array.');
  }
  if (value.readings.length > MAX_EXTRACTED_READINGS) {
    throw new HttpError(502, 'invalid_provider_response',
      `readings must contain at most ${MAX_EXTRACTED_READINGS} items.`);
  }
  const readings = value.readings.map((r, i) => {
    const label = `readings[${i}]`;
    if (!isRecord(r)) throw new HttpError(502, 'invalid_provider_response', `${label} must be an object.`);
    const numeric = typeof r.value === 'string' ? Number(r.value.replace(',', '.')) : r.value;
    if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric <= 0) {
      throw new HttpError(502, 'invalid_provider_response', `${label}.value must be a positive number.`);
    }
    const unit = typeof r.unit === 'string' ? r.unit.toLowerCase().replace(/\s+/g, '') : '';
    const normalisedUnit = unit === 'mg/dl' || unit === 'mgdl' ? 'mg/dl'
      : unit === 'mmol/l' || unit === 'mmoll' ? 'mmol/l' : null;
    if (!normalisedUnit) {
      throw new HttpError(502, 'invalid_provider_response', `${label}.unit must be "mg/dl" or "mmol/l".`);
    }
    const context = r.context === null || r.context === undefined || r.context === ''
      ? 'other' : reqEnum(r.context, GLUCOSE_CONTEXTS, `${label}.context`);
    const valueMgDl = normalisedUnit === 'mmol/l' ? numeric * MGDL_PER_MMOLL : numeric;
    // Optional context tags: only known tags survive, deduplicated.
    const tags = Array.isArray(r.tags)
      ? [...new Set(r.tags.filter((t) => GLUCOSE_TAGS.includes(t)))] : [];
    return {
      date: glucoseDate(r.date),
      time: glucoseTime(r.time),
      value: numeric,
      unit: normalisedUnit,
      valueMgDl: Math.round(valueMgDl * 10) / 10,
      context,
      tags,
      confidence: CONFIDENCE.includes(r.confidence) ? r.confidence : 'low',
      plausible: valueMgDl >= 20 && valueMgDl <= 600,
    };
  });
  return { readings };
}


export const BP_CONTEXTS = ['morning', 'evening', 'before_medication', 'after_medication', 'other'];
export const BP_ARMS = ['left', 'right', 'unknown'];

function bpNumber(value, label, { optional = false } = {}) {
  if (value === null || value === undefined || value === '') {
    if (optional) return null;
    throw new HttpError(502, 'invalid_provider_response', `${label} must be a positive number.`);
  }
  const numeric = typeof value === 'string' ? Number(value.replace(',', '.')) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric <= 0) {
    throw new HttpError(502, 'invalid_provider_response', `${label} must be a positive number.`);
  }
  return Math.round(numeric);
}

/**
 * Validate blood-pressure readings extracted from a photo of a handwritten
 * note. Same contract as glucose: strict shape, capped count, implausible
 * values flagged (plausible:false) for the confirmation table, personal
 * data has no field to land in.
 */
export function validateBloodPressureExtract(value) {
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', 'Blood pressure extraction must be a JSON object.');
  if (!Array.isArray(value.readings)) {
    throw new HttpError(502, 'invalid_provider_response', 'readings must be an array.');
  }
  if (value.readings.length > MAX_EXTRACTED_READINGS) {
    throw new HttpError(502, 'invalid_provider_response',
      `readings must contain at most ${MAX_EXTRACTED_READINGS} items.`);
  }
  const readings = value.readings.map((r, i) => {
    const label = `readings[${i}]`;
    if (!isRecord(r)) throw new HttpError(502, 'invalid_provider_response', `${label} must be an object.`);
    const systolic = bpNumber(r.systolic, `${label}.systolic`);
    const diastolic = bpNumber(r.diastolic, `${label}.diastolic`);
    const pulse = bpNumber(r.pulse, `${label}.pulse`, { optional: true });
    const context = r.context === null || r.context === undefined || r.context === ''
      ? 'other' : reqEnum(r.context, BP_CONTEXTS, `${label}.context`);
    const arm = r.arm === null || r.arm === undefined || r.arm === ''
      ? 'unknown' : reqEnum(r.arm, BP_ARMS, `${label}.arm`);
    return {
      date: glucoseDate(r.date),
      time: glucoseTime(r.time),
      systolic,
      diastolic,
      pulse,
      context,
      arm,
      confidence: CONFIDENCE.includes(r.confidence) ? r.confidence : 'low',
      plausible: systolic >= 60 && systolic <= 260
        && diastolic >= 30 && diastolic <= 160
        && (pulse === null || (pulse >= 30 && pulse <= 200))
        && systolic > diastolic,
    };
  });
  return { readings };
}


export const MEDICATION_FREQUENCIES = ['daily', 'weekdays', 'weekly', 'every_other_day', 'every_n_days'];
export const MAX_EXTRACTED_MEDICATIONS = 50;
export const DOCTOR_TYPES = ['gp', 'diabetologist', 'cardiologist', 'dermatologist',
  'dentist', 'ophthalmologist', 'radiologist', 'endocrinologist', 'neurologist',
  'physiotherapist', 'gynaecologist', 'urologist', 'orthopaedist', 'ent',
  'psychiatrist_psychologist', 'dietitian', 'xray', 'ct', 'mri', 'ultrasound',
  'mammogram', 'blood_test', 'vaccination', 'other'];
export const MAX_EXTRACTED_APPOINTMENTS = 20;

/**
 * Validate medications transcribed from a photo of doctor recommendations.
 * Strict shape, capped count; nothing is invented or corrected here — an
 * unclear entry keeps confidence "low" for the user's confirmation table,
 * where they edit or drop it before saving. Personal data has no field to
 * land in: only name/doseText/times/frequency/days/interval/start/stock/
 * confidence survive validation.
 */
export function validateMedicationsExtract(value) {
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', 'Medications extraction must be a JSON object.');
  if (!Array.isArray(value.medications)) {
    throw new HttpError(502, 'invalid_provider_response', 'medications must be an array.');
  }
  if (value.medications.length > MAX_EXTRACTED_MEDICATIONS) {
    throw new HttpError(502, 'invalid_provider_response',
      `medications must contain at most ${MAX_EXTRACTED_MEDICATIONS} items.`);
  }
  const medications = value.medications.map((m, i) => {
    const label = `medications[${i}]`;
    if (!isRecord(m)) throw new HttpError(502, 'invalid_provider_response', `${label} must be an object.`);
    const name = cleanText(m.name, 80);
    if (!name) throw new HttpError(502, 'invalid_provider_response', `${label}.name must be a non-empty string.`);
    const rawTimes = Array.isArray(m.times) ? m.times : [];
    if (rawTimes.length > 8) {
      throw new HttpError(502, 'invalid_provider_response', `${label}.times must contain at most 8 items.`);
    }
    const times = [...new Set(rawTimes.map((time) => {
      const valid = glucoseTime(time);
      if (!valid) throw new HttpError(502, 'invalid_provider_response', `${label}.times must be HH:MM (24h).`);
      return valid;
    }))].sort();
    const frequency = m.frequency === null || m.frequency === undefined || m.frequency === ''
      ? 'daily' : reqEnum(m.frequency, MEDICATION_FREQUENCIES, `${label}.frequency`);
    const days = Array.isArray(m.days)
      ? [...new Set(m.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
      : [];
    let intervalDays = 1;
    if (frequency === 'every_other_day') intervalDays = 2;
    else if (frequency === 'every_n_days') {
      const n = typeof m.intervalDays === 'string' ? Number(m.intervalDays) : m.intervalDays;
      if (!Number.isInteger(n) || n < 1 || n > 365) {
        throw new HttpError(502, 'invalid_provider_response', `${label}.intervalDays must be an integer 1-365.`);
      }
      intervalDays = n;
    }
    let stock = null;
    if (m.stock !== null && m.stock !== undefined && m.stock !== '') {
      const n = typeof m.stock === 'string' ? Number(m.stock.replace(',', '.')) : m.stock;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100000) {
        throw new HttpError(502, 'invalid_provider_response', `${label}.stock must be a number 0-100000 or null.`);
      }
      stock = Math.floor(n);
    }
    let durationDays = null;
    if (m.durationDays !== null && m.durationDays !== undefined && m.durationDays !== '') {
      const n = typeof m.durationDays === 'string' ? Number(m.durationDays) : m.durationDays;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 1 || n > 3650) {
        throw new HttpError(502, 'invalid_provider_response', `${label}.durationDays must be a number 1-3650 or null.`);
      }
      durationDays = Math.floor(n);
    }
    return {
      name,
      doseText: cleanText(m.doseText, 120) ?? '',
      times,
      frequency,
      days: frequency === 'weekdays' || frequency === 'weekly' ? days : [],
      intervalDays,
      startDate: glucoseDate(m.startDate),
      stock,
      durationDays,
      endDate: glucoseDate(m.endDate),
      confidence: CONFIDENCE.includes(m.confidence) ? m.confidence : 'low',
    };
  });
  // Dictated appointments (text mode): title/date/time/type/place/note
  // only; personal names have no field to land in. Date may be null
  // when not stated — the user fills it in at confirmation.
  const rawAppointments = value.appointments === undefined ? [] : value.appointments;
  if (!Array.isArray(rawAppointments) || rawAppointments.length > MAX_EXTRACTED_APPOINTMENTS) {
    throw new HttpError(502, 'invalid_provider_response',
      `appointments must be an array of at most ${MAX_EXTRACTED_APPOINTMENTS} items.`);
  }
  const appointments = rawAppointments.map((a, i) => {
    const label = `appointments[${i}]`;
    if (!isRecord(a)) throw new HttpError(502, 'invalid_provider_response', `${label} must be an object.`);
    const title = cleanText(a.title, 100);
    if (!title) throw new HttpError(502, 'invalid_provider_response', `${label}.title must be a non-empty string.`);
    const time = a.time === null || a.time === undefined || a.time === '' ? '' : glucoseTime(a.time);
    if (time === null) throw new HttpError(502, 'invalid_provider_response', `${label}.time must be HH:MM (24h) or null.`);
    return {
      title,
      date: glucoseDate(a.date),
      time,
      doctorType: DOCTOR_TYPES.includes(a.doctorType) ? a.doctorType : 'other',
      place: cleanText(a.place, 120) ?? '',
      note: cleanText(a.note, 300) ?? '',
      confidence: CONFIDENCE.includes(a.confidence) ? a.confidence : 'low',
    };
  });
  const glucoseReadings = value.glucoseReadings === undefined ? []
    : validateGlucoseExtract({ readings: value.glucoseReadings }).readings;
  const bpReadings = value.bpReadings === undefined ? []
    : validateBloodPressureExtract({ readings: value.bpReadings }).readings;
  return { medications, appointments, glucoseReadings, bpReadings };
}

/** Validate the client request envelope (image bytes are checked separately). */
// Quick-note tag chosen by the user: limit extraction to one category
// (medications / appointments / readings) or analyse everything ('all'),
// so adding only medications does not analyse the whole note for the rest.
export const EXTRACTION_FOCUSES = ['all', 'medications', 'appointments', 'readings'];

/** Enforce the chosen tag on an extraction result, whatever the model returned. */
export function applyExtractionFocus(result, focus = 'all') {
  if (focus === 'all') return result;
  return {
    medications: focus === 'medications' ? result.medications : [],
    appointments: focus === 'appointments' ? result.appointments : [],
    glucoseReadings: focus === 'readings' ? result.glucoseReadings : [],
    bpReadings: focus === 'readings' ? result.bpReadings : [],
  };
}

export function validateMedicationsTextRequest(body) {
  if (!isRecord(body)) throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object.');
  const extra = Object.keys(body).filter((k) => !['text', 'language', 'consent', 'focus'].includes(k));
  if (extra.length) throw new HttpError(400, 'invalid_request', `Unexpected field(s): ${extra.join(', ')}.`);
  if (body.consent !== true) throw new HttpError(400, 'consent_required', 'AI consent is required to send dictated text for reading.');
  if (typeof body.text !== 'string' || body.text.trim().length < 3 || body.text.length > 4000) {
    throw new HttpError(400, 'invalid_request', 'text must be 3-4000 characters.');
  }
  if (body.language === undefined) body.language = 'en';
  if (!LANGUAGES.includes(body.language)) throw new HttpError(400, 'invalid_request', `language must be one of: ${LANGUAGES.join(', ')}.`);
  if (body.focus === undefined) body.focus = 'all';
  if (!EXTRACTION_FOCUSES.includes(body.focus)) {
    throw new HttpError(400, 'invalid_request', `focus must be one of: ${EXTRACTION_FOCUSES.join(', ')}.`);
  }
  return { text: body.text.trim(), language: body.language, focus: body.focus };
}

export function validateClientRequest(body, kind) {
  if (!isRecord(body)) throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object.');
  const allowed = kind === 'detect'
    ? ['imageBase64', 'fileName', 'mimeType', 'selectedType', 'language']
    : kind === 'glucose' || kind === 'blood_pressure' || kind === 'medications'
      ? ['imageDataUrl', 'imageBase64', 'fileName', 'mimeType', 'language']
      : ['imageBase64', 'fileName', 'mimeType', 'scanType', 'style', 'language'];
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) throw new HttpError(400, 'invalid_request', `Unexpected field(s): ${extra.join(', ')}.`);
  // Glucose / blood-pressure extraction accepts a data URL (web) or the same base64
  // envelope as the scan endpoints (mobile); normalise to base64+mime.
  if ((kind === 'glucose' || kind === 'blood_pressure' || kind === 'medications') && typeof body.imageDataUrl === 'string' && body.imageDataUrl.length > 0) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.imageDataUrl.trim());
    if (!match) {
      throw new HttpError(400, 'invalid_image', 'imageDataUrl must be a base64 JPEG, PNG or WebP data URL.');
    }
    body.mimeType = match[1];
    body.imageBase64 = match[2];
    delete body.imageDataUrl;
  }
  if (typeof body.imageBase64 !== 'string' || body.imageBase64.length === 0) {
    throw new HttpError(400, 'invalid_image', 'imageBase64 must be a non-empty base64 string.');
  }
  if (body.fileName !== undefined && (typeof body.fileName !== 'string' || body.fileName.length > 255)) {
    throw new HttpError(400, 'invalid_request', 'fileName must be a string of at most 255 characters.');
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(body.mimeType)) {
    throw new HttpError(400, 'unsupported_image_type',
      'Only image/jpeg, image/png and image/webp are supported.');
  }
  // Description language: 'en' (default), 'pl' or 'ga' (Irish). The model writes the
  // description text in this language; Kaggle class labels stay as-is.
  if (body.language === undefined) body.language = 'en';
  if (!LANGUAGES.includes(body.language)) {
    throw new HttpError(400, 'invalid_request', `language must be one of: ${LANGUAGES.join(', ')}.`);
  }
  if (kind === 'detect') {
    if (!SCAN_TYPES.includes(body.selectedType)) {
      throw new HttpError(400, 'invalid_request', `selectedType must be one of: ${SCAN_TYPES.join(', ')}.`);
    }
  } else if (kind === 'describe') {
    if (!SCAN_TYPES.includes(body.scanType)) {
      throw new HttpError(400, 'invalid_request', `scanType must be one of: ${SCAN_TYPES.join(', ')}.`);
    }
    if (!STYLES.includes(body.style)) {
      throw new HttpError(400, 'invalid_request', `style must be one of: ${STYLES.join(', ')}.`);
    }
  }
  return body;
}
