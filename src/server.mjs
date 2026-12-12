import { createServer as createHttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { decodeAndStripImage } from './image.mjs';
import {
  buildDescribePrompt,
  buildDetectPrompt,
  createVisionProvider,
  providerConfigFromEnv,
} from './provider.mjs';
import {
  HttpError,
  validateClientRequest,
  validateDescription,
  validateDetectResult,
} from './validation.mjs';

/**
 * Radiology Screen Reader backend.
 *
 * Implements docs/API_CONTRACT.md exactly:
 *   GET  /health              (also /healthz)
 *   GET  /privacy             (public privacy policy page)
 *   POST /v1/detect-scan-type
 *   POST /v1/describe-scan
 *
 * Privacy: images live only in memory for one request, metadata segments
 * are stripped before the provider call, file names are never forwarded,
 * and request bodies / image data are never logged or stored.
 */

function positiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function configFromEnv(env = process.env) {
  return {
    port: positiveInt(env.PORT, 8787),
    host: env.HOST?.trim() || '0.0.0.0',
    maxImageBytes: positiveInt(env.MAX_IMAGE_BYTES, 8 * 1024 * 1024),
    rateLimitPerMinute: positiveInt(env.RATE_LIMIT_PER_MINUTE, 30),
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
<p class="updated">Last updated: 12 December 2026</p>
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

<h2>What stays on your device</h2>
<p>Descriptions you save are stored only on your device. You can delete them
in the app at any time. Deleting the app removes them. Your language choice
and your consent choice are also remembered only on your device.</p>

<h2>What we do not do</h2>
<p>We do not ask for an account and we do not collect your name, email
address, or location. We do not use advertising or tracking, and we do not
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
    'Cache-Control': 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(html);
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
 * Call the provider and validate its JSON. Overlong prose is normalised by
 * the validators, but a response can still fail strict safety validation
 * (wrong keys, a class outside the allow-list, coordinates outside the
 * image, malformed JSON). Rather than failing the user's request outright,
 * ask the provider exactly once to repair its own output, naming the
 * validation problem. Provider/transport errors (timeout, rate limit,
 * unreachable) are not retried, and a second invalid response still 502s —
 * invalid content is never passed to the app.
 */
async function callVisionValidated(vision, { prompt, imageBuffer, mimeType }, validate) {
  try {
    const raw = await vision.callVision({ prompt, imageBuffer, mimeType });
    return validate(raw);
  } catch (err) {
    if (!(err instanceof HttpError) || err.code !== 'invalid_provider_response') throw err;
    const repairPrompt = [
      prompt,
      `Your previous reply was rejected: ${err.message}`,
      'Reply again with one corrected JSON object only, in exactly the shape requested above:',
      'no extra or missing keys, enum and class values exactly as specified, finding coordinates',
      'as percentages with x/y the top-left corner of a TIGHT highlight ellipse around the specific',
      'finding (width and height each typically 5-25 percent and never more than 35,',
      'x+width <= 100 and y+height <= 100), at most 8 findings, and every',
      'text field short (summary under 800 characters).',
    ].join(' ');
    const repaired = await vision.callVision({ prompt: repairPrompt, imageBuffer, mimeType });
    return validate(repaired);
  }
}

export function createServer({ config = configFromEnv(), provider, logger = console } = {}) {
  const vision = provider ?? createVisionProvider(config.provider);
  const allowRequest = createRateLimiter(config.rateLimitPerMinute);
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

      if (path === '/health' || path === '/healthz') {
        if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET for /health.');
        status = 200;
        sendJson(res, 200, {
          status: 'ok',
          service: 'radiology-screen-reader-backend',
          providerConfigured: Boolean(vision.configured),
          educationalUseOnly: true,
        }, cors);
        return;
      }

      if (path === '/privacy') {
        if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET for /privacy.');
        status = 200;
        sendHtml(res, 200, PRIVACY_HTML, cors);
        return;
      }

      const isDetect = path === '/v1/detect-scan-type';
      const isDescribe = path === '/v1/describe-scan';
      if (!isDetect && !isDescribe) throw new HttpError(404, 'not_found', `No route for ${req.method} ${path}.`);
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', `Use POST for ${path}.`);
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        throw new HttpError(400, 'invalid_content_type', 'Content-Type must be application/json.');
      }
      const clientKey = req.socket.remoteAddress ?? 'unknown';
      if (!allowRequest(clientKey)) {
        throw new HttpError(429, 'rate_limited', 'Too many requests. Please wait a minute and try again.');
      }

      const body = validateClientRequest(await readJsonBody(req, maxBodyBytes), isDetect ? 'detect' : 'describe');
      const imageBuffer = decodeAndStripImage(body.imageBase64, body.mimeType, config.maxImageBytes);
      // body.fileName is intentionally not forwarded or logged.

      if (isDetect) {
        const result = await callVisionValidated(vision, {
          prompt: buildDetectPrompt(body.selectedType, body.language),
          imageBuffer,
          mimeType: body.mimeType,
        }, validateDetectResult);
        status = 200;
        sendJson(res, 200, result, cors);
      } else {
        const result = await callVisionValidated(vision, {
          prompt: buildDescribePrompt(body.scanType, body.style, body.language),
          imageBuffer,
          mimeType: body.mimeType,
        }, (raw) => validateDescription(raw, body.scanType, body.language));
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
