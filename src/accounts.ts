import * as fs from 'fs';
import * as path from 'path';
import { Account } from './types';

const ACCOUNTS_FILE = path.resolve(__dirname, '../data/accounts.json');
const LIMIT_RESET_MS = 24 * 60 * 60 * 1000; // 24 hours

export function loadAccounts(): Account[] {
  const raw = fs.readFileSync(ACCOUNTS_FILE, 'utf-8');
  return JSON.parse(raw) as Account[];
}

export function saveAccounts(accounts: Account[]): void {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
}

export function getActiveAccount(accounts: Account[]): Account | null {
  return accounts.find(a => a.status === 'active') ?? null;
}

export function markLimitReached(accounts: Account[], accountId: string): void {
  const account = accounts.find(a => a.id === accountId);
  if (account) {
    account.status = 'limit_reached';
    account.limitReachedAt = new Date().toISOString();
    saveAccounts(accounts);
    console.log(`[accounts] Limit reached: ${account.email}`);
  }
}

export function resetExpiredLimits(accounts: Account[]): void {
  const now = Date.now();
  let changed = false;
  for (const account of accounts) {
    if (account.status === 'limit_reached' && account.limitReachedAt) {
      const elapsed = now - new Date(account.limitReachedAt).getTime();
      if (elapsed >= LIMIT_RESET_MS) {
        account.status = 'active';
        account.limitReachedAt = null;
        changed = true;
        console.log(`[accounts] Limit reset (24h passed): ${account.email}`);
      }
    }
  }
  if (changed) saveAccounts(accounts);
}
