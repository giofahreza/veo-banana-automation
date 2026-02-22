import { chromium, BrowserContext, Page } from 'playwright';
import * as path from 'path';
import * as fs from 'fs';
import * as https from 'https';
import { execSync } from 'child_process';
import { Account, Config, PromptTask } from './types';

// ─── SELECTORS (verified against live Gemini UI 2025-02) ────────────────────
const SEL = {
  // Prompt input — same aria-label in all modes
  promptInput: '[aria-label="Enter a prompt for Gemini"]',

  // Submit / stop buttons
  sendBtn:  'button[aria-label="Send message"]',
  stopBtn:  'button[aria-label="Stop response"]',

  // ── VIDEO ──
  createVideoBtn:  'button[aria-label*="Create a video"]',
  videoModeActive: 'button[aria-label="Deselect Create video"]',
  videoDownloadBtn: 'button[aria-label="Download video"]',

  // ── IMAGE ──
  createImageBtn:  'button[aria-label*="Create image"]',
  imageModeActive: 'button[aria-label="Deselect Create image"]',
  imageDownloadBtn: 'button[aria-label="Download full-sized image"]',

  // ── UPLOAD ──
  uploadMenuBtn: 'button[aria-label="Open upload file menu"]',
} as const;

// Regex to extract remaining quota from "You can generate N more videos today"
const LIMIT_COUNTER_RE = /you can generate (\d+) more video/i;

// ─── ERRORS ─────────────────────────────────────────────────────────────────

export class LimitReachedError extends Error {
  constructor(public email: string) {
    super(`Generation limit reached for ${email}`);
    this.name = 'LimitReachedError';
  }
}

export class SessionExpiredError extends Error {
  constructor(public email: string) {
    super(`Session expired for ${email} — re-login required`);
    this.name = 'SessionExpiredError';
  }
}

