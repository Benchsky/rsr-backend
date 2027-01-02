import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { decodeAndStripImage } from './image.mjs';
import {
  REPORT_PHOTO_MAX_BYTES, reportConfigFromEnv, reportConfigured,
  sendReportEmail, validateReportRequest,
} from './report.mjs';
import {
  buildDescribePrompt,
  buildDetectPrompt,
  buildBloodPressureExtractPrompt,
  buildGlucoseExtractPrompt,
  buildMedicationsExtractPrompt,
  buildMedicationsTextPrompt,
  createVisionProvider,
  providerConfigFromEnv,
} from './provider.mjs';
import {
  HttpError,
  validateClientRequest,
  validateDescription,
  validateDetectResult,
  validateBloodPressureExtract,
  validateGlucoseExtract,
  validateMedicationsExtract,
  validateMedicationsTextRequest, applyExtractionFocus,
} from './validation.mjs';

/**
 * Radiology Screen Reader backend.
 *
 * Implements docs/API_CONTRACT.md exactly:
 *   GET  /                    (full RSR web app, same-origin API)
 *   GET  /health              (also /healthz)
 *   GET  /privacy             (public privacy policy page)
 *   POST /v1/detect-scan-type
 *   POST /v1/describe-scan
 *   POST /v1/extract-glucose  (handwritten glucose note -> readings to confirm)
 *   POST /v1/extract-blood-pressure  (handwritten BP note -> readings to confirm)
 *   POST /v1/extract-medications  (doctor recommendations photo -> meds to confirm)
 *   POST /v1/report-issue     (problem report emailed to support; optional
 *   GET  /v1/stats            (anonymous aggregate usage counters)
 *                              consented photo, metadata stripped, not stored)
 *
 * Privacy: images live only in memory for one request, metadata segments
 * are stripped before the provider call, file names are never forwarded,
 * and request bodies / image data are never logged or stored.
 */

function positiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Like positiveInt, but 0 is honoured (DAILY_ANALYSIS_LIMIT=0 blocks analyses). */
function nonNegativeInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function configFromEnv(env = process.env) {
  return {
    port: positiveInt(env.PORT, 8787),
    host: env.HOST?.trim() || '0.0.0.0',
    maxImageBytes: positiveInt(env.MAX_IMAGE_BYTES, 8 * 1024 * 1024),
    rateLimitPerMinute: positiveInt(env.RATE_LIMIT_PER_MINUTE, 30),
    dailyAnalysisLimit: nonNegativeInt(env.DAILY_ANALYSIS_LIMIT, 50),
    dailyReportLimit: nonNegativeInt(env.DAILY_REPORT_LIMIT, 20),
    report: reportConfigFromEnv(env),
    allowedOrigins: (env.ALLOWED_ORIGINS?.trim() || '*')
      .split(',').map((o) => o.trim()).filter(Boolean),
    provider: providerConfigFromEnv(env),
  };
}

