import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { decodeAndStripImage } from '../src/image.mjs';
import {
  buildBloodPressureExtractPrompt, buildDescribePrompt, buildGlucoseExtractPrompt,
  buildMedicationsExtractPrompt, buildMedicationsTextPrompt,
  createVisionProvider,
} from '../src/provider.mjs';
import { configFromEnv, createServer } from '../src/server.mjs';
import {
  buildReportEmail, buildResendPayload, reportConfigFromEnv, reportConfigured,
  sendReportEmail, validateReportRequest,
} from '../src/report.mjs';
import {
  HttpError, truncateText, validateClientRequest, validateDescription,
  validateBloodPressureExtract, validateDetectResult, validateGlucoseExtract,
  validateMedicationsExtract, validateMedicationsTextRequest,
  applyExtractionFocus,
} from '../src/validation.mjs';
import '../public/glucose.js';
const glucoseLogic = globalThis.RSRGlucose;
import '../public/blood-pressure.js';
const bpLogic = globalThis.RSRBloodPressure;
import '../public/backup.js';
const backupLogic = globalThis.RSRBackup;
import '../public/ruthy.js';
const ruthyLogic = globalThis.RSRRuthy;

// Minimal valid 1x1 PNG and a structurally valid minimal JPEG (SOI, APP0, SOS...EOI).
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
function jpegWithExif() {
  const app1Payload = Buffer.from('Exif\0\0SECRET-GPS-DATA', 'latin1');
  const app1 = Buffer.alloc(4 + app1Payload.length);
  app1[0] = 0xff; app1[1] = 0xe1;
  app1.writeUInt16BE(app1Payload.length + 2, 2);
  app1Payload.copy(app1, 4);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xfb, 0xd2, 0xff, 0xd9]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sos]);
}

const DETECT_OK = { detectedType: 'brain_mri', imageKind: 'Brain MRI', confidence: 'high', message: 'Axial brain MRI slice.' };
const DESCRIBE_OK = {
  verdict: 'possible_finding',
  imageKind: 'Kidney CT',
  summary: 'One area may be worth a closer look.',
  modalityView: 'Axial CT slice through the kidneys.',
  visibleStructures: ['Both kidneys', 'Vertebral body'],
  notableFeatures: ['A local area of different density.'],
  closestClass: 'cyst',
  uncertainty: 'Single slice only; limited assessment.',
  findings: [{
    id: 'f1', title: 'Possible focal change', location: 'Left kidney',
    appearance: 'Round, lower-density area.', closestClass: 'cyst',
    confidence: 'low', x: 30, y: 38, width: 28, height: 26,
  }],
};
const NOTHING_OK = {
  ...DESCRIBE_OK,
  verdict: 'nothing_detected',
  summary: 'No obvious area was marked in this prototype description; this does not rule anything out.',
  notableFeatures: [],
  closestClass: 'normal',
  findings: [],
};

async function withServer({ provider, configOverrides = {}, reportSender }, run) {
  const config = { ...configFromEnv({}), ...configOverrides };
  const server = createServer({ config, provider, reportSender, logger: { info() {} } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const stubProvider = (impl) => ({ configured: true, callVision: impl });
const post = (base, path, body, headers = {}) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
const pngBody = (extra = {}) => ({
  imageBase64: PNG_1X1.toString('base64'),
  fileName: 'scan.png',
  mimeType: 'image/png',
  ...extra,
});

test('health endpoint reports provider configuration without secrets', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.status, 'ok');
    assert.equal(json.providerConfigured, true);
    assert.equal(JSON.stringify(json).includes('VISION_API_KEY'), false);
  });
});

test('privacy page is public HTML disclosing OpenAI processing', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const res = await fetch(`${base}/privacy`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /Privacy Policy/);
    assert.match(html, /OpenAI/);
    assert.match(html, /do not store your image/i);
    assert.match(html, /not a medical device/i);
    assert.match(html, /does not provide a diagnosis/i);
    assert.match(html, /rsr\.app\.support@gmail\.com/); // real support inbox (created 2026-12-22)
    const postRes = await post(base, '/privacy', {});
    assert.equal(postRes.status, 405);
  });
});

test('detect-scan-type returns validated provider result', async () => {
  let seenPrompt = '';
  const provider = stubProvider(async ({ prompt }) => { seenPrompt = prompt; return DETECT_OK; });
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'chest_xray' }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), DETECT_OK);
    assert.match(seenPrompt, /chest_xray/);
  });
});

test('describe-scan returns findings with coordinates and safety wording', async () => {
  const provider = stubProvider(async () => structuredClone(DESCRIBE_OK));
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.verdict, 'possible_finding');
    assert.equal(json.findings[0].x, 16); // centre 30 - width 28/2
    assert.match(json.uncertainty, /not a diagnosis/i);
  });
});

test('nothing_detected passes through with empty findings', async () => {
  const provider = stubProvider(async () => structuredClone(NOTHING_OK));
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'student' }));
    const json = await res.json();
    assert.equal(json.verdict, 'nothing_detected');
    assert.deepEqual(json.findings, []);
  });
});

test('invalid provider output is rejected with 502, not passed to the app', async () => {
  const bad = structuredClone(DESCRIBE_OK);
  bad.findings[0].width = 0; // non-positive highlight size
  const provider = stubProvider(async () => bad);
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'invalid_provider_response');
  });
});

test('breast mammography: detection, description, nothing-detected, class rules', async () => {
  const breastDetect = {
    detectedType: 'breast_mammography', imageKind: null, confidence: 'high',
    message: 'Screening mammogram, MLO view.',
  };
  const breastDescribe = {
    verdict: 'possible_finding',
    summary: 'One area may be worth a closer look.',
    modalityView: 'Screening mammogram, single MLO view.',
    visibleStructures: ['Breast tissue', 'Pectoral muscle edge'],
    notableFeatures: ['A cluster of tiny bright specks.'],
    closestClass: 'Benign Calcification',
    uncertainty: 'Single view only; cannot assess the whole breast.',
    findings: [{
      id: 'f1', title: 'Possible cluster of bright specks', location: 'Upper breast tissue',
      appearance: 'Cluster of calcification-like bright specks.',
      closestClass: 'benign calcification', confidence: 'low',
      x: 42, y: 30, width: 18, height: 16,
    }],
  };
  let seenDetectPrompt = '';
  let seenDescribePrompt = '';
  const provider = stubProvider(async ({ prompt }) => {
    if (prompt.includes('Classify this image')) { seenDetectPrompt = prompt; return breastDetect; }
    seenDescribePrompt = prompt;
    return structuredClone(breastDescribe);
  });
  await withServer({ provider }, async (base) => {
    let res = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'breast_mammography' }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), breastDetect);
    assert.match(seenDetectPrompt, /breast_mammography/);

    res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'breast_mammography', style: 'plain' }));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.closestClass, 'benign calcification'); // case-normalised
    assert.equal(json.findings[0].closestClass, 'benign calcification');
    assert.match(json.uncertainty, /not a diagnosis/i);
    assert.match(seenDescribePrompt, /CBIS-DDSM/);
    assert.match(seenDescribePrompt, /Never state or imply that cancer is present or absent/);
    assert.match(seenDescribePrompt, /no "normal" class/);
  });

  // Nothing detected on a mammogram: CBIS-DDSM has no "normal" class,
  // so closestClass must be "uncertain"; "normal"/bare "benign" rejected.
  const nothing = {
    ...breastDescribe, verdict: 'nothing_detected', notableFeatures: [],
    closestClass: 'uncertain', findings: [],
  };
  assert.equal(validateDescription(structuredClone(nothing), 'breast_mammography').verdict,
    'nothing_detected');
  assert.throws(
    () => validateDescription({ ...nothing, closestClass: 'normal' }, 'breast_mammography'),
    /not a Kaggle class/,
  );
  assert.throws(
    () => validateDescription({ ...nothing, closestClass: 'benign' }, 'breast_mammography'),
    /not a Kaggle class/,
  );
});

test('unknown Kaggle class is rejected; case variants are normalised', () => {
  assert.throws(
    () => validateDescription({ ...DESCRIBE_OK, closestClass: 'banana' }, 'kidney_ct'),
    /not a Kaggle class/,
  );
  const ok = validateDescription(
    { ...structuredClone(DESCRIBE_OK), closestClass: 'CYST' }, 'kidney_ct');
  assert.equal(ok.closestClass, 'cyst');
});

test('rejects wrong mime type, mismatched magic bytes and bad enums with 400', async () => {
  const provider = stubProvider(async () => DETECT_OK);
  await withServer({ provider }, async (base) => {
    let res = await post(base, '/v1/detect-scan-type',
      pngBody({ mimeType: 'image/gif', selectedType: 'chest_xray' }));
    assert.equal(res.status, 400);

    res = await post(base, '/v1/detect-scan-type',
      pngBody({ mimeType: 'image/jpeg', selectedType: 'chest_xray' })); // PNG bytes, JPEG claim
    assert.equal(res.status, 400);

    res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'poetic' }));
    assert.equal(res.status, 400);
  });
});

test('oversized image returns 413', async () => {
  const provider = stubProvider(async () => DETECT_OK);
  await withServer({ provider, configOverrides: { maxImageBytes: 10 } }, async (base) => {
    const res = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'chest_xray' }));
    assert.equal(res.status, 413);
  });
});

test('JPEG EXIF segment is stripped before the provider sees the image', async () => {
  let seen = null;
  const provider = stubProvider(async ({ imageBuffer }) => { seen = imageBuffer; return DETECT_OK; });
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/detect-scan-type', {
      imageBase64: jpegWithExif().toString('base64'),
      fileName: 'photo.jpg',
      mimeType: 'image/jpeg',
      selectedType: 'brain_mri',
    });
    assert.equal(res.status, 200);
    assert.equal(seen.includes(Buffer.from('SECRET-GPS-DATA')), false);
    assert.equal(seen[0], 0xff);
    assert.equal(seen[1], 0xd8);
  });
});

test('PNG text chunks are stripped', () => {
  const textData = Buffer.from('Comment\0SECRET', 'latin1');
  const chunk = Buffer.alloc(12 + textData.length);
  chunk.writeUInt32BE(textData.length, 0);
  chunk.write('tEXt', 4, 'ascii');
  textData.copy(chunk, 8);
  const withText = Buffer.concat([PNG_1X1.subarray(0, 33), chunk, PNG_1X1.subarray(33)]);
  const stripped = decodeAndStripImage(withText.toString('base64'), 'image/png', 1024 * 1024);
  assert.equal(stripped.includes(Buffer.from('SECRET')), false);
});

test('CORS preflight and rate limiting', async () => {
  const provider = stubProvider(async () => DETECT_OK);
  await withServer({ provider, configOverrides: { rateLimitPerMinute: 1 } }, async (base) => {
    const preflight = await fetch(`${base}/v1/describe-scan`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

    const first = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'chest_xray' }));
    assert.equal(first.status, 200);
    const second = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'chest_xray' }));
    assert.equal(second.status, 429);
  });
});

test('unconfigured provider returns a clear 503', async () => {
  const provider = createVisionProvider(
    { apiKey: '', model: '', baseUrl: 'https://api.openai.com/v1', timeoutMs: 1000, responseFormat: 'json_object' },
    async () => { throw new Error('must not be called'); },
  );
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'chest_xray' }));
    assert.equal(res.status, 503);
    assert.match((await res.json()).error.message, /VISION_API_KEY/);
  });
});

test('OpenAI-compatible provider shape: auth header, image_url, JSON parsing', async () => {
  let seenUrl; let seenInit;
  const fakeFetch = async (url, init) => {
    seenUrl = url; seenInit = init;
    return {
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(DETECT_OK) } }] }),
    };
  };
  const provider = createVisionProvider(
    { apiKey: 'test-key-not-real', model: 'test-vision-model', baseUrl: 'https://provider.example/v1', timeoutMs: 1000, responseFormat: 'json_object' },
    fakeFetch,
  );
  const result = await provider.callVision({
    prompt: 'classify', imageBuffer: PNG_1X1, mimeType: 'image/png',
  });
  assert.deepEqual(result, DETECT_OK);
  assert.equal(seenUrl, 'https://provider.example/v1/chat/completions');
  assert.equal(seenInit.headers.Authorization, 'Bearer test-key-not-real');
  const sent = JSON.parse(seenInit.body);
  assert.equal(sent.model, 'test-vision-model');
  assert.match(sent.messages[1].content[1].image_url.url, /^data:image\/png;base64,/);
  assert.equal(JSON.stringify(sent).includes('scan.png'), false);
});

test('Irish (ga): prompts ask for Irish, safety sentence appended in Irish, bad language rejected', async () => {
  const prompts = [];
  const provider = stubProvider(async ({ prompt }) => {
    prompts.push(prompt);
    return prompt.includes('Classify this image') ? DETECT_OK : structuredClone(DESCRIBE_OK);
  });
  await withServer({ provider }, async (base) => {
    let res = await post(base, '/v1/detect-scan-type',
      pngBody({ selectedType: 'chest_xray', language: 'ga' }));
    assert.equal(res.status, 200);

    res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain', language: 'ga' }));
    assert.equal(res.status, 200);
    const json = await res.json();
    // Model uncertainty had no not-a-diagnosis wording, so the Irish
    // safety sentence must have been appended.
    assert.match(json.uncertainty, /ní diagnóis é/);
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.match(prompt, /in Irish \(Gaeilge\)/);
      assert.match(prompt, /Kaggle class labels exactly as specified, in English/);
    }

    res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain', language: 'fr' }));
    assert.equal(res.status, 400);
  });
});

test('ultrasound and other_medical: detection, description, class rules', async () => {
  const detectResults = {
    ultrasound: {
      detectedType: 'ultrasound', imageKind: null, confidence: 'high',
      message: 'Grainy ultrasound image.',
    },
    other_medical: {
      detectedType: 'other_medical', confidence: 'medium',
      message: 'A dental X-ray image.',
    },
  };
  const ultrasoundDescribe = {
    verdict: 'possible_finding',
    summary: 'One darker round area may be worth a closer look.',
    modalityView: 'Ultrasound still frame, appears to show breast tissue.',
    visibleStructures: ['Grainy soft tissue'],
    notableFeatures: ['A round darker area.'],
    closestClass: 'Benign',
    uncertainty: 'Single still frame; a live ultrasound examination cannot be replaced by one image.',
    findings: [{
      id: 'f1', title: 'Possible darker round area', location: 'Centre of the image',
      appearance: 'Round, darker area in grainy tissue.',
      closestClass: 'uncertain', confidence: 'low',
      x: 38, y: 34, width: 24, height: 26,
    }],
  };
  const otherDescribe = {
    verdict: 'nothing_detected',
    summary: 'This appears to be a dental X-ray. No obvious worrying area spotted in this prototype description.',
    modalityView: 'Appears to be a dental (panoramic) X-ray image.',
    visibleStructures: ['Teeth', 'Jaw bone'],
    notableFeatures: [],
    closestClass: 'uncertain',
    uncertainty: 'Single image only; generic category with no dataset classes.',
    findings: [],
  };
  const prompts = [];
  let describeQueue = [ultrasoundDescribe, otherDescribe];
  const provider = stubProvider(async ({ prompt }) => {
    prompts.push(prompt);
    if (prompt.includes('Classify this image')) return detectResults.ultrasound;
    return structuredClone(describeQueue.shift());
  });
  await withServer({ provider }, async (base) => {
    // Detection prompt must offer both new types and the other_medical fallback.
    let res = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'ultrasound' }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), detectResults.ultrasound);
    assert.match(prompts[0], /"ultrasound" \(ultrasound\/sonogram image/);
    assert.match(prompts[0], /"other_medical"/);
    assert.match(prompts[0], /choose "other_medical" rather than forcing a wrong type/);

    // Ultrasound description: BUSI class case-normalised, safety wording added.
    res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'ultrasound', style: 'plain' }));
    assert.equal(res.status, 200);
    let json = await res.json();
    assert.equal(json.closestClass, 'benign');
    assert.equal(json.findings[0].closestClass, 'uncertain');
    assert.match(json.uncertainty, /not a diagnosis/i);
    assert.match(prompts[1], /BUSI/);
    assert.match(prompts[1], /Never state or imply|never state or imply that cancer is present or absent/);

    // Other medical image: nothing-detected with closestClass "uncertain".
    res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'other_medical', style: 'plain', language: 'pl' }));
    assert.equal(res.status, 200);
    json = await res.json();
    assert.equal(json.verdict, 'nothing_detected');
    assert.equal(json.closestClass, 'uncertain');
    assert.deepEqual(json.findings, []);
    assert.match(json.uncertainty, /nie jest diagnozą/);
    assert.match(prompts[2], /first state plainly what the image appears/);
    assert.match(prompts[2], /closestClass must always be "uncertain"/);
    assert.match(prompts[2], /do not invent findings/);
  });

  // Class rules: ultrasound accepts BUSI classes only; other_medical
  // accepts only "uncertain" (no invented dataset class).
  const usNothing = {
    ...ultrasoundDescribe, verdict: 'nothing_detected', notableFeatures: [],
    closestClass: 'normal', findings: [],
  };
  assert.equal(validateDescription(structuredClone(usNothing), 'ultrasound').closestClass, 'normal');
  assert.throws(
    () => validateDescription({ ...usNothing, closestClass: 'cyst' }, 'ultrasound'),
    /not a Kaggle class/,
  );
  assert.equal(validateDescription(structuredClone(otherDescribe), 'other_medical').verdict,
    'nothing_detected');
  assert.throws(
    () => validateDescription({ ...otherDescribe, closestClass: 'normal' }, 'other_medical'),
    /not a Kaggle class/,
  );
  // A clearly non-medical image in the generic category: plain not_a_scan.
  const notMedical = {
    ...otherDescribe, verdict: 'not_a_scan',
    summary: 'This does not appear to be a medical image.',
  };
  assert.equal(validateDescription(structuredClone(notMedical), 'other_medical').verdict, 'not_a_scan');
});