export class GenerationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Video not ready after ${timeoutMs / 1000}s`);
    this.name = 'GenerationTimeoutError';
  }
}

// Regex that matches a real Gemini conversation URL: /app/<hex-id>
const CONVERSATION_URL_RE = /\/app\/([a-f0-9]{8,})/i;

// ─── WORKER ─────────────────────────────────────────────────────────────────

export class VeoWorker {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  /** Persisted conversation URL (e.g. https://gemini.google.com/app/c3b80796baddc243) */
  private currentConversationUrl: string | null = null;
  /** Generation type for the current job — used by openConversation to clear the right session key */
  private currentJobType: string = 'text';

  constructor(
    private account: Account,
    private config: Config,
  ) {}

  // ─── SESSION FILE HELPERS ────────────────────────────────────────────────

  private get sessionFilePath(): string {
    return path.resolve(__dirname, `../data/sessions/${this.account.id}.json`);
  }

  /**
   * Load the stored conversation URL for a specific generation type.
   * Session file format: { "image": "https://...", "video": "https://...", "text": "https://..." }
   */
  private loadSessionUrl(type: string): void {
    this.currentConversationUrl = null;
    try {
      if (fs.existsSync(this.sessionFilePath)) {
        const data = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf-8'));
        const url: string = data?.[type] ?? '';
        if (CONVERSATION_URL_RE.test(url)) {
          this.currentConversationUrl = url;
          console.log(`[worker] Loaded stored ${type} conversation: ${url}`);
        }
      }
    } catch {
      // Non-fatal — start fresh
    }
  }

  private saveSessionUrl(type: string, url: string): void {
    try {
      fs.mkdirSync(path.dirname(this.sessionFilePath), { recursive: true });
      let data: Record<string, string> = {};
      try {
        if (fs.existsSync(this.sessionFilePath)) {
          data = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf-8'));
        }
      } catch { /* use empty object */ }
      data[type] = url;
      fs.writeFileSync(this.sessionFilePath, JSON.stringify(data, null, 2));
    } catch {
      // Non-fatal
    }
  }

  private clearSessionUrl(type?: string): void {
    this.currentConversationUrl = null;
    try {
      if (type) {
        if (fs.existsSync(this.sessionFilePath)) {
          const data = JSON.parse(fs.readFileSync(this.sessionFilePath, 'utf-8'));
          delete data[type];
          fs.writeFileSync(this.sessionFilePath, JSON.stringify(data, null, 2));
        }
      } else {
        fs.unlinkSync(this.sessionFilePath);
      }
    } catch { /* already gone */ }
  }

  async launch(): Promise<void> {
    const profilePath = path.resolve(this.config.profilesDir, this.account.id);
    fs.mkdirSync(profilePath, { recursive: true });

    // Kill any stale Chrome processes holding the same profile, then clear
    // the profile locks so launchPersistentContext always gets a fresh browser.
    try {
      execSync(
        `pkill -f "chrome.*${this.account.id}" 2>/dev/null || true`,
        { stdio: 'ignore' },
      );
    } catch { /* non-fatal */ }
    await new Promise(r => setTimeout(r, 500));
    ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].forEach(f => {
      try { fs.unlinkSync(path.join(profilePath, f)); } catch { /* already gone */ }
    });

    console.log(`[worker] Launching browser for ${this.account.email}`);

    this.context = await chromium.launchPersistentContext(profilePath, {
      headless: false,
      ...(this.config.chromePath ? { executablePath: this.config.chromePath } : {}),
      viewport: { width: 1280, height: 900 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-infobars',
        '--disable-gpu',
        '--disable-gpu-compositing',
      ],
    });

    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Array;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Promise;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Symbol;
    });

    // Inject saved cookies so login is restored without a manual sign-in
    const cookiePath = path.resolve(__dirname, `../data/cookies/${this.account.id}.json`);
    if (fs.existsSync(cookiePath)) {
      const cookies = JSON.parse(fs.readFileSync(cookiePath, 'utf-8'));
      await this.context.addCookies(cookies);
      console.log(`[worker] Injected ${cookies.length} cookies for ${this.account.email}`);
    } else {
      console.warn(`[worker] No cookie file found at ${cookiePath} — you may need to log in manually`);
    }

    this.page = await this.context.newPage();
  }

  async close(): Promise<void> {
    // Persist the latest cookies so the next launch reuses a fresh session
    if (this.context) {
      try {
        const cookiePath = path.resolve(__dirname, `../data/cookies/${this.account.id}.json`);
        const cookies = await this.context.cookies();
        if (cookies.length > 0) {
          fs.mkdirSync(path.dirname(cookiePath), { recursive: true });
          fs.writeFileSync(cookiePath, JSON.stringify(cookies, null, 2));
          console.log(`[worker] Refreshed ${cookies.length} cookies for ${this.account.email}`);
        }
      } catch {
        // Non-fatal — best effort
      }
    }
    await this.context?.close();
    this.context = null;
    this.page = null;
  }

  /**
   * Generate a single image or video for the given task.
   * Reuses the current Gemini tab/session when still on Gemini — prompts are
   * sent in the same ongoing conversation. Navigates to /app only when needed
   * (first launch, after browser restart, or after an error that changed the URL).
   * Returns the local path to the downloaded file.
   */
  async generate(task: PromptTask): Promise<string> {
    // Load the stored session URL for this specific generation type.
    // Each type (image/video/text) gets its own conversation so mode buttons
    // are always available and conversations stay focused.
    this.currentJobType = task.type;
    this.loadSessionUrl(task.type);

    await this.openConversation();

    if (task.type !== 'text') {
      const activated = await this.activateMode(task.type).then(() => true).catch(() => false);
      if (!activated) {
        // Mode button not available in the stored session — navigate fresh.
        // Clear only this type's stored URL so next run starts fresh too
        // (a fresh conversation for this type will be captured after submit).
        console.warn(`[worker] ${task.type} mode not available in stored session — navigating fresh`);
        this.clearSessionUrl(task.type);
        await this.page!.goto(this.config.geminiUrl + '/app', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await this.activateMode(task.type);
      }
    }
    if (task.referencePath) {
      await this.attachReference(task.referencePath);
    }
    await this.enterPrompt(task.prompt);
    await this.submit();
    await this.captureConversationUrl(task.type);

    if (task.type === 'text') {
      // Wait for stop button to disappear — send button often stays hidden/disabled
      // after text generation, so waiting for it to become visible is unreliable.
      await this.page!.waitForSelector(SEL.stopBtn, { state: 'hidden', timeout: this.config.generationTimeoutMs });
      console.log('[worker] Text response complete');
      return '';
    }

    const outputPath = task.type === 'image'
      ? await this.waitAndDownloadImage(task)
      : await this.waitAndDownloadVideo(task);
    if (task.type === 'video') await this.checkAndThrowIfLimitReached();
    return outputPath;
  }

  // ─── STEPS ────────────────────────────────────────────────────────────────

  /**
   * Ensure the browser is on the Gemini chat page and the user is logged in.
   *
   * Session-reuse strategy (priority order):
   *
   *  1. Already on Gemini tab — stay put (same tab = same conversation).
   *  2. Stored conversation URL (persisted across restarts) — navigate to it.
   *  3. Fresh /app URL — new conversation.
   *
   * If navigation to the stored URL fails (session expired, URL invalid) we
   * clear the stored URL and fall through to a fresh /app navigation.
   */
  private async openConversation(): Promise<void> {
    const page = this.page!;
    const currentUrl = page.url();

    const LOGGED_IN_SEL = 'button[aria-label*="Google Account"], [data-ogsr-up], img[alt*="profile photo"]';

    // ── 1. Already on Gemini — reuse the current session ──────────────────
    if (currentUrl.includes('gemini.google.com')) {
      const loggedIn = await page
        .waitForSelector(LOGGED_IN_SEL, { timeout: 15000 })
        .then(() => true)
        .catch(() => false);

      if (!loggedIn) throw new SessionExpiredError(this.account.email);

      const promptReady = await page.waitForSelector(SEL.promptInput, { timeout: 10000 })
        .then(() => true)
        .catch(() => false);

      if (promptReady) {
        console.log('[worker] Reusing existing session (same tab)');
        await this.randomDelay(500, 900);
        return;
      }

      // Prompt input missing — page may be in a bad state; fall through to navigate
      console.warn('[worker] Prompt input not found on current tab — will navigate');
    }

    // ── 2. Navigate to stored conversation URL ────────────────────────────
    if (this.currentConversationUrl && CONVERSATION_URL_RE.test(this.currentConversationUrl)) {
      console.log(`[worker] Navigating to stored conversation: ${this.currentConversationUrl}`);
      try {
        await page.goto(this.currentConversationUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        // Give extra time for networkidle — conversation pages with image history are heavy
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

        const loggedIn = await page
          .waitForSelector(LOGGED_IN_SEL, { timeout: 15000 })
          .then(() => true)
          .catch(() => false);

        if (!loggedIn) throw new SessionExpiredError(this.account.email);

        // 30s timeout: conversation pages with long image history can take >10s to render
        const promptReady = await page.waitForSelector(SEL.promptInput, { timeout: 30000 })
          .then(() => true)
          .catch(() => false);

        if (promptReady) {
          console.log('[worker] Resumed stored conversation');
          await this.randomDelay(600, 1000);
          return;
        }

        // Prompt input never appeared — conversation URL may be stale; go fresh
        console.warn('[worker] Prompt input not ready after 30s — stored conversation may be broken, starting fresh');
        this.clearSessionUrl(this.currentJobType);
      } catch (err) {
        if (err instanceof SessionExpiredError) throw err;
        console.warn(`[worker] Could not navigate to stored conversation: ${(err as Error).message}`);
        this.clearSessionUrl(this.currentJobType);
      }
    }

    // ── 3. Navigate to a fresh conversation ──────────────────────────────
    await page.goto(this.config.geminiUrl + '/app', { waitUntil: 'domcontentloaded', timeout: 30000 });

    const loggedIn = await page
      .waitForSelector(LOGGED_IN_SEL, { timeout: 20000 })
      .then(() => true)
      .catch(() => false);

    if (!loggedIn) throw new SessionExpiredError(this.account.email);

    await this.randomDelay(800, 1400);
    console.log('[worker] New conversation started');
  }

  private async activateMode(type: 'video' | 'image'): Promise<void> {
    const page = this.page!;
    if (type === 'image') {
      // Guard against clicking "Deselect Create image" when already active
      // (relevant when reusing a session where the previous turn used image mode)
      const alreadyActive = await page.$(SEL.imageModeActive).catch(() => null);
      if (!alreadyActive) {
        // Use 8s timeout so generate() fallback kicks in quickly if not available
        await page.click(SEL.createImageBtn, { timeout: 8000 });
      }
      await page.waitForSelector(SEL.imageModeActive, { timeout: 10000 });
    } else {
      const alreadyActive = await page.$(SEL.videoModeActive).catch(() => null);
      if (!alreadyActive) {
        await page.click(SEL.createVideoBtn, { timeout: 8000 });
      }
      await page.waitForSelector(SEL.videoModeActive, { timeout: 10000 });
    }
    await this.randomDelay(400, 700);
  }

  /**
   * Attach a local reference image/video to the current prompt.
   *
   * Gemini's upload button opens a system file-chooser dialog. Playwright
   * intercepts the dialog and injects the file directly — no manual picking
   * needed. After upload Gemini shows a thumbnail chip in the input area;
   * we wait for it before proceeding so the file is ready when we submit.
   */
  private async attachReference(filePath: string): Promise<void> {
    const page = this.page!;

    if (!fs.existsSync(filePath)) {
      throw new Error(`Reference file not found: ${filePath}`);
    }

    console.log(`[worker] Attaching reference: ${path.basename(filePath)}`);

    // Register the file-chooser listener BEFORE clicking so we don't miss it
    const fileChooserPromise = page.waitForEvent('filechooser', { timeout: 10_000 });

    // Open the upload menu
    await page.click(SEL.uploadMenuBtn);

    // Gemini shows a submenu — click "Upload from device" (or similar text)
    // Try a few aria-labels / text variants across locales
    const uploadFromDeviceSelector = [
      'button:has-text("Upload from device")',
      'button:has-text("Upload from computer")',
      'button:has-text("Upload")',
      '[role="menuitem"]:has-text("Upload")',
    ].join(', ');

    await page.waitForSelector(uploadFromDeviceSelector, { timeout: 5_000 });
    await page.click(uploadFromDeviceSelector);

    // Hand off the file to the system file chooser
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles(filePath);

    // Wait for Gemini to show the attachment thumbnail in the input area,
    // confirming the file was accepted before we type the prompt
    await page.waitForSelector('[aria-label*="Remove attachment"], [aria-label*="attachment"], .file-chip, img[alt*="attachment"]', {
      timeout: 15_000,
    }).catch(() => {
      // Thumbnail selector may vary; a short fixed delay is the fallback
      console.warn('[worker] Could not detect attachment thumbnail — continuing after delay');
      return this.randomDelay(2_000, 3_000);
    });

    await this.randomDelay(400, 700);
  }

  private async enterPrompt(prompt: string): Promise<void> {
    const page = this.page!;
    const input = await page.waitForSelector(SEL.promptInput, { timeout: 10000 });

    // Clear any existing content then type
    await input.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
    await this.randomDelay(200, 400);

    await this.typeHumanLike(prompt);
    await this.randomDelay(400, 700);
  }

  private async submit(): Promise<void> {
    const page = this.page!;
    await page.waitForSelector(SEL.sendBtn, { timeout: 5000 });
    await page.click(SEL.sendBtn);
    // Brief wait to let the request fire and the stop button appear
    await page.waitForSelector(SEL.stopBtn, { timeout: 10000 });
    console.log(`[worker:${this.account.email}] Generation started`);
  }

  /**
   * Wait for Gemini's SPA to update the URL to /app/<hex-id> (happens ~2-3s
   * after the first message in a conversation is submitted via history.pushState),
   * then persist the URL so openConversation() can navigate back after a restart.
   *
   * This is a best-effort capture — if the URL doesn't change within 8s we keep
   * whatever was stored before (which may be null for brand-new conversations).
   */
  private async captureConversationUrl(type: string): Promise<void> {
    const page = this.page!;
    // Only capture if we don't already have a conversation URL stored —
    // subsequent turns in the same conversation don't change the URL.
    if (this.currentConversationUrl && CONVERSATION_URL_RE.test(this.currentConversationUrl)) {
      return;
    }
    try {
      await page.waitForURL(url => CONVERSATION_URL_RE.test(url.pathname), { timeout: 8000 });
      const newUrl = page.url();
      if (CONVERSATION_URL_RE.test(newUrl)) {
        this.currentConversationUrl = newUrl;
        this.saveSessionUrl(type, newUrl);
        console.log(`[worker] Captured ${type} conversation URL: ${newUrl}`);
      }
    } catch {
      // URL didn't change — not the first turn, or Gemini skipped the pushState.
      // Non-fatal; session reuse via tab persistence still works within this run.
    }
  }

  private async waitAndDownloadVideo(task: PromptTask): Promise<string> {
    const page = this.page!;
    console.log(`[worker] Waiting for video (up to ${this.config.generationTimeoutMs / 1000}s)...`);

    // Snapshot how many download buttons exist BEFORE this generation.
    // In a reused session, previous results may already show download buttons.
    const initialCount = await page.$$eval(SEL.videoDownloadBtn, els => els.length).catch(() => 0);

    // Wait for a NEW download button to appear. We intentionally ignore Gemini's
    // "cancelled" UI state — it's often a false signal while the video is still
    // being processed server-side. Reload is a last resort only after the full timeout.
    const ready = await page.waitForFunction(
      ({ sel, count }: { sel: string; count: number }) =>
        document.querySelectorAll(sel).length > count,
      { sel: SEL.videoDownloadBtn, count: initialCount },
      { timeout: this.config.generationTimeoutMs },
    ).then(() => true).catch(() => false);

    if (!ready) {
      // Full timeout elapsed with no result. Try a reload as absolute last resort,
      // but only when we have a conversation URL (reloading /app would lose history).
      await page.waitForURL(url => CONVERSATION_URL_RE.test(url.pathname), { timeout: 5000 }).catch(() => {});
      if (!CONVERSATION_URL_RE.test(page.url())) {
        throw new Error('Video generation timed out and conversation URL not established');
      }
      console.warn('[worker] Video not found after timeout — reloading as last resort...');
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
      const foundAfterReload = await page.waitForFunction(
        ({ sel, count }: { sel: string; count: number }) =>
          document.querySelectorAll(sel).length > count,
        { sel: SEL.videoDownloadBtn, count: initialCount },
        { timeout: 60_000 },
      ).then(() => true).catch(() => false);
      if (!foundAfterReload) {
        throw new Error('Video generation timed out and no result found after reload');
      }
      console.log('[worker] Video found after reload!');
    }

    console.log(`[worker] Video ready. Downloading...`);

    // Extract the LAST video src — in a multi-turn session there may be previous videos
    const mediaUrl = await page.evaluate(() => {
      const videos = document.querySelectorAll('video');
      if (!videos.length) return null;
      const last = videos[videos.length - 1] as HTMLVideoElement;
      return last.src || last.currentSrc || null;
    });
    if (!mediaUrl) throw new Error('Could not find <video> src after generation');

    return this.downloadToOutput(task, mediaUrl, '.mp4');
  }

  private async waitAndDownloadImage(task: PromptTask): Promise<string> {
    const page = this.page!;
    console.log(`[worker] Waiting for image (up to ${this.config.generationTimeoutMs / 1000}s)...`);

    // Snapshot how many download buttons exist BEFORE this generation.
    // In a reused session, previous results may already show download buttons.
    const initialCount = await page.$$eval(SEL.imageDownloadBtn, els => els.length).catch(() => 0);

    // Wait for a NEW download button to appear. We intentionally ignore Gemini's
    // "cancelled" UI state — it's often a false signal while the image is still
    // being processed server-side. Reload is a last resort only after the full timeout.
    const ready = await page.waitForFunction(
      ({ sel, count }: { sel: string; count: number }) =>
        document.querySelectorAll(sel).length > count,
      { sel: SEL.imageDownloadBtn, count: initialCount },
      { timeout: this.config.generationTimeoutMs },
    ).then(() => true).catch(() => false);

    if (!ready) {
      // Full timeout elapsed with no result. Try a reload as absolute last resort,
      // but only when we have a conversation URL (reloading /app would lose history).
      await page.waitForURL(url => CONVERSATION_URL_RE.test(url.pathname), { timeout: 5000 }).catch(() => {});
      if (!CONVERSATION_URL_RE.test(page.url())) {
        throw new Error('Image generation timed out and conversation URL not established');
      }
      console.warn('[worker] Image not found after timeout — reloading as last resort...');
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
      const foundAfterReload = await page.waitForFunction(
        ({ sel, count }: { sel: string; count: number }) =>
          document.querySelectorAll(sel).length > count,
        { sel: SEL.imageDownloadBtn, count: initialCount },
        { timeout: 60_000 },
      ).then(() => true).catch(() => false);
      if (!foundAfterReload) {
        throw new Error('Image generation timed out and no result found after reload');
      }
      console.log('[worker] Image found after reload!');
    }

    console.log(`[worker] Image ready. Downloading...`);

    const outputPath = this.buildOutputPath(task, '.png');
    fs.mkdirSync(this.config.outputDir, { recursive: true });

    // Strategy 1: fetch the image from within the browser using its own fetch() API.
    // googleusercontent.com URLs carry short-lived tokens bound to the browser session,
    // so a Node.js HTTP client gets 403. A page.evaluate fetch() uses the browser's
    // credentials and returns the raw bytes as a base64 string we write to disk.
    const imageUrl = await page.evaluate((initialCount: number) => {
      const imgs = Array.from(document.querySelectorAll<HTMLImageElement>(
        'img[src*="googleusercontent.com"], img[src*="lh3.google"]',
      )).filter(img => img.naturalWidth > 100 || img.width > 100);
      if (imgs.length > initialCount) {
        return imgs[imgs.length - 1].src || imgs[imgs.length - 1].currentSrc || null;
      }
      return null;
    }, initialCount);

    if (imageUrl) {
      // Use Playwright's APIRequestContext which shares the browser context's cookies
      // but is NOT subject to the page's Content Security Policy — unlike fetch() inside
      // page.evaluate() which is blocked by Gemini's CSP for googleusercontent.com.
      console.log(`[worker] Downloading image via context.request: ${imageUrl.slice(0, 80)}...`);
      const response = await this.context!.request.get(imageUrl);
      if (!response.ok()) {
        throw new Error(`Image download failed: HTTP ${response.status()}`);
      }
      const body = await response.body();
      fs.writeFileSync(outputPath, body);
    } else {
      // Strategy 2: click the last download button and catch Playwright's download event.
      console.log('[worker] Image URL not found in DOM — trying download button...');
      const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
      const downloadBtns = await page.$$(SEL.imageDownloadBtn);
      const lastBtn = downloadBtns[downloadBtns.length - 1];
      await lastBtn.scrollIntoViewIfNeeded();
      await lastBtn.click();
      const download = await downloadPromise;
      await download.saveAs(outputPath);
    }

    this.verifyFile(outputPath);
    return outputPath;
  }

  private async downloadToOutput(task: PromptTask, mediaUrl: string, ext: string): Promise<string> {
    const outputPath = this.buildOutputPath(task, ext);
    fs.mkdirSync(this.config.outputDir, { recursive: true });

    // Read cookies from the live browser context so they're always fresh,
    // even in long-running sessions where Google may have refreshed tokens.
    const cookies = await this.context!.cookies();
    const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

    await this.streamDownload(mediaUrl, outputPath, cookieHeader);
    this.verifyFile(outputPath);
    return outputPath;
  }

  private streamDownload(url: string, dest: string, cookieHeader: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const file = fs.createWriteStream(dest);

      const request = (targetUrl: string) => {
        https.get(targetUrl, {
          headers: {
            'Cookie': cookieHeader,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Referer': 'https://gemini.google.com/',
          },
        }, (res) => {
          if (res.statusCode === 301 || res.statusCode === 302) {
            if (res.headers.location) {
              request(res.headers.location);
            } else {
              reject(new Error('Redirect with no Location header'));
            }
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`Download failed with HTTP ${res.statusCode}`));
            return;
          }
          res.pipe(file);
          file.on('finish', () => file.close(() => resolve()));
          file.on('error', reject);
        }).on('error', reject);
      };

      request(url);
    });
  }

  /**
   * After a successful download, read the remaining quota from the page.
   * "You can generate 0 more videos today" → throw LimitReachedError.
   * Also throws if any other limit-related language appears.
   */
  private async checkAndThrowIfLimitReached(): Promise<void> {
    const page = this.page!;
    const bodyText = await page.evaluate(() => document.body.innerText);

    const match = bodyText.match(LIMIT_COUNTER_RE);
    if (match) {
      const remaining = parseInt(match[1], 10);
      console.log(`[worker:${this.account.email}] Remaining quota: ${remaining} video(s) today`);
      if (remaining === 0) {
        throw new LimitReachedError(this.account.email);
      }
    } else if (/limit|quota|try again tomorrow/i.test(bodyText)) {
      // Fallback: any limit-related language
      throw new LimitReachedError(this.account.email);
    }
  }

  // ─── HELPERS ──────────────────────────────────────────────────────────────

  private verifyFile(filePath: string): void {
    const stat = fs.statSync(filePath);
    if (stat.size < 50_000) {
      fs.unlinkSync(filePath);
      throw new Error(`Downloaded file too small (${stat.size} bytes) — likely corrupt`);
    }
    const mb = (stat.size / 1024 / 1024).toFixed(1);
    console.log(`[worker] Saved: ${path.basename(filePath)} (${mb} MB)`);
  }

  private async typeHumanLike(text: string): Promise<void> {
    for (const char of text) {
      await this.page!.keyboard.type(char, { delay: Math.random() * 50 + 30 });
    }
  }

  private buildOutputPath(task: PromptTask, ext: string): string {
    const safeName = task.prompt.replace(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 50);
    return path.join(this.config.outputDir, `${safeName}_${Date.now()}${ext}`);
  }

  private randomDelay(min: number, max: number): Promise<void> {
    const ms = Math.floor(Math.random() * (max - min) + min);
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
