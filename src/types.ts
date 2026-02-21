export interface Account {
  id: string;
  email: string;
  status: 'active' | 'limit_reached' | 'error';
  limitReachedAt: string | null;
}

export type GenerationType = 'video' | 'image';

export interface PromptTask {
  id: string;
  prompt: string;
  type: GenerationType;
  /** Absolute path to a local image/video used as reference for generation. */
  referencePath?: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
  accountId?: string;
  outputFile?: string;
  error?: string;
  createdAt: string;
  completedAt?: string;
}

export interface QueueState {
  tasks: PromptTask[];
  lastUpdated: string;
}

export interface Config {
  chromePath: string;
  outputDir: string;
  profilesDir: string;
  pollIntervalMs: number;
  generationTimeoutMs: number;
  delayBetweenPromptsMs: number;
  geminiUrl: string;
}
