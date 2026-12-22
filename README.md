# Radiology Screen Reader — backend

Server side for the mobile app. It implements `../docs/API_CONTRACT.md`
exactly, so the demo can read **any** uploaded chest X-ray / brain MRI /
kidney CT / breast mammogram / ultrasound / liver CT / liver ultrasound /
pancreas CT / other medical image with full
functionality (auto-detection, structured English
description, highlight coordinates, nothing-detected handling) instead of
mock examples.

**Educational/research prototype only — not for clinical diagnosis.** The
prompt and response validation enforce cautious, non-diagnostic wording and
append a "not a diagnosis" safety sentence if the model omits it.

## How it works

```
Mobile app ──JSON + base64 image──▶ This backend ──vision API──▶ Provider
             (no secret in app)      (key in env only)   (OpenAI-compatible)
```

- `GET /` — full RSR web app (self-contained `public/index.html`, no
  external CDN): animated teal-cross logo, pink icon row, RSR title,
  EN/PL/GA selector, AI-consent checkbox + privacy link, Choose/Take
  photo, auto-detect + describe via the same-origin API below, numbered
  highlight ellipses, verdict/summary/findings, read aloud, explicit
  nothing-detected wording, educational/privacy notices. Share this URL
  as the public link, plus a separate **Test results** module (blood
  glucose and blood-pressure diaries in two tabs: manual entry, photo of
  a handwritten note read into an editable confirmation table, chart,
  local pattern summary, doctor summary; readings in browser
  localStorage only). Assets: `GET /logo-cross.png`,
  `GET /icon-row-pink.png`, `GET /glucose.js`, `GET /blood-pressure.js`
  (shared pattern logic, also unit-tested).
- `GET /health` — status + whether the provider is configured (no secrets).
- `GET /privacy` — public privacy policy page (HTML) linked from the app;
  discloses that images are sent via this backend to OpenAI for the
  educational description and are not stored on the backend.
- `POST /v1/detect-scan-type` — `{imageBase64, fileName, mimeType, selectedType}`
  → `{detectedType, confidence, message}`.
- `POST /v1/describe-scan` — `{imageBase64, fileName, mimeType, scanType, style}`
  → structured description matching `../src/types.ts`, with finding
  highlight coordinates as image percentages and Kaggle class mapping:
  chest `NORMAL|PNEUMONIA`, brain `glioma|meningioma|pituitary|no tumour`,
  kidney `cyst|normal|stone|tumour`, breast mammography
  `benign mass|malignant mass|benign calcification|malignant calcification`
  (Kaggle CBIS-DDSM, `awsaf49/cbis-ddsm-breast-cancer-image-dataset`; no
  "normal" class, so nothing-detected → `uncertain`; labels are educational
  visual similarity only, never a cancer diagnosis), ultrasound
  `normal|benign|malignant` (Kaggle BUSI,
  `aryashah2k/breast-ultrasound-images-dataset`; breast ultrasound only,
  other body parts → `uncertain`), liver CT `normal|tumour|uncertain`
  (LiTS Liver Tumor Segmentation Benchmark, 130 CT scans; coarse
  educational mapping of the segmentation basis), liver ultrasound
  `normal|fatty|uncertain` (Dataset of B-mode fatty liver ultrasound
  images, Byra et al., 55 images: 17 normal / 38 fatty), pancreas CT
  `normal|tumour|uncertain` (Kaggle Pancreatic CT Images,
  `jayaprakashpondy/pancreatic-ct-images`, 1411 tumour/non-tumour
  slices) — all educational visual similarity only, never a cancer or
  fatty-liver diagnosis — and `other_medical` always `uncertain`
  (generic category, no dataset classes; description says what the image
  appears to be, non-medical images get verdict `not_a_scan`) — or
  `uncertain` for any type.

