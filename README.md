# Veo & Banana Automation

> **Educational purpose only.** This project is a personal learning exercise in browser automation with Playwright. Use at your own risk — we provide no support, make no guarantees, and take no responsibility for any consequences including account suspension or ToS violations.

---

## What is this?

A Node.js + TypeScript application that automates the [Gemini](https://gemini.google.com) web UI to generate:

- **Videos** via **Veo** — Google's video generation model
- **Images** via **Banana** — Google's image generation model (the *"Nano Banana Pro"* label inside Gemini)

No API needed. It drives a real Chrome browser session.

It exposes an **HTTP API** so external tools can submit generation jobs with a prompt, an optional reference image URL, and optional Google Drive credentials to upload the result automatically.

---

## Why this instead of the API?

| | API | veo-banana-automation |
|---|---|---|
| Cost | Paid per generation | Free (uses your Gemini account) |
| Access | Waitlist / limited | Available to any Gemini user |
| Veo 3 / latest models | Not always exposed | Uses whatever is live in the UI |
| Reference image upload | Supported | Supported (via URL) |
| Batch processing | Manual | Automatic |
| Multi-account rotation | Manual | Automatic |
| Google Drive upload | Manual | Automatic |

---

## How it works

```mermaid
flowchart TD
    A([POST /generate]) --> B[Validate request]
    B --> C{googleDrive\nprovided?}
    C -- Yes --> D[Validate Drive\ncredentials + folder]
    C -- No --> E
    D --> E{referenceImageUrl\nprovided?}
    E -- Yes --> F[Download image\nto temp file]
    E -- No --> G
    F --> G{Stored session\nfor this type?}
    G -- Yes --> H[Resume stored\nGemini conversation]
    G -- No --> I[Open fresh\nGemini conversation]
    H --> J[Activate mode\nimage or video]
    I --> J
    J --> K{Reference\nfile?}
    K -- Yes --> L[Attach file via\nfile chooser]
    L --> M[Type prompt & submit]
    K -- No --> M
    M --> N[Capture & save\nconversation URL]
    N --> O[Wait for generation]
    O --> P{Type?}
    P -- image --> Q[Download via\nbrowser auth]
    P -- video --> R[Stream via\nHTTPS + live cookies]
    Q --> S[Save to output/]
    R --> S
    S --> T{googleDrive\nprovided?}
    T -- Yes --> U[Upload to\nGoogle Drive]
    T -- No --> V
    U --> V([Return driveUrl\n+ localPath])
    S --> V
```

---

## Session Reuse

Each generation type (`image`, `video`, `text`) maintains its own persistent Gemini conversation. After the first generation, the conversation URL is saved to `data/sessions/<accountId>.json`. Subsequent jobs of the same type resume that conversation instead of opening a new one — keeping your chat history focused and avoiding quota waste from abandoned sessions.

```json
{
  "image": "https://gemini.google.com/app/fec49cd6dedde884",
  "video": "https://gemini.google.com/app/a1b2c3d4e5f6a7b8"
}
```

If a stored session fails to load (e.g. the conversation was deleted), the engine clears it and starts a fresh one automatically.

---

## Setup

### 1. Install dependencies

```bash
npm install
npx playwright install chromium
```

### 2. Configure accounts

Edit `data/accounts.json`:

```json
[
  { "id": "account1", "email": "you@gmail.com", "status": "active", "limitReachedAt": null }
]
```

### 3. Save session cookies

Run the built-in cookie saver to log in and capture your session:

```bash
npm run save-cookies
```

This opens a browser window. Log in to Gemini, then close the browser. Cookies are saved automatically to `data/cookies/account1.json`.

### 4. Environment variables

Copy `.env.example` to `.env` to override defaults:

| Variable | Default | Description |
|---|---|---|
| `CHROME_PATH` | *(bundled Chromium)* | Path to a custom Chrome binary |
| `POLL_INTERVAL_MS` | `20000` | How often to check if generation is done |
| `GENERATION_TIMEOUT_MS` | `600000` | Max wait per generation (10 min) |
| `DELAY_BETWEEN_PROMPTS_MS` | `5000` | Pause between prompts |
| `PORT` | `3030` | API server port |

### 5. Build and start the API server

```bash
npm run build
node dist/server.js
```

**Linux / WSL**
```bash
npm run build
node dist/server.js
```

> WSL users: the server runs headful Chrome using the WSL display (`:0` via WSLg). No Xvfb needed — Chrome launches with `--disable-gpu` to avoid GPU subprocess crashes in virtualized environments.

---

## API Reference

### `POST /generate`

Submit a generation job. Returns immediately with a `jobId`.

**Request body:**

```json
{
  "prompt": "A cat jumping in slow motion",
  "type": "video",
  "referenceImageUrl": "https://example.com/reference.jpg",
  "googleDrive": {
    "credentials": { "...see Google Drive Setup below..." },
    "folderId": "1ABCxyz..."
  }
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `prompt` | string | Yes | The generation prompt |
| `type` | `"video"` \| `"image"` \| `"text"` | No | Defaults to `"video"` |
| `referenceImageUrl` | string | No | Public URL of a reference image to attach |
| `googleDrive` | object | No | If provided, uploads result to Google Drive |
| `googleDrive.credentials` | object | Yes (if googleDrive) | OAuth2 or service account credentials |
| `googleDrive.folderId` | string | Yes (if googleDrive) | Google Drive folder ID |

**Response `202`:**

```json
{ "jobId": "uuid", "status": "queued" }
```

---

### `GET /status/:jobId`

Poll for job result. Keep polling until `status` is `"success"` or `"failed"`.

**Success — local only (no Google Drive):**
```json
{
  "jobId": "uuid",
  "status": "success",
  "localPath": "/abs/path/to/output/file.mp4",
  "createdAt": "2025-01-01T00:00:00.000Z",
  "completedAt": "2025-01-01T00:05:00.000Z"
}
```

**Success — with Google Drive:**
```json
{
  "jobId": "uuid",
  "status": "success",
  "localPath": "/abs/path/to/output/file.mp4",
  "driveUrl": "https://drive.google.com/file/d/FILE_ID/view",
  "driveFileId": "FILE_ID",
  "createdAt": "2025-01-01T00:00:00.000Z",
  "completedAt": "2025-01-01T00:05:00.000Z"
}
```

**Failed:**
```json
{
  "jobId": "uuid",
  "status": "failed",
  "error": "Google Drive validation failed: ...",
  "createdAt": "2025-01-01T00:00:00.000Z",
  "completedAt": "2025-01-01T00:00:01.000Z"
}
```

---

### `GET /health`

Returns current queue length.

```json
{ "ok": true, "queueLength": 1 }
```

---

## Google Drive Setup

Google Drive upload is optional. Two credential types are supported.

---

### Option A — OAuth2 (personal Google Drive)

Use this if you want to upload to your own personal Google Drive.

#### Step 1 — Enable the Drive API

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and create or select a project
2. **APIs & Services** → **Enable APIs and Services** → search **Google Drive API** → Enable

#### Step 2 — Create an OAuth2 Client ID

1. **APIs & Services** → **Credentials** → **Create Credentials** → **OAuth 2.0 Client ID**
2. If prompted for a consent screen: **External** → fill in App name → Save and Continue
3. Application type: **Desktop app** → name it anything → Create
4. Copy the **Client ID** and **Client Secret**
5. Click the client you just created → under **Authorized redirect URIs** → Add `http://localhost:4242` → Save

#### Step 3 — Generate a refresh token

Run the built-in setup script:

```bash
npm run oauth-setup -- "YOUR_CLIENT_ID.apps.googleusercontent.com" "YOUR_CLIENT_SECRET"
```

It will:
1. Open your browser to the Google authorization page
2. After you click **Allow**, your browser will redirect to `http://localhost:4242` and show "This site can't be reached" — **that is expected**
3. Copy the full URL from the browser address bar (e.g. `http://localhost:4242/?code=4/0Afr...`)
4. Paste it into the terminal → press Enter
5. Your `refresh_token` is printed to the terminal

#### Step 4 — Use in API payload

```json
{
  "googleDrive": {
    "credentials": {
      "type": "oauth2",
      "client_id": "YOUR_CLIENT_ID.apps.googleusercontent.com",
      "client_secret": "YOUR_CLIENT_SECRET",
      "refresh_token": "YOUR_REFRESH_TOKEN"
    },
    "folderId": "YOUR_FOLDER_ID"
  }
}
```

---

### Option B — Service Account (Google Workspace / Shared Drives)

Use this if your folder lives in a **Shared Drive** (Google Workspace).

> Service accounts **cannot** upload to personal Google Drive — use Option A for that.

#### Step 1 — Create a Service Account

1. **IAM & Admin** → **Service Accounts** → **Create Service Account** → name it → Done
2. Click the new service account → **Keys** tab → **Add Key** → **Create new key** → **JSON** → Download

#### Step 2 — Share the folder with the service account

1. Open the target folder in Google Drive → right-click → **Share**
2. Paste the service account's `client_email` (found in the downloaded JSON)
3. Set role to **Editor** → Share

#### Step 3 — Use in API payload

Paste the full contents of the downloaded JSON file as the `credentials` object:

```json
{
  "googleDrive": {
    "credentials": {
      "type": "service_account",
      "project_id": "my-project",
      "private_key_id": "abc123",
      "private_key": "-----BEGIN RSA PRIVATE KEY-----\n...",
      "client_email": "my-sa@my-project.iam.gserviceaccount.com"
    },
    "folderId": "YOUR_SHARED_DRIVE_FOLDER_ID"
  }
}
```

---

### Getting your Folder ID

Open the folder in Google Drive in your browser. The folder ID is the last part of the URL:

```
https://drive.google.com/drive/folders/1ABCxyz123456789
                                        ^^^^^^^^^^^^^^^^
                                        this is your folderId
```

---

## CLI Mode (batch processing)

The original batch CLI is still available. Add prompts to `data/prompts.txt` and run:

```bash
npm run build && node dist/index.js
```

**Prompt format (`data/prompts.txt`):**

```
[image]
A sunset over misty mountains, golden hour, photorealistic

---

[video]
A cat slowly walking through autumn leaves, cinematic slow motion

---

[image]
ref: data/references/person.jpg
This person hiking in Iceland, candid travel photography style
```

Drop reference files into `data/references/` (gitignored).

---

## Project structure

```
data/
  accounts.json      # Account list and limit state
  prompts.txt        # Prompts for CLI mode
  queue.json         # Auto-generated, tracks progress (gitignored)
  cookies/           # Session cookies per account (gitignored)
  sessions/          # Stored conversation URLs per account (gitignored)
  references/        # Reference images/videos for CLI prompts (gitignored)
output/              # Generated files land here (gitignored)
src/
  server.ts          # HTTP API server (Express)
  gdrive.ts          # Google Drive upload helper
  oauth-setup.ts     # One-time OAuth2 token generator
  save-cookies.ts    # Cookie capture helper
  index.ts           # CLI entry point and main loop
  worker.ts          # Browser automation (Playwright)
  queue.ts           # Prompt parsing and queue management
  accounts.ts        # Account rotation logic
  config.ts          # Config loader
  types.ts           # Shared TypeScript types
```

---

## npm scripts

| Script | Description |
|---|---|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run server` | Start the HTTP API server (via ts-node, slow on NTFS) |
| `npm run save-cookies` | Capture session cookies for an account |
| `npm run oauth-setup -- <id> <secret>` | Generate a Google Drive OAuth2 refresh token |
| `npm start` | Run CLI batch mode (via ts-node) |

> **Recommended for production:** run `npm run build` first, then `node dist/server.js` — much faster startup than `ts-node` on NTFS/WSL.

---

## Disclaimer

This project is for **educational purposes only**. Automating web UIs may violate [Google's Terms of Service](https://policies.google.com/terms). Any issues — account bans, content blocks, unexpected behavior — are entirely your responsibility. This project is not affiliated with or endorsed by Google.
