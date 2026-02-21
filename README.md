# Veo & Banana Automation

> **Educational purpose only.** This project is a personal learning exercise in browser automation with Playwright. Use at your own risk — we provide no support, make no guarantees, and take no responsibility for any consequences including account suspension or ToS violations.

---

## What is this?

A Node.js + TypeScript CLI that automates the [Gemini](https://gemini.google.com) web UI to batch-generate:

- **Videos** via **Veo** — Google's video generation model
- **Images** via **Banana** — Google's image generation model (you may know it as the *"Nano Banana Pro"* thinking label inside Gemini)

No API needed. It drives a real Chrome browser session.

It reads a list of prompts from a text file, opens a real Chrome browser, submits each prompt, waits for generation to finish, and saves the result to `output/`.

---

## Why this instead of the API?

| | API | veo-auto |
|---|---|---|
| Cost | Paid per generation | Free (uses your Gemini account) |
| Access | Waitlist / limited | Available to any Gemini user |
| Veo 3 / latest models | Not always exposed | Uses whatever is live in the UI |
| Reference image upload | Supported | Supported |
| Batch processing | Manual | Automatic |
| Multi-account rotation | Manual | Automatic |

---

## How it works

```mermaid
flowchart TD
    A([npm start]) --> B{assertDisplay\nLinux only}
    B -- No display --> Z([Exit with\nXvfb instructions])
    B -- OK --> C[Load accounts.json\nReset expired limits]
    C --> D[Parse prompts.txt\nBuild queue.json]
    D --> E[Launch Chrome\nInject cookies]

    E --> F{Next pending\ntask?}
    F -- None --> END([Done])

    F -- Yes --> G[Open fresh\nGemini conversation]
    G --> H[Activate mode\nimage or video]
    H --> I{Has ref:\nfile?}
    I -- Yes --> J[Click Upload\nInject file via\nfile chooser]
    J --> K[Type prompt]
    I -- No --> K
    K --> L[Submit & wait\nfor generation]

    L --> M{Type?}
    M -- image --> N[download.saveAs\nvia browser auth]
    M -- video --> O[HTTPS stream\nwith cookies]

    N --> P[Save to output/]
    O --> P
    P --> Q{Limit\nreached?}
    Q -- No --> F
    Q -- Yes --> R[Mark account\nRotate to next]
    R --> F
```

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

Open the inspector to log in manually and extract cookies:

```bash
npm run inspect
```

Log in to Gemini in the browser that opens, then paste this in the DevTools console:

```js
copy(JSON.stringify(await __playwright__context.cookies()))
```

Save the output to `data/cookies/account1.json`.

### 4. Write your prompts

Edit `data/prompts.txt`. Separate prompts with `---`. Tag each block with `[image]` or `[video]`.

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

### 5. Run

**Windows (recommended)**
```powershell
npm start
```

**Linux / headless server**
```bash
# Xvfb required — headless Chrome is detectable as a bot
xvfb-run --server-args="-screen 0 1280x900x24" npm start
```

> WSL users: run from Windows terminal (PowerShell/CMD), not the WSL shell.

---

## Environment variables

Copy `.env.example` to `.env` to override defaults:

| Variable | Default | Description |
|---|---|---|
| `CHROME_PATH` | *(bundled Chromium)* | Path to a custom Chrome binary |
| `POLL_INTERVAL_MS` | `20000` | Polling interval |
| `GENERATION_TIMEOUT_MS` | `600000` | Max wait per generation (10 min) |
| `DELAY_BETWEEN_PROMPTS_MS` | `5000` | Pause between prompts |

---

## Project structure

```
data/
  accounts.json      # Account list and limit state
  prompts.txt        # Your prompts
  queue.json         # Auto-generated, tracks progress (gitignored)
  cookies/           # Session cookies per account (gitignored)
  references/        # Reference images/videos for prompts (gitignored)
output/              # Generated files land here (gitignored)
src/
  index.ts           # Entry point and main loop
  worker.ts          # Browser automation (Playwright)
  queue.ts           # Prompt parsing and queue management
  accounts.ts        # Account rotation logic
  config.ts          # Config loader
  types.ts           # Shared TypeScript types
```

---

## Disclaimer

This project is for **educational purposes only**. Automating web UIs may violate [Google's Terms of Service](https://policies.google.com/terms). Any issues — account bans, content blocks, unexpected behavior — are entirely your responsibility. This project is not affiliated with or endorsed by Google.
