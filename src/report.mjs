import { connect as tlsConnect } from 'node:tls';
import { randomBytes } from 'node:crypto';
import { HttpError } from './validation.mjs';

/**
 * Problem reports ("Report a problem") emailed to the support inbox.
 *
 * Privacy contract: a report (description, optional contact email and an
 * optional photo the user explicitly consented to attach) exists only in
 * memory for one request. Photo metadata is stripped by image.mjs before
 * this module sees the bytes, the user's file name is never used, and
 * nothing is stored or logged here. The email goes to REPORT_EMAIL
 * (default rsr.app.support@gmail.com); the attached photo is to be
 * deleted from that inbox once the report is resolved (stated in the
 * consent wording and the privacy policy).
 *
 * Delivery: if RESEND_API_KEY is set, the report is sent through the
 * Resend HTTPS API (https://api.resend.com/emails) — this is the route
 * that works on hosts that block outbound SMTP ports (Render Free
 * blocks 465/587). Otherwise it falls back to a minimal SMTP client
 * over implicit TLS (smtp.gmail.com:465) with AUTH LOGIN, using
 * REPORT_SMTP_USER / REPORT_SMTP_PASS (a Gmail App Password). Set the
 * key/password only in the host environment (Render), never in the
 * app/repo. With neither configured the endpoint returns
 * 503 report_not_configured.
 */

export const REPORT_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const LANGUAGES = ['en', 'pl', 'ga'];

export function reportConfigFromEnv(env = process.env) {
  const port = Number.parseInt(env.REPORT_SMTP_PORT ?? '', 10);
  return {
    email: env.REPORT_EMAIL?.trim() || 'rsr.app.support@gmail.com',
    smtpHost: env.REPORT_SMTP_HOST?.trim() || 'smtp.gmail.com',
    smtpPort: Number.isFinite(port) && port > 0 ? port : 465,
    smtpUser: env.REPORT_SMTP_USER?.trim() || '',
    // Google shows App Passwords in space-separated groups; the spaces
    // are not part of the password, so strip all whitespace.
    smtpPass: (env.REPORT_SMTP_PASS || '').replace(/\s+/g, ''),
    resendApiKey: env.RESEND_API_KEY?.trim() || '',
    // Until a sending domain is verified in Resend, the shared
    // onboarding@resend.dev sender can only deliver to the Resend
    // account owner's own inbox — which is the support inbox here.
    from: env.REPORT_FROM?.trim() || 'RSR Radiology Screen Reader <onboarding@resend.dev>',
  };
}

export function reportConfigured(config) {
  return Boolean(config?.email
    && (config.resendApiKey || (config.smtpUser && config.smtpPass)));
}

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function optionalText(value, label, max) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.trim().length > max) {
    throw new HttpError(400, 'invalid_report', `${label} must be a string of at most ${max} characters.`);
  }
  return value.trim();
}

/**
 * Validate a POST /v1/report-issue body. Description is required; device
 * and contact email are optional; a photo is optional but then explicit
 * consent (consent === true) is mandatory. Returns a clean report object
 * built field by field — nothing unvalidated reaches the email.
 */
export function validateReportRequest(body) {
  if (!isRecord(body)) {
    throw new HttpError(400, 'invalid_report', 'Request body must be a JSON object.');
  }
  const description = optionalText(body.description, 'description', 4000);
  if (!description) {
    throw new HttpError(400, 'invalid_report', 'Please describe the problem.');
  }
  const device = optionalText(body.device, 'device', 200);
  const contactEmail = optionalText(body.contactEmail, 'contactEmail', 254);
  if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
    throw new HttpError(400, 'invalid_report', 'Contact email does not look like an email address.');
  }
  const language = body.language === undefined ? 'en' : body.language;
  if (!LANGUAGES.includes(language)) {
    throw new HttpError(400, 'invalid_report', `language must be one of: ${LANGUAGES.join(', ')}.`);
  }
  let photo = null;
  const rawPhoto = body.photo ?? (body.photoBase64
    ? { imageBase64: body.photoBase64, mimeType: body.photoMimeType }
    : null);
  if (rawPhoto !== null && rawPhoto !== undefined) {
    if (!isRecord(rawPhoto) || typeof rawPhoto.imageBase64 !== 'string' || !rawPhoto.imageBase64) {
      throw new HttpError(400, 'invalid_report', 'Attached photo data is missing.');
    }
    if (!PHOTO_MIME_TYPES.includes(rawPhoto.mimeType)) {
      throw new HttpError(400, 'unsupported_image_type', 'Only image/jpeg, image/png and image/webp photos can be attached.');
    }
    if (body.consent !== true) {
      throw new HttpError(400, 'consent_required',
        'Consent is required to attach a photo to a problem report.');
    }
    photo = { imageBase64: rawPhoto.imageBase64, mimeType: rawPhoto.mimeType };
  }
  return { description, device, contactEmail, language, consent: body.consent === true, photo };
}

function base64Lines(buffer) {
  return buffer.toString('base64').replace(/(.{76})/g, '$1\r\n');
}

