// Compact step output: small enough to be stored in Inngest step state.
import type { HarnessResult, TokenUsage } from "../harness/contract.mts";
import { stepLogPath, type StepLogRef } from "./layout.mts";

/** Longest final text kept in a summary; the log file has all of it. */
export const SUMMARY_TEXT_LIMIT = 4000;
const MAX_TOOLS = 50;
const MAX_TOOL_NAME = 100;

export type StepSummary = {
  harness: string;
  model: string;
  durationMs: number;
  toolsUsed: string[];
  usage?: TokenUsage;
  text: string;
  textTruncated: boolean;
  eventCounts: HarnessResult["eventCounts"];
  /** Relative to the data directory. */
  logFile: string;
};

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  // Do not cut a surrogate pair in half.
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

export function summarizeResult(result: HarnessResult, ref: StepLogRef): StepSummary {
  const summary: StepSummary = {
    harness: result.harness,
    model: result.model,
    durationMs: result.durationMs,
    toolsUsed: result.toolsUsed.slice(0, MAX_TOOLS).map((name) => truncate(name, MAX_TOOL_NAME)),
    text: truncate(result.text, SUMMARY_TEXT_LIMIT),
    textTruncated: result.text.length > SUMMARY_TEXT_LIMIT,
    eventCounts: { ...result.eventCounts },
    logFile: stepLogPath(ref),
  };
  if (result.usage) summary.usage = { ...result.usage };
  return summary;
}
