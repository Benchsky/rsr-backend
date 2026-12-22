import { HttpError, KAGGLE_CLASSES } from './validation.mjs';

/**
 * Provider-agnostic vision calls using the mainstream OpenAI-compatible
 * Chat Completions shape:
 *   POST {VISION_API_BASE_URL}/chat/completions
 *   Authorization: Bearer {VISION_API_KEY}
 *   { model, messages: [..., {type:'image_url', image_url:{url:'data:...'}}] }
 *
 * This works with OpenAI itself and with compatible gateways/providers that
 * accept the same request shape. All configuration comes from server-side
 * environment variables only — never from the mobile app bundle.
 */
export function providerConfigFromEnv(env = process.env) {
  return {
    apiKey: env.VISION_API_KEY?.trim() || '',
    baseUrl: (env.VISION_API_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/$/, ''),
    // Simplest default for a beginner: OpenAI + gpt-4o-mini (vision-capable,
    // low cost). Override VISION_MODEL / VISION_API_BASE_URL for any other
    // OpenAI-compatible provider.
    model: env.VISION_MODEL?.trim() || 'gpt-4o-mini',
    timeoutMs: positiveInt(env.VISION_TIMEOUT_MS, 50_000),
    responseFormat: env.VISION_RESPONSE_FORMAT?.trim() || 'json_object',
  };
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const SYSTEM_PROMPT = [
  'You are an educational radiology image-description assistant for a prototype screen-reader app.',
  'Describe only what is visible in the single provided image. Be uncertain where the image is limited.',
  'Never make a diagnosis, never rule disease in or out, and never recommend treatment.',
  'Use cautious wording such as "may", "appears" and "worth a closer look by a specialist".',
  'Reply with one valid JSON object only — no markdown, no code fences, no extra text.',
].join(' ');

const SCAN_CONTEXT = {
  chest_xray: 'a frontal chest X-ray (Kaggle: Chest X-Ray Images (Pneumonia))',
  brain_mri: 'a brain MRI slice (Kaggle: Brain Tumor MRI Dataset)',
  kidney_ct: 'an axial kidney CT slice (Kaggle: CT Kidney Dataset)',
  breast_mammography: 'a screening mammogram, one breast in CC or MLO view (Kaggle: CBIS-DDSM Breast Cancer Image Dataset, awsaf49/cbis-ddsm-breast-cancer-image-dataset)',
  ultrasound: 'an ultrasound (sonogram) image, a single still frame (Kaggle catalogue basis: BUSI Breast Ultrasound Images Dataset, aryashah2k/breast-ultrasound-images-dataset)',
  other_medical: 'another kind of medical image that is not a chest X-ray, brain MRI, kidney CT, breast mammogram or ultrasound',
};

const STYLE_INSTRUCTION = {
  plain: 'Write in plain, everyday language for a non-medical reader.',
  student: 'Write for a medical student: name structures precisely and briefly explain terms.',
  systematic: 'Write systematically, structure by structure, in a consistent anatomical order.',
};

const LANGUAGE_INSTRUCTION = {
  en: '',
  pl: 'Write ALL description text (imageKind, message, summary, modalityView, visibleStructures, notableFeatures, uncertainty, and every finding title/location/appearance) in Polish. Keep the JSON keys and Kaggle class labels exactly as specified, in English.',
  ga: 'Write ALL description text (imageKind, message, summary, modalityView, visibleStructures, notableFeatures, uncertainty, and every finding title/location/appearance) in Irish (Gaeilge). Keep the JSON keys and Kaggle class labels exactly as specified, in English.',
};

export function buildDetectPrompt(selectedType, language = 'en') {
  return [
    ...(LANGUAGE_INSTRUCTION[language] ? [LANGUAGE_INSTRUCTION[language]] : []),
    'Classify this image into exactly one detectedType:',
    '"chest_xray" (frontal chest X-ray), "brain_mri" (brain MRI slice),',
    '"kidney_ct" (axial CT slice showing kidneys),',
    '"breast_mammography" (screening mammogram: one breast, CC or MLO view, often with a chest-wall edge and nipple profile),',
    '"ultrasound" (ultrasound/sonogram image: grainy grey texture, often a fan/sector or rectangular field, sometimes with measurement markers or depth scale),',
    '"other_medical" (a medical image that is none of the five types above, e.g. another X-ray view or body part, dental image, eye scan, endoscopy or clinical photo),',
    '"not_a_scan" (not a medical image at all), or',
    '"uncertain" (you cannot even tell whether it is a medical image).',
    'If it is clearly a medical image but fits none of the five named types, or you are unsure which type it is,',
    'choose "other_medical" rather than forcing a wrong type or answering "uncertain".',
    `The user currently has "${selectedType}" selected manually; judge the image itself, not that selection.`,
    'Also give imageKind: a short name for the presumed kind and method of image, in the requested',
    'language, e.g. "Endoscopy", "Panoramic dental X-ray", "Hand X-ray", "Eye OCT scan", "Skin photo",',
    '"Chest X-ray" or "Breast ultrasound". Name only the image kind/method, never a diagnosis.',
    'Return JSON exactly in this shape:',
    '{"detectedType":"chest_xray|brain_mri|kidney_ct|breast_mammography|ultrasound|other_medical|not_a_scan|uncertain",',
    '"imageKind":"short image kind/method name","confidence":"low|medium|high",',
    '"message":"one short sentence describing what the image shows"}',
    'Keep imageKind under 60 characters and the message under 300 characters.',
  ].join(' ');
}

export function buildDescribePrompt(scanType, style, language = 'en') {
  const classes = KAGGLE_CLASSES[scanType].join(' | ');
  return [
    ...(LANGUAGE_INSTRUCTION[language] ? [LANGUAGE_INSTRUCTION[language]] : []),
    `The user says this image is ${SCAN_CONTEXT[scanType]}. ${STYLE_INSTRUCTION[style]}`,
    'First check the image really is that kind of scan. If it is not a medical scan at all,',
    'use verdict "not_a_scan", empty findings and closestClass "uncertain".',
    'Otherwise describe visible structures and any area that may be worth a closer look.',
    `Map the overall impression and each finding to the closest Kaggle dataset class for this scan type, one of: ${classes} — or "uncertain" if none fits.`,
    'This is visual similarity to dataset classes for education only, not a diagnosis.',
    ...(scanType === 'breast_mammography' ? [
      'Mammography-specific rules: state the view (CC or MLO) and laterality only if clearly visible;',
      'describe breast tissue pattern/density in general terms, and any mass-like density, cluster of',
      'calcification-like bright specks, asymmetry or architectural distortion that may be worth a closer look.',
      'Never state or imply that cancer is present or absent, never give a BI-RADS category or screening',
      'recommendation, and never present a benign/malignant class label as a determination about this person —',
      'it is only the closest CBIS-DDSM dataset class by visual similarity. CBIS-DDSM has no "normal" class,',
      'so if nothing worrying is seen use verdict "nothing_detected", findings [] and closestClass "uncertain",',
      'and note that a single view cannot assess the whole breast or replace screening.',
    ] : []),
    ...(scanType === 'ultrasound' ? [
      'Ultrasound-specific rules: say which body part or organ the image appears to show, only if reasonably clear;',
      'describe the grainy texture and any darker (fluid-like) or brighter area, round/oval area, shadow or bright',
      'speck that may be worth a closer look, in plain terms. A single still frame cannot replace a live',
      'ultrasound examination, where the operator moves the probe — say so in the uncertainty text.',
      'The BUSI classes normal/benign/malignant come from breast ultrasound only: use them solely as closest',
      'dataset class by visual similarity for a breast ultrasound, never as a determination about this person,',
      'and never state or imply that cancer is present or absent. For ultrasound of any other body part,',
      'or if nothing worrying is seen, closestClass may be "normal" only for a breast ultrasound that looks',
      'unremarkable; otherwise use "uncertain". If nothing worrying is seen use verdict "nothing_detected"',
      'and findings [] — that does not rule anything out and is not reassurance.',
    ] : []),
    ...(scanType === 'other_medical' ? [
      'Other-medical-image rules: this is the generic category, so first state plainly what the image appears',
      'to be (modality and body part, if recognisable) in modalityView and the summary, then describe visible',
      'structures and any area that may be worth a closer look in plain structured language.',
      'There is no Kaggle class set for this category: closestClass must always be "uncertain", for the whole',
      'image and for every finding. Educational/research description only — not a diagnosis; a specialist',
      'must be consulted. If the image is clearly not a medical image at all, say so plainly with verdict',
      '"not_a_scan", empty findings and closestClass "uncertain" — do not invent findings.',
      'If nothing worrying is seen use verdict "nothing_detected" and findings [] — that does not rule',
      'anything out and is not reassurance.',
    ] : []),
    'Side rule: in frontal chest X-ray and axial brain/kidney imaging, radiological convention means',
    'the left side of the image is usually the patient right side and the right side of the image is',
    'usually the patient left side; use any R/L marker visible in the image. The side named in the',
    'summary and in each finding location MUST match the side where its ellipse is drawn. If the patient',
    'side is not certain, say "on the left side of the image" or "on the right side of the image"',
    'instead of naming a patient side. Do not assign an upper/lower breast quadrant from a CC mammogram',
    'view alone. Use modality-correct words: MRI signal (not density), CT density, X-ray opacity,',
    'ultrasound darker/brighter area.',
    'Do not invent secondary findings: no inflammation, pressure effect, enlargement or similar claim',
    'unless it is clearly visible, and never two overlapping findings for the same area. Mark each',
    'distinct area worth a closer look once, up to 8 findings.',
    'For each possible finding give highlight coordinates as percentages of the image:',
    'x and y are the CENTRE of the highlight ellipse, exactly on the visible feature, and width and',
    'height are its size. The whole ellipse must fit inside the image. At most 8 findings.',
    'Size each ellipse to cover the whole visible feature it names, tightly, with its centre on that',
    'feature — never around a whole organ, jaw, lung, breast or other large region, and never covering',
    'most of the image. Width and height should typically each be only 5-25 percent of the image size',
    'and must NEVER exceed 35 percent, even for a large or diffuse-looking change: then centre the',
    '35-percent ellipse on the most representative part. Before answering, check every ellipse: its',
    'centre must lie on the named feature and the feature must sit inside it, not beside or below it.',
    'If you see nothing worrying, use verdict "nothing_detected" and findings [].',
    'If the image is too unclear to judge, use verdict "unclear" and findings [].',
    'Return JSON exactly in this shape:',
    '{"verdict":"possible_finding|nothing_detected|unclear|not_a_scan",',
    '"imageKind":"short image kind/method name, e.g. Endoscopy or Panoramic dental X-ray",',
    '"summary":"...","modalityView":"...","visibleStructures":["..."],',
    '"notableFeatures":["..."],"closestClass":"...","uncertainty":"...",',
    '"findings":[{"id":"f1","title":"...","location":"...","appearance":"...",',
    '"closestClass":"...","confidence":"low|medium|high",',
    '"x":0,"y":0,"width":10,"height":10}]}',
    'The uncertainty text must state the limits of a single image and that this is not a diagnosis.',
    'Every text field must be present and non-empty — summary in particular must never be empty.',
    'Keep every text field concise: summary under 800 characters, modalityView under 500,',
    'uncertainty under 800, each visibleStructures/notableFeatures item under 300 characters',
    'with at most 8 items per list, and each finding title under 100, location under 160 and',
    'appearance under 400 characters. Longer text is cut off by the app, so be brief.',
  ].join(' ');
}

function extractJson(content) {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }
  text = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(502, 'invalid_provider_response', 'Vision provider did not return valid JSON.');
  }
}