- `POST /v1/extract-glucose` — `{imageDataUrl, language}` (or the
  base64 envelope `{imageBase64, fileName, mimeType, language}`) →
  `{readings:[{date,time,value,unit,valueMgDl,context,confidence,
  plausible}]}` transcribed from a handwritten/printed glucose note.
  Transcription only: personal data is ignored by prompt and has no
  field in the validated response, values are never invented/corrected,
  implausible values are flagged for the user's confirmation table, and
  nothing is saved server-side. Counts toward the daily cap like
  describe-scan. Educational only — no diagnosis or dose advice.
- `POST /v1/extract-blood-pressure` — same envelope → `{readings:[{date,
  time,systolic,diastolic,pulse,context,arm,confidence,plausible}]}`
  transcribed from a handwritten/printed blood-pressure note. Same
  transcription-only, no-personal-data, confirmation-table and daily-cap
  rules. Educational only — no diagnosis, no hypertension staging, no
  medication advice.

Default provider (simplest option): **OpenAI**, model **`gpt-4o-mini`** —
only `VISION_API_KEY` must be supplied; everything else has a working
default. Polish step-by-step setup (account, key, spending limit):
[`../docs/OPENAI_SETUP_PL.md`](../docs/OPENAI_SETUP_PL.md).

Provider shape: mainstream **OpenAI-compatible Chat Completions** vision
API (`POST {base}/chat/completions`, Bearer key, `image_url` data URL,
JSON-object response). Works with OpenAI and compatible gateways; swapping
provider is an env change, not a code change.

## Privacy and safety properties

- Images exist **only in memory** for one request. Nothing is written to
  disk; request bodies, file names and image data are **never logged**
  (only method, path, status, duration).
- JPEG EXIF/XMP/comment segments and PNG text/EXIF chunks are stripped
  before the provider call; the client file name is never forwarded.
- Limits: JPEG/PNG only, magic-byte check, `MAX_IMAGE_BYTES` (default
  8 MiB → `413`), per-IP `RATE_LIMIT_PER_MINUTE` (default 30 → `429`),
  provider timeout (`504`), clear JSON errors `{error:{code,message}}`.
- Strict response validation: enums, coordinates/highlight size within
  the image, Kaggle-class allow-list. Overlong prose/lists/findings are
  truncated/capped to the app's display limits, and empty/missing prose
  or list fields are normalised from the model's own output (or a safe
  generic educational sentence) instead of failing the request; anything
  still invalid triggers up to two provider repair retries naming the
  problem, and only a third invalid response returns `502` instead of
  reaching the app.
- CORS via `ALLOWED_ORIGINS` (native apps don't need CORS; restrict it if
  you also serve a web client).

Problem reports: `POST /v1/report-issue` emails the description (plus
optional device/contact and an optional photo the user explicitly
consented to attach, max 5 MB, metadata stripped, never stored or logged)
to `REPORT_EMAIL`. Set `RESEND_API_KEY` in the host env to switch it on
(delivery via the Resend HTTPS API — outbound SMTP ports 465/587 are
blocked on Render Free, so Gmail SMTP cannot work there; it remains as a
fallback for hosts that allow SMTP). Until a sending domain is verified
in Resend, the default sender `onboarding@resend.dev` can only deliver
to the Resend account owner's inbox, so register Resend with the support
inbox address. Delete attached photos from the inbox after resolving
each report.

Daily cost/abuse cap: at most `DAILY_ANALYSIS_LIMIT` (default 50)
`POST /v1/describe-scan`, `POST /v1/extract-glucose` or
`POST /v1/extract-blood-pressure` analyses per
UTC day across all visitors — one analysis is one such call; detect calls are not counted but stay
under the per-IP per-minute rate limit. A call counts once its request
has validated and is about to reach the provider (failed provider
attempts still cost, so they count). Over the cap the endpoint returns
`429 {error:{code:"daily_limit_reached",…}}` with `Retry-After` seconds
to UTC midnight, without calling the provider. The counter is in
memory only: it resets at UTC midnight and on every deploy/restart, so
a restart grants a fresh day's budget — set the limit with that in mind.

Before exposing this publicly, also consider: authentication/quotas (anyone
with the URL can spend your provider credit), a privacy policy and lawful
basis for health data, provider data-processing terms, and medical-device
regulation advice. See the publication checklist in the mobile README.

