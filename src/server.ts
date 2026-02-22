/**
 * Veo Auto — HTTP API Server
 *
 * POST /generate
 *   Body: { prompt, type?, referenceImageUrl?, googleDrive?: { credentials, folderId } }
 *   Returns: { jobId, status: "queued" }
 *
 * GET /status/:jobId
 *   Returns: { jobId, status, localPath?, driveUrl?, driveFileId?, error? }
 *
 * Google Drive validation (credentials + folder access) happens BEFORE generation
 * starts, so the job fails fast with a clear error if Drive is misconfigured.
 *
 * If no googleDrive payload is given, the output file is saved locally only and
 * the response includes the absolute local path.
 */

import express, { Request, Response } from 'express';
import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { config } from './config';
import { loadAccounts, getActiveAccount, markLimitReached, resetExpiredLimits } from './accounts';
import { VeoWorker, LimitReachedError, SessionExpiredError } from './worker';
import { saveCookiesForAccount } from './save-cookies';
import { validateGoogleDrive, uploadToGoogleDrive } from './gdrive';
import { Account, GenerateRequest, JobResult, PromptTask } from './types';

const PORT = parseInt(process.env.PORT || '3030', 10);

// ─── IN-MEMORY JOB STORE ──────────────────────────────────────────────────────

const jobs = new Map<string, JobResult>();

// ─── SINGLE WORKER + SERIAL QUEUE ────────────────────────────────────────────

let accounts = loadAccounts();
resetExpiredLimits(accounts);

let currentAccount: Account | null = getActiveAccount(accounts);
let worker: VeoWorker | null = null;
let workerReady = false;

// Serial processing: one job at a time
let processingQueue: Array<() => void> = [];
let isProcessing = false;

async function ensureWorkerReady(): Promise<void> {
  if (workerReady && worker) return;

  accounts = loadAccounts();
  resetExpiredLimits(accounts);
  currentAccount = getActiveAccount(accounts);

  if (!currentAccount) {
    throw new Error('No active accounts available. Check data/accounts.json.');
  }

  worker = new VeoWorker(currentAccount, config);
  await worker.launch();
  workerReady = true;
  console.log(`[server] Worker ready for account: ${currentAccount.email}`);
}

async function rotateAccount(): Promise<void> {
  if (!currentAccount) return;
  markLimitReached(accounts, currentAccount.id);
  await worker?.close();
  workerReady = false;
  worker = null;

  accounts = loadAccounts();
  currentAccount = getActiveAccount(accounts);
  if (!currentAccount) {
    throw new Error('All accounts exhausted — cannot rotate.');
  }

  worker = new VeoWorker(currentAccount, config);
  await worker.launch();
  workerReady = true;
  console.log(`[server] Rotated to account: ${currentAccount.email}`);
}

function enqueueProcessing(fn: () => void): void {
  processingQueue.push(fn);
  if (!isProcessing) {
    drainQueue();
  }
}

function drainQueue(): void {
  if (processingQueue.length === 0) {
    isProcessing = false;
    return;
  }
  isProcessing = true;
  const next = processingQueue.shift()!;
  next();
}

// ─── REFERENCE IMAGE DOWNLOAD ─────────────────────────────────────────────────

