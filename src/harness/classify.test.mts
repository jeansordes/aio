import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFailure, extractResetTime, toHarnessError } from "./classify.mts";
import { HarnessError, type FailureClassification } from "./contract.mts";

const now = new Date("2026-12-23T10:00:00Z");

const table: [string, FailureClassification][] = [
  ["quota exhausted", "quota"],
  ["error: insufficient_quota", "quota"],
  ["Claude AI usage limit reached|1798066800", "quota"],
  ["You've hit your session limit · resets 3pm (Europe/Paris)", "quota"],
  ["You’ve hit your weekly limit", "quota"],
  ["You've hit your usage limit. Try again at 3:45 PM.", "quota"],
  ["Credit balance is too low", "quota"],
  ["rate_limit_exceeded", "rate_limit"],
  ["429 Too Many Requests", "rate_limit"],
  ["model foo is not available", "model_unavailable"],
  ["The 'x' model is not supported when using Codex with a ChatGPT account.", "model_unavailable"],
  ["There's an issue with the selected model (x). It may not exist.", "model_unavailable"],
  ["Not logged in · Please run /login", "not_signed_in"],
  ["Invalid API key · Please run /login", "not_signed_in"],
  ['API Error: 401 {"type":"error","error":{"type":"authentication_error"}}', "not_signed_in"],
  ["OAuth token has expired", "not_signed_in"],
  ["Not logged in. Run `codex login` or set CODEX_API_KEY.", "not_signed_in"],
  ["Your access token could not be refreshed because your refresh token was revoked.", "not_signed_in"],
  ["unexpected status 401 Unauthorized", "not_signed_in"],
  ["permission denied", "unknown"],
  ["invalid JSON report", "unknown"],
  ["MCP OAuth refresh token was rejected; reauthorization required", "unknown"],
  ["", "unknown"],
];

test("classification table", () => {
  for (const [text, expected] of table) assert.equal(classifyFailure(text).classification, expected, text);
});

test("structured codes, with the text refining an exhausted subscription", () => {
  assert.equal(classifyFailure("boom", { code: "authentication_failed" }).classification, "not_signed_in");
  assert.equal(classifyFailure("boom", { code: "model_not_found" }).classification, "model_unavailable");
  assert.equal(classifyFailure("boom", { code: "rate_limit" }).classification, "rate_limit");
  assert.equal(classifyFailure("You've hit your limit", { code: "rate_limit" }).classification, "quota");
  assert.equal(classifyFailure("boom", { code: "server_error" }).classification, "unknown");
  assert.equal(classifyFailure("boom", { code: "toString" }).classification, "unknown");
  const resetAt = new Date("2027-01-01T00:00:00Z");
  assert.equal(classifyFailure("rate limited, retry in 5s", { resetAt }).resetAt, resetAt);
});

test("reset times", () => {
  const at = (text: string) => extractResetTime(text, now)?.toISOString();
  assert.equal(at("rate limited, try again in 5 minutes"), "2026-12-23T10:05:00.000Z");
  assert.equal(at("Try again in 2 days 3 hours 5 minutes."), "2026-12-25T13:05:00.000Z");
  assert.equal(at("retry after 1.5s"), "2026-12-23T10:00:01.500Z");
  assert.equal(at("try again in 6m12s"), "2026-12-23T10:06:12.000Z");
  assert.equal(at("usage limit reached|1798066800"), new Date(1798066800_000).toISOString());
  assert.equal(at("resets at 2026-12-24T01:00:00+01:00"), "2026-12-24T00:00:00.000Z");
  assert.equal(at("resets 3pm (Europe/Paris)"), "2026-12-23T14:00:00.000Z");
  assert.equal(at("resets 9am (Europe/Paris)"), "2026-12-24T08:00:00.000Z");
  assert.equal(at("resets at 15:30 UTC"), "2026-12-23T15:30:00.000Z");
  assert.equal(at("try again at Jan 2nd, 2027 9:01 PM (UTC)"), "2027-01-02T21:01:00.000Z");
  assert.equal(at("resets Jan 2, 3pm (UTC)"), "2027-01-02T15:00:00.000Z");
  // No zone: the CLI prints local time.
  assert.equal(extractResetTime("try again at 11:59 PM.", now)?.getHours(), 23);
  for (const text of ["rate limited", "resets 3", "resets 3pm PST", "resets 3pm (Nowhere/City)", "resets 27pm", "resets soon"]) {
    assert.equal(at(text), undefined, text);
  }
});

test("rate limit with and without reset time", () => {
  assert.deepEqual(classifyFailure("rate_limit_error", { now }), { classification: "rate_limit" });
  assert.deepEqual(classifyFailure("rate_limit_error: try again in 30 seconds", { now }), {
    classification: "rate_limit",
    resetAt: new Date("2026-12-23T10:00:30Z"),
  });
});

test("toHarnessError keeps HarnessErrors, classifies others and honors abort", () => {
  const known = new HarnessError("invalid_output", "bad");
  assert.equal(toHarnessError(known), known);
  const error = toHarnessError(new Error("exit 1"), { harness: "codex", diagnostic: "quota exceeded" });
  assert.equal(error.classification, "quota");
  assert.equal(error.harness, "codex");
  assert.match(error.diagnostic, /quota exceeded/);
  assert.equal(toHarnessError("quota exceeded", { signal: AbortSignal.abort() }).classification, "cancelled");
});