/**
 * Create a provider caller. `fetchImpl` is injectable for tests so the whole
 * backend can be smoke-tested with a mocked provider and no real API key.
 */
export function createVisionProvider(config, fetchImpl = fetch) {
  const configured = Boolean(config.apiKey && config.model);
  return {
    configured,
    async callVision({ prompt, imageBuffer, mimeType }) {
      if (!configured) {
        throw new HttpError(503, 'provider_not_configured',
          'Vision provider is not configured on the server. Set VISION_API_KEY (see docs/OPENAI_SETUP_PL.md).');
      }
      const body = {
        model: config.model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'image_url',
                image_url: {
                  url: `data:${mimeType};base64,${imageBuffer.toString('base64')}`,
                  detail: 'high',
                },
              },
            ],
          },
        ],
      };
      if (config.responseFormat && config.responseFormat !== 'none') {
        body.response_format = { type: config.responseFormat };
      }

      let res;
      try {
        res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(config.timeoutMs),
        });
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw new HttpError(504, 'provider_timeout', 'Vision provider timed out. Please try again.');
        }
        throw new HttpError(502, 'provider_unreachable', 'Could not reach the vision provider.');
      }
      if (res.status === 429) {
        throw new HttpError(429, 'provider_rate_limited', 'Vision provider rate limit reached. Please try again later.');
      }
      if (!res.ok) {
        // Do not echo provider bodies: they may contain account details.
        throw new HttpError(502, 'provider_error', `Vision provider returned ${res.status}.`);
      }
      let payload;
      try {
        payload = await res.json();
      } catch {
        throw new HttpError(502, 'invalid_provider_response', 'Vision provider returned a non-JSON response.');
      }
      const content = payload?.choices?.[0]?.message?.content;
      if (content === undefined) {
        throw new HttpError(502, 'invalid_provider_response', 'Vision provider response had no message content.');
      }
      return extractJson(content);
    },
  };
}