const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

function reportText(report, photoBuffer) {
  return [
    'Problem report from RSR Radiology Screen Reader',
    '',
    `Language: ${report.language}`,
    `Device/browser: ${report.device || '(not given)'}`,
    `Contact email: ${report.contactEmail || '(not given)'}`,
    `Photo attached: ${photoBuffer ? 'yes (consent given; delete after resolving)' : 'no'}`,
    '',
    'Description:',
    report.description,
    '',
  ].join('\n');
}

/** Build the RFC 5322 message. Photo bytes must already be metadata-stripped. */
export function buildReportEmail(config, report, photoBuffer) {
  const boundary = `rsr-${randomBytes(12).toString('hex')}`;
  const lines = [
    `From: RSR Radiology Screen Reader <${config.smtpUser}>`,
    `To: ${config.email}`,
  ];
  if (report.contactEmail) lines.push(`Reply-To: ${report.contactEmail}`);
  lines.push(
    'Subject: [RSR] Problem report',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(Buffer.from(reportText(report, photoBuffer), 'utf8')),
  );
  if (photoBuffer) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${report.photo.mimeType}; name="report-photo.${EXTENSIONS[report.photo.mimeType]}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="report-photo.${EXTENSIONS[report.photo.mimeType]}"`,
      '',
      base64Lines(photoBuffer),
    );
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}

/** Resend API payload. Photo bytes must already be metadata-stripped. */
export function buildResendPayload(config, report, photoBuffer) {
  const payload = {
    from: config.from,
    to: [config.email],
    subject: '[RSR] Problem report',
    text: reportText(report, photoBuffer),
  };
  if (report.contactEmail) payload.reply_to = report.contactEmail;
  if (photoBuffer) {
    payload.attachments = [{
      filename: `report-photo.${EXTENSIONS[report.photo.mimeType]}`,
      content: photoBuffer.toString('base64'),
    }];
  }
  return payload;
}

/**
 * Send via the Resend HTTPS API. Rejects with a generic error on any
 * failure — the API key, report text and photo data are never logged
 * or included in the error.
 */
async function sendViaResend(config, report, photoBuffer, { timeoutMs, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildResendPayload(config, report, photoBuffer)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error('Report email could not be sent.');
  }
  if (!response.ok) {
    // Drain/cancel without reading details into logs or errors.
    try { await response.body?.cancel(); } catch { /* ignore */ }
    throw new Error('Report email could not be sent.');
  }
}

/**
 * Minimal SMTP submission over implicit TLS (port 465) with AUTH LOGIN.
 * Resolves on the server's 250 after DATA; rejects with a generic error
 * (no credentials, report text or photo data in the message).
 */
export function sendReportEmail(config, report, photoBuffer, { timeoutMs = 20000, connect = tlsConnect, fetchImpl = fetch } = {}) {
  if (config.resendApiKey) {
    return sendViaResend(config, report, photoBuffer, { timeoutMs, fetchImpl });
  }
  const message = buildReportEmail(config, report, photoBuffer);
  // [command to send, reply code the server must answer with].
  // Gmail AUTH LOGIN transcript: AUTH LOGIN -> 334 (Username:),
  // base64 username -> 334 (Password:), base64 password -> 235.
  const steps = [
    ['EHLO rsr-backend', 250],
    ['AUTH LOGIN', 334],
    [Buffer.from(config.smtpUser).toString('base64'), 334],
    [Buffer.from(config.smtpPass).toString('base64'), 235],
    [`MAIL FROM:<${config.smtpUser}>`, 250],
    [`RCPT TO:<${config.email}>`, 250],
    ['DATA', 354],
    // Dot-stuff lines starting with '.' and terminate with <CRLF>.<CRLF>.
    [`${message.replace(/\r\n\./g, '\r\n..')}\r\n.`, 250],
    ['QUIT', 221],
  ];
  return new Promise((resolve, reject) => {
    const socket = connect({ host: config.smtpHost, port: config.smtpPort, servername: config.smtpHost });
    let buffer = '';
    // step -1 waits for the 220 greeting before sending the first command.
    let step = -1;
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('Report email could not be sent.'));
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      socket.end();
      resolve();
    };
    socket.setTimeout(timeoutMs, fail);
    socket.on('error', fail);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      // Wait for a complete reply: final line "NNN " (space, not '-').
      const match = /(?:^|\r\n)(\d{3}) ([^\r\n]*)\r\n$/.exec(buffer);
      if (!match) return;
      const code = Number(match[1]);
      buffer = '';
      const expected = step < 0 ? 220 : steps[step][1];
      if (code !== expected) { fail(); return; }
      step += 1;
      if (step >= steps.length) { succeed(); return; }
      socket.write(`${steps[step][0]}\r\n`);
    });
    // Some servers close right after the final 250/221; if the message
    // was accepted (DATA step done) that still counts as sent.
    socket.on('close', () => { if (step >= steps.length - 1) succeed(); else fail(); });
  });
}
