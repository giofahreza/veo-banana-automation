/**
 * Inspector — use this to find and verify selectors before running the main script.
 *
 * Usage: npm run inspect
 *
 * It will open a real Chrome window with the first account's profile loaded.
 * Playwright Inspector will also open — use it to pick elements and test selectors.
 * Once you know the correct selectors, update the SEL object in src/worker.ts.
 */
import { chromium } from 'playwright';
import { config } from './config';
import { loadAccounts, getActiveAccount } from './accounts';
import * as path from 'path';
import * as fs from 'fs';

async function inspect(): Promise<void> {
  const accounts = loadAccounts();
  const account = getActiveAccount(accounts);

  if (!account) {
    console.error('No active account found in data/accounts.json');
    process.exit(1);
  }

  const profilePath = path.resolve(config.profilesDir, account.id);
  fs.mkdirSync(profilePath, { recursive: true });

  console.log(`Opening browser for: ${account.email}`);
  console.log(`Profile: ${profilePath}`);
  console.log('\nPlaywright Inspector will open. Use it to:');
  console.log('  - Click "Pick locator" and hover over elements to get selectors');
  console.log('  - Test selectors in the Locator input bar');
  console.log('  - Copy confirmed selectors into src/worker.ts SEL object\n');

  const context = await chromium.launchPersistentContext(profilePath, {
    headless: false,
    executablePath: config.chromePath,
    viewport: { width: 1280, height: 900 },
  });

  const page = await context.newPage();
  await page.goto(config.geminiUrl);

  // This pauses execution and opens the Playwright Inspector UI
  await page.pause();

  await context.close();
}

inspect().catch(err => {
  console.error(err);
  process.exit(1);
});
