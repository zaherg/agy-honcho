/**
 * Authoritative domain types and hook/config/state contracts for agy-honcho.
 */

export const SESSION_STRATEGIES = [
  "per-chat",
  "per-repo",
  "per-directory",
] as const;

export type SessionStrategy = (typeof SESSION_STRATEGIES)[number];

export function isSessionStrategy(value: string): value is SessionStrategy {
  return (SESSION_STRATEGIES as readonly string[]).includes(value);
}

export type ReasoningLevel = "minimal" | "low" | "medium" | "high" | "max";

export type SettingSource = "env" | "local" | "global" | "default";

export type AuthSource = "env" | "apiKey" | "none";

export type AgyHookEventName =
  | "SessionStart"
  | "PreToolUse"
  | "PostToolUse"
  | "PreInvocation"
  | "PostInvocation"
  | "Stop";

/** Common stdin payload fields sent to Antigravity command hooks (protojson camelCase). */
export interface AgyCommonHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: AgyHookEventName | string;
  cwd?: string;
}

export interface AgySessionStartInput extends AgyCommonHookInput {}

export interface AgySystemMessageStep {
  systemMessage: {
    systemMessage: string;
    metadata?: Record<string, unknown>;
  };
}

export interface AgyUserMessageStep {
  userMessage: string;
}

export interface AgyErrorMessageStep {
  errorMessage: {
    userMessage: string;
  };
}

export type AgyInjectStep =
  | AgySystemMessageStep
  | AgyUserMessageStep
  | AgyErrorMessageStep;

export interface AgySessionStartOutput {
  injectSteps?: AgyInjectStep[];
}

export interface AgyStopInput extends AgyCommonHookInput {
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export interface AgyStopOutput {
  decision?: "continue" | "allow" | string;
  reason?: string;
}

export interface HonchoAuthInfo {
  source: AuthSource;
  token?: string;
}

export interface ProjectSettings {
  enabled?: boolean;
  saveMessages?: boolean;
  workspace?: string;
  peerName?: string;
  aiPeer?: string;
  sessionStrategy?: SessionStrategy;
  sessionName?: string;
  splitSubmodules?: boolean;
  baseUrl?: string;
  apiKey?: string;
  dashboardUrl?: string;
}

export interface LocalContext {
  file: string | null;
  settings: ProjectSettings;
  routingRefusedReason: string | null;
  parseError: string | null;
  invalidSessionStrategy?: string | null;
  shadowedInvalidSessionStrategy?: string | null;
}

export interface ConfigProblem {
  severity: "error" | "warning";
  code: string;
  path?: string;
  message: string;
}

export interface HonchoAgyConfig {
  host: "agy";
  configPath: string;
  workspace: string;
  peerName: string;
  aiPeer: string;
  baseUrl: string;
  dashboardUrl: string;
  sessionStrategy: SessionStrategy;
  enabled: boolean;
  saveMessages: boolean;
  isCloud: boolean;
  auth: HonchoAuthInfo;
  local: LocalContext;
  sources: {
    baseUrl: SettingSource;
    workspace: SettingSource;
    peerName: SettingSource;
    aiPeer: SettingSource;
    sessionStrategy: SettingSource;
  };
  problems: ConfigProblem[];
}

export type TranscriptRole = "user" | "assistant";

export interface TranscriptMessage {
  stepIndex: number;
  role: TranscriptRole;
  text: string;
  createdAt?: string;
  source?: string;
  raw?: string;
}

export interface ParsedTranscript {
  messages: TranscriptMessage[];
  maxStepIndex: number;
  hasAnyMessage?: boolean;
  endByteOffset?: number;
}

export interface ConversationState {
  version: 1;
  conversationId: string;
  sessionName?: string;
  workspace?: string;
  peerName?: string;
  aiPeer?: string;
  transcriptPath?: string;
  syncedByteOffset?: number;
  syncedStepIndex: number;
  sessionReady?: boolean;
  syncedHashes: string[];
  updatedAt: string;
}

export interface ImportManifestEntry {
  sourceId: string;
  sessionName: string;
  workspace?: string;
  messageCount: number;
  contentHash: string;
  importedAt: string;
}

export interface ImportManifest {
  version: 1;
  entries: Record<string, ImportManifestEntry>;
  updatedAt: string;
}
