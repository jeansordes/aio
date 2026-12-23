// Builds a HarnessResult from normalized events, so all harnesses report the same way.
import { type HarnessEvent, type HarnessResult, HarnessError, type RunOptions, type TokenUsage } from "./contract.mts";
import { parseStructuredOutput, validateOutput } from "./output.mts";

export type FinalOutput = {
  /** Provider's final text; defaults to the last assistant message. */
  text?: string;
  /** Output already parsed by the provider; otherwise parsed from the text. */
  output?: unknown;
};

export function createCollector(harness: string, options: RunOptions) {
  const started = Date.now();
  const tools = new Set<string>();
  const eventCounts: HarnessResult["eventCounts"] = {};
  let lastMessage = "";
  let usage: TokenUsage | undefined;

  return {
    emit(event: HarnessEvent): void {
      eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;
      if (event.type === "assistant_message") lastMessage = event.text;
      else if (event.type === "tool_call") tools.add(event.name);
      else if (event.type === "command_execution") tools.add("shell");
      else if (event.type === "file_change") tools.add("file_change");
      else if (event.type === "usage") usage = event.usage;
      options.onEvent?.(event);
    },

    /** Throws HarnessError invalid_output when a schema was given and the output does not fit. */
    finish(final: FinalOutput = {}): HarnessResult {
      const text = final.text ?? lastMessage;
      const result: HarnessResult = {
        harness, model: options.model, text,
        toolsUsed: [...tools], durationMs: Date.now() - started, eventCounts: { ...eventCounts },
      };
      if (usage) result.usage = usage;
      const schema = options.outputSchema;
      if (!schema) return result;
      try {
        if (final.output === undefined) result.output = parseStructuredOutput(text, schema);
        else {
          validateOutput(final.output, schema);
          result.output = final.output;
        }
      } catch (error) {
        if (!(error instanceof HarnessError)) throw error;
        throw new HarnessError(error.classification, error.message, { harness, diagnostic: error.diagnostic, cause: error });
      }
      return result;
    },
  };
}