test('liver CT / liver ultrasound / pancreas CT: detection, description, class rules', async () => {
  const prompts = [];
  const replies = [
    { detectedType: 'liver_ct', imageKind: 'Liver CT', confidence: 'high', message: 'Axial CT slice through the liver.' },
    { detectedType: 'liver_ultrasound', imageKind: 'Liver ultrasound', confidence: 'medium', message: 'B-mode ultrasound of the liver.' },
    { detectedType: 'pancreas_ct', imageKind: 'Pancreas CT', confidence: 'medium', message: 'Axial CT slice through the pancreas.' },
  ];
  const provider = stubProvider(async ({ prompt }) => { prompts.push(prompt); return replies.shift(); });
  await withServer({ provider }, async (base) => {
    for (const [selectedType, expected] of [
      ['other_medical', 'liver_ct'],
      ['ultrasound', 'liver_ultrasound'],
      ['kidney_ct', 'pancreas_ct'],
    ]) {
      const res = await post(base, '/v1/detect-scan-type', pngBody({ selectedType }));
      assert.equal(res.status, 200);
      assert.equal((await res.json()).detectedType, expected);
    }
    // Detect prompt must teach the abdominal-CT / liver-USG distinctions.
    assert.match(prompts[0], /"liver_ct"/);
    assert.match(prompts[0], /"liver_ultrasound"/);
    assert.match(prompts[0], /"pancreas_ct"/);
    assert.match(prompts[0], /general abdominal CT slice/);
    assert.match(prompts[0], /breast or other ultrasound without that liver appearance is "ultrasound"/);
    // Live 2026-12-22 evening: pancreas mass called kidney_ct, fatty
    // liver USG called generic ultrasound with kidney marked as cyst.
    assert.match(prompts[0], /FIRST identify which organs are present/);
    assert.match(prompts[0], /Kidneys merely being visible does NOT make it kidney_ct/);
    assert.match(prompts[0], /large focal mass sits in the pancreatic region/);
    assert.match(prompts[0], /hepatorenal contrast/);
    assert.match(prompts[0], /normal kidney, not a cyst or mass/);
  });

  // Describe prompts carry the category rules + shared discipline rules.
  const liverCtPrompt = buildDescribePrompt('liver_ct', 'plain');
  assert.match(liverCtPrompt, /LiTS Liver Tumor Segmentation/);
  assert.match(liverCtPrompt, /normal \| tumour \| uncertain/);
  assert.match(liverCtPrompt, /single axial slice; it cannot show the whole organ/);
  assert.match(liverCtPrompt, /Never state or imply that cancer is present or absent/);
  const liverUsgPrompt = buildDescribePrompt('liver_ultrasound', 'plain');
  assert.match(liverUsgPrompt, /fatty liver ultrasound/);
  assert.match(liverUsgPrompt, /normal \| fatty \| uncertain/);
  assert.match(liverUsgPrompt, /never a fatty-liver or cancer determination/);
  const pancreasPrompt = buildDescribePrompt('pancreas_ct', 'plain');
  assert.match(pancreasPrompt, /jayaprakashpondy\/pancreatic-ct-images/);
  assert.match(pancreasPrompt, /normal \| tumour \| uncertain/);
  for (const prompt of [liverCtPrompt, liverUsgPrompt, pancreasPrompt]) {
    assert.match(prompt, /Findings discipline/);
    assert.match(prompt, /Never list normal anatomy as a finding/);
    assert.match(prompt, /No reassurance wording/);
    assert.match(prompt, /10x10 grid/);
    assert.match(prompt, /taller-than-wide ellipse/);
    assert.match(prompt, /patient RIGHT organ/);
    assert.match(prompt, /Panoramic dental X-ray convention/);
    assert.match(prompt, /merely being visible, clearly visible or outlined is NOT a finding/);
  }
  // Abdominal CT describe: systematic organ check + vessel cross-sections.
  for (const prompt of [liverCtPrompt, pancreasPrompt, buildDescribePrompt('kidney_ct', 'plain')]) {
    assert.match(prompt, /systematically inspect every abdominal organ/);
    assert.match(prompt, /large focal mass .* MUST be a finding/);
    assert.match(prompt, /blood vessels seen in cross-section/);
  }
  assert.match(liverUsgPrompt, /never mark the kidney as a cyst or finding/);
  assert.match(buildDescribePrompt('ultrasound', 'plain'), /never mark it as a cyst, mass or finding/);
  // Sensitivity (live 2026-12-22 on gpt-4o: pancreatic tail mass and
  // bright fatty liver both missed as nothing_detected).
  for (const prompt of [liverCtPrompt, liverUsgPrompt, pancreasPrompt]) {
    assert.match(prompt, /possible finding with low confidence is better than missing a large focal/);
    assert.match(prompt, /Do NOT default to "nothing_detected" out of caution/);
    assert.match(prompt, /asymmetry in size, density or brightness, or contour/);
    assert.match(prompt, /normal anatomy, vessel cross-sections and merely-visible structures are still not findings/);
  }
  for (const prompt of [liverCtPrompt, pancreasPrompt, buildDescribePrompt('kidney_ct', 'plain')]) {
    assert.match(prompt, /contour bulge or local enlargement/);
    assert.match(prompt, /especially in the pancreas head, body or tail/);
    assert.match(prompt, /Do not dismiss such an area as stomach or bowel/);
  }
  assert.match(liverUsgPrompt, /clearly brighter than the kidney cortex, that brightness difference MUST be a finding/);
  assert.match(liverUsgPrompt, /never return "nothing_detected" while the liver is clearly brighter than the kidney/);
  assert.match(buildDescribePrompt('ultrasound', 'plain'), /mark the brighter liver itself as a finding/);

  // Class allow-lists per new category.
  const base = {
    verdict: 'possible_finding', imageKind: 'Liver CT',
    summary: 'One focal area may be worth a closer look.',
    modalityView: 'Axial CT slice through the liver.',
    visibleStructures: ['Liver', 'Vertebral body'], notableFeatures: [],
    closestClass: 'tumour', uncertainty: 'Single slice only.',
    findings: [{
      id: 'f1', title: 'Possible focal area of different density',
      location: 'On the left side of the image, within the liver',
      appearance: 'A local area of different density.',
      closestClass: 'uncertain', confidence: 'low',
      x: 40, y: 40, width: 20, height: 18,
    }],
  };
  assert.equal(validateDescription(structuredClone(base), 'liver_ct').closestClass, 'tumour');
  assert.equal(validateDescription(structuredClone(base), 'pancreas_ct').closestClass, 'tumour');
  assert.throws(
    () => validateDescription({ ...structuredClone(base), closestClass: 'fatty' }, 'liver_ct'),
    /not a Kaggle class/,
  );
  const fatty = { ...structuredClone(base), imageKind: 'Liver ultrasound', closestClass: 'fatty' };
  fatty.findings[0].closestClass = 'fatty';
  assert.equal(validateDescription(fatty, 'liver_ultrasound').closestClass, 'fatty');
  assert.throws(
    () => validateDescription({ ...structuredClone(base), closestClass: 'cyst' }, 'pancreas_ct'),
    /not a Kaggle class/,
  );
});

test('findings discipline: normal anatomy / reassurance wording rejected for repair', () => {
  const ok = structuredClone(DESCRIBE_OK);
  // Kidney retest 2026-12-22: aorta listed as a worrying finding.
  const aorta = structuredClone(ok);
  aorta.findings = [{
    id: 'f1', title: 'Aorta', location: 'Center of the image',
    appearance: 'The aorta is visible as a tubular structure in the midline, with normal appearance.',
    closestClass: 'uncertain', confidence: 'high', x: 50, y: 40, width: 12, height: 12,
  }];
  assert.throws(() => validateDescription(aorta, 'kidney_ct'), /normal anatomical structure|describes itself as normal/);
  // A finding that calls itself unremarkable is not a finding.
  const smooth = structuredClone(ok);
  smooth.findings[0].title = 'Inner lining texture';
  smooth.findings[0].appearance = 'The inner lining appears smooth, indicating normal and possibly abnormal areas.';
  smooth.closestClass = 'uncertain';
  smooth.findings[0].closestClass = 'uncertain';
  assert.throws(() => validateDescription(smooth, 'other_medical'), /describes itself as normal/);
  // Chest retest 2026-12-22: reassuring summary wording.
  const reassuring = {
    ...structuredClone(NOTHING_OK),
    summary: 'The lungs look clear with normal heart size and this does not suggest any signs of pneumonia.',
  };
  assert.throws(() => validateDescription(reassuring, 'chest_xray'), /reassurance wording/);
  // The disciplined nothing-detected wording passes.
  assert.equal(validateDescription(structuredClone(NOTHING_OK), 'kidney_ct').verdict, 'nothing_detected');
  // A genuine finding mentioning surrounding normal tissue still passes.
  const genuine = structuredClone(ok);
  genuine.findings[0].appearance = 'Round, lower-density area differing from the surrounding kidney tissue.';
  assert.equal(validateDescription(genuine, 'kidney_ct').verdict, 'possible_finding');
  // Hand X-ray 2026-12-22: visible-only findings name no abnormality.
  const wrist = structuredClone(ok);
  wrist.findings = [{
    id: 'f1', title: 'Wrist joint', location: 'Wrist area',
    appearance: 'The wrist joint appears to be clearly visible, with the carpal bones outlined.',
    closestClass: 'uncertain', confidence: 'low', x: 50, y: 70, width: 14, height: 14,
  }];
  wrist.closestClass = 'uncertain';
  assert.throws(() => validateDescription(wrist, 'other_medical'), /only says a structure is visible/);
  const wristPl = structuredClone(wrist);
  wristPl.findings[0].title = 'Staw nadgarstkowy';
  wristPl.findings[0].appearance = 'Staw nadgarstkowy jest wyraźnie widoczny.';
  assert.throws(() => validateDescription(wristPl, 'other_medical', 'pl'), /only says a structure is visible/);
  // A visible abnormality must still pass.
  const fracture = structuredClone(wrist);
  fracture.findings[0].title = 'Possible fracture line';
  fracture.findings[0].appearance = 'A dark fracture line is visible across the bone.';
  assert.equal(validateDescription(fracture, 'other_medical').verdict, 'possible_finding');
});

test('overlong provider prose is truncated to caps, not rejected (Polish dental case)', () => {
  // Regression: live Polish other_medical dental description 502'd with
  // "summary must be a non-empty string (max 1200 chars)".
  const sentence = 'Na zdjęciu widać zęby oraz kość żuchwy i szczęki w projekcji panoramicznej. ';
  const finding = (i) => ({
    id: `f${i}`, title: `Możliwa zmiana ${i} `.repeat(20),
    location: 'Okolica zęba trzonowego po stronie lewej '.repeat(10),
    appearance: 'Ciemniejszy obszar o nieregularnym kształcie '.repeat(30),
    closestClass: 'uncertain', confidence: 'low',
    x: 10, y: 10, width: 20, height: 20,
  });
  const overlong = {
    verdict: 'possible_finding',
    summary: sentence.repeat(40), // ~3000 chars
    modalityView: 'Zdjęcie panoramiczne zębów. '.repeat(60),
    visibleStructures: Array.from({ length: 20 }, (_, i) => `Struktura ${i} `.repeat(60)),
    notableFeatures: Array.from({ length: 15 }, () => 'Cecha warta bliższego obejrzenia '.repeat(30)),
    closestClass: 'uncertain',
    uncertainty: 'Jedno zdjęcie nie wystarcza do pełnej oceny. '.repeat(50),
    findings: Array.from({ length: 11 }, (_, i) => finding(i + 1)),
  };
  const json = validateDescription(overlong, 'other_medical', 'pl');
  assert.ok(json.summary.length <= 1200, `summary ${json.summary.length}`);
  assert.ok(json.summary.length > 600);
  assert.ok(json.modalityView.length <= 800);
  assert.equal(json.visibleStructures.length, 12);
  assert.ok(json.visibleStructures.every((s) => s.length <= 500));
  assert.equal(json.notableFeatures.length, 12);
  assert.ok(json.notableFeatures.every((s) => s.length <= 500));
  assert.equal(json.findings.length, 8);
  for (const f of json.findings) {
    assert.ok(f.title.length <= 160);
    assert.ok(f.location.length <= 240);
    assert.ok(f.appearance.length <= 600);
    assert.equal(f.closestClass, 'uncertain');
  }
  // Safety sentence still appended, and the total stays within the cap.
  assert.ok(json.uncertainty.length <= 1200, `uncertainty ${json.uncertainty.length}`);
  assert.match(json.uncertainty, /nie jest diagnozą/);
  assert.equal(json.verdict, 'possible_finding');

  // Detection message is truncated too.
  const detect = validateDetectResult({
    detectedType: 'other_medical', confidence: 'high', message: sentence.repeat(20),
  });
  assert.ok(detect.message.length <= 500);

  // Truncation prefers a sentence boundary and never splits code points.
  assert.equal(truncateText('Krótkie zdanie.', 1200), 'Krótkie zdanie.');
  const cut = truncateText(`${'A'.repeat(90)}. ${'B'.repeat(90)}`, 100);
  assert.equal(cut, `${'A'.repeat(90)}.`);
  const emoji = truncateText('😀'.repeat(50), 10);
  assert.ok(Array.from(emoji).length <= 10);
});

test('safety validation still rejects after normalisation', () => {
  // Overlong/empty prose is normalised, but a disallowed class or bad
  // coordinates must still be rejected (the server then repair-retries).
  assert.throws(
    () => validateDescription({ ...DESCRIBE_OK, summary: 'x'.repeat(3000), closestClass: 'banana' }, 'kidney_ct'),
    /not a Kaggle class/,
  );
  const badCoords = structuredClone(DESCRIBE_OK);
  badCoords.summary = 'y'.repeat(3000);
  badCoords.findings[0].width = 0;
  assert.throws(() => validateDescription(badCoords, 'kidney_ct'), /positive percentages/);
  // Bad verdict enum still rejects.
  assert.throws(
    () => validateDescription({ ...DESCRIBE_OK, verdict: 'banana' }, 'kidney_ct'),
    /verdict must be one of/,
  );
});

test('empty/missing summary is rebuilt from the model output, not 502 (English dental case)', () => {
  // Regression: live English other_medical dental description 502'd with
  // "summary must be a non-empty string (max 1200 chars)" despite
  // truncation and one repair retry — the summary was empty/missing.
  const dental = {
    verdict: 'possible_finding',
    summary: '',
    modalityView: 'Panoramic dental X-ray showing upper and lower teeth.',
    visibleStructures: ['Teeth', 'Jaw bone'],
    notableFeatures: ['One tooth may be worth a closer look.'],
    closestClass: 'uncertain',
    uncertainty: 'Single image only.',
    findings: [{
      id: 'f1', title: 'Possible focal change', location: 'Lower right molar area',
      appearance: 'Darker area around the tooth root.', closestClass: 'uncertain',
      confidence: 'low', x: 60, y: 55, width: 15, height: 15,
    }],
  };
  // Empty summary -> modalityView (the model's own words).
  let json = validateDescription(structuredClone(dental), 'other_medical', 'en');
  assert.equal(json.summary, dental.modalityView);
  assert.equal(json.verdict, 'possible_finding');
  assert.equal(json.findings.length, 1);

  // Missing summary key entirely -> same recovery.
  const missing = structuredClone(dental);
  delete missing.summary;
  json = validateDescription(missing, 'other_medical', 'en');
  assert.equal(json.summary, dental.modalityView);

  // Whitespace / non-string summary and empty modalityView -> notable feature.
  json = validateDescription(
    { ...structuredClone(dental), summary: '   ', modalityView: null },
    'other_medical', 'en',
  );
  assert.equal(json.summary, dental.notableFeatures[0]);
  assert.ok(json.modalityView.length > 0);

  // No summary/modality/notable prose -> first finding's own text.
  json = validateDescription(
    { ...structuredClone(dental), summary: 42, modalityView: '', notableFeatures: [] },
    'other_medical', 'en',
  );
  assert.match(json.summary, /Possible focal change/);
  assert.match(json.summary, /Lower right molar area/);

  // No usable prose at all -> safe generic sentence in the requested
  // language, with list/uncertainty/class defaults and no invented finding.
  json = validateDescription(
    { verdict: 'nothing_detected' }, 'other_medical', 'pl',
  );
  assert.match(json.summary, /wyłącznie w celach edukacyjnych/);
  assert.ok(json.modalityView.length > 0);
  assert.deepEqual(json.visibleStructures, []);
  assert.deepEqual(json.notableFeatures, []);
  assert.equal(json.closestClass, 'uncertain');
  assert.deepEqual(json.findings, []);
  assert.match(json.uncertainty, /nie jest diagnozą/);
  assert.equal(json.verdict, 'nothing_detected');

  // Missing finding prose/id/confidence defaults label the model's own
  // highlight; coordinates and class rules are unchanged.
  const sparse = structuredClone(dental);
  sparse.findings = [{ x: 60, y: 55, width: 15, height: 15 }];
  json = validateDescription(sparse, 'other_medical', 'en');
  assert.equal(json.findings[0].id, 'f1');
  assert.equal(json.findings[0].confidence, 'low');
  assert.equal(json.findings[0].closestClass, 'uncertain');
  assert.ok(json.findings[0].title.length > 0);
  assert.ok(json.findings[0].location.length > 0);
  assert.ok(json.findings[0].appearance.length > 0);

  // Detect message/confidence defaults; detectedType enum still strict.
  const detect = validateDetectResult({ detectedType: 'other_medical' }, 'en');
  assert.equal(detect.confidence, 'low');
  assert.ok(detect.message.length > 0);
  assert.throws(
    () => validateDetectResult({ detectedType: 'banana', confidence: 'high', message: 'x' }),
    /detectedType must be one of/,
  );
});

test('invalid provider JSON gets a repair retry, then succeeds', async () => {
  const bad = structuredClone(DESCRIBE_OK);
  bad.findings[0].width = 0; // non-positive highlight size
  const prompts = [];
  const provider = stubProvider(async ({ prompt }) => {
    prompts.push(prompt);
    return prompts.length === 1 ? structuredClone(bad) : structuredClone(DESCRIBE_OK);
  });
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).verdict, 'possible_finding');
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /Your previous reply was rejected/);
    assert.match(prompts[1], /positive percentages/);
  });
});

test('double-invalid provider JSON succeeds on the second repair retry', async () => {
  // Regression: live 502 persisted after a single repair retry. Two
  // invalid replies followed by a valid one must now succeed (3 calls).
  const badClass = structuredClone(DESCRIBE_OK);
  badClass.closestClass = 'banana';
  const badCoords = structuredClone(DESCRIBE_OK);
  badCoords.findings[0].width = 0; // non-positive highlight size
  const replies = [badClass, badCoords, structuredClone(DESCRIBE_OK)];
  const prompts = [];
  const provider = stubProvider(async ({ prompt }) => {
    prompts.push(prompt);
    return structuredClone(replies[prompts.length - 1]);
  });
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).verdict, 'possible_finding');
    assert.equal(prompts.length, 3);
    assert.match(prompts[1], /Your previous reply was rejected/);
    assert.match(prompts[1], /not a Kaggle class/);
    assert.match(prompts[2], /Your previous reply was rejected/);
    assert.match(prompts[2], /positive percentages/);
    assert.match(prompts[2], /summary and imageKind/);
  });
});

test('repair retries that stay invalid return 502 after three calls', async () => {
  const bad = structuredClone(DESCRIBE_OK);
  bad.closestClass = 'banana';
  let calls = 0;
  const provider = stubProvider(async () => { calls += 1; return structuredClone(bad); });
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'invalid_provider_response');
    assert.equal(calls, 3);
  });
});

test('ellipse centre is converted to top-left and oversized ellipses are clamped, not rejected', () => {
  // Live tests 2026-12-22: ellipses were systematically offset (the model
  // answers with the centre), and a hand X-ray analysis failed outright
  // because one ellipse was 40% tall. Centre -> top-left conversion and
  // clamping to 35% around the centre replace rejection.
  const centred = structuredClone(DESCRIBE_OK);
  centred.findings[0] = { ...centred.findings[0], x: 62, y: 58, width: 12, height: 10 };
  const f = validateDescription(centred, 'kidney_ct').findings[0];
  assert.equal(f.x, 56); // 62 - 12/2
  assert.equal(f.y, 53); // 58 - 10/2
  assert.equal(f.width, 12);
  assert.equal(f.height, 10);

  const tall = structuredClone(DESCRIBE_OK);
  tall.findings[0] = { ...tall.findings[0], x: 30, y: 55, width: 20, height: 40 };
  const clamped = validateDescription(tall, 'kidney_ct').findings[0];
  assert.equal(clamped.height, 35);
  assert.equal(clamped.y, 37.5); // centre 55 kept, 55 - 35/2

  const huge = structuredClone(DESCRIBE_OK);
  huge.findings[0] = { ...huge.findings[0], x: 95, y: 5, width: 80, height: 45 };
  const inImage = validateDescription(huge, 'kidney_ct').findings[0];
  assert.ok(inImage.width <= 35 && inImage.height <= 35);
  assert.ok(inImage.x >= 0 && inImage.y >= 0);
  assert.ok(inImage.x + inImage.width <= 100 && inImage.y + inImage.height <= 100);

  // A medical imageKind with verdict not_a_scan is contradictory and
  // must reject for repair (live panoramic dental X-ray, 2026-12-22).
  assert.throws(
    () => validateDescription(
      { ...structuredClone(DESCRIBE_OK), verdict: 'not_a_scan', imageKind: 'Panoramic dental X-ray', closestClass: 'uncertain', findings: [] },
      'other_medical',
    ),
    /contradicts imageKind/,
  );
  // A truly non-medical image names no medical kind and passes.
  assert.equal(
    validateDescription(
      { ...structuredClone(DESCRIBE_OK), verdict: 'not_a_scan', imageKind: 'Photo of a cat', closestClass: 'uncertain', findings: [] },
      'other_medical',
    ).verdict,
    'not_a_scan',
  );

  // imageKind passes through for the result heading; missing becomes null.
  assert.equal(validateDescription(structuredClone(DESCRIBE_OK), 'kidney_ct').imageKind, 'Kidney CT');
  const noKind = structuredClone(DESCRIBE_OK);
  delete noKind.imageKind;
  assert.equal(validateDescription(noKind, 'kidney_ct').imageKind, null);
  assert.equal(
    validateDetectResult({ detectedType: 'other_medical', imageKind: 'Endoscopy', confidence: 'high', message: 'x' }).imageKind,
    'Endoscopy',
  );

  // The prompt itself must demand centre coordinates, tight ellipses,
  // matching sides and the image kind/method name.
  const prompt = buildDescribePrompt('other_medical', 'plain', 'pl');
  assert.match(prompt, /x and y are the CENTRE of the highlight ellipse/);
  assert.match(prompt, /surround the whole visible feature/);
  assert.match(prompt, /typically each be only 5-25 percent/);
  assert.match(prompt, /must NEVER exceed 35 percent/);
  assert.match(prompt, /left side of the image is usually the patient right side/);
  assert.match(prompt, /imageKind/);
});

