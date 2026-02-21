import * as dotenv from 'dotenv';
import * as path from 'path';
import { Config } from './types';

dotenv.config();

const ROOT = path.resolve(__dirname, '..');

export const config: Config = {
  // Leave empty to use Playwright's bundled Chromium
  chromePath: process.env.CHROME_PATH || '',
  outputDir: path.join(ROOT, 'output'),
  profilesDir: path.join(ROOT, 'profiles'),
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || '20000'),
  generationTimeoutMs: parseInt(process.env.GENERATION_TIMEOUT_MS || '600000'),
  delayBetweenPromptsMs: parseInt(process.env.DELAY_BETWEEN_PROMPTS_MS || '5000'),
  geminiUrl: 'https://gemini.google.com',
};