## Configuration (environment variables only)

Copy `.env.example` to `.env` locally, or set the same variables in your
host's dashboard. **Never** put the key in the mobile app or commit it.

| Variable | Required | Meaning |
|---|---|---|
| `VISION_API_KEY` | ✅ | Provider API key (account holder supplies it) |
| `VISION_MODEL` | – | Default `gpt-4o-mini`; change only when switching provider/model |
| `VISION_API_BASE_URL` | – | Default `https://api.openai.com/v1`; change for a compatible gateway |
| `VISION_RESPONSE_FORMAT` | – | `json_object` (default) or `none` if the provider rejects it |
| `VISION_TIMEOUT_MS` | – | Default `50000` (app gives up after 60 s) |
| `PORT` / `HOST` | – | Default `8787` / `0.0.0.0` |
| `MAX_IMAGE_BYTES` | – | Default `8388608` (8 MiB) |
| `RATE_LIMIT_PER_MINUTE` | – | Default `30` per IP |
| `DAILY_ANALYSIS_LIMIT` | – | Default `50` describe-scan analyses per UTC day (see below); `0` blocks all analyses |
| `REPORT_EMAIL` | – | Problem-report inbox, default `rsr.app.support@gmail.com` |
| `RESEND_API_KEY` | for reports | Resend API key; reports are delivered via the Resend HTTPS API (works where SMTP ports are blocked, e.g. Render Free) |
| `REPORT_FROM` | – | Report sender, default `RSR Radiology Screen Reader <onboarding@resend.dev>`; set a verified-domain sender once available in Resend |
| `REPORT_SMTP_USER` / `REPORT_SMTP_PASS` | fallback | Gmail address + Google App Password for SMTP (`smtp.gmail.com:465`, implicit TLS), used only when `RESEND_API_KEY` is unset; with neither configured `POST /v1/report-issue` returns `503 report_not_configured` |
| `DAILY_REPORT_LIMIT` | – | Default `20` problem reports per UTC day; `0` blocks all reports |
| `ALLOWED_ORIGINS` | – | CORS origins, comma-separated, default `*` |

Without `VISION_API_KEY` the server still starts and
`/health` reports `providerConfigured:false`; the two POST endpoints
return a clear `503` explaining what to set. The mobile app keeps its
mock/demo mode as fallback until a backend URL is configured.

## Run locally

Requires Node.js 20+ (no dependencies to install).

```bash
cd backend
cp .env.example .env   # fill in VISION_API_KEY and VISION_MODEL
set -a; source .env; set +a
npm start              # http://localhost:8787/health
```

Then point the mobile app at it (from the project root):

```bash
cp .env.example .env.local
# EXPO_PUBLIC_API_BASE_URL=http://<your-computer-LAN-IP>:8787
# EXPO_PUBLIC_FORCE_MOCK=false
npm start
```

Use your computer's LAN IP, not `localhost`, when testing on a physical
phone. Plain HTTP on a LAN is fine for local testing; a hosted backend
must be HTTPS (iOS/Android block cleartext by default in release builds).

## Deploy on a host

Any Node host or container platform works — there is no database and no
state to persist.

- **Container:** `docker build -t radiology-backend ./backend`, then run it
  with the env vars above and publish port `8787` behind HTTPS.
- **PaaS (Render/Railway/Fly.io/etc.):** root directory `backend`, start
  command `npm start`, set the env vars in the dashboard. The platform's
  `PORT` is honoured automatically.
- After deploying, check `https://your-host/health`, then set
  `EXPO_PUBLIC_API_BASE_URL=https://your-host` and
  `EXPO_PUBLIC_FORCE_MOCK=false` in the mobile app / EAS build env.

## Tests

```bash
cd backend && npm test
```

Node's built-in test runner with a **mocked provider** (no real API key,
no network): health, detection, description + coordinates, nothing
detected, invalid model output → 502, Kaggle-class validation, mime/magic
checks, oversized → 413, EXIF/PNG-metadata stripping, CORS, rate limiting,
unconfigured provider → 503, and the OpenAI-compatible request shape.