test('provider transport errors are not repair-retried', async () => {
  let calls = 0;
  const provider = stubProvider(async () => {
    calls += 1;
    throw new HttpError(504, 'provider_timeout', 'Vision provider timed out. Please try again.');
  });
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 504);
    assert.equal(calls, 1);
  });
});

test('root serves the full RSR web app and its assets, no external CDN', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /RSR Radiology Screen Reader/);
    assert.match(html, /Select language/);
    assert.match(html, /Choose a photo/);
    assert.match(html, /Take a photo/);
    assert.match(html, /external AI provider \(OpenAI\)/);
    assert.match(html, /href="\/privacy"/);
    assert.match(html, /\/v1\/detect-scan-type/);
    assert.match(html, /\/v1\/describe-scan/);
    assert.match(html, /Liver CT/);
    assert.match(html, /TK wątroby/);
    assert.match(html, /Ultrafhuaim ae/);
    assert.match(html, /Pancreas CT/);
    assert.match(html, /Nothing detected/);
    assert.match(html, /Nic nie wykryto/);
    assert.match(html, /Níor braitheadh aon rud/);
    assert.equal(/https?:\/\/(?!rsr-backend)/.test(
      html.replace(/https:\/\/rsr-backend[^"'\s]*/g, '')
        .replaceAll('http://www.w3.org/2000/svg', '')), false); // SVG namespace, never fetched
    for (const asset of ['/logo-cross.png', '/icon-row-pink.png']) {
      const assetRes = await fetch(`${base}${asset}`);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers.get('content-type'), /image\/png/);
      assert.ok((await assetRes.arrayBuffer()).byteLength > 1000);
    }
    const postRes = await post(base, '/', {});
    assert.equal(postRes.status, 405);
  });
});

test('daily analysis limit caps describe calls with clear 429, detect not counted', async () => {
  let providerCalls = 0;
  const provider = stubProvider(async ({ prompt }) => {
    providerCalls += 1;
    return prompt.includes('Classify this image') ? DETECT_OK : structuredClone(DESCRIBE_OK);
  });
  await withServer({ provider, configOverrides: { dailyAnalysisLimit: 2 } }, async (base) => {
    // Detect calls do not consume the daily analysis budget.
    for (let i = 0; i < 3; i += 1) {
      const res = await post(base, '/v1/detect-scan-type', pngBody({ selectedType: 'brain_mri' }));
      assert.equal(res.status, 200);
    }
    for (let i = 0; i < 2; i += 1) {
      const res = await post(base, '/v1/describe-scan', pngBody({ scanType: 'kidney_ct', style: 'plain' }));
      assert.equal(res.status, 200);
    }
    const callsBefore = providerCalls;
    const res = await post(base, '/v1/describe-scan', pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 429);
    const json = await res.json();
    assert.equal(json.error.code, 'daily_limit_reached');
    assert.match(json.error.message, /daily limit/i);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    assert.equal(providerCalls, callsBefore); // blocked before provider: no cost
  });
});

test('DAILY_ANALYSIS_LIMIT env: default 50, configurable, 0 blocks all', async () => {
  assert.equal(configFromEnv({}).dailyAnalysisLimit, 50);
  assert.equal(configFromEnv({ DAILY_ANALYSIS_LIMIT: '7' }).dailyAnalysisLimit, 7);
  assert.equal(configFromEnv({ DAILY_ANALYSIS_LIMIT: '0' }).dailyAnalysisLimit, 0);
  assert.equal(configFromEnv({ DAILY_ANALYSIS_LIMIT: 'junk' }).dailyAnalysisLimit, 50);
  const provider = stubProvider(async () => structuredClone(DESCRIBE_OK));
  await withServer({ provider, configOverrides: { dailyAnalysisLimit: 0 } }, async (base) => {
    const res = await post(base, '/v1/describe-scan', pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, 'daily_limit_reached');
  });
});

test('glucose extraction validation: strict shape, conversion, plausibility flag', () => {
  const ok = validateGlucoseExtract({ readings: [
    { date: '2026-12-20', time: '07:30', value: 132, unit: 'mg/dl', context: 'fasting', confidence: 'high', name: 'Jan Kowalski' },
    { date: null, time: null, value: '7,4', unit: 'mmol/l', context: 'after_meal', confidence: 'low' },
    { date: '2026-12-20', time: '21:00', value: 900, unit: 'mg/dl' },
  ] });
  assert.equal(ok.readings.length, 3);
  assert.equal(ok.readings[0].valueMgDl, 132);
  assert.equal(ok.readings[0].plausible, true);
  assert.equal('name' in ok.readings[0], false); // personal data has no field
  assert.ok(Math.abs(ok.readings[1].valueMgDl - 133.3) < 0.2); // 7.4 mmol/l
  assert.equal(ok.readings[2].plausible, false); // flagged, not rejected
  assert.equal(ok.readings[2].context, 'other');
  assert.equal(ok.readings[2].confidence, 'low');
  assert.deepEqual(validateGlucoseExtract({ readings: [] }), { readings: [] });
  for (const bad of [
    { readings: [{ value: -5, unit: 'mg/dl' }] },
    { readings: [{ value: 120, unit: 'g/l' }] },
    { readings: [{ value: 120, unit: 'mg/dl', context: 'night' }] },
    { readings: [{ value: 120, unit: 'mg/dl', date: '2026-02-30' }] },
    { readings: [{ value: 120, unit: 'mg/dl', time: '25:00' }] },
    { readings: Array.from({ length: 101 }, () => ({ value: 120, unit: 'mg/dl' })) },
    { readings: 'nope' },
    {},
  ]) {
    assert.throws(() => validateGlucoseExtract(bad), /invalid|must|at most|not a real/i);
  }
  const prompt = buildGlucoseExtractPrompt('pl');
  assert.match(prompt, /Never invent a value/);
  assert.match(prompt, /Ignore and never return names, personal data/);
  assert.match(prompt, /na czczo/);
  assert.match(prompt, /no medical advice/);
});

test('extract-glucose endpoint: data URL, daily limit shared with describe', async () => {
  let seenPrompt = '';
  const provider = stubProvider(async ({ prompt }) => {
    seenPrompt = prompt;
    if (prompt.includes('glucose')) {
      return { readings: [{ date: '2026-12-20', time: '07:30', value: 132, unit: 'mg/dl', context: 'fasting', confidence: 'high' }] };
    }
    return structuredClone(DESCRIBE_OK);
  });
  await withServer({ provider, configOverrides: { dailyAnalysisLimit: 2 } }, async (base) => {
    const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
    let res = await post(base, '/v1/extract-glucose', { imageDataUrl: dataUrl, language: 'pl' });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.readings[0].value, 132);
    assert.match(seenPrompt, /Transcribe ONLY the glucose readings/);
    // Base64 envelope (mobile) also works and consumes the second slot.
    res = await post(base, '/v1/extract-glucose', pngBody({ language: 'en' }));
    assert.equal(res.status, 200);
    // Daily cap now reached: describe is blocked too, before the provider.
    res = await post(base, '/v1/describe-scan', pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, 'daily_limit_reached');
    // Bad data URL and unexpected fields are rejected.
    res = await post(base, '/v1/extract-glucose', { imageDataUrl: 'data:text/plain;base64,AAAA' });
    assert.equal(res.status, 400);
    assert.throws(
      () => validateClientRequest({ imageDataUrl: dataUrl, scanType: 'kidney_ct' }, 'glucose'),
      /Unexpected field/,
    );
  });
});

test('glucose pattern logic: conversion and local summary, no verdict', () => {
  assert.ok(Math.abs(glucoseLogic.toMgDl(10, 'mmol/l') - 180.1559) < 0.001);
  assert.equal(glucoseLogic.formatValue(180.1559, 'mmol/l'), '10.0');
  assert.equal(glucoseLogic.formatValue(132.4, 'mg/dl'), '132');
  assert.equal(glucoseLogic.isPlausibleMgDl(19), false);
  assert.equal(glucoseLogic.isPlausibleMgDl(600), true);
  const readings = [
    { date: '2026-12-20', time: '07:30', valueMgDl: 150, context: 'fasting' },
    { date: '2026-12-21', time: '07:15', valueMgDl: 160, context: 'fasting' },
    { date: '2026-12-21', time: '13:00', valueMgDl: 190, context: 'after_meal' },
    { date: '2026-12-21', time: '21:00', valueMgDl: 65, context: 'evening' },
  ];
  const sum = glucoseLogic.summariseGlucose(readings, { lowMgDl: 70, highMgDl: 140 });
  assert.equal(sum.count, 4);
  assert.equal(sum.morning.count, 2);
  assert.equal(sum.morning.averageMgDl, 155);
  assert.equal(sum.morning.range.above, 2);
  assert.equal(sum.afterMeal.range.above, 1);
  assert.deepEqual(
    { below: sum.range.below, within: sum.range.within, above: sum.range.above },
    { below: 1, within: 0, above: 3 },
  );
  const noTarget = glucoseLogic.summariseGlucose(readings, {});
  assert.equal(noTarget.range, null);
  assert.equal(glucoseLogic.summariseGlucose([], {}).count, 0);
});

test('web app contains the test-results module in EN/PL/GA', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /Test results/);
    assert.match(html, /Wyniki badań/);
    assert.match(html, /Torthaí tástála/);
    assert.match(html, /\/v1\/extract-glucose/);
    assert.match(html, /rsr-glucose-readings-v1/);
    assert.match(html, /nothing is saved until you confirm/);
    assert.match(html, /nic nie zapisze się bez twojego potwierdzenia/);
    const js = await fetch(`${base}/glucose.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /summariseGlucose/);
  });
});

test('blood pressure extraction validation: strict shape, plausibility flag', () => {
  const ok = validateBloodPressureExtract({ readings: [
    { date: '2026-12-20', time: '07:30', systolic: 128, diastolic: 82, pulse: 64, context: 'morning', arm: 'left', confidence: 'high', name: 'Jan Kowalski' },
    { date: null, time: null, systolic: '145', diastolic: 95, context: 'evening' },
    { date: '2026-12-20', time: '21:00', systolic: 300, diastolic: 40, pulse: 250 },
    { date: '2026-12-20', time: '22:00', systolic: 90, diastolic: 110 },
  ] });
  assert.equal(ok.readings.length, 4);
  assert.equal(ok.readings[0].plausible, true);
  assert.equal('name' in ok.readings[0], false); // personal data has no field
  assert.equal(ok.readings[1].systolic, 145);
  assert.equal(ok.readings[1].pulse, null);
  assert.equal(ok.readings[1].arm, 'unknown');
  assert.equal(ok.readings[2].plausible, false); // flagged, not rejected
  assert.equal(ok.readings[2].context, 'other');
  assert.equal(ok.readings[3].plausible, false); // upper must exceed lower
  assert.deepEqual(validateBloodPressureExtract({ readings: [] }), { readings: [] });
  for (const bad of [
    { readings: [{ systolic: -5, diastolic: 80 }] },
    { readings: [{ systolic: 120 }] },
    { readings: [{ systolic: 120, diastolic: 80, context: 'night' }] },
    { readings: [{ systolic: 120, diastolic: 80, arm: 'both' }] },
    { readings: [{ systolic: 120, diastolic: 80, date: '2026-02-30' }] },
    { readings: [{ systolic: 120, diastolic: 80, time: '25:00' }] },
    { readings: Array.from({ length: 101 }, () => ({ systolic: 120, diastolic: 80 })) },
    { readings: 'nope' },
    {},
  ]) {
    assert.throws(() => validateBloodPressureExtract(bad), /invalid|must|at most|not a real/i);
  }
  const prompt = buildBloodPressureExtractPrompt('pl');
  assert.match(prompt, /Never invent a value/);
  assert.match(prompt, /Ignore and never return names, personal data/);
  assert.match(prompt, /przed lekiem/);
  assert.match(prompt, /no medical advice/);
});

test('extract-blood-pressure endpoint: data URL, daily limit shared', async () => {
  let seenPrompt = '';
  const provider = stubProvider(async ({ prompt }) => {
    seenPrompt = prompt;
    if (prompt.includes('blood pressure')) {
      return { readings: [{ date: '2026-12-20', time: '07:30', systolic: 128, diastolic: 82, pulse: 64, context: 'morning', arm: 'left', confidence: 'high' }] };
    }
    return structuredClone(DESCRIBE_OK);
  });
  await withServer({ provider, configOverrides: { dailyAnalysisLimit: 2 } }, async (base) => {
    const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
    let res = await post(base, '/v1/extract-blood-pressure', { imageDataUrl: dataUrl, language: 'pl' });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.readings[0].systolic, 128);
    assert.match(seenPrompt, /Transcribe ONLY the blood pressure readings/);
    res = await post(base, '/v1/extract-blood-pressure', pngBody({ language: 'en' }));
    assert.equal(res.status, 200);
    res = await post(base, '/v1/describe-scan', pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, 'daily_limit_reached');
    res = await post(base, '/v1/extract-blood-pressure', { imageDataUrl: 'data:text/plain;base64,AAAA' });
    assert.equal(res.status, 400);
    assert.throws(
      () => validateClientRequest({ imageDataUrl: dataUrl, scanType: 'kidney_ct' }, 'blood_pressure'),
      /Unexpected field/,
    );
  });
});


test('medications extraction validation: transcription only, personal data stripped', () => {
  const ok = validateMedicationsExtract({ medications: [
    { name: 'Metformin', doseText: '500 mg, 1 tabletka rano i wieczorem', times: [],
      frequency: 'daily', days: [1], intervalDays: 9, startDate: null, stock: 60,
      confidence: 'high', patientName: 'Jan Kowalski', doctor: 'Dr X' },
    { name: 'Witamina D', doseText: '1 kapsułka', times: ['08:00', '08:00'],
      frequency: 'weekly', days: [3, 3, 9], intervalDays: 1, startDate: '2026-12-24',
      stock: null, confidence: 'low' },
    { name: 'X', doseText: '', times: [], frequency: 'every_n_days', days: [],
      intervalDays: 3, startDate: null, stock: '30', confidence: 'medium' },
  ] });
  assert.equal(ok.medications[0].stock, 60);
  assert.deepEqual(ok.medications[0].days, []); // daily: days dropped
  assert.equal(ok.medications[0].intervalDays, 1);
  assert.equal('patientName' in ok.medications[0], false);
  assert.equal('doctor' in ok.medications[0], false);
  assert.deepEqual(ok.medications[1].times, ['08:00']);
  assert.deepEqual(ok.medications[1].days, [3]);
  assert.equal(ok.medications[1].stock, null);
  assert.equal(ok.medications[2].intervalDays, 3);
  assert.equal(ok.medications[2].stock, 30);
  assert.equal(ok.medications[0].durationDays, null);
  const dur = validateMedicationsExtract({ medications: [
    { name: 'APAP', doseText: '1 tabletka', times: ['08:00', '20:00'],
      frequency: 'daily', days: [], intervalDays: 1, startDate: null,
      stock: null, durationDays: 7, endDate: null, confidence: 'high' }] });
  assert.equal(dur.medications[0].durationDays, 7);
  assert.equal(dur.medications[0].endDate, null);
  assert.deepEqual(validateMedicationsExtract({ medications: [] }),
      { medications: [], appointments: [], glucoseReadings: [], bpReadings: [] });
  for (const bad of [
    { medications: [{ name: '', times: [], frequency: 'daily' }] },
    { medications: [{ name: 'X', times: ['25:00'], frequency: 'daily' }] },
    { medications: [{ name: 'X', times: [], frequency: 'hourly' }] },
    { medications: [{ name: 'X', times: [], frequency: 'every_n_days', intervalDays: 0 }] },
    { medications: [{ name: 'X', times: [], frequency: 'daily', stock: -1 }] },
    { medications: Array.from({ length: 51 }, () => ({ name: 'X', times: [], frequency: 'daily' })) },
  ]) {
    assert.throws(() => validateMedicationsExtract(bad), /must|at most/i);
  }
  const prompt = buildMedicationsExtractPrompt('pl');
  assert.match(prompt, /Transcribe ONLY the/);
  assert.match(prompt, /Never invent a medication, dose, time, frequency or quantity/);
  assert.match(prompt, /raz w tygodniu/);
  assert.match(prompt, /no medical advice/);
});

test('extract-medications endpoint: data URL, daily limit shared', async () => {
  let seenPrompt = '';
  const provider = stubProvider(async ({ prompt }) => {
    seenPrompt = prompt;
    if (prompt.includes('doctor recommendations')) {
      return { medications: [{ name: 'Metformin', doseText: '500 mg, 1 tabletka rano i wieczorem',
        times: [], frequency: 'daily', days: [], intervalDays: 1, startDate: null,
        stock: 60, confidence: 'high' }] };
    }
    return structuredClone(DESCRIBE_OK);
  });
  await withServer({ provider, configOverrides: { dailyAnalysisLimit: 2 } }, async (base) => {
    const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
    let res = await post(base, '/v1/extract-medications', { imageDataUrl: dataUrl, language: 'pl' });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.medications[0].name, 'Metformin');
    assert.match(seenPrompt, /Transcribe ONLY the/);
    // Base64 envelope (mobile) also works and consumes the second slot.
    res = await post(base, '/v1/extract-medications', pngBody({ language: 'en' }));
    assert.equal(res.status, 200);
    // Daily cap now reached: describe is blocked too.
    res = await post(base, '/v1/describe-scan', pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, 'daily_limit_reached');
    res = await post(base, '/v1/extract-medications', { imageDataUrl: 'data:text/plain;base64,AAAA' });
    assert.equal(res.status, 400);
    assert.throws(
      () => validateClientRequest({ imageDataUrl: dataUrl, scanType: 'kidney_ct' }, 'medications'),
      /Unexpected field/,
    );
    // Web UI: consent-gated photo, confirmation table, calendar wording.
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /\/v1\/extract-medications/);
    assert.match(html, /Zdjęcie zaleceń lekarza/);
    assert.match(html, /Potwierdź i dodaj do kalendarza/);
    assert.match(html, /r-med-consent/);
    const privacy = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacy, /doctor recommendations or a prescription note/);
  });
});

test('blood pressure pattern logic: local summary, no verdict', () => {
  assert.equal(bpLogic.isPlausible(128, 82, 64), true);
  assert.equal(bpLogic.isPlausible(300, 82, 64), false);
  assert.equal(bpLogic.isPlausible(90, 110, null), false);
  const readings = [
    { date: '2026-12-20', time: '07:30', systolic: 142, diastolic: 90, pulse: 70, context: 'morning' },
    { date: '2026-12-21', time: '07:15', systolic: 138, diastolic: 88, pulse: 66, context: 'morning' },
    { date: '2026-12-21', time: '20:00', systolic: 128, diastolic: 82, pulse: 62, context: 'evening' },
    { date: '2026-12-22', time: '20:30', systolic: 124, diastolic: 80, context: 'evening' },
  ];
  const sum = bpLogic.summariseBloodPressure(readings, { systolic: 135, diastolic: 85 });
  assert.equal(sum.count, 4);
  assert.equal(sum.averageSystolic, 133);
  assert.equal(sum.morning.count, 2);
  assert.equal(sum.morning.averageSystolic, 140);
  assert.equal(sum.evening.averageSystolic, 126);
  assert.equal(sum.above.above, 2);
  assert.equal(sum.morningAbove.above, 2);
  assert.equal(sum.eveningAbove.above, 0);
  assert.equal(sum.systolicSpread, 18);
  assert.equal(bpLogic.summariseBloodPressure(readings, {}).above, null);
  assert.equal(bpLogic.summariseBloodPressure([], {}).count, 0);
});

test('web app contains the blood pressure tab in EN/PL/GA', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /Blood pressure/);
    assert.match(html, /Ciśnienie krwi/);
    assert.match(html, /Brú fola/);
    assert.match(html, /\/v1\/extract-blood-pressure/);
    assert.match(html, /rsr-blood-pressure-readings-v1/);
    const js = await fetch(`${base}/blood-pressure.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /summariseBloodPressure/);
  });
});

