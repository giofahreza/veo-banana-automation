import { chromium, BrowserContext, Page } from 'playwright';
import * as path from 'path';
import * as fs from 'fs';
import * as https from 'https';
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

export class GenerationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Video not ready after ${timeoutMs / 1000}s`);
    this.name = 'GenerationTimeoutError';
  }
}

// ─── WORKER ─────────────────────────────────────────────────────────────────

export class VeoWorker {
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  constructor(
    private account: Account,
    private config: Config,
  ) {}

  async launch(): Promise<void> {
    const profilePath = path.resolve(this.config.profilesDir, this.account.id);
    fs.mkdirSync(profilePath, { recursive: true });

    console.log(`[worker] Launching browser for ${this.account.email}`);

    this.context = await chromium.launchPersistentContext(profilePath, {
      headless: false,
      ...(this.config.chromePath ? { executablePath: this.config.chromePath } : {}),
      viewport: { width: 1280, height: 900 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-infobars',
      ],
    });

    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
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
    await this.context?.close();
    this.context = null;
    this.page = null;
  }

  /**
   * Generate a single image or video for the given task.
   * Always opens a fresh conversation to avoid context bleed between prompts.
   * Returns the local path to the downloaded file.
   */
  async generate(task: PromptTask): Promise<string> {
    await this.openFreshConversation();
    await this.activateMode(task.type);
    if (task.referencePath) {
      await this.attachReference(task.referencePath);
    }
    await this.enterPrompt(task.prompt);
    await this.submit();
    const outputPath = task.type === 'image'
      ? await this.waitAndDownloadImage(task)
      : await this.waitAndDownloadVideo(task);
    if (task.type === 'video') await this.checkAndThrowIfLimitReached();
    return outputPath;
  }

  // ─── STEPS ────────────────────────────────────────────────────────────────

  private async openFreshConversation(): Promise<void> {
    const page = this.page!;
    await page.goto(this.config.geminiUrl + '/app', { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Wait for either pill to confirm the page is fully ready
    await page.waitForSelector(`${SEL.createVideoBtn}, ${SEL.createImageBtn}`, { timeout: 20000 });
    await this.randomDelay(800, 1400);
  }

  private async activateMode(type: 'video' | 'image'): Promise<void> {
    const page = this.page!;
    if (type === 'image') {
      await page.click(SEL.createImageBtn);
      await page.waitForSelector(SEL.imageModeActive, { timeout: 10000 });
    } else {
      await page.click(SEL.createVideoBtn);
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

  private async waitAndDownloadVideo(task: PromptTask): Promise<string> {
    const page = this.page!;
    console.log(`[worker] Waiting for video (up to ${this.config.generationTimeoutMs / 1000}s)...`);

    await page.waitForSelector(SEL.videoDownloadBtn, { timeout: this.config.generationTimeoutMs });
    console.log(`[worker] Video ready. Downloading...`);

    const mediaUrl = await page.evaluate(() => {
      const v = document.querySelector('video');
      return v ? (v.src || v.currentSrc) : null;
    });
    if (!mediaUrl) throw new Error('Could not find <video> src after generation');

    return this.downloadToOutput(task, mediaUrl, '.mp4');
  }

  private async waitAndDownloadImage(task: PromptTask): Promise<string> {
    const page = this.page!;
    console.log(`[worker] Waiting for image (up to ${this.config.generationTimeoutMs / 1000}s)...`);

    await page.waitForSelector(SEL.imageDownloadBtn, { timeout: this.config.generationTimeoutMs });
    console.log(`[worker] Image ready. Downloading...`);

    const outputPath = this.buildOutputPath(task, '.png');
    fs.mkdirSync(this.config.outputDir, { recursive: true });

    // Images are served from lh3.googleusercontent.com which requires browser-side auth.
    // Use Playwright's download event so auth cookies are sent automatically.
    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
    await page.click(SEL.imageDownloadBtn);
    const download = await downloadPromise;
    await download.saveAs(outputPath);

    this.verifyFile(outputPath);
    return outputPath;
  }

  private async downloadToOutput(task: PromptTask, mediaUrl: string, ext: string): Promise<string> {
    const outputPath = this.buildOutputPath(task, ext);
    fs.mkdirSync(this.config.outputDir, { recursive: true });

    const cookiePath = path.resolve(__dirname, `../data/cookies/${this.account.id}.json`);
    const cookies: Array<{ name: string; value: string }> = JSON.parse(fs.readFileSync(cookiePath, 'utf-8'));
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
