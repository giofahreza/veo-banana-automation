export interface Account {
  id: string;
  email: string;
  status: 'active' | 'limit_reached' | 'error';
  limitReachedAt: string | null;
}

export type GenerationType = 'video' | 'image' | 'text';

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

/**
 * Service account credentials (for Google Workspace / Shared Drives).
 * Pass the full downloaded service account JSON key object.
 */
export interface ServiceAccountCredentials {
  type: 'service_account';
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  [key: string]: unknown;
}

/**
 * OAuth2 credentials (for personal Google Drive accounts).
 * Obtain client_id/client_secret from Google Cloud Console → OAuth2 client,
 * then generate a refresh_token via the OAuth2 playground or your own flow.
 */
export interface OAuth2Credentials {
  type: 'oauth2';
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

export type GoogleDriveCredentials = ServiceAccountCredentials | OAuth2Credentials;

export interface GoogleDriveConfig {
  /** Service account JSON key OR OAuth2 credentials object */
  credentials: GoogleDriveCredentials;
  /** Google Drive folder ID to upload into */
  folderId: string;
}

export interface GenerateRequest {
  prompt: string;
  /** Defaults to "video" */
  type?: GenerationType;
  /** Public URL to a reference image — will be downloaded to a temp file */
  referenceImageUrl?: string;
  /** If provided, upload result to Google Drive; otherwise save locally */
  googleDrive?: GoogleDriveConfig;
}

export type JobStatus = 'queued' | 'in_progress' | 'success' | 'failed';

export interface JobResult {
  jobId: string;
  status: JobStatus;
  localPath?: string;
  driveUrl?: string;
  driveFileId?: string;
  error?: string;
  createdAt: string;
  completedAt?: string;
}