test('glucose named patterns: dawn, rebound, post-meal, lows, variability, trend', () => {
  const target = { lowMgDl: 70, highMgDl: 140 };
  const dawnSeries = [];
  for (let i = 0; i < 4; i += 1) {
    dawnSeries.push({ date: `2026-12-1${i}`, time: '21:00', valueMgDl: 110, context: 'evening' });
    dawnSeries.push({ date: `2026-12-1${i + 1}`, time: '07:00', valueMgDl: 155, context: 'fasting' });
  }
  let p = glucoseLogic.summariseGlucose(dawnSeries, target).patterns;
  assert.equal(p.dawn.detected, true);
  assert.equal(p.dawn.risePairs, 4);
  assert.equal(p.rebound.detected, false);
  assert.equal(p.highFasting.detected, true);
  assert.equal(p.timeInRange.detected, true);
  assert.equal(p.rangePercents.abovePercent, 50);

  const reboundSeries = [];
  for (let i = 0; i < 3; i += 1) {
    reboundSeries.push({ date: `2026-12-1${i}`, time: '22:30', valueMgDl: 58, context: 'evening' });
    reboundSeries.push({ date: `2026-12-1${i + 1}`, time: '07:00', valueMgDl: 175, context: 'fasting' });
  }
  p = glucoseLogic.summariseGlucose(reboundSeries, target).patterns;
  assert.equal(p.rebound.detected, true);
  assert.equal(p.dawn.detected, false); // low-evening pairs excluded from dawn
  assert.equal(p.lows.detected, true);
  assert.equal(p.lows.morningOrNightCount, 3);

  const mealSeries = [];
  for (let i = 0; i < 3; i += 1) {
    mealSeries.push({ date: `2026-12-1${i}`, time: '07:00', valueMgDl: 105, context: 'fasting' });
    mealSeries.push({ date: `2026-12-1${i}`, time: '09:00', valueMgDl: 205, context: 'after_meal' });
    mealSeries.push({ date: `2026-12-1${i}`, time: '13:00', valueMgDl: 62, context: 'other' });
    mealSeries.push({ date: `2026-12-1${i}`, time: '19:00', valueMgDl: 150, context: 'after_meal' });
  }
  p = glucoseLogic.summariseGlucose(mealSeries, target).patterns;
  assert.equal(p.postMeal.detected, true);
  assert.equal(p.breakfast.detected, true);
  assert.equal(p.delayedLow.detected, true);
  assert.equal(p.delayedLow.count, 3);

  const flatSeries = [];
  for (let i = 0; i < 3; i += 1) {
    flatSeries.push({ date: `2026-12-1${i}`, time: '21:00', valueMgDl: 118, context: 'evening' });
    flatSeries.push({ date: `2026-12-1${i + 1}`, time: '07:00', valueMgDl: 126, context: 'fasting' });
  }
  p = glucoseLogic.summariseGlucose(flatSeries, target).patterns;
  assert.equal(p.flatOvernight.detected, true);
  assert.equal(p.dawn.detected, false);

  // Variability + rising trend + weekend over two weeks.
  const trendSeries = [];
  for (let i = 0; i < 14; i += 1) {
    const date = new Date(Date.UTC(2026, 11, 7 + i)).toISOString().slice(0, 10);
    trendSeries.push({ date, time: '07:00', valueMgDl: i < 7 ? 80 : 200, context: 'fasting' });
  }
  p = glucoseLogic.summariseGlucose(trendSeries, target).patterns;
  assert.equal(p.trend.detected, true);
  assert.equal(p.trend.direction, 'rising');
  assert.equal(p.variability.detected, true);

  const weekendSeries = [
    { date: '2026-12-19', time: '12:00', valueMgDl: 190, context: 'other' }, // Sat
    { date: '2026-12-20', time: '12:00', valueMgDl: 195, context: 'other' }, // Sun
    { date: '2026-12-26', time: '12:00', valueMgDl: 185, context: 'other' }, // Sat
    { date: '2026-12-21', time: '12:00', valueMgDl: 120, context: 'other' },
    { date: '2026-12-22', time: '12:00', valueMgDl: 118, context: 'other' },
    { date: '2026-12-23', time: '12:00', valueMgDl: 122, context: 'other' },
  ];
  p = glucoseLogic.summariseGlucose(weekendSeries, target).patterns;
  assert.equal(p.weekend.detected, true);

  // Insufficient data: nothing claimed from one or two readings.
  p = glucoseLogic.summariseGlucose(
    [{ date: '2026-12-20', time: '07:00', valueMgDl: 300, context: 'fasting' }], target).patterns;
  assert.equal(p.dawn.detected, false);
  assert.equal(p.dawn.insufficientData, true);
  assert.equal(p.postMeal.detected, false);
  assert.equal(p.variability.detected, false);
  assert.equal(p.trend.detected, false);
  assert.equal(p.highFasting.detected, false);
  const empty = glucoseLogic.summariseGlucose([], {}).patterns;
  assert.equal(empty.dawn.pairs, 0);
  assert.equal(empty.timeInRange.percent, null);
});

test('blood pressure named patterns: surge, pulse pressure, pulse, arm, nocturnal', () => {
  const target = { systolic: 135, diastolic: 85 };
  const series = [];
  for (let i = 0; i < 4; i += 1) {
    series.push({ date: `2026-12-1${i}`, time: '07:30', systolic: 152, diastolic: 80, pulse: 104, context: 'morning', arm: 'left' });
    series.push({ date: `2026-12-1${i}`, time: '20:30', systolic: 128, diastolic: 80, pulse: 72, context: 'evening', arm: 'right' });
  }
  let p = bpLogic.summariseBloodPressure(series, target).patterns;
  assert.equal(p.morningSurge.detected, true);
  assert.equal(p.pulsePressure.detected, true); // morning PP 70
  assert.equal(p.highPulse.detected, true);
  assert.equal(p.armDifference.detected, true);
  assert.equal(p.bpLoad.detected, true);
  assert.equal(p.bpLoad.percent, 50);
  assert.equal(p.isolatedSystolic.detected, false); // 4 of 8, not majority
  assert.equal(p.nocturnal.detected, false); // no night readings

  const nightSeries = [];
  for (let i = 0; i < 3; i += 1) {
    nightSeries.push({ date: `2026-12-1${i}`, time: '02:30', systolic: 118, diastolic: 72, context: 'other' });
    nightSeries.push({ date: `2026-12-1${i}`, time: '10:00', systolic: 140, diastolic: 86, context: 'other' });
  }
  p = bpLogic.summariseBloodPressure(nightSeries, target).patterns;
  assert.equal(p.nocturnal.detected, true);
  assert.equal(p.nocturnal.kind, 'dipping');

  const reverseSeries = nightSeries.map((r) => (r.time === '02:30'
    ? { ...r, systolic: 150 } : r));
  p = bpLogic.summariseBloodPressure(reverseSeries, target).patterns;
  assert.equal(p.nocturnal.kind, 'reverse');

  // First reading higher than repeats, day-to-day variability, weekend.
  const sessionSeries = [];
  const days = ['2026-12-19', '2026-12-20', '2026-12-26', '2026-12-21', '2026-12-22'];
  const firsts = [160, 158, 162, 130, 128];
  days.forEach((date, i) => {
    sessionSeries.push({ date, time: '08:00', systolic: firsts[i], diastolic: 84, context: 'morning' });
    sessionSeries.push({ date, time: '08:05', systolic: firsts[i] - 16, diastolic: 82, context: 'morning' });
  });
  p = bpLogic.summariseBloodPressure(sessionSeries, target).patterns;
  assert.equal(p.firstReading.detected, true);
  assert.equal(p.dayToDay.detected, true);
  assert.equal(p.weekend.detected, true);

  const isolated = [];
  for (let i = 0; i < 4; i += 1) {
    isolated.push({ date: `2026-12-1${i}`, time: '09:00', systolic: 150, diastolic: 78, context: 'morning' });
  }
  p = bpLogic.summariseBloodPressure(isolated, target).patterns;
  assert.equal(p.isolatedSystolic.detected, true);

  // Insufficient data guards.
  p = bpLogic.summariseBloodPressure(
    [{ date: '2026-12-20', time: '07:30', systolic: 180, diastolic: 90, pulse: 120, context: 'morning', arm: 'left' }],
    target).patterns;
  assert.equal(p.morningSurge.detected, false);
  assert.equal(p.highPulse.detected, false);
  assert.equal(p.armDifference.detected, false);
  assert.equal(p.nocturnal.detected, false);
  assert.equal(bpLogic.summariseBloodPressure([], {}).patterns.bpLoad.percent, null);
});

test('WebP images accepted, EXIF/XMP chunks stripped, flags cleared', () => {
  function chunk(type, data) {
    const buf = Buffer.alloc(8 + data.length + (data.length % 2));
    buf.write(type, 0, 'ascii');
    buf.writeUInt32LE(data.length, 4);
    data.copy(buf, 8);
    return buf;
  }
  const vp8xData = Buffer.alloc(10);
  vp8xData[0] = 0x08 | 0x04; // EXIF + XMP flags
  const body = Buffer.concat([
    chunk('VP8X', vp8xData),
    chunk('EXIF', Buffer.from('SECRET-GPS-DATA')),
    chunk('XMP ', Buffer.from('<x:xmpmeta>SECRET</x:xmpmeta>')),
    chunk('VP8 ', Buffer.from([0x10, 0x00, 0x00])),
  ]);
  const webp = Buffer.concat([
    Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), body,
  ]);
  webp.writeUInt32LE(4 + body.length, 4);
  const stripped = decodeAndStripImage(webp.toString('base64'), 'image/webp', 1024 * 1024);
  assert.equal(stripped.includes(Buffer.from('SECRET')), false);
  assert.equal(stripped.toString('ascii', 0, 4), 'RIFF');
  assert.equal(stripped.readUInt32LE(4), stripped.length - 8);
  assert.equal(stripped[20] & (0x08 | 0x04), 0); // VP8X flags cleared
  // Validation accepts webp envelope and data URL (scan + extraction).
  const ok = validateClientRequest(
    { imageBase64: webp.toString('base64'), mimeType: 'image/webp', selectedType: 'other_medical' },
    'detect');
  assert.equal(ok.mimeType, 'image/webp');
  const okUrl = validateClientRequest(
    { imageDataUrl: `data:image/webp;base64,${webp.toString('base64')}`, language: 'pl' },
    'glucose');
  assert.equal(okUrl.mimeType, 'image/webp');
  assert.throws(
    () => decodeAndStripImage(Buffer.from('not a webp').toString('base64'), 'image/webp', 1024),
    /does not look like a WebP/,
  );
  assert.throws(
    () => validateClientRequest(
      { imageBase64: 'AAAA', mimeType: 'image/gif', selectedType: 'other_medical' }, 'detect'),
    /image\/webp are supported/,
  );
});

test('glucose morning-high education: night shapes and insufficient overnight data', () => {
  const target = { lowMgDl: 70, highMgDl: 140 };
  const nights = (nightReadings, waking) => {
    const series = [];
    for (let i = 0; i < 3; i += 1) {
      nightReadings.forEach(([time, valueMgDl]) => series.push(
        { date: `2026-12-1${i + 1}`, time, valueMgDl, context: 'other' }));
      series.push({ date: `2026-12-1${i + 1}`, time: '07:00', valueMgDl: waking, context: 'fasting' });
    }
    return glucoseLogic.summariseGlucose(series, target).patterns.morningHigh;
  };
  // Night low then high waking -> rebound shape.
  let m = nights([['02:30', 55], ['05:00', 90]], 175);
  assert.equal(m.reboundNightDetected, true);
  assert.equal(m.dawnRiseNightDetected, false);
  assert.equal(m.showEducation, true);
  // Gradual rise 04:00-06:00 to waking, no low -> dawn shape.
  m = nights([['00:00', 105], ['02:30', 108], ['05:00', 118]], 160);
  assert.equal(m.dawnRiseNightDetected, true);
  assert.equal(m.reboundNightDetected, false);
  // High all night -> insufficient basal possibility shape.
  m = nights([['00:00', 165], ['02:30', 170], ['05:00', 168]], 172);
  assert.equal(m.highAllNightDetected, true);
  assert.equal(m.dawnRiseNightDetected, false);
  // Repeated high waking, no night readings -> education + schedule hint.
  m = glucoseLogic.summariseGlucose([
    { date: '2026-12-10', time: '07:00', valueMgDl: 170, context: 'fasting' },
    { date: '2026-12-11', time: '07:00', valueMgDl: 165, context: 'fasting' },
  ], target).patterns.morningHigh;
  assert.equal(m.showEducation, true);
  assert.equal(m.insufficientOvernightData, true);
  assert.equal(m.classifiedNights, 0);
  // Single high morning / normal mornings -> no education box.
  m = glucoseLogic.summariseGlucose(
    [{ date: '2026-12-10', time: '07:00', valueMgDl: 300, context: 'fasting' }], target)
    .patterns.morningHigh;
  assert.equal(m.showEducation, false);
  m = nights([['02:30', 100], ['05:00', 105]], 112);
  assert.equal(m.showEducation, false);
});

test('glucose extra patterns: foot-on-floor, pizza, delayed rise, tags', () => {
  const target = { lowMgDl: 70, highMgDl: 140 };
  const series = [];
  for (let i = 0; i < 3; i += 1) {
    const d = `2026-12-1${i}`;
    // Foot-on-the-floor: waking in range, rise before food.
    series.push({ date: d, time: '07:00', valueMgDl: 110, context: 'fasting' });
    series.push({ date: d, time: '08:30', valueMgDl: 165, context: 'other' });
    // Pizza effect with fatty-meal tag.
    series.push({ date: d, time: '13:00', valueMgDl: 210, context: 'after_meal', tags: ['fatty_meal'] });
    series.push({ date: d, time: '15:00', valueMgDl: 150, context: 'other' });
    series.push({ date: d, time: '17:30', valueMgDl: 205, context: 'other' });
    // Delayed low after exercise; night low after alcohol.
    series.push({ date: d, time: '18:00', valueMgDl: 130, context: 'other', tags: ['exercise'] });
    series.push({ date: d, time: '23:00', valueMgDl: 60, context: 'evening', tags: ['alcohol'] });
    series.push({ date: `2026-12-1${i + 1}`, time: '03:00', valueMgDl: 58, context: 'other' });
  }
  let p = glucoseLogic.summariseGlucose(series, target).patterns;
  assert.equal(p.footOnFloor.detected, true);
  assert.equal(p.pizzaEffect.detected, true);
  assert.equal(p.pizzaEffect.fattyMealCount, 3);
  assert.equal(p.exerciseLow.detected, true);
  assert.equal(p.alcoholLow.detected, true);

  // Delayed post-meal rise without an early high.
  const delayed = [];
  for (let i = 0; i < 2; i += 1) {
    delayed.push({ date: `2026-12-2${i}`, time: '13:00', valueMgDl: 125, context: 'after_meal' });
    delayed.push({ date: `2026-12-2${i}`, time: '17:00', valueMgDl: 195, context: 'other' });
  }
  p = glucoseLogic.summariseGlucose(delayed, target).patterns;
  assert.equal(p.delayedMealRise.detected, true);
  assert.equal(p.pizzaEffect.detected, false);

  // Tag comparisons need >=3 tagged and >=3 untagged.
  const tagged = [];
  for (let i = 0; i < 3; i += 1) {
    tagged.push({ date: `2026-12-1${i}`, time: '16:00', valueMgDl: 200, context: 'other', tags: ['steroid', 'illness', 'period', 'night_shift'] });
    tagged.push({ date: `2026-12-1${i}`, time: '16:30', valueMgDl: 120, context: 'other' });
  }
  p = glucoseLogic.summariseGlucose(tagged, target).patterns;
  assert.equal(p.steroid.detected, true);
  assert.equal(p.illness.detected, true);
  assert.equal(p.period.detected, true);
  assert.equal(p.nightShift.detected, true);
  // No tags -> no tag patterns claimed.
  p = glucoseLogic.summariseGlucose(tagged.map(({ tags, ...r }) => r), target).patterns;
  assert.equal(p.steroid.detected, false);
  assert.equal(p.exerciseLow.detected, false);
});

test('glucose extract tags: known tags survive, unknown dropped, prompt cues', () => {
  const out = validateGlucoseExtract({ readings: [{
    date: '2026-12-20', time: '07:30', value: 132, unit: 'mg/dl',
    context: 'fasting', tags: ['exercise', 'exercise', 'bogus', 'alcohol'],
    confidence: 'high', name: 'Secret Person',
  }] });
  assert.deepEqual(out.readings[0].tags, ['exercise', 'alcohol']);
  assert.equal('name' in out.readings[0], false);
  const prompt = buildGlucoseExtractPrompt('pl');
  for (const cue of ['wysiłek', 'alkohol', 'choroba', 'steryd', 'tłusty posiłek',
    'miesiączka', 'nocna zmiana', 'zmiana miejsca wkłucia']) {
    assert.match(prompt, new RegExp(cue));
  }
});

test('web app contains morning-high education and tag wording EN/PL/GA', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['dawn phenomenon', 'efekt brzasku', 'éirí gréine',
      'Somogyi', 'lipohypertrophy', 'lipohipertrofię', 'foot-on-the-floor',
      'pizza effect', 'efektem pizzy', 'Wysiłek', 'Nocna zmiana',
      '02:00–03:00', '04:00–06:00', 'CGM']) {
      assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    }
    const js = await (await fetch(`${base}/glucose.js`)).text();
    assert.match(js, /morningHigh/);
    assert.match(js, /footOnFloor/);
  });
});

