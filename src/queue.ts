import * as fs from 'fs';
import * as path from 'path';
import { GenerationType, PromptTask, QueueState } from './types';

const QUEUE_FILE = path.resolve(__dirname, '../data/queue.json');
const PROMPTS_FILE = path.resolve(__dirname, '../data/prompts.txt');
const ROOT = path.resolve(__dirname, '..');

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

  const tasks: PromptTask[] = prompts.map(({ prompt, type, referencePath }, i) => ({
    id: `task-${String(i + 1).padStart(3, '0')}`,
    prompt,
    type,
    ...(referencePath ? { referencePath } : {}),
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
 * Reference file (optional):
 *   Add  ref: <path>  anywhere in the block to attach a local image or video
 *   as a reference. The path is relative to the project root or absolute.
 *   Put your reference files in  data/references/  (gitignored).
 *
 * Examples:
 *   [video]
 *   A cat jumping in slow motion
 *   ---
 *   [image]
 *   A sunset over the ocean, editorial style
 *   ---
 *   [image]
 *   ref: data/references/john.jpg
 *   This person hiking in the Swiss Alps, same face and features, photorealistic
 *   ---
 *   [image]
 *   { "role": "...", ... }
 */
function parsePrompts(raw: string): Array<{ prompt: string; type: GenerationType; referencePath?: string }> {
  const stripped = raw
    .split('\n')
    .filter(line => !line.trimStart().startsWith('#'))
    .join('\n');

  const hasSeparators = /^---$/m.test(stripped);

  const blocks = hasSeparators
    ? stripped.split(/^---$/m).map(b => b.trim()).filter(b => b.length > 0)
    : stripped.split('\n').map(l => l.trim()).filter(l => l.length > 0);

  return blocks.map(block => {
    const lines = block.split('\n');
    const firstLine = lines[0].trim().toLowerCase();

    // Determine type from first line tag
    let type: GenerationType = 'video';
    let bodyLines = lines;
    if (firstLine === '[image]') { type = 'image'; bodyLines = lines.slice(1); }
    else if (firstLine === '[video]') { type = 'video'; bodyLines = lines.slice(1); }

    // Extract optional ref: line (can appear anywhere in the body)
    let referencePath: string | undefined;
    const refIdx = bodyLines.findIndex(l => /^ref\s*:/i.test(l.trim()));
    if (refIdx !== -1) {
      const refValue = bodyLines[refIdx].replace(/^ref\s*:\s*/i, '').trim();
      referencePath = path.isAbsolute(refValue) ? refValue : path.resolve(ROOT, refValue);
      bodyLines = bodyLines.filter((_, i) => i !== refIdx);
    }

    const prompt = bodyLines.join('\n').trim();
    return { type, prompt, ...(referencePath ? { referencePath } : {}) };
  });
}

export function getStats(state: QueueState) {
  const total = state.tasks.length;
  const done = state.tasks.filter(t => t.status === 'done').length;
  const failed = state.tasks.filter(t => t.status === 'failed').length;
  const pending = state.tasks.filter(t => t.status === 'pending').length;
  return { total, done, failed, pending };
}