function downloadFile(url: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(destPath);

    const request = (targetUrl: string): void => {
      proto.get(targetUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          if (res.headers.location) {
            request(res.headers.location);
          } else {
            reject(new Error('Redirect with no Location header'));
          }
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`Failed to download reference image: HTTP ${res.statusCode}`));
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

async function downloadReferenceImage(url: string): Promise<string> {
  const ext = path.extname(new URL(url).pathname) || '.jpg';
  const tmpPath = path.join(config.outputDir, `ref_${Date.now()}${ext}`);
  fs.mkdirSync(config.outputDir, { recursive: true });
  await downloadFile(url, tmpPath);
  return tmpPath;
}

// ─── CORE JOB PROCESSOR ───────────────────────────────────────────────────────

async function processJob(jobId: string, req: GenerateRequest): Promise<void> {
  const job = jobs.get(jobId)!;
  job.status = 'in_progress';
  console.log(`[server] Processing job ${jobId}`);

  let refTempPath: string | undefined;

  try {
    // 1. Validate Google Drive BEFORE starting generation
    if (req.googleDrive) {
      console.log(`[server] Validating Google Drive credentials and folder access...`);
      await validateGoogleDrive(req.googleDrive);
      console.log(`[server] Google Drive OK`);
    }

    // 2. Ensure browser worker is ready
    await ensureWorkerReady();

    // 3. Download reference image if URL was provided
    if (req.referenceImageUrl) {
      console.log(`[server] Downloading reference image from ${req.referenceImageUrl}`);
      refTempPath = await downloadReferenceImage(req.referenceImageUrl);
      console.log(`[server] Reference image saved to ${refTempPath}`);
    }

    // 4. Build PromptTask and generate
    const task: PromptTask = {
      id: jobId,
      prompt: req.prompt,
      type: req.type ?? 'video',
      ...(refTempPath ? { referencePath: refTempPath } : {}),
      status: 'pending',
      createdAt: job.createdAt,
    };

    let outputFile: string;

    // Retry loop for account rotation and session re-login
    while (true) {
      try {
        outputFile = await worker!.generate(task);
        break;
      } catch (err) {
        if (err instanceof LimitReachedError) {
          console.warn(`[server] Limit reached for ${currentAccount!.email} — rotating...`);
          await rotateAccount();

        } else if (err instanceof SessionExpiredError) {
          console.warn(`[server] Session expired for ${currentAccount!.email} — opening browser for re-login...`);
          await worker!.close();
          workerReady = false;
          worker = null;

          // Open a browser window so the user can log in; blocks until done
          await saveCookiesForAccount(currentAccount!, config);

          // Relaunch worker with fresh cookies
          worker = new VeoWorker(currentAccount!, config);
          await worker.launch();
          workerReady = true;
          console.log(`[server] Re-login complete — resuming job ${jobId}`);

        } else {
          throw err;
        }
      }
    }

    job.localPath = outputFile!;

    // 5. Upload to Google Drive if requested
    if (req.googleDrive) {
      console.log(`[server] Uploading to Google Drive folder ${req.googleDrive.folderId}...`);
      const { driveUrl, driveFileId } = await uploadToGoogleDrive(outputFile!, req.googleDrive);
      job.driveUrl = driveUrl;
      job.driveFileId = driveFileId;
      console.log(`[server] Uploaded: ${driveUrl}`);
    }

    job.status = 'success';
    job.completedAt = new Date().toISOString();
    console.log(`[server] Job ${jobId} completed successfully`);

  } catch (err) {
    const message = (err as Error).message;
    console.error(`[server] Job ${jobId} failed: ${message}`);
    job.status = 'failed';
    job.error = message;
    job.completedAt = new Date().toISOString();
  } finally {
    // Clean up temp reference file
    if (refTempPath && fs.existsSync(refTempPath)) {
      fs.unlinkSync(refTempPath);
    }
    // Process next job in queue
    drainQueue();
  }
}

// ─── EXPRESS APP ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json({ limit: '10mb' }));

/**
 * POST /generate
 * Submit a generation job. Returns immediately with a jobId.
 */
app.post('/generate', (req: Request, res: Response) => {
  const body = req.body as GenerateRequest;

  if (!body.prompt || typeof body.prompt !== 'string') {
    res.status(400).json({ error: '"prompt" is required and must be a string' });
    return;
  }

  const type = body.type ?? 'video';
  if (type !== 'video' && type !== 'image' && type !== 'text') {
    res.status(400).json({ error: '"type" must be "video", "image", or "text"' });
    return;
  }

  if (body.googleDrive) {
    const creds = body.googleDrive.credentials;
    if (!creds || typeof creds !== 'object') {
      res.status(400).json({ error: '"googleDrive.credentials" must be a credentials object' });
      return;
    }
    const credsType = (creds as Record<string, unknown>)['type'];
    if (credsType !== 'service_account' && credsType !== 'oauth2') {
      res.status(400).json({ error: '"googleDrive.credentials.type" must be "service_account" or "oauth2"' });
      return;
    }
    if (credsType === 'oauth2') {
      const o = creds as Record<string, unknown>;
      if (!o['client_id'] || !o['client_secret'] || !o['refresh_token']) {
        res.status(400).json({ error: 'OAuth2 credentials require "client_id", "client_secret", and "refresh_token"' });
        return;
      }
    }
    if (!body.googleDrive.folderId || typeof body.googleDrive.folderId !== 'string') {
      res.status(400).json({ error: '"googleDrive.folderId" is required when googleDrive is provided' });
      return;
    }
  }

  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();

  const job: JobResult = {
    jobId,
    status: 'queued',
    createdAt: now,
  };
  jobs.set(jobId, job);

  // Enqueue processing (runs after any current job finishes)
  enqueueProcessing(() => {
    processJob(jobId, body).catch(err => {
      console.error(`[server] Unexpected error in processJob: ${err.message}`);
    });
  });

  res.status(202).json({ jobId, status: 'queued' });
});

/**
 * GET /status/:jobId
 * Poll for job result.
 */
app.get('/status/:jobId', (req: Request, res: Response) => {
  const job = jobs.get(req.params['jobId'] as string);
  if (!job) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  res.json(job);
});

/**
 * GET /health
 */
app.get('/health', (_req, res) => {
  res.json({ ok: true, queueLength: processingQueue.length + (isProcessing ? 1 : 0) });
});

// ─── START ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`=== Veo Auto API Server ===`);
  console.log(`Listening on http://localhost:${PORT}`);
  console.log(`POST /generate  — submit a job`);
  console.log(`GET  /status/:jobId — poll result`);
  console.log(`GET  /health    — queue health\n`);

  // Warm up the worker at startup so the first job isn't slow
  ensureWorkerReady().catch(err => {
    console.error('[server] Worker warm-up failed:', err.message);
    console.error('The server is still running — worker will retry on first request.');
  });
});