test('weekly comparison: ISO weeks, deltas, sparse weeks, glucose and BP', () => {
  // 2026-12-21 is a Monday; 2026-12-20 (Sunday) belongs to the week before.
  assert.equal(glucoseLogic.weekStartOf('2026-12-21'), '2026-12-21');
  assert.equal(glucoseLogic.weekStartOf('2026-12-22'), '2026-12-21');
  assert.equal(glucoseLogic.weekStartOf('2026-12-20'), '2026-12-14');
  const g = (date, time, valueMgDl, context) => ({ date, time, valueMgDl, context });
  const series = [
    g('2026-12-21', '07:00', 160, 'fasting'),
    g('2026-12-22', '07:00', 150, 'fasting'),
    g('2026-12-22', '20:00', 170, 'evening'),
    // week of 2026-12-28 skipped entirely (no readings)
    g('2027-01-05', '07:00', 140, 'fasting'),
    g('2027-01-06', '20:00', 136, 'evening'),
  ];
  const weeks = glucoseLogic.weeklyGlucose(series, { lowMgDl: 70, highMgDl: 160 });
  assert.equal(weeks.length, 2);
  assert.equal(weeks[0].weekStart, '2026-12-21');
  assert.equal(weeks[0].weekEnd, '2026-12-27');
  assert.equal(weeks[0].count, 3);
  assert.equal(weeks[0].averageMgDl, 160);
  assert.equal(weeks[0].minMgDl, 150);
  assert.equal(weeks[0].maxMgDl, 170);
  assert.equal(weeks[0].timeInRangePercent, 67);
  assert.equal(weeks[0].morningAverageMgDl, 155);
  assert.equal(weeks[0].eveningAverageMgDl, 170);
  assert.equal(weeks[0].sparse, false);
  assert.equal(weeks[0].deltaAverageMgDl, null);
  assert.equal(weeks[1].weekStart, '2027-01-04');
  assert.equal(weeks[1].averageMgDl, 138);
  assert.equal(weeks[1].deltaAverageMgDl, -22);
  assert.equal(weeks[1].previousWeekStart, '2026-12-21');
  assert.equal(weeks[1].sparse, true);
  // Summary embeds weekly; no target -> time-in-range null.
  const sum = glucoseLogic.summariseGlucose(series, {});
  assert.equal(sum.weekly.length, 2);
  assert.equal(sum.weekly[0].timeInRangePercent, null);
  assert.deepEqual(glucoseLogic.weeklyGlucose([], {}), []);

  const b = (date, time, systolic, diastolic, pulse, context) =>
    ({ date, time, systolic, diastolic, pulse, context });
  const bpSeries = [
    b('2026-12-21', '07:00', 150, 95, 80, 'morning'),
    b('2026-12-22', '20:00', 140, 90, 76, 'evening'),
    b('2026-12-23', '07:00', 146, 92, null, 'morning'),
    b('2026-12-29', '07:00', 138, 86, 72, 'morning'),
    b('2026-12-30', '20:00', 134, 84, 70, 'evening'),
    b('2026-12-31', '07:00', 136, 85, 71, 'morning'),
  ];
  const bpWeeks = bpLogic.weeklyBloodPressure(bpSeries,
    { systolic: 135, diastolic: 85 });
  assert.equal(bpWeeks.length, 2);
  assert.equal(bpWeeks[0].count, 3);
  assert.ok(Math.abs(bpWeeks[0].averageSystolic - 145.333) < 0.01);
  assert.equal(bpWeeks[0].averagePulse, 78);
  assert.equal(bpWeeks[0].morningCount, 2);
  assert.equal(bpWeeks[0].eveningAverageSystolic, 140);
  assert.equal(bpWeeks[0].abovePercent, 100);
  assert.equal(bpWeeks[1].abovePercent, 67);
  assert.ok(Math.abs(bpWeeks[1].deltaSystolic - (136 - 145.333)) < 0.01);
  assert.ok(Math.abs(bpWeeks[1].deltaDiastolic - (85 - 92.333)) < 0.01);
  assert.equal(bpWeeks[1].sparse, false);
  assert.equal(bpLogic.summariseBloodPressure(bpSeries, {}).weekly.length, 2);
  assert.equal(bpLogic.weeklyBloodPressure(bpSeries, {})[0].abovePercent, null);
});

test('web app contains week-by-week comparison EN/PL/GA', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['Week by week', 'Tydzień po tygodniu',
      'Seachtain ar sheachtain', 'g-weekly-table', 'bp-weekly-table',
      'weeklyGlucose', 'weeklyBloodPressure', 'mało pomiarów']) {
      assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    }
  });
});

test('backup export/import roundtrip, dedupe, invalid file, CSV', () => {
  const data = {
    glucoseReadings: [
      { id: 'g1', date: '2026-12-18', time: '07:10', valueMgDl: 142,
        context: 'fasting', tags: ['exercise'], note: 'walk, "fast"' },
      { id: 'g2', date: '2026-12-18', time: '12:30', valueMgDl: 186,
        context: 'after_meal' },
    ],
    bpReadings: [
      { id: 'b1', date: '2026-12-18', time: '07:20', systolic: 138,
        diastolic: 86, pulse: 72, context: 'morning', arm: 'left' },
    ],
    glucoseSettings: { unit: 'mmol/l', targetLowMgDl: 70, targetHighMgDl: 180 },
    bpSettings: { targetSystolic: 135, targetDiastolic: 85 },
  };
  const backup = backupLogic.buildBackup(data, '2026-12-22T19:00:00.000Z');
  assert.equal(backup.app, 'rsr-test-results');
  const parsed = backupLogic.parseBackup(JSON.stringify(backup));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.skipped, 0);
  assert.deepEqual(parsed.backup.glucose.readings, data.glucoseReadings);
  assert.deepEqual(parsed.backup.bloodPressure.readings, data.bpReadings);
  assert.deepEqual(parsed.backup.glucose.settings, data.glucoseSettings);
  assert.deepEqual(parsed.backup.bloodPressure.settings, data.bpSettings);

  // Merge into identical current data: everything is a duplicate.
  const mergedSame = backupLogic.mergeBackup(data, parsed.backup);
  assert.equal(mergedSame.added, 0);
  assert.equal(mergedSame.duplicates, 3);
  // Merge with one new glucose reading (different id, same content = duplicate).
  const extra = backupLogic.buildBackup({
    ...data,
    glucoseReadings: [...data.glucoseReadings,
      { id: 'other-id', date: '2026-12-18', time: '07:10', valueMgDl: 142,
        context: 'fasting', tags: ['exercise'], note: 'walk, "fast"' },
      { id: 'g3', date: '2026-12-19', time: '07:05', valueMgDl: 138,
        context: 'fasting' }],
  });
  const merged = backupLogic.mergeBackup(data, extra);
  assert.equal(merged.added, 1);
  assert.equal(merged.duplicates, 4);
  assert.equal(merged.glucoseReadings.length, 3);

  // Invalid inputs are rejected with stable error codes, never thrown.
  assert.deepEqual(backupLogic.parseBackup('not json'),
    { ok: false, error: 'invalid_json' });
  assert.deepEqual(backupLogic.parseBackup('{"hello":1}'),
    { ok: false, error: 'not_backup' });
  assert.deepEqual(backupLogic.parseBackup(JSON.stringify(
    { ...backup, version: 99 })), { ok: false, error: 'unsupported_version' });
  // Invalid readings inside a valid backup are skipped and counted.
  const dirty = JSON.parse(JSON.stringify(backup));
  dirty.glucose.readings.push({ date: '2026-02-30', time: '07:00', valueMgDl: 100 });
  dirty.bloodPressure.readings.push({ date: '2026-12-18', time: '25:00',
    systolic: 120, diastolic: 80 });
  const parsedDirty = backupLogic.parseBackup(dirty);
  assert.equal(parsedDirty.ok, true);
  assert.equal(parsedDirty.skipped, 2);
  assert.equal(parsedDirty.backup.glucose.readings.length, 2);

  const gCsv = backupLogic.glucoseCsv(data.glucoseReadings, 'mmol/l');
  assert.match(gCsv, /^date,time,value,unit,value_mg_dl,context,tags,note\r\n/);
  assert.match(gCsv, /2026-12-18,07:10,7\.9,mmol\/l,142,fasting,exercise,"walk, ""fast"""/);
  const bpCsv = backupLogic.bloodPressureCsv(data.bpReadings);
  assert.match(bpCsv, /2026-12-18,07:20,138,86,72,morning,left,/);
});

