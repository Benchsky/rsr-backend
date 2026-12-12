export const SCAN_TYPES = [
  'chest_xray', 'brain_mri', 'kidney_ct', 'breast_mammography', 'ultrasound', 'other_medical',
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

function exactKeys(obj, allowed, label) {
  const keys = Object.keys(obj);
  const extra = keys.filter((k) => !allowed.includes(k));
  const missing = allowed.filter((k) => !(k in obj));
  if (extra.length || missing.length) {
    throw new HttpError(502, 'invalid_provider_response',
      `${label} must contain exactly: ${allowed.join(', ')}.`);
  }
}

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

function reqStringArray(value, label, maxItems = 12) {
  if (!Array.isArray(value)) {
    throw new HttpError(502, 'invalid_provider_response', `${label} must be an array of strings.`);
  }
  // Overlong lists are capped, not rejected; each kept item is shortened
  // to the per-item cap by reqString. Non-string/empty items still reject.
  return value.slice(0, maxItems).map((item, i) => reqString(item, `${label}[${i}]`, 500));
}

export function normaliseClass(value, scanType) {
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

export function validateDetectResult(value) {
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', 'Detection result must be a JSON object.');
  exactKeys(value, ['detectedType', 'confidence', 'message'], 'Detection result');
  return {
    detectedType: reqEnum(value.detectedType, DETECTED_TYPES, 'detectedType'),
    confidence: reqEnum(value.confidence, CONFIDENCE, 'confidence'),
    message: reqString(value.message, 'message', 500),
  };
}

function validateFinding(value, index, scanType) {
  const label = `findings[${index}]`;
  if (!isRecord(value)) throw new HttpError(502, 'invalid_provider_response', `${label} must be an object.`);
  exactKeys(value, ['id', 'title', 'location', 'appearance', 'closestClass', 'confidence', 'x', 'y', 'width', 'height'], label);
  const coords = {};
  for (const key of ['x', 'y', 'width', 'height']) {
    const n = value[key];
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      throw new HttpError(502, 'invalid_provider_response', `${label}.${key} must be a finite number.`);
    }
    coords[key] = n;
  }
  if (coords.x < 0 || coords.y < 0 || coords.width <= 0 || coords.height <= 0 ||
      coords.x + coords.width > 100 || coords.y + coords.height > 100) {
    throw new HttpError(502, 'invalid_provider_response',
      `${label} coordinates must be percentages within the image (x/y top-left, x+width and y+height <= 100).`);
  }
  // Live grounding failure (dental panoramic, 2026-12-12): the model drew
  // ellipses covering most of the image and below the jaw. A highlight that
  // big does not point at a specific finding, so reject it and let the
  // server's repair retry ask for a tight ellipse. Capping each dimension
  // at 35% also caps the ellipse at ~12% of the image area. Legitimately
  // diffuse changes are marked on a representative sub-area instead (the
  // prompt says so), so no exception is needed here.
  if (coords.width > 35 || coords.height > 35) {
    throw new HttpError(502, 'invalid_provider_response',
      `${label} highlight ellipse is too large (width ${coords.width}, height ${coords.height}): ` +
      'width and height must each be at most 35 percent of the image, typically 5-25, ' +
      'drawn tightly around the specific finding with x/y as its top-left corner.');
  }
  return {
    id: reqString(value.id, `${label}.id`, 40, { truncate: false }),
    title: reqString(value.title, `${label}.title`, 160),
    location: reqString(value.location, `${label}.location`, 240),
    appearance: reqString(value.appearance, `${label}.appearance`, 600),
    closestClass: normaliseClass(value.closestClass, scanType),
    confidence: reqEnum(value.confidence, CONFIDENCE, `${label}.confidence`),
    ...coords,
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
  exactKeys(value,
    ['verdict', 'summary', 'modalityView', 'visibleStructures', 'notableFeatures', 'closestClass', 'uncertainty', 'findings'],
    'Description');
  if (!Array.isArray(value.findings)) {
    throw new HttpError(502, 'invalid_provider_response', 'findings must be an array.');
  }
  // More highlights than the app can show: keep the first 8 rather than
  // discarding the whole description. Kept findings are still fully
  // validated (class allow-list and in-image coordinates included).
  const findings = value.findings.slice(0, 8).map((f, i) => validateFinding(f, i, scanType));
  let verdict = reqEnum(value.verdict, VERDICTS, 'verdict');
  // Deterministic consistency reconciliation (never hide a finding, never
  // claim a finding that has no highlight):
  if (findings.length > 0 && (verdict === 'nothing_detected' || verdict === 'not_a_scan')) verdict = 'possible_finding';
  if (findings.length === 0 && verdict === 'possible_finding') verdict = 'unclear';

  // The safety sentence is mandatory, so an overlong uncertainty text is
  // shortened with room reserved for it; the final text stays within the
  // 1200-char cap instead of growing past it when the sentence is appended.
  const safetySentence = SAFETY_SENTENCES[language] ?? SAFETY_SENTENCE;
  const hasSafetyWording = (text) => /not a diagnosis|nie jest diagnoz|ní diagnóis é/i.test(text);
  let uncertainty = reqString(value.uncertainty, 'uncertainty', 1200);
  if (!hasSafetyWording(uncertainty)) {
    const room = 1200 - safetySentence.length - 1;
    uncertainty = `${truncateText(uncertainty, room)} ${safetySentence}`;
  }

  return {
    verdict,
    summary: reqString(value.summary, 'summary', 1200),
    modalityView: reqString(value.modalityView, 'modalityView', 800),
    visibleStructures: reqStringArray(value.visibleStructures, 'visibleStructures'),
    notableFeatures: reqStringArray(value.notableFeatures, 'notableFeatures'),
    closestClass: normaliseClass(value.closestClass, scanType),
    uncertainty,
    findings,
  };
}

/** Validate the client request envelope (image bytes are checked separately). */
export function validateClientRequest(body, kind) {
  if (!isRecord(body)) throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object.');
  const allowed = kind === 'detect'
    ? ['imageBase64', 'fileName', 'mimeType', 'selectedType', 'language']
    : ['imageBase64', 'fileName', 'mimeType', 'scanType', 'style', 'language'];
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) throw new HttpError(400, 'invalid_request', `Unexpected field(s): ${extra.join(', ')}.`);
  if (typeof body.imageBase64 !== 'string' || body.imageBase64.length === 0) {
    throw new HttpError(400, 'invalid_image', 'imageBase64 must be a non-empty base64 string.');
  }
  if (body.fileName !== undefined && (typeof body.fileName !== 'string' || body.fileName.length > 255)) {
    throw new HttpError(400, 'invalid_request', 'fileName must be a string of at most 255 characters.');
  }
  if (!['image/jpeg', 'image/png'].includes(body.mimeType)) {
    throw new HttpError(400, 'unsupported_image_type', 'Only image/jpeg and image/png are supported.');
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
  } else {
    if (!SCAN_TYPES.includes(body.scanType)) {
      throw new HttpError(400, 'invalid_request', `scanType must be one of: ${SCAN_TYPES.join(', ')}.`);
    }
    if (!STYLES.includes(body.style)) {
      throw new HttpError(400, 'invalid_request', `style must be one of: ${STYLES.join(', ')}.`);
    }
  }
  return body;
}
