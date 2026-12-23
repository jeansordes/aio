import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStructuredOutput } from "./output.mts";
import { HarnessError } from "./contract.mts";

const schema = {
  type: "object",
  required: ["ok", "count"],
  properties: { ok: { type: "boolean" }, count: { type: "integer" }, note: { type: ["string", "null"] } },
};
const invalid = (error: unknown) => error instanceof HarnessError && error.classification === "invalid_output";

test("parses plain and fenced JSON", () => {
  const value = { ok: true, count: 2 };
  assert.deepEqual(parseStructuredOutput(JSON.stringify(value), schema), value);
  assert.deepEqual(parseStructuredOutput(`Done:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`, schema), value);
  assert.deepEqual(parseStructuredOutput('{"ok":true,"count":2,"note":null}', schema), { ...value, note: null });
});

test("rejects missing keys, wrong types and non-JSON", () => {
  for (const text of [
    "all good",
    "```json\n{oops\n```",
    "[]",
    "null",
    '{"ok":true}',
    '{"ok":"yes","count":1}',
    '{"ok":true,"count":1.5}',
    '{"ok":true,"count":1,"note":3}',
  ]) {
    assert.throws(() => parseStructuredOutput(text, schema), invalid, text);
  }
});