test('web app contains backup export/import EN/PL/GA and serves backup.js', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['Backup copy of your readings', 'Kopia zapasowa pomiarów',
      'Cóip chúltaca de do léamha', 'g-export-json', 'bp-import-file',
      'rsr-test-results-backup-', '/backup.js']) {
      assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    }
    const js = await fetch(`${base}/backup.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /RSRBackup/);
  });
});

test('home screen shows X-Ray side and Ruthy health assistant entry with divider EN/PL/GA, single entry', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['and also', 'oraz', 'agus freisin',
      'Ruthy — health assistant: glucose, blood pressure and care routines', 'X-Ray — medical images',
      'Ruthy — asystentka zdrowia: cukier, ciśnienie i rutyny pielęgnacyjne', 'X-Ray — zdjęcia medyczne',
      'Ruthy — cúntóir sláinte: glúcós, brú fola agus gnáthaimh chúraim', 'X-Ray — íomhánna leighis',
      'Diary, reminders, medication calendar, appointments and care checks',
      'Dziennik, przypomnienia, kalendarz leków, wizyty i kontrole pielęgnacyjne',
      'Dialann, meabhrúcháin, féilire cógais, coinní agus seiceálacha cúraim',
      'also-divider', 'test-results-subtitle']) {
      assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    }
    assert.equal((html.match(/id="open-glucose"/g) || []).length, 1);
    // Teal frame around X-Ray section; pink '& Ruthy' smaller than '-ray',
    // second line under X-ray shifted right under '-ray', appearing after it.
    assert.match(html, /\.xray-frame \{[^}]*border:1\.5px solid #0ea6aa/);
    assert.ok(html.includes('<div class="logo-line">'));
    assert.ok(html.indexOf('class="ray"') < html.indexOf('class="ruthy-logo"'));
    assert.ok(html.includes('<span class="ruthy-logo">&amp; Ruthy</span>'));
    assert.match(html, /\.ruthy-logo \{[^}]*font-size:clamp\(24px,6vw,32px\)/); // smaller than '-ray' (44px)
    assert.match(html, /\.ruthy-logo \{[^}]*margin-top:-24px/);
    assert.match(html, /\.ruthy-logo \{[^}]*color:#f28bb4/);
    assert.match(html, /\.ruthy-logo \{[^}]*text-align:center/);
    assert.match(html, /@keyframes rsr-ruthy-logo \{[\s\S]*?transform:translate\(64px,0\)/); // shifted right, under '-ray'
    assert.match(html, /@keyframes rsr-ruthy-logo \{\s+0%,44% \{ opacity:0/);
    assert.ok(html.includes('/icon-row-pink.png'));
    // Stacked layout (not side by side): logo/title, X-Ray heading, consent,
    // choose/take photo, divider, Ruthy button below, then history/report.
    const order = ['RSR Radiology Screen Reader', 'class="xray-frame"', 'id="xray-side"', 'id="consent"',
      'id="choose"', 'id="take"', 'id="also-divider"', 'id="open-glucose"',
      'id="open-history"', 'id="open-report"'];
    const positions = order.map((marker) => html.indexOf(marker));
    assert.ok(positions.every((pos) => pos >= 0), 'home order marker missing');
    assert.deepEqual([...positions].sort((a, b) => a - b), positions,
      'home sections must be stacked in order with Ruthy below the photo buttons');
    // Approved blood-drop icon (pink drop, teal pulse) left of the label,
    // decorative; language switching updates only the label span.
    assert.ok(html.includes('M36 8 C36 8 18 30 18 44 a18 18 0 0 0 36 0 C54 30 36 8 36 8Z'));
    assert.ok(html.includes('M25 45 h8 l3-7 4 12 3-5 h6'));
    assert.match(html, /id="open-glucose"><svg[^>]*aria-hidden="true"/);
    assert.ok(html.includes("id=\"open-glucose-label\""));
    assert.ok(html.includes("$('open-glucose-label').textContent = s.testResultsHome;"));
    // Language selector uses native names consistently.
    assert.match(html, /<option value="en">English<\/option>/);
    assert.match(html, /<option value="pl">Polski<\/option>/);
    assert.match(html, /<option value="ga">Gaeilge<\/option>/);
    assert.doesNotMatch(html, /<option value="pl">Polish<\/option>/);
    // Photo buttons stay consent-gated; test-results entry is not disabled.
    assert.match(html, /id="choose" disabled/);
    assert.match(html, /id="take" disabled/);
    assert.doesNotMatch(html, /id="open-glucose" disabled/);
  });
});

test('report validation: description required, photo needs explicit consent', () => {
  assert.throws(() => validateReportRequest({ description: '  ' }),
    (e) => e instanceof HttpError && e.code === 'invalid_report');
  assert.throws(() => validateReportRequest({ description: 'Broken', contactEmail: 'nope' }),
    (e) => e.code === 'invalid_report');
  const photo = { imageBase64: PNG_1X1.toString('base64'), mimeType: 'image/png' };
  assert.throws(() => validateReportRequest({ description: 'Broken', photo }),
    (e) => e.code === 'consent_required' && e.status === 400);
  assert.throws(() => validateReportRequest({ description: 'Broken', photo, consent: false }),
    (e) => e.code === 'consent_required');
  const ok = validateReportRequest({ description: 'Broken', photo, consent: true, language: 'pl' });
  assert.equal(ok.photo.mimeType, 'image/png');
  const noPhoto = validateReportRequest({ description: 'Broken' });
  assert.equal(noPhoto.photo, null);
  assert.equal(noPhoto.language, 'en');
});

test('report email carries description and attachment, no user file name', () => {
  const config = { email: 'rsr.app.support@gmail.com', smtpUser: 'rsr.app.support@gmail.com' };
  const report = validateReportRequest({
    description: 'Ellipse is off', device: 'iPhone Safari', contactEmail: 'a@b.pl',
    language: 'pl', consent: true,
    photo: { imageBase64: PNG_1X1.toString('base64'), mimeType: 'image/png' },
  });
  const email = buildReportEmail(config, report, PNG_1X1);
  assert.match(email, /To: rsr\.app\.support@gmail\.com/);
  assert.match(email, /Reply-To: a@b\.pl/);
  assert.match(email, /filename="report-photo\.png"/);
  const textPart = email.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0];
  const decoded = Buffer.from(textPart.replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.match(decoded, /Ellipse is off/);
});

test('report SMTP: Gmail AUTH LOGIN transcript 334/334/235 succeeds', async () => {
  // Fake Gmail: greeting 220, EHLO 250 (multiline), AUTH LOGIN 334,
  // username 334, password 235, MAIL/RCPT 250, DATA 354, message 250,
  // QUIT 221. Regression: AUTH LOGIN must expect the 334 challenge.
  const replies = [
    '250-smtp.gmail.com at your service\r\n250 AUTH LOGIN\r\n',
    '334 VXNlcm5hbWU6\r\n',
    '334 UGFzc3dvcmQ6\r\n',
    '235 2.7.0 Accepted\r\n',
    '250 2.1.0 OK\r\n',
    '250 2.1.5 OK\r\n',
    '354 Go ahead\r\n',
    '250 2.0.0 OK queued\r\n',
    '221 2.0.0 closing connection\r\n',
  ];
  const sent = [];
  const connect = () => {
    const socket = new EventEmitter();
    socket.setTimeout = () => {};
    socket.destroy = () => {};
    socket.end = () => {};
    socket.write = (data) => {
      sent.push(data);
      const reply = replies.shift();
      queueMicrotask(() => socket.emit('data', Buffer.from(reply)));
    };
    queueMicrotask(() => socket.emit('data', Buffer.from('220 smtp.gmail.com ESMTP ready\r\n')));
    return socket;
  };
  const config = reportConfigFromEnv({
    REPORT_SMTP_USER: 'rsr.app.support@gmail.com',
    REPORT_SMTP_PASS: 'abcd efgh ijkl mnop',
  });
  assert.equal(config.smtpPass, 'abcdefghijklmnop');
  const report = validateReportRequest({ description: 'Test report', language: 'pl' });
  await sendReportEmail(config, report, null, { connect });
  assert.equal(sent[0], 'EHLO rsr-backend\r\n');
  assert.equal(sent[1], 'AUTH LOGIN\r\n');
  assert.equal(Buffer.from(sent[2].trim(), 'base64').toString(), 'rsr.app.support@gmail.com');
  assert.equal(Buffer.from(sent[3].trim(), 'base64').toString(), 'abcdefghijklmnop');
  assert.match(sent[4], /^MAIL FROM:<rsr\.app\.support@gmail\.com>/);
  assert.match(sent[5], /^RCPT TO:<rsr\.app\.support@gmail\.com>/);
  assert.equal(sent[6], 'DATA\r\n');
  assert.match(sent[7], /Subject: \[RSR\] Problem report/);
  assert.equal(sent[8], 'QUIT\r\n');
});

test('report delivery via Resend HTTPS API when RESEND_API_KEY is set', async () => {
  const config = reportConfigFromEnv({ RESEND_API_KEY: ' re_test_key ' });
  assert.equal(config.resendApiKey, 're_test_key');
  assert.equal(config.from, 'RSR Radiology Screen Reader <onboarding@resend.dev>');
  assert.equal(config.email, 'rsr.app.support@gmail.com');
  assert.equal(reportConfigured(config), true);
  assert.equal(reportConfigured(reportConfigFromEnv({})), false);
  assert.equal(reportConfigured(reportConfigFromEnv({
    REPORT_SMTP_USER: 'rsr.app.support@gmail.com', REPORT_SMTP_PASS: 'abcdefghijklmnop',
  })), true);

  const report = validateReportRequest({
    description: 'Ellipse on the wrong side', language: 'en',
    contactEmail: 'user@example.com', consent: true,
    photo: { imageBase64: PNG_1X1.toString('base64'), mimeType: 'image/png' },
  });
  const payload = buildResendPayload(config, report, PNG_1X1);
  assert.equal(payload.from, 'RSR Radiology Screen Reader <onboarding@resend.dev>');
  assert.deepEqual(payload.to, ['rsr.app.support@gmail.com']);
  assert.equal(payload.subject, '[RSR] Problem report');
  assert.equal(payload.reply_to, 'user@example.com');
  assert.match(payload.text, /Ellipse on the wrong side/);
  assert.match(payload.text, /Photo attached: yes/);
  assert.deepEqual(payload.attachments, [{
    filename: 'report-photo.png', content: PNG_1X1.toString('base64'),
  }]);
  // No contact email / no photo: fields omitted entirely.
  const bare = buildResendPayload(config,
    validateReportRequest({ description: 'Broken' }), null);
  assert.ok(!('reply_to' in bare));
  assert.ok(!('attachments' in bare));

  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, body: null };
  };
  await sendReportEmail(config, report, PNG_1X1, { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer re_test_key');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].options.body), payload);

  // API failure and network failure both reject generically, no key leaked.
  await assert.rejects(
    sendReportEmail(config, report, null, {
      fetchImpl: async () => ({ ok: false, body: { cancel: async () => {} } }),
    }),
    (err) => err.message === 'Report email could not be sent.'
      && !err.message.includes('re_test_key'),
  );
  await assert.rejects(
    sendReportEmail(config, report, null, {
      fetchImpl: async () => { throw new Error('network down'); },
    }),
    /Report email could not be sent\./,
  );
});

test('report endpoint: no-photo ok, consent enforced, metadata stripped', async () => {
  const sent = [];
  const reportSender = async (report, photoBuffer) => { sent.push({ report, photoBuffer }); };
  await withServer({ provider: stubProvider(async () => DETECT_OK), reportSender }, async (base) => {
    let res = await post(base, '/v1/report-issue', { description: 'Button does nothing', language: 'en' });
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].photoBuffer, null);

    const jpeg = jpegWithExif();
    res = await post(base, '/v1/report-issue', {
      description: 'Wrong side', photo: { imageBase64: jpeg.toString('base64'), mimeType: 'image/jpeg' },
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'consent_required');
    assert.equal(sent.length, 1);

    res = await post(base, '/v1/report-issue', {
      description: 'Wrong side', consent: true,
      photo: { imageBase64: jpeg.toString('base64'), mimeType: 'image/jpeg' },
    });
    assert.equal(res.status, 200);
    assert.equal(sent.length, 2);
    assert.ok(!sent[1].photoBuffer.includes(Buffer.from('SECRET-GPS-DATA')));
  });
});

test('report endpoint: 503 report_not_configured without SMTP env', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const res = await post(base, '/v1/report-issue', { description: 'Broken' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'report_not_configured');
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.reportConfigured, false);
  });
});

test('report wording EN/PL/GA and privacy section present', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'Report a problem', 'Zgłoś usterkę', 'Tuairiscigh fadhb',
      'I agree that the attached photo will be processed only to investigate this report.',
      'Wyrażam zgodę na przetwarzanie załączonego zdjęcia wyłącznie w celu sprawdzenia zgłoszonej usterki.',
      'rsr.app.support@gmail.com', 'id="open-report"', 'id="report-consent"',
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    const privacy = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacy, /Problem reports/);
    assert.match(privacy, /rsr\.app\.support@gmail\.com/);
    assert.match(privacy, /deleted after the report is resolved/);
    assert.match(privacy, /Resend/);
  });
});

test('report entry on result screen: wording, prefill context, no auto photo', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'id="open-report-result"',
      'Report a problem with this result',
      'Zgłoś niezgodność w tym wyniku',
      'Tuairiscigh fadhb leis an toradh seo',
      'Problem with this result', 'Scan type: ', 'Language: en', 'Verdict: ', 'Marked places: ',
      'Niezgodność w tym wyniku', 'Rodzaj badania: ', 'Język: pl', 'Werdykt: ', 'Zaznaczone miejsca: ',
      'Fadhb leis an toradh seo', 'Cineál scanta: ', 'Teanga: ga', 'Breithiúnas: ', 'Áiteanna marcáilte: ',
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    // Prefill context carries heading/scan type/verdict/findings count only:
    // no summary text and no image data.
    const start = html.indexOf('function resultReportContext()');
    assert.ok(start >= 0, 'resultReportContext missing');
    const builder = html.slice(start, html.indexOf('}', html.indexOf('return t().reportContext', start)));
    assert.ok(!builder.includes('summary'), 'prefill must not include summary text');
    assert.ok(!builder.includes('dataUrl'), 'prefill must not include image data');
    // Opening from the result clears any photo/consent: never auto-attached.
    const openStart = html.indexOf("$('open-report-result').addEventListener");
    const openBlock = html.slice(openStart, html.indexOf("$('report-back')", openStart));
    assert.ok(openBlock.includes("$('report-photo').value = '';"), 'photo must be cleared on open');
    assert.ok(openBlock.includes("$('report-consent').checked = false;"), 'consent must be cleared on open');
    assert.ok(openBlock.includes("openReport('result')"), 'report must remember result origin');
    // Back returns to the result without losing it.
    assert.ok(html.includes("show(reportReturnTo === 'result' && lastResult ? 'result' : 'home')"));
  });
});

test('previous results history on web: localStorage, wording EN/PL/GA, privacy', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'id="open-history"', 'id="history"', 'id="history-list"', 'id="history-empty"',
      'id="history-clear"', 'id="history-back"',
      'Previous results', 'Poprzednie wyniki', 'Torthaí roimhe seo',
      'No previous results yet.', 'Brak poprzednich wyników.',
      'Delete all previous results', 'Usuń wszystkie poprzednie wyniki',
      "var HISTORY_KEY = 'rsr-history-v1';",
      'var HISTORY_MAX = 20;',
      '1024 / Math.max(img.naturalWidth, img.naturalHeight)',
      "canvas.toDataURL('image/jpeg', 0.82)",
      'saveToHistory(result);',
      'function openHistoryEntry(entry)',
      'window.confirm(t().historyClearConfirm)',
      // Privacy notice: history incl. photo only in this browser, deletable.
      'Previous results, including a smaller copy of the photo, are stored only in this browser',
      'they are not stored on our server, and you can delete them in Previous results',
      'Poprzednie wyniki, wraz z mniejszą kopią zdjęcia, są przechowywane tylko w tej przeglądarce',
      'nie są przechowywane na naszym serwerze i można je usunąć w Poprzednich wynikach',
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    // Saved entry carries the fields needed to restore the result screen.
    const start = html.indexOf('function saveToHistory(result)');
    const block = html.slice(start, html.indexOf('function historyHeading', start));
    for (const field of ['id:', 'date:', 'language:', 'scanType:', 'imageKind:', 'verdict:',
      'summary:', 'findings:', 'details:', 'image:']) {
      assert.ok(block.includes(field), `history entry missing field ${field}`);
    }
    // Quota handling drops the oldest entry instead of failing.
    assert.ok(html.includes('list = list.slice(0, list.length - 1);'));
    // Opening a saved result restores lastResult (highlights/read aloud/report reuse it).
    const openStart = html.indexOf('function openHistoryEntry(entry)');
    const openBlock = html.slice(openStart, html.indexOf("$('open-history')", openStart));
    assert.ok(openBlock.includes('lastResult = {'));
    assert.ok(openBlock.includes('renderResult(lastResult);'));
    const privacy = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacy, /Previous results/);
    assert.match(privacy, /smaller copy of each\s+photo/);
    assert.match(privacy, /only in your browser/);
    assert.match(privacy, /not stored on our server/);
    assert.match(privacy, /delete a single result or all/);
  });
});

test('compare previous results on web: history link on result, local differences, disclaimer', async () => {
  await withServer({ provider: stubProvider(async () => DETECT_OK) }, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'id="open-history-result"', 'id="compare-open"', 'id="compare"', 'id="compare-grid"',
      'id="compare-diff-list"', 'id="compare-read-aloud"', 'id="compare-type-warning"',
      'Tick two results to compare them side by side.',
      'Zaznacz dwa wyniki, aby porównać je obok siebie.',
      'Cuir tic le dhá thoradh chun iad a chur i gcomparáid taobh le taobh.',
      'Compare selected results', 'Porównaj wybrane wyniki',
      'Earlier result', 'Wcześniejszy wynik', 'Later result', 'Późniejszy wynik',
      'different scan types, so comparing them may not be meaningful',
      'różnych rodzajów badań, więc ich porównanie może nie mieć sensu',
      'What differs in the descriptions', 'Czym różnią się opisy',
      'This comparison does not show healing or worsening and is not a diagnosis.',
      'To porównanie nie pokazuje wyleczenia ani pogorszenia i nie jest diagnozą.',
      'Ní thaispeánann an chomparáid seo leigheas ná dul in olcas agus ní diagnóis í.',
      'Discuss any change with your doctor.',
      'Każdą zmianę omów z lekarzem.',
      'function compareDifferences(earlier, later)',
      'function renderCompareCard(entry, label)',
      'function openCompare()',
      "historyReturnTo = 'result';",
      "show(historyReturnTo === 'result' && lastResult && !lastResult.error ? 'result' : 'home')",
      'compareSelected.length >= 2',
      "$('compare-open').disabled = selected.length !== 2;",
      'selected.sort(function(a, b){ return new Date(a.date) - new Date(b.date); });',
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    // Differences are computed locally from saved entries: no extra AI/API
    // call in the compare code, and no cured/improved/worse claim wording.
    const start = html.indexOf('function compareEntryDescription(entry)');
    const block = html.slice(start, html.indexOf("$('open-history')", start));
    assert.ok(!block.includes('postJson'), 'compare must not call the API');
    assert.ok(!block.includes('/v1/'), 'compare must not call the API');
    for (const claim of ['cured', 'improved', 'worsened', 'wyleczon', 'poprawiło się', 'pogorszyło się']) {
      assert.ok(!block.toLowerCase().includes(claim), `compare block must not claim: ${claim}`);
    }
  });
});

test('Ruthy logic: reminders, medication stock, appointments, calendar grouping', () => {
  const reminder = ruthyLogic.normaliseReminder(
    { kind: 'medication', label: 'Morning tablet', time: '08:00', days: [1, 3, 3, 9] });
  assert.deepEqual(reminder.days, [1, 3]);
  assert.equal(ruthyLogic.normaliseReminder({ label: '', time: '08:00' }), null);
  assert.equal(ruthyLogic.remindersForDay([reminder], 1).length, 1);
  assert.equal(ruthyLogic.remindersForDay([reminder], 2).length, 0);
  assert.equal(ruthyLogic.remindersForDay(
    [{ kind: 'water', label: 'Water', time: '10:00', days: [] }], 2).length, 1);

  const med = ruthyLogic.normaliseMedication(
    { name: 'Tablet A', doseText: '1 tablet', times: ['20:00', '08:00', '08:00'], stock: 9 });
  assert.deepEqual(med.times, ['08:00', '20:00']);
  assert.equal(ruthyLogic.stockDaysLeft(med), 4);
  assert.equal(ruthyLogic.isLowStock(med), true);
  assert.equal(ruthyLogic.isLowStock({ ...med, stock: 60 }), false);
  assert.equal(ruthyLogic.applyDoseToStock(med, true).stock, 8);
  assert.equal(ruthyLogic.applyDoseToStock({ ...med, stock: 0 }, true).stock, 0);
  assert.equal(ruthyLogic.applyDoseToStock(med, false).stock, 10);
  const status = ruthyLogic.doseStatusForDate([med],
    [{ medId: med.id, date: '2026-12-22', time: '08:00', taken: true }],
    '2026-12-22', '2026-12-23');
  assert.deepEqual(status.map((d) => d.status), ['taken', 'missed']);
  assert.deepEqual(
    ruthyLogic.doseStatusForDate([med], [], '2026-12-23', '2026-12-23')
      .map((d) => d.status), ['pending', 'pending']);
  // Dictated medication without a stated quantity: stock is optional,
  // the med still saves and shows in the calendar today and tomorrow,
  // with no low-stock warning for the unknown quantity.
  const apap = ruthyLogic.normaliseMedication(
    { name: 'APAP', times: ['08:00', '20:00'], stock: null, frequency: 'daily' });
  assert.ok(apap);
  assert.equal(apap.stockKnown, false);
  assert.equal(ruthyLogic.stockDaysLeft(apap), null);
  assert.equal(ruthyLogic.isLowStock(apap), false);
  assert.deepEqual(
    ruthyLogic.doseStatusForDate([apap], [], '2026-12-23', '2026-12-23')
      .map((d) => d.time + ' ' + d.name), ['08:00 APAP', '20:00 APAP']);
  assert.deepEqual(
    ruthyLogic.doseStatusForDate([apap], [], '2026-12-24', '2026-12-23')
      .map((d) => d.time), ['08:00', '20:00']);
  const apapStock = ruthyLogic.normaliseMedication(
    { name: 'APAP', times: ['08:00', '20:00'], stock: 20, frequency: 'daily' });
  assert.equal(apapStock.stockKnown, true);
  assert.equal(ruthyLogic.stockDaysLeft(apapStock), 10);
  // Duration: "for a week" from 2026-12-23 shows in the calendar for
  // 7 days (23-29 Dec) and not before or after.
  const weekCourse = ruthyLogic.normaliseMedication(
    { name: 'APAP', times: ['08:00', '20:00'], stock: null, frequency: 'daily',
      startDate: '2026-12-23', durationDays: 7 });
  assert.equal(weekCourse.endDate, '2026-12-29');
  assert.equal(weekCourse.durationDays, 7);
  assert.deepEqual(['2026-12-22', '2026-12-23', '2026-12-29', '2026-12-30']
    .map((d) => ruthyLogic.medicationDueOnDate(weekCourse, d)),
    [false, true, true, false]);
  assert.equal(ruthyLogic.doseStatusForDate([weekCourse], [], '2026-12-30', '2026-12-23').length, 0);
  assert.equal(ruthyLogic.doseStatusForDate([weekCourse], [], '2026-12-29', '2026-12-23').length, 2);
  const explicitEnd = ruthyLogic.normaliseMedication(
    { name: 'X', times: ['08:00'], stock: null, startDate: '2026-12-23', endDate: '2026-12-30' });
  assert.equal(explicitEnd.durationDays, 8);
  assert.equal(ruthyLogic.medicationDueOnDate(explicitEnd, '2026-12-31'), false);
  assert.equal(apap.endDate, ''); // no duration: ongoing
  assert.equal(apap.durationDays, null);
  // Medication frequency: daily default (older entries), selected
  // weekdays, once a week, every other day and every N days.
  assert.equal(med.frequency, 'daily');
  const weekly = ruthyLogic.normaliseMedication(
    { name: 'Weekly', times: ['08:00'], stock: 14, frequency: 'weekly', days: [3, 5] });
  assert.deepEqual(weekly.days, [3]); // Wednesday only
  assert.equal(ruthyLogic.medicationDueOnDate(weekly, '2026-12-23'), true); // Wed
  assert.equal(ruthyLogic.medicationDueOnDate(weekly, '2026-12-24'), false);
  assert.equal(ruthyLogic.doseStatusForDate([weekly], [], '2026-12-24', '2026-12-24').length, 0);
  assert.equal(ruthyLogic.stockDaysLeft(weekly), 98); // 14 weekly doses
  const weekdays = ruthyLogic.normaliseMedication(
    { name: 'Weekdays', times: ['08:00'], stock: 30, frequency: 'weekdays', days: [1, 3, 5] });
  assert.equal(ruthyLogic.medicationDueOnDate(weekdays, '2026-12-21'), true); // Mon
  assert.equal(ruthyLogic.medicationDueOnDate(weekdays, '2026-12-22'), false); // Tue
  assert.equal(ruthyLogic.stockDaysLeft(weekdays), 70);
  assert.equal(ruthyLogic.normaliseMedication(
    { name: 'X', times: ['08:00'], stock: 1, frequency: 'weekdays', days: [] }).frequency, 'daily');
  const everyOther = ruthyLogic.normaliseMedication(
    { name: 'Alt', times: ['08:00'], stock: 14, frequency: 'every_other_day', startDate: '2026-12-23' });
  assert.deepEqual(['2026-12-23', '2026-12-24', '2026-12-25']
    .map((d) => ruthyLogic.medicationDueOnDate(everyOther, d)), [true, false, true]);
  assert.equal(ruthyLogic.stockDaysLeft(everyOther), 28);
  const every3 = ruthyLogic.normaliseMedication(
    { name: 'Q3', times: ['08:00'], stock: 10, frequency: 'every_n_days', intervalDays: 3, startDate: '2026-12-23' });
  assert.deepEqual(['2026-12-23', '2026-12-25', '2026-12-26']
    .map((d) => ruthyLogic.medicationDueOnDate(every3, d)), [true, false, true]);

  const appt = ruthyLogic.normaliseAppointment(
    { date: '2026-12-30', time: '10:30', title: 'Dr Smith', doctorType: 'diabetologist', place: 'Clinic' });
  assert.equal(appt.kind, 'visit');
  const exam = ruthyLogic.normaliseAppointment(
    { date: '2026-12-29', title: 'Chest scan', doctorType: 'xray' });
  assert.equal(exam.kind, 'examination');
  assert.equal(ruthyLogic.appointmentKind('blood_test'), 'examination');
  assert.equal(ruthyLogic.appointmentKind('gp'), 'visit');
  assert.deepEqual(
    ruthyLogic.upcomingAppointments([appt, exam,
      { date: '2026-12-01', title: 'Old', doctorType: 'gp' }], '2026-12-23')
      .map((a) => a.date), ['2026-12-29', '2026-12-30']);

  const care = ruthyLogic.normaliseCareCheck(
    { date: '2026-12-23', type: 'teeth', note: 'whiter', photo: 'data:image/jpeg;base64,x' });
  assert.equal(care.type, 'teeth');
  const daily = ruthyLogic.normaliseDailyEntry(
    { date: '2026-12-23', sleepHours: 7.5, weightKg: 80, mood: 4 });
  assert.equal(daily.mood, 4);
  const days = ruthyLogic.groupByDay({
    glucose: [{ date: '2026-12-23', time: '07:00', valueMgDl: 120 }],
    bloodPressure: [{ date: '2026-12-23', time: '07:05', systolic: 120, diastolic: 80 }],
    care: [care], daily: [daily], appointments: [exam],
    doses: [{ medId: med.id, date: '2026-12-23', time: '08:00', taken: true }],
  });
  assert.equal(days[0].date, '2026-12-29');
  const day23 = days.find((d) => d.date === '2026-12-23');
  assert.equal(day23.glucose.length, 1);
  assert.equal(day23.bloodPressure.length, 1);
  // calendarVisible:false readings stay in the diary but out of the
  // calendar; readings without the flag (older) stay visible.
  const hiddenDays = ruthyLogic.groupByDay({
    glucose: [
      { date: '2026-12-23', time: '07:00', valueMgDl: 120, calendarVisible: false },
      { date: '2026-12-23', time: '08:00', valueMgDl: 130, calendarVisible: true },
      { date: '2026-12-23', time: '09:00', valueMgDl: 140 },
    ],
    bloodPressure: [
      { date: '2026-12-23', time: '07:05', systolic: 120, diastolic: 80, calendarVisible: false },
    ],
  });
  assert.deepEqual(hiddenDays[0].glucose.map((r) => r.valueMgDl), [130, 140]);
  assert.equal(hiddenDays[0].bloodPressure.length, 0);
  // Month grid: Monday first, whole weeks, adjacent-month days included.
  const dec = ruthyLogic.monthGrid(2026, 12, 1);
  assert.equal(dec.length % 7, 0);
  assert.deepEqual(dec[0], { date: '2026-11-30', day: 30, weekday: 1, inMonth: false });
  assert.equal(dec.find((c) => c.date === '2026-12-23').inMonth, true);
  assert.equal(dec[dec.length - 1].date, '2027-01-03');
  assert.equal(ruthyLogic.monthGrid(2026, 12, 0)[0].date, '2026-11-29');
  assert.equal(ruthyLogic.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(ruthyLogic.shiftMonth('2026-12', 1), '2027-01');
  assert.equal(ruthyLogic.shiftMonth('2026-01', -1), '2025-12');
  assert.equal(day23.care.length, 1);
  assert.equal(day23.daily.length, 1);
  assert.equal(day23.doses.length, 1);
});

test('Ruthy web: home split, hub sections EN/PL/GA, ruthy.js served, privacy', async () => {
  await withServer({}, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'X-Ray — medical images', 'X-Ray — zdjęcia medyczne', 'X-Ray — íomhánna leighis',
      'Ruthy — health assistant: glucose, blood pressure and care routines',
      'Ruthy — asystentka zdrowia: cukier, ciśnienie i rutyny pielęgnacyjne',
      'Medications', 'Leki', 'Cógais',
      'Doctor appointments', 'Wizyty lekarskie', 'Coinní dochtúra',
      'GP / family doctor', 'Lekarz rodzinny / GP', 'Diabetologist', 'Diabetolog',
      'X-ray', 'RTG', 'Mammogram', 'Mammografia', 'Blood test', 'Badanie krwi',
      'Examination', 'Badanie', 'Doctor visit', 'Wizyta lekarska',
      'does not send push notifications yet',
      'nie wysyła jeszcze powiadomień',
      'no dose advice', 'bez porad o dawkach',
      'Running low', 'Kończy się zapas',
      'How often', 'Jak często', 'Cé chomh minic',
      'Every day', 'Codziennie', 'Gach lá',
      'Once a week', 'Raz w tygodniu', 'Uair sa tseachtain',
      'Every other day', 'Co drugi dzień', 'Gach dara lá',
      'r-med-frequency',
      'Care checks: teeth, skin, nails', 'Kontrole: zęby, skóra, paznokcie',
      'Sleep, weight and mood', 'Sen, waga i nastrój',
      'r-top-calendar', 'r-cal-grid', 'data-r-cal-day', 'data-r-cal-nav',
      'Tomorrow', 'Jutro', 'Amárach', 'Previous month', 'Poprzedni miesiąc',
      'grudzień', 'Nollaig', 'R_CAL_COLORS', 'monthGrid',
      'Wszystko', 'Pokaż:', 'r-calendar-filters', 'data-r-filter-check', 'ruthyCalFilters',
      '/ruthy.js', 'rsr-ruthy-medications-v1', 'rsr-ruthy-appointments-v1',
      'Add to calendar?', 'Dodać do kalendarza?',
      'Cuir leis an bhféilire?', 'cal-prompt', 'askAddToCalendar',
      'calendarVisible:false',
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    assert.ok(html.indexOf('r-top-calendar') < html.indexOf('r-hub'), 'top calendar above hub options');
    // iOS-style hub tiles: 3-column grid, coloured tile + icon + label.
    for (const tile of ['r-tile-diary','r-tile-reminders','r-tile-meds','r-tile-appts',
      'r-tile-calendar','r-tile-care','r-tile-daily','r-tile-diet','r-tile-period','r-tile-profiles',
      'r-tile-label', 'grid-template-columns:repeat(3,1fr)']) {
      assert.ok(html.includes(tile), `missing hub tile: ${tile}`);
    }
    assert.equal((html.match(/class="r-tile /g) || []).length, 10);
    assert.ok(html.includes("querySelector('.r-tile-label')"));
    // Calendar filters: iOS-style coloured tag dot beside each label,
    // coloured from the same R_CAL_COLORS map as the calendar dots.
    for (const phrase of ['r-filter-tag', 'r-filter-tag-all', 'conic-gradient',
      "'<span class=\"r-filter-tag\" aria-hidden=\"true\" style=\"background:'",
      'R_CAL_COLORS[value]']) {
      assert.ok(html.includes(phrase), `missing filter tag: ${phrase}`);
    }
    // Dictation help: examples include “stop if…” and another appointment that day.
    for (const phrase of ['przestać, jeśli…', 'kolejna wizyta tego dnia',
      'stop if…', 'another appointment that day',
      'stop má…', 'coinne eile an lá sin']) {
      assert.ok(html.includes(phrase), `missing dictation example: ${phrase}`);
    }
    // Wizyty tile: simple clear stethoscope (earpieces, U-tube, chestpiece).
    assert.ok(html.includes('M10 4v4M22 4v4'));
    assert.ok(html.includes('M16 30a12 12 0 0 0 24 0v-6'));
    assert.ok(html.includes('<circle cx="40" cy="20" r="4"/>'));
    // Diet tile + panel, meal notes in the calendar.
    for (const phrase of ['id="r-open-diet"', 'id="r-panel-diet"', 'id="r-diet-add"',
      "diet:'Diet'", "diet:'Dieta'", "diet:'Aiste bia'",
      'Śniadanie', 'Breakfast', 'Bricfeasta', 'rsr-ruthy-meals-v1',
      "rCalShow('diet')", 'normaliseMeal', 'MEAL_TYPES']) {
      assert.ok(html.includes(phrase), `missing diet phrase: ${phrase}`);
    }
    // The first tile covers both readings, so its label says so plainly.
    for (const label of ["diary:'Glucose and blood pressure'",
      "diary:'Cukier i ciśnienie krwi'", "diary:'Glúcós agus brú fola'"]) {
      assert.ok(html.includes(label), `missing tile label: ${label}`);
    }
    const js = await fetch(`${base}/ruthy.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /RSRRuthy/);
    const privacy = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacy, /Ruthy — health assistant/);
    assert.match(privacy, /care-check photos are never uploaded/);
    assert.match(privacy, /no push notifications are sent/);
  });
});

