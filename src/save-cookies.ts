/**
 * Cookie saver — logs into Gemini and saves session cookies.
 *
 * Usage:
 *   npm run save-cookies
 *
 * Behaviour:
 *   - If the stored profile is already logged in, shows which account is active
 *     and refreshes the cookie file without requiring any action.
 *   - If not logged in, opens a browser window and waits for you to sign in.
 */

import { chromium } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import { config } from './config';
import { loadAccounts, getActiveAccount } from './accounts';
import { Account, Config } from './types';

// Only visible when genuinely logged in (Google Account avatar in top-right)
const LOGGED_IN_SEL = 'button[aria-label*="Google Account"], [data-ogsr-up], img[alt*="profile photo"]';
// Visible when NOT logged in
const SIGN_IN_SEL = 'a[href*="ServiceLogin"], a[href*="accounts.google.com"], button:has-text("Sign in"), [aria-label="Sign in"]';

/**
 * Opens a browser for the given account, detects whether the session is still
 * valid, prompts re-login only if needed, then saves cookies to
 * data/cookies/<accountId>.json.
 *
 * Called automatically when a session expires during API processing.
 */
export async function saveCookiesForAccount(account: Account, cfg: Config): Promise<void> {
  const profilePath = path.resolve(cfg.profilesDir, account.id);
  const cookiePath = path.resolve(__dirname, `../data/cookies/${account.id}.json`);
  fs.mkdirSync(profilePath, { recursive: true });
  fs.mkdirSync(path.dirname(cookiePath), { recursive: true });

  console.log(`[auth] Launching browser for account: ${account.email}`);

  const context = await chromium.launchPersistentContext(profilePath, {
    headless: false,
    ...(cfg.chromePath ? { executablePath: cfg.chromePath } : {}),
    viewport: { width: 1280, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    // Remove --enable-automation which is Google's primary bot detection signal
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-infobars',
    ],
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    // Mask automation-related Chrome runtime properties
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Array;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Promise;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Symbol;
  });

  const page = await context.newPage();
  await page.goto('https://gemini.google.com', { waitUntil: 'networkidle', timeout: 30000 });

  // Let the page settle, then check login state using the Google Account avatar
  // which is only present when authenticated — not visible to guests.
  const alreadyLoggedIn = await page.waitForSelector(LOGGED_IN_SEL, { timeout: 5000 })
    .then(() => true)
    .catch(() => false);

  if (alreadyLoggedIn) {
    // Extract the email from the aria-label, e.g. "Google Account: user@gmail.com"
    const label = await page.$eval(
      LOGGED_IN_SEL,
      el => el.getAttribute('aria-label') ?? el.getAttribute('alt') ?? '',
    ).catch(() => '');
    const emailMatch = label.match(/[\w.+-]+@[\w-]+\.[a-z.]+/i);
    const detectedEmail = emailMatch ? emailMatch[0] : null;

    console.log(`[auth] Already logged in${detectedEmail ? ` as ${detectedEmail}` : ''} — refreshing cookies.`);

    if (detectedEmail && detectedEmail.toLowerCase() !== account.email.toLowerCase()) {
      console.warn(`[auth] WARNING: logged-in account (${detectedEmail}) does not match expected (${account.email}).`);
      console.warn('[auth] Sign out and sign in as the correct account in the browser window.');
      console.log('[auth] Waiting for the correct account login (up to 5 minutes)...');
      // Wait until the expected email appears in the avatar label
      await page.waitForFunction(
        ({ sel, email }: { sel: string; email: string }) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const label = el.getAttribute('aria-label') ?? el.getAttribute('alt') ?? '';
          return label.toLowerCase().includes(email.toLowerCase());
        },
        { sel: LOGGED_IN_SEL, email: account.email },
        { timeout: 5 * 60 * 1000 },
      );
      console.log('[auth] Correct account detected!');
    }

  } else {
    // Not logged in — ask user to sign in
    console.log('[auth] Not logged in. Please sign in in the browser window.');
    console.log(`[auth] Expected account: ${account.email}`);
    console.log('[auth] Waiting for login (up to 5 minutes)...');

    await page.waitForSelector(LOGGED_IN_SEL, { timeout: 5 * 60 * 1000 });
    console.log('[auth] Login detected!');
  }

  // Save cookies
  const cookies = await context.cookies();
  fs.writeFileSync(cookiePath, JSON.stringify(cookies, null, 2));
  console.log(`[auth] Saved ${cookies.length} cookies → ${cookiePath}`);

  await context.close();
}

function pickAccount(): Promise<string> {
  return new Promise(resolve => {
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    let data = '';
    process.stdin.on('data', chunk => {
      data += chunk;
      if (data.includes('\n')) {
        process.stdin.pause();
        resolve(data.trim());
      }
    });
  });
}

async function main(): Promise<void> {
  const accounts = loadAccounts();

  if (accounts.length === 0) {
    console.error('No accounts found in data/accounts.json');
    process.exit(1);
  }

  // Show account list and let user choose
  console.log('=== Save Cookies ===\n');
  console.log('Available accounts:');
  accounts.forEach((a, i) => {
    const status = a.status === 'active' ? '✓ active' : `✗ ${a.status}`;
    console.log(`  [${i + 1}] ${a.email}  (${status})`);
  });
  console.log('');

  let chosen = accounts[0];
  if (accounts.length > 1) {
    process.stdout.write(`Select account [1-${accounts.length}] (default: 1): `);
    const input = await pickAccount();
    const idx = parseInt(input || '1', 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= accounts.length) {
      console.error('Invalid selection.');
      process.exit(1);
    }
    chosen = accounts[idx];
  }

  console.log(`\nUsing: ${chosen.email}\n`);
  await saveCookiesForAccount(chosen, config);
  console.log('Done!\n');
}

// Only run interactively when executed directly, not when imported by server.ts
if (require.main === module) {
  main().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
  });
}
