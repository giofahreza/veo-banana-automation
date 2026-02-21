import { config } from './config';
import {
  loadOrInitQueue,
  getNextPendingTask,
  updateTask,
  getStats,
} from './queue';
import {
  loadAccounts,
  getActiveAccount,
  markLimitReached,
  resetExpiredLimits,
} from './accounts';
import { VeoWorker, LimitReachedError } from './worker';
import { Account } from './types';

function assertDisplay(): void {
  // Only relevant on Linux (not macOS/Windows which always have a display)
  if (process.platform !== 'linux') return;

  const hasDisplay = !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;
  if (!hasDisplay) {
    console.error('ERROR: No display found (DISPLAY / WAYLAND_DISPLAY not set).');
    console.error('');
    console.error('Running Chrome headless is detectable as a bot and will likely');
    console.error('trigger Google login challenges or block access entirely.');
    console.error('');
    console.error('Use Xvfb to provide a virtual display so Chrome runs as if it');
    console.error('has a real screen — this bypasses bot detection:');
    console.error('');
    console.error('  xvfb-run --server-args="-screen 0 1280x900x24" npm start');
    console.error('');
    console.error('Install Xvfb if missing:');
    console.error('  sudo apt-get install -y xvfb');
    process.exit(1);
  }
}

async function main(): Promise<void> {
  console.log('=== Veo Auto ===\n');

  assertDisplay();

  // Load accounts and reset any limits that have expired (> 24h)
  const accounts = loadAccounts();
  resetExpiredLimits(accounts);

  // Load or initialize the prompt queue
  const state = loadOrInitQueue();
  const stats = getStats(state);
  console.log(`Queue: ${stats.total} total | ${stats.done} done | ${stats.pending} pending | ${stats.failed} failed\n`);

  if (stats.pending === 0) {
    console.log('Nothing to do — all tasks are complete. Add more prompts to data/prompts.txt and delete data/queue.json to re-run.');
    return;
  }

  let currentAccount: Account | null = getActiveAccount(accounts);
  if (!currentAccount) {
    console.error('No active accounts available. Check data/accounts.json.');
    process.exit(1);
  }

  let worker = new VeoWorker(currentAccount, config);

  try {
    await worker.launch();

    while (true) {
      const task = getNextPendingTask(state);
      if (!task) {
        console.log('\nAll tasks completed!');
        break;
      }

      console.log(`\n[main] Starting task ${task.id}: "${task.prompt.slice(0, 70)}"`);
      updateTask(state, task.id, { status: 'in_progress', accountId: currentAccount!.id });

      try {
        const outputFile = await worker.generate(task);
        updateTask(state, task.id, {
          status: 'done',
          outputFile,
          completedAt: new Date().toISOString(),
        });
        console.log(`[main] ✓ Task ${task.id} done`);

        // Brief pause between prompts to avoid hammering the UI
        await new Promise(r => setTimeout(r, config.delayBetweenPromptsMs));

      } catch (err) {
        if (err instanceof LimitReachedError) {
          console.warn(`\n[main] Limit reached for ${currentAccount!.email} — rotating account...`);

          // Re-queue the task so it runs under the next account
          updateTask(state, task.id, { status: 'pending', accountId: undefined });
          markLimitReached(accounts, currentAccount!.id);

          const nextAccount = getActiveAccount(accounts);
          if (!nextAccount) {
            console.error('[main] All accounts exhausted. Stopping.');
            break;
          }

          await worker.close();
          currentAccount = nextAccount;
          worker = new VeoWorker(currentAccount, config);
          await worker.launch();
          console.log(`[main] Switched to account: ${currentAccount.email}`);

        } else {
          // Non-limit error: mark failed and move on
          const message = (err as Error).message;
          console.error(`[main] Task ${task.id} failed: ${message}`);
          updateTask(state, task.id, {
            status: 'failed',
            error: message,
          });
        }
      }
    }

  } finally {
    await worker.close();
    const final = getStats(state);
    console.log(`\n=== Final Stats ===`);
    console.log(`Completed : ${final.done}/${final.total}`);
    console.log(`Failed    : ${final.failed}`);
    console.log(`Pending   : ${final.pending}`);
  }
}

main().catch(err => {
  console.error('[fatal]', err);
  process.exit(1);
});