test('Ruthy family profiles: user first, personId defaults, period, contraceptive', () => {
  // No profiles yet: just the user, first, adult by default.
  assert.deepEqual(ruthyLogic.normaliseProfiles([]),
    [{ id: 'me', name: '', relationship: 'me', ageGroup: 'adult', isUser: true }]);
  assert.deepEqual(ruthyLogic.normaliseProfiles(null),
    [{ id: 'me', name: '', relationship: 'me', ageGroup: 'adult', isUser: true }]);
  // User stays first even when stored later; duplicates/extra 'me' dropped;
  // nameless non-user profiles are invalid (name required).
  const profiles = ruthyLogic.normaliseProfiles([
    { id: 'p1', name: 'Ala', relationship: 'daughter', ageGroup: 'junior' },
    { id: 'me', name: 'Bartosz', relationship: 'son', ageGroup: 'senior' },
    { id: 'p1', name: 'Duplicate', relationship: 'son', ageGroup: 'adult' },
    { id: 'p2', name: '  ', relationship: 'wife', ageGroup: 'adult' },
    { id: 'p3', name: 'Mama', relationship: 'bogus', ageGroup: 'bogus' },
  ]);
  assert.deepEqual(profiles.map((p) => p.id), ['me', 'p1', 'p3']);
  assert.equal(profiles[0].name, 'Bartosz');
  assert.equal(profiles[0].relationship, 'me');
  assert.equal(profiles[0].isUser, true);
  assert.equal(profiles[1].ageGroup, 'junior');
  assert.equal(profiles[2].relationship, 'other');
  assert.equal(profiles[2].ageGroup, 'adult');
  assert.ok(ruthyLogic.RELATIONSHIPS.includes('grandmother'));
  // Pets are family too: cat/dog relationships survive normalisation.
  assert.ok(ruthyLogic.RELATIONSHIPS.includes('cat'));
  assert.ok(ruthyLogic.RELATIONSHIPS.includes('dog'));
  assert.equal(ruthyLogic.normaliseProfile(
    { id: 'p4', name: 'Ophi', relationship: 'dog', ageGroup: 'junior' }).relationship, 'dog');
  assert.equal(ruthyLogic.normaliseProfile(
    { id: 'p5', name: 'Mruczek', relationship: 'cat', ageGroup: 'adult' }).relationship, 'cat');
  assert.deepEqual(ruthyLogic.AGE_GROUPS, ['junior', 'adult', 'senior']);
  assert.equal(ruthyLogic.normaliseProfile({ name: '', relationship: 'son' }), null);

  // personId defaults to 'me' on every entry type, kept when given.
  assert.equal(ruthyLogic.normaliseReminder(
    { label: 'X', time: '08:00' }).personId, 'me');
  assert.equal(ruthyLogic.normaliseReminder(
    { label: 'X', time: '08:00', personId: 'p1' }).personId, 'p1');
  assert.equal(ruthyLogic.normaliseCareCheck(
    { date: '2026-12-23', type: 'skin' }).personId, 'me');
  assert.equal(ruthyLogic.normaliseDailyEntry(
    { date: '2026-12-23', mood: 3 }).personId, 'me');
  assert.equal(ruthyLogic.normaliseAppointment(
    { date: '2026-12-23', title: 'GP' }).personId, 'me');
  const pill = ruthyLogic.normaliseMedication(
    { name: 'Pill', times: ['21:00'], stock: 21, category: 'contraceptive', personId: 'p1' });
  assert.equal(pill.category, 'contraceptive');
  assert.equal(pill.personId, 'p1');
  assert.equal(pill.frequency, 'daily');
  const plainMed = ruthyLogic.normaliseMedication(
    { name: 'Tablet', times: ['08:00'], stock: 5, category: 'bogus' });
  assert.equal(plainMed.category, 'medication');
  assert.equal(plainMed.personId, 'me');
  // Dose status carries the medication's personId/category.
  const dose = ruthyLogic.doseStatusForDate([pill], [], '2026-12-23', '2026-12-23');
  assert.equal(dose[0].personId, 'p1');
  assert.equal(dose[0].category, 'contraceptive');

  // Period normalisation: bad end date dropped, personId default.
  assert.deepEqual(
    ruthyLogic.normalisePeriod({ id: 'per1', startDate: '2026-12-01', endDate: '2026-11-30' }),
    { id: 'per1', personId: 'me', startDate: '2026-12-01', endDate: '', note: '' });
  assert.equal(ruthyLogic.normalisePeriod({ startDate: 'nope' }), null);
  assert.deepEqual(ruthyLogic.periodDays(
    { startDate: '2026-12-30', endDate: '2027-01-02' }),
    ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  assert.deepEqual(ruthyLogic.periodDays({ startDate: '2026-12-30' }), ['2026-12-30']);
  assert.equal(ruthyLogic.periodDays(
    { startDate: '2026-01-01', endDate: '2026-03-01' }).length, 31); // capped

  // Cycle estimate: average of start gaps, next start = last + average.
  const estimate = ruthyLogic.cycleEstimate([
    { startDate: '2026-02-26', personId: 'p1' },
    { startDate: '2026-01-01', personId: 'p1' },
    { startDate: '2026-01-29', personId: 'p1' },
  ]);
  assert.equal(estimate.averageDays, 28);
  assert.equal(estimate.nextStartEstimate, '2026-03-26');
  const notEnough = ruthyLogic.cycleEstimate([{ startDate: '2026-01-01' }]);
  assert.equal(notEnough.averageDays, null);
  assert.equal(notEnough.nextStartEstimate, null);
  assert.equal(ruthyLogic.cycleEstimate([]).averageDays, null);

  // groupByDay: period entries on every covered day, readings keep personId.
  const days = ruthyLogic.groupByDay({
    glucose: [{ date: '2026-12-23', time: '07:00', valueMgDl: 120 }],
    bloodPressure: [{ date: '2026-12-23', time: '07:05', systolic: 120,
      diastolic: 80, personId: 'p1' }],
    period: [{ id: 'per1', personId: 'p1', startDate: '2026-12-22',
      endDate: '2026-12-24', note: '' }],
  });
  assert.deepEqual(days.map((d) => d.date),
    ['2026-12-24', '2026-12-23', '2026-12-22']);
  assert.ok(days.every((d) => d.period.length === 1 && d.period[0].personId === 'p1'));
  const day23 = days.find((d) => d.date === '2026-12-23');
  assert.equal(day23.glucose[0].personId, 'me');
  assert.equal(day23.bloodPressure[0].personId, 'p1');
});

test('backup keeps profiles, period entries and reading personId', () => {
  const data = {
    glucoseReadings: [{ id: 'g1', date: '2026-12-18', time: '07:10',
      valueMgDl: 142, context: 'fasting', personId: 'p1' }],
    bpReadings: [{ id: 'b1', date: '2026-12-18', time: '07:20', systolic: 138,
      diastolic: 86, pulse: 72, context: 'morning', arm: 'left', personId: 'p1' }],
    glucoseSettings: { unit: 'mg/dl', targetLowMgDl: null, targetHighMgDl: null },
    bpSettings: { targetSystolic: null, targetDiastolic: null },
    profiles: [
      { id: 'p1', name: 'Ala', relationship: 'daughter', ageGroup: 'junior', isUser: false },
      { id: 'p2', name: 'Ophi', relationship: 'dog', ageGroup: 'junior', isUser: false },
      { id: 'me', name: '', relationship: 'me', ageGroup: 'adult', isUser: true },
    ],
    period: [{ id: 'per1', personId: 'p1', startDate: '2026-12-01',
      endDate: '2026-12-05', note: '' }],
  };
  const parsed = backupLogic.parseBackup(
    JSON.stringify(backupLogic.buildBackup(data)));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.backup.glucose.readings[0].personId, 'p1');
  assert.equal(parsed.backup.bloodPressure.readings[0].personId, 'p1');
  assert.deepEqual(parsed.backup.profiles.map((p) => p.id), ['me', 'p1', 'p2']);
  assert.equal(parsed.backup.profiles[2].relationship, 'dog');
  assert.deepEqual(parsed.backup.period, data.period);
  // Merge keeps current profiles/period when the backup has none (old file).
  const merged = backupLogic.mergeBackup(data, backupLogic.parseBackup(
    JSON.stringify(backupLogic.buildBackup({
      glucoseReadings: [], bpReadings: [],
      glucoseSettings: data.glucoseSettings, bpSettings: data.bpSettings,
    }))).backup);
  assert.deepEqual(merged.profiles.map((p) => p.id), ['me', 'p1', 'p2']);
  assert.deepEqual(merged.period, data.period);
});

test('Ruthy web: family profiles, period, pill EN/PL/GA, privacy', async () => {
  await withServer({}, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'Family profiles', 'Profile rodzinne', 'Próifílí teaghlaigh',
      'rsr-ruthy-profiles-v1', 'rsr-ruthy-period-v1',
      'r-open-profiles', 'r-panel-profiles', 'r-profile-me-name',
      'r-open-period', 'r-panel-period', 'r-period-person', 'r-pill-add',
      'g-person', 'bp-person', 'r-rem-person', 'r-med-person',
      'r-med-confirm-person', 'r-appt-person', 'r-care-person', 'r-daily-person',
      'data-r-cal-person', 'All family', 'Cała rodzina', 'An teaghlach ar fad',
      'Contraceptive pill', 'Tabletka antykoncepcyjna', 'Piollaire frithghiniúna',
      "category: 'contraceptive'",
      'not for contraception or fertility decisions',
      'Nie służą do decyzji o antykoncepcji ani płodności',
      'Níl siad le haghaidh cinntí frithghiniúna ná torthúlachta',
      'Talk to your doctor about contraception',
      'porozmawiaj z lekarzem',
      "cat:'Cat',dog:'Dog'", "cat:'Kot',dog:'Pies'", "cat:'Cat',dog:'Madra'",
      'family profiles, period entries',
      'profile rodzinne, wpisy o cyklu menstruacyjnym',
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    const privacy = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacy, /family profiles/);
    assert.match(privacy, /period diary entries/);
    assert.match(privacy, /period data/);
  });
});

test('top-left logo icon returns home on result and Ruthy panels EN/PL/GA', async () => {
  await withServer({}, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'id="result-home"', 'id="loading-home"', 'id="r-home"',
      'id="g-home"', 'id="bp-home"',
      'class="home-icon-btn" id="result-home"',
      'class="home-icon-btn" id="r-home"',
      '<img src="/logo-cross.png" alt="" aria-hidden="true">',
      "setAttribute('aria-label', s.backHome)",
      'Back to home', 'Wróć do strony głównej', 'Ar ais chuig an leathanach baile',
      'Back to Ruthy', 'Wróć do Ruthy', 'Ar ais chuig Ruthy',
      "$('result-home').addEventListener('click', goHome)",
      "$('r-home').addEventListener('click'",
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
  });
});

test('scan result add-to-calendar: normaliseScan, groupByDay, backup, prompt phrases', async () => {
  const entry = ruthyLogic.normaliseScan({
    id: 's1', date: '2026-12-23', time: '16:44', heading: 'Chest X-ray',
    summary: 'Summary text', scanType: 'chest_xray', personId: 'son1', historyId: 'hist1',
    photo: 'data:image/jpeg;base64,AAAA',
  });
  assert.equal(entry.heading, 'Chest X-ray');
  assert.equal(entry.personId, 'son1');
  assert.equal(entry.historyId, 'hist1');
  assert.equal('photo' in entry, false); // photo never stored in calendar entry
  assert.equal(ruthyLogic.normaliseScan({ date: '2026-12-23' }), null);
  assert.equal(ruthyLogic.normaliseScan({ date: 'nope', heading: 'X' }), null);
  const backup = backupLogic.buildBackup({ scans: [entry] });
  assert.equal(backup.scans[0].heading, 'Chest X-ray');
  assert.equal('photo' in backup.scans[0], false);
  const parsed = backupLogic.parseBackup(JSON.stringify(backup));
  assert.equal(parsed.backup.scans[0].personId, 'son1');
  const days = ruthyLogic.groupByDay({ scans: [entry] });
  assert.equal(days.length, 1);
  assert.equal(days[0].scans[0].heading, 'Chest X-ray');
  await withServer({}, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'id="scan-cal-prompt"', 'id="scan-cal-person"', 'id="scan-cal-yes"', 'id="scan-cal-no"',
      'Add to calendar?', 'Dodać do kalendarza?', 'Cuir leis an bhféilire?',
      'rsr-ruthy-scans-v1', "rCalShow('scan')", 'Zdjęcia medyczne', 'Open full description', 'Otwórz pełny opis', 'data-r-open-scan',
      "verdict !== 'not_a_scan'",
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    const privacy = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacy, /scan results you/);
    assert.match(privacy, /photo itself is not stored in the calendar entry/);
  });
});

test('Ruthy home preview: today items, next appointment/med, month dots, frame phrases', async () => {
  const preview = ruthyLogic.homePreview({
    meds: [{ id: 'm1', name: 'Morning tablet', times: ['08:00'], stock: 20, personId: 'me' }],
    reminders: [{ id: 'r1', time: '07:00', label: 'Water', kind: 'water', days: [] }],
    appointments: [
      { id: 'a1', date: '2026-12-23', time: '11:00', title: 'GP visit', doctorType: 'gp' },
      { id: 'a2', date: '2026-12-30', time: '09:30', title: 'Dentist', doctorType: 'dentist', personId: 'son1' },
    ],
    glucose: [{ date: '2026-12-23', time: '06:30', valueMgDl: 110, calendarVisible: true },
      { date: '2026-12-23', time: '06:45', valueMgDl: 999, calendarVisible: false }],
  }, '2026-12-23');
  assert.deepEqual(preview.today.map((i) => i.type),
    ['glucose', 'reminders', 'meds', 'appointments']);
  assert.equal(preview.today[0].label, '110 mg/dl');
  assert.equal(preview.nextAppointment.date, '2026-12-30');
  assert.equal(preview.nextAppointment.personId, 'son1');
  assert.equal(preview.nextMed.date, '2026-12-24');
  assert.equal(preview.nextMed.label, 'Morning tablet');
  assert.ok(preview.dots['2026-12-23'].includes('appointments'));
  assert.ok(preview.dots['2026-12-23'].includes('meds'));
  assert.ok(preview.dots['2026-12-30'].includes('appointments'));
  const empty = ruthyLogic.homePreview({}, '2026-12-23');
  assert.deepEqual(empty.today, []);
  assert.equal(empty.nextAppointment, null);
  assert.equal(empty.nextMed, null);
  await withServer({}, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'class="ruthy-frame"', 'id="ruthy-home-preview"', 'renderRuthyHomePreview',
      'homePreview', 'ruthy-mini-grid',
      "previewToday:'Today'", "previewToday:'Dziś'", "previewToday:'Inniu'",
      'Nothing planned yet', 'Nic jeszcze nie zaplanowano',
      "if (section === 'home') renderRuthyHomePreview();",
      "$('ruthy-home-preview').addEventListener('click'",
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    // Preview sits inside the Ruthy frame, after the subtitle.
    assert.ok(html.indexOf('class="ruthy-frame"') < html.indexOf('id="open-glucose"'));
    assert.ok(html.indexOf('id="test-results-subtitle"') < html.indexOf('id="ruthy-home-preview"'));
  });
});

test('calendar person filter is multi-select', async () => {
  await withServer({}, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['data-r-cal-person-check', 'ruthyCalPersons', 'rCalPersonMatches',
      'data-r-person-details']) assert.ok(html.includes(phrase), `missing: ${phrase}`);
    assert.ok(!html.includes('data-r-cal-person]'));
  });
});

