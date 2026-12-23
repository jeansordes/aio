// Harness contract (specs 06.02.00): the types shared by every agent harness.
// Events and results stay JSON-serializable so they can be returned by an Inngest step.

/** "read-only" must actually prevent writes and shell commands that write, not only skip auto-approval. */
export type PermissionMode = "edit" | "read-only";

export type JsonSchema = Record<string, unknown>;

/** What a retry knows about earlier attempts, so the agent can be told work may be half done. */
export type AttemptContext = {
  /** 1-based number of this attempt. */
  number: number;
  /** Set when the previous attempt stopped before finishing and may have changed files. */
  interrupted?: { reason: string; harness?: string; model?: string };
};

export type RunOptions = {
  prompt: string;
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  outputSchema?: JsonSchema;
  signal?: AbortSignal;
  /** Called synchronously for each event, in order. */
  onEvent?: (event: HarnessEvent) => void;
  attempt?: AttemptContext;
};

export type TokenUsage = {
  /** All input tokens, cached and cache-write ones included. */
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
};

export type ActionStatus = "completed" | "failed";

export type FileChange = { path: string; kind: "add" | "update" | "delete" };

/** Each agent action is reported once: as a tool call, a command execution or a file change. */
export type HarnessEvent =
  | { type: "assistant_message"; text: string }
  | { type: "tool_call"; name: string; input?: unknown }
  | { type: "command_execution"; command: string; status: ActionStatus; exitCode?: number; output?: string }
  | { type: "file_change"; changes: FileChange[]; status: ActionStatus }
  /** Totals for the run so far: the latest one wins. */
  | { type: "usage"; usage: TokenUsage }
  /** A reported error. It does not end the run by itself: a failed run rejects. */
  | { type: "error"; message: string }
  /** Provider message passed through unchanged, for logs. */
  | { type: "raw"; source: string; data: unknown };

export type HarnessResult = {
  harness: string;
  /** Requested model, which may be an alias. */
  model: string;
  text: string;
  /** Parsed structured output, present when a schema was given. */
  output?: unknown;
  /** Distinct tool names in first-use order; commands count as "shell", patches as "file_change". */
  toolsUsed: string[];
  usage?: TokenUsage;
  durationMs: number;
  eventCounts: Partial<Record<HarnessEvent["type"], number>>;
};

export interface Harness {
  readonly id: string;
  /** Rejects only with HarnessError. On abort, stops its process group before rejecting. */
  run(options: RunOptions): Promise<HarnessResult>;
}

export type FailureClassification =
  | "quota"
  | "rate_limit"
  | "model_unavailable"
  | "not_signed_in"
  | "cancelled"
  | "invalid_output"
  | "unknown";

export type HarnessErrorDetails = {
  /** Diagnostic text (stderr, SDK error fields); defaults to the message. */
  diagnostic?: string;
  /** When quota or rate limit resets, if known. */
  resetAt?: Date;
  harness?: string;
  cause?: unknown;
};

export class HarnessError extends Error {
  readonly classification: FailureClassification;
  readonly diagnostic: string;
  readonly resetAt: Date | undefined;
  readonly harness: string | undefined;

  constructor(classification: FailureClassification, message: string, details: HarnessErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "HarnessError";
    this.classification = classification;
    this.diagnostic = details.diagnostic ?? message;
    this.resetAt = details.resetAt;
    this.harness = details.harness;
  }
}
