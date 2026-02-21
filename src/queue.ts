import * as fs from 'fs';
import * as path from 'path';
import { GenerationType, PromptTask, QueueState } from './types';

const QUEUE_FILE = path.resolve(__dirname, '../data/queue.json');
const PROMPTS_FILE = path.resolve(__dirname, '../data/prompts.txt');

export function loadOrInitQueue(): QueueState {
  if (fs.existsSync(QUEUE_FILE)) {
    const raw = fs.readFileSync(QUEUE_FILE, 'utf-8');
    const state = JSON.parse(raw) as QueueState;
    // Reset any stuck in_progress tasks from a previous crashed run
    for (const task of state.tasks) {
      if (task.status === 'in_progress') {
        task.status = 'pending';
      }
    }
    return state;
  }

  // First run: initialize from prompts.txt
  const raw = fs.readFileSync(PROMPTS_FILE, 'utf-8');
  const prompts = parsePrompts(raw);

  const tasks: PromptTask[] = prompts.map(({ prompt, type }, i) => ({
    id: `task-${String(i + 1).padStart(3, '0')}`,
    prompt,
    type,
    status: 'pending',
    createdAt: new Date().toISOString(),
  }));

  const state: QueueState = { tasks, lastUpdated: new Date().toISOString() };
  saveQueue(state);
  console.log(`[queue] Initialized ${tasks.length} tasks from prompts.txt`);
  return state;
}

export function saveQueue(state: QueueState): void {
  state.lastUpdated = new Date().toISOString();
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(state, null, 2));
}

export function getNextPendingTask(state: QueueState): PromptTask | null {
  return state.tasks.find(t => t.status === 'pending') ?? null;
}

export function updateTask(state: QueueState, taskId: string, updates: Partial<PromptTask>): void {
  const task = state.tasks.find(t => t.id === taskId);
  if (task) {
    Object.assign(task, updates);
    saveQueue(state);
  }
}

/**
 * Parse prompts.txt into structured prompt entries.
 *
 * Format rules:
 *   - Lines starting with # are comments (ignored everywhere)
 *   - A line containing only "---" separates prompts
 *   - First line of a block can be [image] or [video] to set the type
 *     (defaults to "video" if omitted)
 *   - Everything after the optional type tag is the prompt body
 *     (plain text, multi-line, or JSON — passed as-is to Gemini)
 *   - Without "---" separators, each non-empty non-comment line = one prompt
 *
 * Examples:
 *   [video]
 *   A cat jumping in slow motion
 *   ---
 *   [image]
 *   A sunset over the ocean, editorial style
 *   ---
 *   [image]
 *   { "role": "...", ... }
 */
function parsePrompts(raw: string): Array<{ prompt: string; type: GenerationType }> {
  const stripped = raw
    .split('\n')
    .filter(line => !line.trimStart().startsWith('#'))
    .join('\n');

  const hasSeparators = /^---$/m.test(stripped);

  const blocks = hasSeparators
    ? stripped.split(/^---$/m).map(b => b.trim()).filter(b => b.length > 0)
    : stripped.split('\n').map(l => l.trim()).filter(l => l.length > 0);

  return blocks.map(block => {
    const firstLine = block.split('\n')[0].trim().toLowerCase();
    if (firstLine === '[image]') {
      return { type: 'image' as GenerationType, prompt: block.slice(firstLine.length + 1).trim() };
    }
    if (firstLine === '[video]') {
      return { type: 'video' as GenerationType, prompt: block.slice(firstLine.length + 1).trim() };
    }
    // No tag — default to video
    return { type: 'video' as GenerationType, prompt: block };
  });
}

export function getStats(state: QueueState) {
  const total = state.tasks.length;
  const done = state.tasks.filter(t => t.status === 'done').length;
  const failed = state.tasks.filter(t => t.status === 'failed').length;
  const pending = state.tasks.filter(t => t.status === 'pending').length;
  return { total, done, failed, pending };
}
