/**
 * One-time OAuth2 setup — run this to get your refresh_token for Google Drive.
 *
 * Usage:
 *   npm run oauth-setup -- <CLIENT_ID> <CLIENT_SECRET>
 *
 * Example:
 *   npm run oauth-setup -- "123456.apps.googleusercontent.com" "GOCSPX-abc123"
 */

import { google } from 'googleapis';
import { execSync } from 'child_process';

const SCOPES = ['https://www.googleapis.com/auth/drive'];
// Using OOB (out-of-band) isn't supported anymore, so we use localhost but
// extract the code manually from the redirect URL — no local server needed.
const REDIRECT_URI = 'http://localhost:4242';

const [clientId, clientSecret] = process.argv.slice(2);

if (!clientId || !clientSecret) {
  console.error('Usage: npm run oauth-setup -- <CLIENT_ID> <CLIENT_SECRET>');
  console.error('');
  console.error('Get these from Google Cloud Console:');
  console.error('  APIs & Services → Credentials → Create Credentials');
  console.error('  → OAuth 2.0 Client ID → Desktop app');
  process.exit(1);
}

function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      execSync(`start "" "${url}"`);
    } else if (process.platform === 'darwin') {
      execSync(`open "${url}"`);
    } else {
      try { execSync(`wslview "${url}" 2>/dev/null`); }
      catch { try { execSync(`xdg-open "${url}" 2>/dev/null`); } catch { /* fall through */ } }
    }
  } catch { /* URL is printed below */ }
}

function readLine(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  return new Promise(resolve => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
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
  console.log('=== Google Drive OAuth2 Setup ===\n');

  const oauth2 = new google.auth.OAuth2(clientId, clientSecret, REDIRECT_URI);

  const authUrl = oauth2.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent',
  });

  console.log('Step 1: Open this URL in your browser (opening automatically...)\n');
  console.log(authUrl);
  console.log('');
  openBrowser(authUrl);

  console.log('Step 2: Sign in and click "Allow".');
  console.log('');
  console.log('Step 3: Your browser will redirect to http://localhost:4242 and show');
  console.log('"This site can\'t be reached" — that is expected and OK.');
  console.log('');
  console.log('Step 4: Copy the FULL URL from your browser address bar and paste it below.');
  console.log('');

  const rawInput = await readLine('Paste the full redirect URL here: ');

  let code: string;
  try {
    // Accept either the full URL or just the bare code
    if (rawInput.startsWith('http')) {
      const parsed = new URL(rawInput);
      const c = parsed.searchParams.get('code');
      if (!c) throw new Error('No "code" parameter found in the URL');
      code = c;
    } else {
      code = rawInput;
    }
  } catch (err) {
    console.error('\nCould not parse the URL:', (err as Error).message);
    process.exit(1);
  }

  console.log('\nExchanging code for tokens...');

  let tokens: { refresh_token?: string | null };
  try {
    const result = await oauth2.getToken(code);
    tokens = result.tokens;
  } catch (err) {
    console.error('\nFailed to exchange code:', (err as Error).message);
    console.error('The code may have expired (they last ~1 minute). Run the script again.');
    process.exit(1);
  }

  if (!tokens.refresh_token) {
    console.error('\nNo refresh_token returned.');
    console.error('Revoke existing access at https://myaccount.google.com/permissions');
    console.error('then run this script again.');
    process.exit(1);
  }

  console.log('\n✓ Success! Use these credentials in your API payload:\n');
  console.log(JSON.stringify({
    type: 'oauth2',
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: tokens.refresh_token,
  }, null, 2));
  console.log('');
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