function corsHeaders(req, allowedOrigins) {
  const origin = req.headers.origin;
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (!origin) return headers;
  if (allowedOrigins.includes('*')) headers['Access-Control-Allow-Origin'] = '*';
  else if (allowedOrigins.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

const PRIVACY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy Policy — RSR Radiology Screen Reader</title>
<style>
  body { font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
         color: #202124; background: #ffffff; line-height: 1.55;
         max-width: 720px; margin: 0 auto; padding: 32px 20px 56px; }
  h1 { font-size: 26px; line-height: 1.25; }
  h2 { font-size: 18px; margin-top: 28px; }
  .updated { color: #5f6368; }
</style>
</head>
<body>
<h1>Privacy Policy — RSR Radiology Screen Reader</h1>
<p class="updated">Last updated: 22 December 2026</p>
<p>RSR Radiology Screen Reader is an educational app that describes medical
images in plain language. It is an educational and research prototype only.
It is not a medical device and it does not provide a diagnosis, rule out any
condition, or recommend treatment. Always check with a doctor or another
qualified healthcare professional before making any medical decision.</p>

<h2>What happens to a photo you choose</h2>
<p>When you choose or take a photo and agree in the app, the image is sent
over an encrypted (HTTPS) connection to our server (the RSR backend), which
forwards it to a third-party AI service, <strong>OpenAI</strong>, to generate
an educational description. Image metadata (such as EXIF data) is stripped
before the image is sent to OpenAI, and the file name is not forwarded.</p>
<p><strong>We do not store your image on our server.</strong> The image is
held in memory only for the time needed to generate the description and is
not written to disk or logged by the RSR backend. Please do not upload
images containing personal data, such as your name, date of birth, or
patient identifiers.</p>

<h2>Ruthy — care assistant: test results and care routines</h2>
<p>Ruthy is the care-routine side of RSR: glucose and blood pressure diaries,
reminders, a medication calendar (your own schedule and stock count),
doctor appointments and examinations, care checks (teeth colour/smile, skin,
nails), sleep, weight and mood entries, family profiles (so entries can be
kept for each family member), period diary entries, quick calendar notes and scan results you
choose to add to the calendar (the image-kind heading and summary only —
the photo itself is not stored in the calendar entry). All Ruthy entries,
including family profiles, period data and care-check photos, are stored
in your browser or on your device. If you create an account and log in,
they are also synchronised to your account (stored with our account
provider, Supabase, in Ireland) so you can use them on another device;
logging out stops syncing, and entries stay on the device. Care-check
photos are only uploaded as part of that account sync if you log in. Reminders are an
in-app list only; no push notifications are sent. Ruthy gives no diagnosis
and no medication or dose advice.</p>
<p>Glucose and blood pressure readings you enter or confirm are stored in your browser or
on your device, and in your account if you log in to sync. If you photograph a handwritten note,
the photo is sent the same way as a scan photo (via the RSR backend to
OpenAI, metadata stripped, not stored) so the readings can be read back to
you for checking; nothing is saved until you confirm the values. The same
applies to a photo of doctor recommendations or a prescription note used
to fill in the medication calendar: it is sent only with your consent, for
transcription only, is not stored, and nothing is saved until you check
and confirm every medication. Please do
not include your name or other personal data in the photo. The same applies if you dictate or type the recommendations instead: the text is sent only with your consent to read the medications, appointments and glucose/blood-pressure readings you mention, is not stored on our server, and nothing is saved until you confirm. Voice recognition itself is done by your browser or phone keyboard, which may process your voice under its own privacy terms.</p>

<h2>Problem reports</h2>
<p>If you use “Report a problem”, your description, the device/browser
details you choose to add, and a contact email if you give one are emailed
to our support inbox, <strong>support@rsr-med.com</strong>, so we can
investigate. Reports are delivered through our email provider,
<strong>Resend</strong>, which processes the report (and any consented
photo) only to deliver that email. You may optionally attach a photo (for example a screenshot).
A photo is only sent if you tick the consent box for it; its metadata is
stripped before sending, it is used only to investigate your report, and
it is deleted after the report is resolved. Please do not attach medical
images containing your name or other personal data. Reports are not stored
on our server.</p>

<h2>What stays on your device</h2>
<p>On the website, Previous results — including a smaller copy of each
photo and its description — are stored only in your browser
(localStorage, up to the 20 most recent results) so you can reopen them.
They are not stored on our server unless you log in, in which case they
are synchronised to your account as described above. You can delete a single result or all
of them at any time in Previous results; clearing your browser data also
removes them. In the mobile app, descriptions you save are stored only on
your device, you can delete them in the app at any time, and deleting the
app removes them. Your language choice and your consent choice are also
remembered only on your device or in your browser.</p>

<h2>What we do not do</h2>
<p>We keep anonymous aggregate counters of completed X-Ray analyses and
Ruthy live conversations by day, with no personal data, to understand
usage. These counters are held in server memory and reset when the
server restarts.</p>
<p>An account is optional and only used to synchronise your entries
between devices; we do not collect your name or location. Your account
email address is held by our account provider (Supabase) for login, and
login emails are sent through Resend. An email address is also received if you choose to include one
in a problem report. We do not use advertising or tracking, and we do not
sell data.</p>

<h2>Children</h2>
<p>The app is intended for adults learning about medical images.</p>
</body>
</html>
`;

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(html);
}

/**
 * Static web app served at GET / so the full RSR version can be shared as
 * one link from this backend (Render). Self-contained page in public/ —
 * no external CDN; it calls the same-origin /v1 API. Files are read once
 * at startup and served from a fixed whitelist (no path traversal).
 */
const PUBLIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/live-icon.png': ['live-icon.png', 'image/png'],
  '/logo-cross.png': ['logo-cross.png', 'image/png'],
  '/bmi-shadow.png': ['bmi-shadow.png', 'image/png'],
  '/bmi-woman.webp': ['bmi-woman.webp', 'image/webp'],
  '/bmi-chart.webp': ['bmi-chart.webp', 'image/webp'],
  '/bmi-chart-woman.png': ['bmi-chart-woman.png', 'image/png'],
  '/bmi-chart-woman.webp': ['bmi-chart-woman.webp', 'image/webp'],
  '/bmi-chart-man.png': ['bmi-chart-man.png', 'image/png'],
  '/bmi-chart-man.webp': ['bmi-chart-man.webp', 'image/webp'],
  '/icon-row-pink.png': ['icon-row-pink.png', 'image/png'],
  '/glucose.js': ['glucose.js', 'text/javascript; charset=utf-8'],
  '/blood-pressure.js': ['blood-pressure.js', 'text/javascript; charset=utf-8'],
  '/backup.js': ['backup.js', 'text/javascript; charset=utf-8'],
  '/ruthy.js': ['ruthy.js', 'text/javascript; charset=utf-8'],
};
const publicAssets = new Map();
for (const [route, [file, contentType]] of Object.entries(PUBLIC_FILES)) {
  try {
    publicAssets.set(route, {
      contentType,
      body: readFileSync(new URL(`../public/${file}`, import.meta.url)),
    });
  } catch {
    // Asset missing (e.g. partial checkout): route 404s, API still works.
  }
}

function sendAsset(res, asset, extraHeaders = {}) {
  res.writeHead(200, {
    'Content-Type': asset.contentType,
    'Content-Length': asset.body.length,
    'Cache-Control': /text\/html|javascript/.test(asset.contentType) ? 'no-cache' : 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(asset.body);
}


/**
 * Anonymous aggregate usage counters for the private Saturday report:
 * completed X-Ray analyses and Ruthy conversations, by UTC day. No user,
 * IP, image, message or calendar data is recorded. In memory only (free
 * tier, no database), so counts reset on deploy/restart; `since` in the
 * /v1/stats response says from when the current counts run, so a partial
 * period is never presented as a full week. Days older than 90 days are
 * pruned.
 */
export const USAGE_COUNTER_NAMES = [
  'xrayAnalyses', 'ruthyLiveConversations', 'xrayLiveConversations', 'ruthyChatMessages',
];
export function createUsageCounters(now = () => new Date()) {
  const startedAt = now().toISOString();
  const byDay = new Map();
  const emptyDay = () => Object.fromEntries(USAGE_COUNTER_NAMES.map((n) => [n, 0]));
  return {
    increment(name) {
      if (!USAGE_COUNTER_NAMES.includes(name)) return;
      const day = now().toISOString().slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, emptyDay());
      byDay.get(day)[name] += 1;
      const cutoff = new Date(now().getTime() - 90 * 86_400_000).toISOString().slice(0, 10);
      for (const key of byDay.keys()) if (key < cutoff) byDay.delete(key);
    },
    snapshot(from, to) {
      const totals = emptyDay();
      const days = {};
      for (const day of [...byDay.keys()].sort()) {
        if (day < from || day > to) continue;
        days[day] = { ...byDay.get(day) };
        for (const name of USAGE_COUNTER_NAMES) totals[name] += byDay.get(day)[name];
      }
      return { since: startedAt, from, to, totals, byDay: days, resetsOnRestart: true };
    },
  };
}

/**
 * Daily cost/abuse cap on analyses. Counts POST /v1/describe-scan and
 * POST /v1/extract-glucose, POST /v1/extract-blood-pressure and
 * POST /v1/extract-medications calls
 * (the cheaper detect call is not
 * counted but stays under the per-IP per-minute rate limit). The counter
 * is in memory, keyed by UTC date, so it resets at UTC midnight and on
 * every deploy/restart. A call is counted once its request has validated
 * and is about to reach the provider, so failed provider attempts still
 * count (they still cost). DAILY_ANALYSIS_LIMIT=0 blocks all analyses.
 */
function createDailyAnalysisLimiter(limit) {
  let day = '';
  let count = 0;
  return (now = new Date()) => {
    const today = now.toISOString().slice(0, 10); // UTC date
    if (today !== day) {
      day = today;
      count = 0;
    }
    if (count >= limit) {
      const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((midnight - now.getTime()) / 1000)) };
    }
    count += 1;
    return { allowed: true, remaining: limit - count };
  };
}

async function readJsonBody(req, maxBodyBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBodyBytes) {
      throw new HttpError(413, 'image_too_large', 'Request body is too large. Please use a smaller image.');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

/** Simple fixed-window per-IP limiter. In-memory only; resets on restart. */
function createRateLimiter(limitPerMinute) {
  const windows = new Map();
  return (key, now = Date.now()) => {
    const windowStart = Math.floor(now / 60_000);
    const entry = windows.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      windows.set(key, { windowStart, count: 1 });
      if (windows.size > 10_000) windows.clear();
      return true;
    }
    entry.count += 1;
    return entry.count <= limitPerMinute;
  };
}

/**
 * Call the provider and validate its JSON. Overlong or empty prose is
 * normalised by the validators, but a response can still fail strict
 * safety validation (bad enum, a class outside the allow-list,
 * coordinates outside the image, malformed JSON). Rather than failing
 * the user's request outright, ask the provider up to twice to repair
 * its own output, naming the latest validation problem each time
 * (live 2026-12-13: one repair was not always enough). Provider/
 * transport errors (timeout, rate limit, unreachable) are not retried,
 * and a third invalid response still 502s — invalid content is never
 * passed to the app.
 */
const MAX_REPAIR_RETRIES = 2;

async function callVisionValidated(vision, { prompt, imageBuffer, mimeType, repairHint }, validate) {
  let currentPrompt = prompt;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const raw = await vision.callVision({ prompt: currentPrompt, imageBuffer, mimeType });
      return validate(raw);
    } catch (err) {
      if (!(err instanceof HttpError) || err.code !== 'invalid_provider_response') throw err;
      if (attempt >= MAX_REPAIR_RETRIES) throw err;
      currentPrompt = [
        prompt,
        `Your previous reply was rejected: ${err.message}`,
        'Reply again with one corrected JSON object only, in exactly the shape requested above.',
        repairHint || [
          'No extra or missing keys, every text field present and non-empty (summary and imageKind',
          'must never be empty), enum and class values exactly as specified, finding coordinates',
          'as percentages with x/y the CENTRE of a TIGHT highlight ellipse exactly on the specific',
          'finding (width and height each typically 5-25 percent and never more than 35, the whole',
          'ellipse inside the image), the side named in the text matching the ellipse side, at most',
          '8 findings, and every text field short (summary under 800 characters).',
        ].join(' '),
      ].join(' ');
    }
  }
}

export function createServer({ config = configFromEnv(), provider, reportSender, logger = console } = {}) {
  const vision = provider ?? createVisionProvider(config.provider);
  const allowRequest = createRateLimiter(config.rateLimitPerMinute);
  const allowAnalysis = createDailyAnalysisLimiter(config.dailyAnalysisLimit ?? 50);
  const allowReport = createDailyAnalysisLimiter(config.dailyReportLimit ?? 20);
  const usage = createUsageCounters();
  const reportConfig = config.report ?? reportConfigFromEnv({});
  const sendReport = reportSender ?? ((report, photoBuffer) => sendReportEmail(reportConfig, report, photoBuffer));
  // Base64 inflates bytes by ~4/3; allow JSON envelope overhead on top.
  const maxBodyBytes = Math.ceil(config.maxImageBytes * 1.4) + 64 * 1024;

  const server = createHttpServer(async (req, res) => {
    const started = Date.now();
    const cors = corsHeaders(req, config.allowedOrigins);
    let status = 500;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname.replace(/\/$/, '') || '/';

      if (req.method === 'OPTIONS') {
        status = 204;
        res.writeHead(204, cors);
        res.end();
        return;
      }

      if (publicAssets.has(path)) {
        if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', `Use GET for ${path}.`);
        status = 200;
        sendAsset(res, publicAssets.get(path), cors);
        return;
      }

      if (path === '/health' || path === '/healthz') {
        if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET for /health.');
        status = 200;
        sendJson(res, 200, {
          status: 'ok',
          service: 'radiology-screen-reader-backend',
          providerConfigured: Boolean(vision.configured),
          reportConfigured: reportConfigured(reportConfig),
          educationalUseOnly: true,
        }, cors);
        return;
      }


      if (path === '/v1/stats') {
        if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET for /v1/stats.');
        const dayRe = /^\d{4}-\d{2}-\d{2}$/;
        const today = new Date().toISOString().slice(0, 10);
        const to = dayRe.test(url.searchParams.get('to') || '') ? url.searchParams.get('to') : today;
        const fromParam = url.searchParams.get('from');
        const from = dayRe.test(fromParam || '')
          ? fromParam
          : new Date(Date.parse(to) - 6 * 86_400_000).toISOString().slice(0, 10);
        if (from > to) throw new HttpError(400, 'invalid_request', 'from must not be after to.');
        status = 200;
        sendJson(res, 200, usage.snapshot(from, to), cors);
        return;
      }

      if (path === '/privacy') {
        if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET for /privacy.');
        status = 200;
        sendHtml(res, 200, PRIVACY_HTML, cors);
        return;
      }

      if (path === '/v1/report-issue') {
        if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST for /v1/report-issue.');
        if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
          throw new HttpError(400, 'invalid_content_type', 'Content-Type must be application/json.');
        }
        const clientKey = req.socket.remoteAddress ?? 'unknown';
        if (!allowRequest(clientKey)) {
          throw new HttpError(429, 'rate_limited', 'Too many requests. Please wait a minute and try again.');
        }
        const reportBodyBytes = Math.ceil(REPORT_PHOTO_MAX_BYTES * 1.4) + 64 * 1024;
        const report = validateReportRequest(await readJsonBody(req, reportBodyBytes));
        // Strip photo metadata before it leaves this server; never stored/logged.
        const photoBuffer = report.photo
          ? decodeAndStripImage(report.photo.imageBase64, report.photo.mimeType, REPORT_PHOTO_MAX_BYTES)
          : null;
        if (!reportSender && !reportConfigured(reportConfig)) {
          throw new HttpError(503, 'report_not_configured',
            'Problem reports are not configured yet. Please try again later.');
        }
        const daily = allowReport();
        if (!daily.allowed) {
          status = 429;
          sendJson(res, 429, {
            error: { code: 'report_daily_limit_reached', message: 'The daily limit of problem reports has been reached. Please try again tomorrow.' },
          }, { ...cors, 'Retry-After': String(daily.retryAfterSeconds) });
          return;
        }
        try {
          await sendReport(report, photoBuffer);
        } catch {
          throw new HttpError(502, 'report_send_failed', 'Your report could not be sent. Please try again later.');
        }
        status = 200;
        sendJson(res, 200, { ok: true }, cors);
        return;
      }

      const isDetect = path === '/v1/detect-scan-type';
      const isDescribe = path === '/v1/describe-scan';
      const isGlucose = path === '/v1/extract-glucose';
      const isBloodPressure = path === '/v1/extract-blood-pressure';
      const isMedications = path === '/v1/extract-medications';
      const isRuthyChat = path === '/v1/ruthy-chat';
      const isGeminiLiveToken = path === '/v1/gemini-live-token';
      if (!isDetect && !isDescribe && !isGlucose && !isBloodPressure && !isMedications && !isRuthyChat && !isGeminiLiveToken) throw new HttpError(404, 'not_found', `No route for ${req.method} ${path}.`);
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', `Use POST for ${path}.`);
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        throw new HttpError(400, 'invalid_content_type', 'Content-Type must be application/json.');
      }
      const clientKey = req.socket.remoteAddress ?? 'unknown';
      if (!allowRequest(clientKey)) {
        throw new HttpError(429, 'rate_limited', 'Too many requests. Please wait a minute and try again.');
      }

      const rawBody = await readJsonBody(req, maxBodyBytes);
      // Dictated/typed recommendations: text mode of extract-medications.
      if (isMedications && rawBody && typeof rawBody.text === 'string') {
        const textBody = validateMedicationsTextRequest(rawBody);
        const daily = allowAnalysis();
        if (!daily.allowed) {
          status = 429;
          sendJson(res, 429, { error: { code: 'daily_limit_reached', message: 'The daily limit of analyses has been reached. Please try again tomorrow.' } }, { ...cors, 'Retry-After': String(daily.retryAfterSeconds) });
          return;
        }
        const result = await callVisionValidated(vision, {
          prompt: buildMedicationsTextPrompt(textBody.text, textBody.language, undefined, textBody.focus),
          imageBuffer: null, mimeType: null,
          repairHint: 'Medications and appointments arrays only, same shape as medication extraction plus appointments (title, date YYYY-MM-DD or null, time HH:MM or null, doctorType enum, place, note, confidence), glucoseReadings (value, unit mg/dl or mmol/l, context, tags, date/time or null, confidence) and bpReadings (systolic, diastolic, pulse or null, context, arm, date/time or null, confidence); no personal data, never invent doses, times, quantities, dates or appointments.',
        }, (raw) => validateMedicationsExtract(raw));
        status = 200; sendJson(res, 200, result, cors); return;
      }

      if (isGeminiLiveToken) {
        if (!rawBody || rawBody.consent !== true) {
          throw new HttpError(400, 'invalid_request', 'Consent is required.');
        }
        const geminiKey = process.env.GEMINI_API_KEY;
        if (!geminiKey) {
          throw new HttpError(503, 'gemini_not_configured', 'Live conversation is not configured.');
        }
        const daily = allowAnalysis();
        if (!daily.allowed) {
          status = 429;
          sendJson(res, 429, { error: { code: 'daily_limit_reached', message: 'The daily limit has been reached. Please try again tomorrow.' } }, { ...cors, 'Retry-After': String(daily.retryAfterSeconds) });
          return;
        }
        const lang = ['en','pl','ga'].includes(rawBody.language) ? rawBody.language : 'en';
        const liveToday = /^\d{4}-\d{2}-\d{2}$/.test(rawBody.today || '') ? rawBody.today : new Date().toISOString().slice(0,10);
        const configuredLiveModel = process.env.GEMINI_LIVE_MODEL;
        const liveModel = configuredLiveModel && configuredLiveModel !== 'models/gemini-live-1' ? configuredLiveModel : 'models/gemini-4-live';
        const instruction = [
          rawBody.mode === 'xray' ? 'You are X-Ray, a male medical-image assistant. Introduce yourself as X-Ray, never as Ruthy. Explain the image result in plain language, educational only, never diagnose.' : 'You are Ruthy, a friendly health-calendar assistant in an educational app. Speak warmly and briefly, like a natural voice conversation. If the user mentions food, ask what and how much they ate, estimate calories approximately, say it is only an estimate, and ask to confirm saving it in Diet with the calorie estimate.',
          'Reply in language code: ' + lang + ' (pl=Polish, ga=Irish, en=English), unless the user speaks another language, then follow the user.',
          'Today is ' + liveToday + '.',
          'You DO have access to the user calendar and app data in the summary below, and to the description of the last analysed image if included. Always check the summary first and answer from it. Never say you have no access to the calendar or to the last analysed image. Only if a specific item is truly absent from the summary, say it is not in the calendar yet and offer to add it.',
          'Never diagnose, never advise changing medication doses, never say everything is fine or give medical reassurance. For medical concerns suggest talking to a doctor.',
          'When the user asks to add something to the calendar, agree warmly and repeat the details clearly (what, day and time). Ask which category it belongs to when unclear: Activity (walk/Fit/exercise — never call a walk an appointment), medication routine, appointment, measurement, diet, sleep or note. For example a walk is an Activity, tablets are a medication routine. Also, when the calendar summary shows today medication, you may gently ask once whether they have taken today medication. If the calendar summary shows medication stock running low before an upcoming doctor visit, remind the user to ask the doctor for a new prescription at that visit. If asked to review glucose or blood-pressure results, summarise the readings from the calendar summary in plain language, note patterns only as education, never diagnose or advise dose changes, and suggest discussing concerns with their doctor. If you do not know the user name, age group (junior, adult or senior), sex, height, weight, main health conditions or daily routine, first ask whether they want to share this information to personalise the app, and only continue if they agree; ask gently one question at a time and adapt: simpler words and a parent/guardian note for juniors, larger-step guidance and slower pace for seniors, practical routines for adults. Never ask for sensitive identifiers. Guide the user through it: ask what, which day and time, repeat it back, then ask Czy zatwierdzasz dodanie do kalendarza? When the user confirms, tell them to tap the pink Zatwierdź i dodaj button, or say zatwierdzam and the app will add it. Never say you cannot add it.',
          'When the user asks to delete or remove a calendar entry (for example: Usuń notatkę z kalendarza na dzisiaj), you CAN do it: the app finds the entry and shows a confirmation above the text field. Repeat which entry it is, ask Czy na pewno usunąć?, and tell them to tap Usuń, tap the pink confirm tick, or say zatwierdzam. Never say you cannot delete calendar entries or that they must do it themselves. After they confirm, the app deletes it and shows the calendar again so they can see it is gone.',
          'When the user says they have taken medication, or asks to mark a dose or all medication as taken (for example: Zaznacz, że wziąłem witaminę D dzisiaj o 9:00, or Wszystkie leki z dzisiaj były przyjęte), this is marking an EXISTING scheduled dose as taken, never adding a new medication or a duplicate calendar entry. The app finds the existing dose and shows a confirmation above the text field; for all medication it always asks to confirm only today doses. Repeat the medication and time, ask Czy oznaczyć jako wzięte?, and tell them to tap Oznacz jako wzięte, tap the pink confirm tick, or say zatwierdzam. Never ask whether to add it to the calendar, and never say you cannot mark it. After they confirm, the app marks the existing dose taken and shows the calendar again. Marking taken must NEVER delete or remove the medication or dose from the calendar; the dose stays visible with the taken switch on. If several medications are named together, all of them are marked.',
          'Calendar, app data and last analysed image description:\n' + String(rawBody.context || '').slice(0, 6000),
        ].join('\n');
        const now = Date.now();
        const baseToken = {
          uses: 1,
          expireTime: new Date(now + 30 * 60 * 1000).toISOString(),
          newSessionExpireTime: new Date(now + 2 * 60 * 1000).toISOString(),
        };
        const liveConfig = {
          responseModalities: ['AUDIO'],
          systemInstruction: { parts: [{ text: instruction }] },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        };
        // Try fully constrained token first, then model-only, then plain:
        // field support differs between API versions.
        const attempts = [
          { ...baseToken, liveConnectConstraints: { model: liveModel, config: liveConfig } },
          { ...baseToken, liveConnectConstraints: { model: liveModel } },
          baseToken,
        ];
        let tokenName = null;
        for (const attemptBody of attempts) {
          try {
            const tokenRes = await fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
              body: JSON.stringify(attemptBody),
            });
            if (!tokenRes.ok) continue;
            const tokenJson = await tokenRes.json().catch(() => null);
            if (tokenJson && typeof tokenJson.name === 'string' && tokenJson.name) {
              tokenName = tokenJson.name;
              break;
            }
          } catch (e) { /* try next attempt */ }
        }
        if (!tokenName) {
          throw new HttpError(502, 'gemini_token_failed', 'Could not start a live conversation. Please try again later.');
        }
        usage.increment(rawBody.mode === 'xray' ? 'xrayLiveConversations' : 'ruthyLiveConversations');
        status = 200;
        sendJson(res, 200, { token: tokenName, model: liveModel, instruction }, cors);
        return;
      }

      if (isRuthyChat) {
        if (!rawBody || rawBody.consent !== true || typeof rawBody.message !== 'string' || !rawBody.message.trim()) {
          throw new HttpError(400, 'invalid_request', 'Consent and a message are required.');
        }
        const daily = allowAnalysis();
        if (!daily.allowed) {
          status = 429;
          sendJson(res, 429, { error: { code: 'daily_limit_reached', message: 'The daily limit has been reached. Please try again tomorrow.' } }, { ...cors, 'Retry-After': String(daily.retryAfterSeconds) });
          return;
        }
        const lang = ['en','pl','ga'].includes(rawBody.language) ? rawBody.language : 'en';
        const chatToday = /^\d{4}-\d{2}-\d{2}$/.test(rawBody.today || '') ? rawBody.today : new Date().toISOString().slice(0,10);
        const prompt = [
          'You are Ruthy, a friendly care assistant who manages the care calendar in an educational app.',
          'Reply in language code: ' + lang + ' (pl=Polish, ga=Irish, en=English).',
          'Today is ' + chatToday + '. Resolve relative dates from today.',
          'You DO have access to the calendar summary below and the last analysed image description if included. Answer from it; never say you have no access.',
          'Never diagnose, never advise changing medication doses, never say everything is fine. For medical concerns suggest talking to a doctor.',
          'If the user asks to add a note, walk, exercise or reminder, propose ONE action; the app will ask the user to confirm before saving. Do not claim it is already saved.',
          'Return JSON only: {"reply":"short friendly reply","action":{"type":"none|add_note|add_reminder","title":"short title or empty","date":"YYYY-MM-DD or empty","time":"HH:MM or empty"}}',
          'Calendar, app data and last analysed image description:\n' + String(rawBody.context || '').slice(0, 6000),
          'User message: ' + rawBody.message.slice(0, 1000),
        ].join('\n');
        const result = await callVisionValidated(vision, {
          prompt, imageBuffer: null, mimeType: null,
          repairHint: 'JSON only with reply string and action object type none/add_note/add_reminder, title, date YYYY-MM-DD or empty, time HH:MM or empty.',
        }, (raw) => {
          const replyText = raw && (raw.reply || raw.message || raw.summary || raw.text);
          if (typeof replyText !== 'string' || !replyText.trim()) throw new HttpError(502, 'invalid_provider_response', 'Invalid chat reply.');
          const a = raw.action || {};
          const type = ['add_note','add_reminder'].includes(a.type) ? a.type : 'none';
          return { reply: replyText.slice(0, 2000), action: {
            type,
            title: type === 'none' ? '' : String(a.title || '').slice(0, 200),
            date: /^\d{4}-\d{2}-\d{2}$/.test(a.date || '') ? a.date : chatToday,
            time: /^\d{2}:\d{2}$/.test(a.time || '') ? a.time : '',
          } };
        });
        usage.increment('ruthyChatMessages');
        status = 200; sendJson(res, 200, result, cors); return;
      }
      const body = validateClientRequest(rawBody, isDetect ? 'detect' : isGlucose ? 'glucose' : isBloodPressure ? 'blood_pressure' : isMedications ? 'medications' : 'describe');
      const imageBuffer = decodeAndStripImage(body.imageBase64, body.mimeType, config.maxImageBytes);
      // body.fileName is intentionally not forwarded or logged.

      if (isDetect) {
        const result = await callVisionValidated(vision, {
          prompt: buildDetectPrompt(body.selectedType, body.language),
          imageBuffer,
          mimeType: body.mimeType,
        }, (raw) => validateDetectResult(raw, body.language));
        status = 200;
        sendJson(res, 200, result, cors);
      } else {
        // Describe and note extraction both count toward the daily cap.
        const daily = allowAnalysis();
        if (!daily.allowed) {
          status = 429;
          sendJson(res, 429, {
            error: {
              code: 'daily_limit_reached',
              message: 'The daily limit of analyses has been reached. Please try again tomorrow.',
            },
          }, { ...cors, 'Retry-After': String(daily.retryAfterSeconds) });
          return;
        }
        const result = isGlucose
          ? await callVisionValidated(vision, {
            prompt: buildGlucoseExtractPrompt(body.language),
            imageBuffer,
            mimeType: body.mimeType,
            repairHint: 'Readings array only: each reading needs a positive numeric value, unit "mg/dl" or "mmol/l", context one of fasting/before_meal/after_meal/evening/other, tags an array only from exercise/alcohol/illness/steroid/fatty_meal/period/night_shift/injection_site, date "YYYY-MM-DD" or null, time "HH:MM" or null, at most 100 readings, and no personal data.',
          }, (raw) => validateGlucoseExtract(raw))
          : isBloodPressure
            ? await callVisionValidated(vision, {
              prompt: buildBloodPressureExtractPrompt(body.language),
              imageBuffer,
              mimeType: body.mimeType,
              repairHint: 'Readings array only: each reading needs positive numeric systolic and diastolic, pulse a number or null, context one of morning/evening/before_medication/after_medication/other, arm one of left/right/unknown, date "YYYY-MM-DD" or null, time "HH:MM" or null, at most 100 readings, and no personal data.',
            }, (raw) => validateBloodPressureExtract(raw))
          : isMedications
            ? await callVisionValidated(vision, {
              prompt: buildMedicationsExtractPrompt(body.language),
              imageBuffer,
              mimeType: body.mimeType,
              repairHint: 'Medications, appointments, glucoseReadings and bpReadings arrays, same shape as medication text extraction; glucose value/unit mg/dl or mmol/l/context/date/time, BP systolic/diastolic; no personal data, never invent doses, times, quantities or readings.',
            }, (raw) => validateMedicationsExtract(raw))
          : await callVisionValidated(vision, {
            prompt: buildDescribePrompt(body.scanType, body.style, body.language),
            imageBuffer,
            mimeType: body.mimeType,
          }, (raw) => validateDescription(raw, body.scanType, body.language));
        if (isDescribe) usage.increment('xrayAnalyses');
        status = 200;
        sendJson(res, 200, result, cors);
      }
    } catch (err) {
      const httpErr = err instanceof HttpError
        ? err
        : new HttpError(500, 'internal_error', 'Unexpected server error.');
      status = httpErr.status;
      if (!res.headersSent) {
        sendJson(res, status, { error: { code: httpErr.code, message: httpErr.message } }, cors);
      } else {
        res.end();
      }
    } finally {
      // Method/path/status/duration only — never bodies, names or image data.
      logger.info?.(`${req.method} ${req.url?.split('?')[0] ?? ''} ${status} ${Date.now() - started}ms`);
    }
  });

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const config = configFromEnv();
  const server = createServer({ config });
  server.listen(config.port, config.host, () => {
    const configured = Boolean(config.provider.apiKey && config.provider.model);
    console.info(
      `radiology-screen-reader-backend listening on ${config.host}:${config.port} ` +
      `(vision provider ${configured ? 'configured' : 'NOT configured — set VISION_API_KEY (see docs/OPENAI_SETUP_PL.md)'})`,
    );
  });
}