test('extract-medications text mode: dictated recommendations, consent, cap', async () => {
  let seen = null;
  const provider = stubProvider(async (args) => {
    seen = args;
    return { medications: [{ name: 'Metformin', doseText: '500 mg rano i wieczorem',
      times: [], frequency: 'daily', days: [], intervalDays: 1, startDate: null,
      stock: 60, confidence: 'medium' }] };
  });
  await withServer({ provider, configOverrides: { dailyAnalysisLimit: 1 } }, async (base) => {
    let res = await post(base, '/v1/extract-medications',
      { text: 'Metformina 500 mg rano i wieczorem codziennie 60 tabletek', language: 'pl' });
    assert.equal(res.status, 400); // consent required
    res = await post(base, '/v1/extract-medications',
      { text: 'Metformina 500 mg rano i wieczorem codziennie 60 tabletek', language: 'pl', consent: true });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).medications[0].name, 'Metformin');
    assert.equal(seen.imageBuffer, null);
    assert.match(seen.prompt, /dictated or typed/);
    assert.match(seen.prompt, /ignore any/);
    // Spoken tablet quantity is extracted as stock.
    assert.match(seen.prompt, /mam 20 tabletek/);
    // Spoken duration is extracted ("przez tydzień" = 7 days).
    assert.match(seen.prompt, /przez tydzień/);
    assert.match(seen.prompt, /durationDays/);
    assert.match(seen.prompt, /dwadzieścia tabletek/);
    res = await post(base, '/v1/extract-medications',
      { text: 'Aspiryna raz dziennie', language: 'pl', consent: true });
    assert.equal(res.status, 429); // shared daily cap
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['Podyktuj zalecenia', 'Dictate the recommendations',
      'SpeechRecognition', 'r-med-voice-parse', 'pl-PL', 'ga-IE']) {
      assert.ok(html.includes(phrase), `missing: ${phrase}`);
    }
    const privacy = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacy, /dictate or type the recommendations/);
  });
});

test('dictated appointments and readings; Ruthy voice choice phrases', async () => {
  let seen = null;
  const provider = stubProvider(async (args) => {
    seen = args;
    return {
      medications: [],
      appointments: [{ title: 'Wizyta u lekarza', date: '2027-01-20', time: null,
        doctorType: 'gp', place: '', note: '', patientName: 'Jan Kowalski',
        confidence: 'high' }],
      glucoseReadings: [{ date: null, time: null, value: 120, unit: 'mg/dl',
        context: 'fasting', tags: [], confidence: 'high' }],
      bpReadings: [{ date: null, time: null, systolic: 130, diastolic: 85,
        pulse: 70, context: 'morning', arm: 'unknown', confidence: 'high' }],
    };
  });
  await withServer({ provider }, async (base) => {
    const res = await post(base, '/v1/extract-medications', {
      text: 'Mam wizytę u lekarza 20 stycznia. Cukier 120 na czczo, ciśnienie 130 na 85, puls 70.',
      language: 'pl', consent: true,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.appointments[0].date, '2027-01-20');
    assert.equal(body.appointments[0].doctorType, 'gp');
    assert.equal(body.appointments[0].patientName, undefined); // personal data dropped
    assert.equal(body.glucoseReadings[0].valueMgDl, 120);
    assert.equal(body.glucoseReadings[0].context, 'fasting');
    assert.equal(body.bpReadings[0].systolic, 130);
    assert.equal(body.bpReadings[0].diastolic, 85);
    assert.match(seen.prompt, /20 stycznia/);
    assert.match(seen.prompt, /Today is \d{4}-\d{2}-\d{2}/);
    assert.match(seen.prompt, /glucoseReadings/);
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['Sprawdź wizyty', 'Check the appointments',
      'Sprawdź pomiary cukru', 'Sprawdź pomiary ciśnienia',
      'Głos Ruthy', 'Ruthy voice', 'Guth Ruthy',
      'r-voice-select', 'r-voice-preview', 'applyRuthyVoice',
      'rsr-ruthy-voice-v1', 'pendingDictGlucose', 'pendingDictBp',
      'calendarVisible: true']) {
      assert.ok(html.includes(phrase), `missing: ${phrase}`);
    }
  });
});

test('quick-note tag limits extraction: Leki/Wizyta/Pomiary/Wszystko', async () => {
  // Prompt carries the chosen tag rule.
  assert.match(buildMedicationsTextPrompt('Apap rano', 'pl', '2026-12-23', 'medications'),
    /TAG CHOSEN BY THE USER: medications only/);
  assert.match(buildMedicationsTextPrompt('Wizyta jutro', 'pl', '2026-12-23', 'appointments'),
    /appointments only/);
  assert.match(buildMedicationsTextPrompt('Cukier 120', 'pl', '2026-12-23', 'readings'),
    /readings only/);
  assert.match(buildMedicationsTextPrompt('Apap rano', 'pl', '2026-12-23'),
    /TAG CHOSEN BY THE USER: everything/);
  // Request validation: focus defaults to all, unknown tag rejected.
  assert.equal(validateMedicationsTextRequest(
    { text: 'Apap rano', language: 'pl', consent: true }).focus, 'all');
  assert.throws(() => validateMedicationsTextRequest(
    { text: 'Apap rano', language: 'pl', consent: true, focus: 'diet' }), /focus must be one of/);
  const full = { medications: [{ name: 'Apap' }], appointments: [{ title: 'Wizyta' }],
    glucoseReadings: [{ value: 120 }], bpReadings: [{ systolic: 130 }] };
  assert.deepEqual(applyExtractionFocus(full, 'medications'),
    { medications: full.medications, appointments: [], glucoseReadings: [], bpReadings: [] });
  assert.deepEqual(applyExtractionFocus(full, 'readings').medications, []);
  assert.equal(applyExtractionFocus(full, 'all'), full);

  let seen = null;
  const provider = stubProvider(async (args) => {
    seen = args;
    return {
      medications: [{ name: 'Apap', doseText: '1 tabletka rano', times: ['08:00'],
        frequency: 'daily', days: [], intervalDays: 1, startDate: null,
        stock: 20, confidence: 'high' }],
      appointments: [{ title: 'Wizyta u lekarza', date: '2027-01-20', time: null,
        doctorType: 'gp', place: '', note: '', confidence: 'high' }],
      glucoseReadings: [{ date: null, time: null, value: 120, unit: 'mg/dl',
        context: 'fasting', tags: [], confidence: 'high' }],
      bpReadings: [{ date: null, time: null, systolic: 130, diastolic: 85,
        pulse: 70, context: 'morning', arm: 'unknown', confidence: 'high' }],
    };
  });
  await withServer({ provider }, async (base) => {
    // Tag "Leki": even if the model returns everything, only meds survive.
    let res = await post(base, '/v1/extract-medications', {
      text: 'Apap rano, wizyta 20 stycznia, cukier 120', language: 'pl',
      consent: true, focus: 'medications',
    });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.medications[0].name, 'Apap');
    assert.deepEqual(body.appointments, []);
    assert.deepEqual(body.glucoseReadings, []);
    assert.deepEqual(body.bpReadings, []);
    assert.match(seen.prompt, /medications only/);
    // Tag "Pomiary": only glucose/BP survive.
    res = await post(base, '/v1/extract-medications', {
      text: 'Cukier 120 na czczo, ciśnienie 130 na 85', language: 'pl',
      consent: true, focus: 'readings',
    });
    body = await res.json();
    assert.deepEqual(body.medications, []);
    assert.deepEqual(body.appointments, []);
    assert.equal(body.glucoseReadings[0].valueMgDl, 120);
    assert.equal(body.bpReadings[0].systolic, 130);
    // Unknown tag is rejected before any analysis.
    res = await post(base, '/v1/extract-medications', {
      text: 'Apap rano', language: 'pl', consent: true, focus: 'diet',
    });
    assert.equal(res.status, 400);
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of ['quick-tag-row', 'data-quick-tag', 'quickTag',
      'Tag — czego dotyczy notatka?', 'Wszystko', 'Leki', 'Wizyta', 'Pomiary',
      'analizowane będzie tylko to, np. same leki', 'focus: quickTag',
      'Everything', 'Medications', 'Readings']) {
      assert.ok(html.includes(phrase), `missing quick tag: ${phrase}`);
    }
  });
});

test('quick add from home: note normalise/group/preview/backup, phrases', async () => {
  const note = ruthyLogic.normaliseNote({
    id: 'n1', date: '2026-12-23', time: '18:30',
    text: 'Buy test strips', personId: 'son1',
  });
  assert.equal(note.text, 'Buy test strips');
  const longNote = ruthyLogic.normaliseNote({ date: '2026-12-23',
    text: 'Stop if dizzy. ' + 'x'.repeat(2000) });
  assert.ok(longNote.text.length > 2000);
  assert.equal(note.personId, 'son1');
  assert.equal(ruthyLogic.normaliseNote({ date: '2026-12-23', text: '  ' }), null);
  assert.equal(ruthyLogic.normaliseNote({ date: 'nope', text: 'X' }), null);
  const days = ruthyLogic.groupByDay({ notes: [note] });
  assert.equal(days[0].notes[0].text, 'Buy test strips');
  const preview = ruthyLogic.homePreview({ notes: [note] }, '2026-12-23');
  assert.equal(preview.today[0].type, 'notes');
  assert.ok(preview.dots['2026-12-23'].includes('notes'));
  const backup = backupLogic.buildBackup({ notes: [note] });
  assert.equal(backup.notes[0].text, 'Buy test strips');
  const parsed = backupLogic.parseBackup(JSON.stringify(backup));
  assert.equal(parsed.backup.notes[0].personId, 'son1');
  const merged = backupLogic.mergeBackup({ notes: [] }, parsed.backup);
  assert.equal(merged.notes.length, 1);
  // Diet meal notes: normalise/group/preview/backup round-trip.
  const meal = ruthyLogic.normaliseMeal({
    id: 'f1', date: '2026-12-23', time: '08:15', mealType: 'breakfast',
    text: 'Oatmeal with apple', personId: 'son1',
  });
  assert.equal(meal.mealType, 'breakfast');
  assert.equal(ruthyLogic.normaliseMeal({ date: '2026-12-23', text: '  ' }), null);
  assert.equal(ruthyLogic.normaliseMeal({ date: '2026-12-23', text: 'Soup', mealType: 'bogus' }).mealType, 'other');
  assert.equal(ruthyLogic.groupByDay({ meals: [meal] })[0].meals[0].text, 'Oatmeal with apple');
  const mealPreview = ruthyLogic.homePreview({ meals: [meal] }, '2026-12-23');
  assert.equal(mealPreview.today[0].type, 'diet');
  assert.ok(mealPreview.dots['2026-12-23'].includes('diet'));
  const mealBackup = backupLogic.buildBackup({ meals: [meal] });
  assert.equal(mealBackup.meals[0].text, 'Oatmeal with apple');
  const mealParsed = backupLogic.parseBackup(JSON.stringify(mealBackup));
  assert.equal(mealParsed.backup.meals[0].mealType, 'breakfast');
  assert.equal(backupLogic.mergeBackup({ meals: [] }, mealParsed.backup).meals.length, 1);
  await withServer({}, async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    for (const phrase of [
      'id="quick-add-open"', 'quick-add-wrap', 'dictate-icon', 'quick-add-caption', 'id="quick-panel"',
      'id="quick-type"', 'id="quick-person"', 'id="quick-dictate"',
      'id="quick-check"', 'id="quick-confirm"', 'id="quick-save"',
      'Voice note — doctor recommendations', 'Notatka głosowa — zalecenia lekarza',
      'Nóta gutha — moltaí dochtúra', 'value="voice"',
      'Notatka głosowa (zalecenia lekarza)', 'quickPending.transcript',
      'Szybka notatka', 'Quick note', 'Nóta tapa',
      'rsr-ruthy-notes-v1', "rCalShow('notes')", 'Notatki',
      'renderQuickAdd', 'quickPending', 'r-open-voice', 'r-open-voice-label',
      'quickDictate', "quickAdd:'Add to calendar'", "quickAdd:'Dodaj do kalendarza'", "quickAdd:'Cuir leis an bhféilire'",
      'width:84px; height:84px', 'border-radius:50%',
      'viewBox="0 0 300 300"', '<rect x="137" y="76" width="26" height="82" rx="13"',
      'M114 152 A36 42 0 0 0 186 152',
    ]) assert.ok(html.includes(phrase), `missing phrase: ${phrase}`);
    // The + button and its panel live in the home Ruthy frame, so a
    // note can be added without entering Ruthy.
    assert.ok(html.indexOf('class="ruthy-frame"') < html.indexOf('id="quick-add-open"'));
    // Microphone icon sits BELOW the home calendar preview, so added
    // entries are visible in the calendar above it. The preview keeps
    // its original side-by-side layout (mini month + today list),
    // exactly as before the voice patch; only the mic sits below it.
    assert.ok(html.indexOf('id="ruthy-home-preview"') < html.indexOf('id="quick-add-open"'));
    assert.ok(html.indexOf('id="quick-add-open"') < html.indexOf('id="quick-panel"'));
    assert.ok(html.includes('.ruthy-preview-main { display:flex; gap:16px; flex-wrap:wrap; }'));
    assert.ok(html.includes('.ruthy-mini-cal { flex:1 1 160px; min-width:150px; }'));
    assert.ok(html.includes('.ruthy-preview-side { flex:1 1 180px; min-width:170px;'));
    assert.ok(html.includes('<button type="button" class="ruthy-preview" id="ruthy-home-preview"'));
    // Calendar renders before the quick panel, so a quick-panel error
    // can never leave the home calendar invisible.
    assert.ok(html.indexOf('renderRuthyHomePreview();\n  if (typeof renderQuickAdd') > 0);
    assert.ok(html.includes('quickSavedShowCalendar'));
    assert.ok(html.indexOf('id="quick-panel"') < html.indexOf('id="ruthy"'));
    assert.ok(!html.includes('🎤'));
    // Microphone only — no wave bars beside it.
    assert.ok(!html.includes('x1="64"'));
    assert.ok(!html.includes('x1="94"'));
    assert.ok(!html.includes('x1="206"'));
    assert.ok(!html.includes('x1="236"'));
    // Mic under home calendar opens dictation and starts listening,
    // it must not navigate to Ruthy.
    assert.ok(html.includes('function openQuickDictation'));
    assert.ok(html.includes("$('quick-add-open').addEventListener('click', openQuickDictation)"));
    assert.ok(html.includes('startQuickDictation();'));
    // Mic inside Ruthy stays in Ruthy: the dictation panel moves into
    // the Ruthy hub slot instead of navigating back home.
    assert.ok(html.includes('id="r-quick-slot"'));
    assert.ok(html.indexOf('id="ruthy"') < html.indexOf('id="r-quick-slot"'));
    assert.ok(html.includes("openQuickDictation(event, 'ruthy')"));
    assert.ok(html.includes('function moveQuickPanel'));
    assert.ok(html.includes("$('r-quick-slot').appendChild(panel)"));
    assert.ok(!html.includes("$('r-open-voice').addEventListener('click', function () {\n  ruthyPanel = 'hub';\n  show('home');"));
    // Saving from Ruthy refreshes and shows the Ruthy calendar in place.
    assert.ok(html.includes("if (quickOrigin === 'ruthy')"));
    // Empty stock field must not skip a dictated medication.
    assert.ok(!html.includes("stockRaw === '' ? null : RSRRuthy.normaliseMedication"));
    assert.ok(html.includes("stock: stockRaw === '' ? null : parseInt(stockRaw, 10),\n      frequency: m.frequency"));
    assert.ok(html.includes('Ile masz tabletek / dawek (opcjonalnie)'));
    // Medication label is just "Leki" / "Medications" / "Cógais",
    // not "Kalendarz leków" (calendar entries, hub button, heading).
    assert.ok(html.includes("meds:'Leki'"));
    assert.ok(html.includes("meds:'Medications'"));
    assert.ok(html.includes("meds:'Cógais'"));
    assert.ok(!html.includes("meds:'Kalendarz leków'"));
    // Round toggle icon after a medication calendar entry: empty
    // circle = not marked, green tick = taken, click toggles it via
    // the same data-r-dose handler as the medication list.
    assert.ok(html.includes('class="r-cal-dose-toggle'));
    assert.ok(html.includes('.r-cal-dose-toggle.taken { background:#2e7d32; }'));
    assert.ok(html.includes('function rCalDoseBtn(l)'));
    assert.ok(html.includes("{ medId: x.medId, date: date, time: x.time, name: x.name, taken: x.status === 'taken' }"));
    // "Wziąłem wszystkie leki" button marks all of today's doses taken.
    assert.ok(html.includes("markAllTaken:'Wziąłem wszystkie leki'"));
    assert.ok(html.includes("markAllTaken:'I took all my medication'"));
    assert.ok(html.includes('data-r-dose-all'));
    // Period label is "Cykl menstruacyjny" / "Menstrual cycle" /
    // "Timthriall míosta", never "Miesiączka" / "Period" / "Míosta".
    assert.ok(html.includes("period:'Cykl menstruacyjny'"));
    assert.ok(html.includes("period:'Menstrual cycle'"));
    assert.ok(html.includes("period:'Timthriall míosta'"));
    assert.ok(!html.includes("period:'Miesiączka'"));
    assert.ok(!html.includes("period:'Period'"));
    assert.ok(!html.includes("period:'Míosta'"));
    assert.ok(!html.includes('miesiącz'));
    // Gentle educational note about irregular cycles + doctor visit.
    assert.ok(html.includes('periodIrregular'));
    assert.ok(html.includes('warto porozmawiać o tym z lekarzem'));
    assert.ok(html.includes('it is worth talking to your doctor'));
    assert.ok(html.includes('is fiú labhairt le do dhochtúir'));
    assert.ok(html.includes('rCalDoseBtn(l)'));
    assert.ok(html.includes('aria-pressed='));
    // New dictation after a save starts fresh: the previous
    // transcript is cleared, never appended to.
    assert.ok(html.includes('function clearQuickTranscript()'));
    assert.ok(html.includes('quickFreshNote = true'));
    assert.ok(html.includes('if (quickFreshNote) clearQuickTranscript();'));
    assert.ok(html.includes('if (total) clearQuickTranscript();'));
    assert.ok(!html.includes('if (total && !skipped)'));
    assert.ok(html.includes('medVoiceFresh = true'));
    assert.ok(html.includes("if (medVoiceFresh) { $('r-med-voice-text').value = '';"));
    assert.ok(html.includes("$('r-top-calendar').scrollIntoView"));
  });
});

test('usage counters count completed X-Ray analyses and Ruthy chat, aggregate only', async () => {
  let call = 0;
  const provider = stubProvider(async () => {
    call += 1;
    return call === 1
      ? structuredClone(DESCRIBE_OK)
      : { reply: 'Cześć!', action: { type: 'none', title: '', date: '', time: '' } };
  });
  await withServer({ provider }, async (base) => {
    const before = await (await fetch(`${base}/v1/stats`)).json();
    assert.equal(before.totals.xrayAnalyses, 0);
    assert.equal(before.totals.ruthyLiveConversations, 0);
    assert.equal(before.resetsOnRestart, true);
    assert.ok(before.since);

    const describe = await post(base, '/v1/describe-scan',
      pngBody({ scanType: 'kidney_ct', style: 'plain' }));
    assert.equal(describe.status, 200);
    const chat = await post(base, '/v1/ruthy-chat',
      { consent: true, message: 'Cześć', language: 'pl' });
    assert.equal(chat.status, 200);

    const stats = await (await fetch(`${base}/v1/stats`)).json();
    assert.equal(stats.totals.xrayAnalyses, 1);
    assert.equal(stats.totals.ruthyChatMessages, 1);
    assert.equal(stats.totals.ruthyLiveConversations, 0);
    assert.equal(JSON.stringify(stats).includes('Cześć'), false);

    const badRange = await fetch(`${base}/v1/stats?from=2027-01-10&to=2027-01-01`);
    assert.equal(badRange.status, 400);
  });
});
