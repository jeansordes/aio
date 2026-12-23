import assert from "node:assert/strict";
import { test } from "node:test";
import { type FailureClassification, HarnessError, type RunOptions } from "../harness/contract.mts";
import { createFakeHarness, type FakeHarness, type FakeScript } from "../harness/fake.mts";
import { INTERRUPTED_NOTICE } from "../workflow/interrupted.mts";
import { decideExhaustion } from "./exhaustion.mts";
import { createProfileHarness, type ProfileAttempt, type ProfileError, ProfileExhaustedError } from "./harness.mts";
import { createHarnessRegistry } from "./registry.mts";

const NOW = new Date("2026-01-01T00:00:00Z");
const LATER = new Date("2026-01-01T01:00:00Z");
const MUCH_LATER = new Date("2026-01-01T05:00:00Z");

const fail = (classification: FailureClassification, resetAt?: Date): FakeScript => ({
  error: new HarnessError(classification, `${classification} failure`, resetAt ? { resetAt } : {}),
});
const ok: FakeScript = { text: "done" };

/** One fake harness per entry: "h1/m1", "h2/m2"... `null` marks a missing executable. */
function setup(scripts: (FakeScript | null)[], onAttempt?: (attempt: ProfileAttempt) => void) {
  const registry = createHarnessRegistry();
  const clock = { now: NOW };
  const fakes: FakeHarness[] = [];
  const entries = scripts.map((script, i) => {
    const id = `h${i + 1}`;
    const fake = createFakeHarness(() => scripts[i] ?? ok, id);
    fakes.push(fake);
    registry.register(id, { create: () => fake, available: () => script !== null });
    return { harness: id, model: `m${i + 1}` };
  });
  const harness = createProfileHarness("mid", {
    profiles: { file: "/config/model-profiles.yaml", profiles: { mid: entries } },
    registry,
    now: () => clock.now,
    ...(onAttempt && { onAttempt }),
  });
  const runs = () => fakes.map((fake) => fake.runs.length);
  return { harness, fakes, runs, scripts, clock };
}

const run: RunOptions = { prompt: "task", cwd: "/tmp", model: "ignored", permissionMode: "edit" };
const outcomes = (attempts: ProfileAttempt[]) => attempts.map((a) => a.outcome);
const rejection = async (promise: Promise<unknown>) =>
  (await promise.then(() => assert.fail("expected a rejection"), (error) => error)) as ProfileError;

test("the first entry has priority and gets its own model", async () => {
  const { harness, fakes, runs } = setup([ok, ok]);
  assert.equal(harness.id, "profile:mid");
  const result = await harness.run(run);
  assert.equal(result.harness, "h1");
  assert.equal(result.model, "m1");
  assert.equal(result.text, "done");
  assert.deepEqual(runs(), [1, 0]);
  assert.equal(fakes[0]!.runs[0]!.prompt, "task");
  assert.equal(fakes[0]!.runs[0]!.attempt, undefined);
  assert.equal(result.attempts.length, 1);
  const { durationMs, ...attempt } = result.attempts[0]!;
  assert.deepEqual(attempt, { profile: "mid", entry: 1, harness: "h1", model: "m1", outcome: "success" });
  assert.ok(durationMs >= 0);
});

test("skips a missing executable without an interrupted notice", async () => {
  const { harness, fakes, runs } = setup([null, ok]);
  const result = await harness.run(run);
  assert.deepEqual(runs(), [0, 1]);
  assert.deepEqual(outcomes(result.attempts), ["unavailable", "success"]);
  assert.equal(fakes[1]!.runs[0]!.prompt, "task");
});

for (const classification of ["quota", "rate_limit", "model_unavailable"] as const) {
  test(`${classification} tries the next entry with the interrupted notice`, async () => {
    const seen: ProfileAttempt[] = [];
    const { harness, fakes } = setup([fail(classification, LATER), ok], (attempt) => seen.push(attempt));
    const result = await harness.run(run);
    assert.equal(result.harness, "h2");
    assert.deepEqual(seen, result.attempts);
    assert.equal(seen[0]!.classification, classification);
    assert.equal(seen[0]!.reason, `${classification} failure`);
    assert.equal(seen[0]!.resetAt, LATER.toISOString());
    const next = fakes[1]!.runs[0]!;
    assert.equal(next.prompt, `${INTERRUPTED_NOTICE}\n\ntask`);
    assert.deepEqual(next.attempt, {
      number: 1,
      interrupted: { reason: `the previous agent attempt stopped: ${classification} failure`, harness: "h1", model: "m1" },
    });
  });
}

test("read-only fallback has no notice, and an existing notice is not repeated", async () => {
  const readOnly = setup([fail("quota"), ok]);
  await readOnly.harness.run({ ...run, permissionMode: "read-only" });
  assert.equal(readOnly.fakes[1]!.runs[0]!.prompt, "task");

  const retried = setup([fail("quota"), ok]);
  const prompt = `${INTERRUPTED_NOTICE}\n\ntask`;
  await retried.harness.run({ ...run, prompt, attempt: { number: 3 } });
  assert.equal(retried.fakes[1]!.runs[0]!.prompt, prompt);
  assert.equal(retried.fakes[1]!.runs[0]!.attempt!.number, 3);
});

for (const classification of ["not_signed_in", "invalid_output", "unknown", "cancelled"] as const) {
  test(`${classification} stops and rethrows with the attempts`, async () => {
    const script = fail(classification);
    const { harness, runs } = setup([script, ok]);
    const error = await rejection(harness.run(run));
    assert.equal(error, script.error);
    assert.deepEqual(outcomes(error.attempts), ["failed"]);
    assert.deepEqual(runs(), [1, 0]);
    // Not excluded: the entry is tried again.
    await rejection(harness.run(run));
    assert.deepEqual(runs(), [2, 0]);
  });
}

test("exhaustion carries the earliest reset time and the last classification", async () => {
  const { harness } = setup([fail("quota", MUCH_LATER), fail("quota"), fail("rate_limit", LATER), null]);
  const error = await rejection(harness.run(run));
  assert.ok(error instanceof ProfileExhaustedError);
  assert.ok(error instanceof HarnessError);
  assert.equal(error.classification, "rate_limit");
  assert.deepEqual(error.resetAt, LATER);
  assert.equal(error.profile, "mid");
  assert.deepEqual(outcomes(error.attempts), ["failed", "failed", "failed", "unavailable"]);
});

test("exhaustion without a reset time, and a limit followed by a missing model", async () => {
  const unknown = await rejection(setup([fail("quota"), fail("model_unavailable")]).harness.run(run));
  assert.ok(unknown instanceof ProfileExhaustedError);
  assert.equal(unknown.classification, "quota");
  assert.equal(unknown.resetAt, undefined);
});

test("no limit at all is not an exhaustion", async () => {
  const error = await rejection(setup([null, fail("model_unavailable")]).harness.run(run));
  assert.equal(error instanceof ProfileExhaustedError, false);
  assert.equal(error.classification, "model_unavailable");
  assert.match(error.message, /\/config\/model-profiles\.yaml/);
  assert.deepEqual(outcomes(error.attempts), ["unavailable", "failed"]);
});

test("failed pairs stay excluded until reset()", async () => {
  const { harness, runs } = setup([fail("model_unavailable"), ok]);
  await harness.run(run);
  const second = await harness.run(run);
  assert.deepEqual(runs(), [1, 2]);
  assert.deepEqual(outcomes(second.attempts), ["excluded", "success"]);
  harness.reset();
  await harness.run(run);
  assert.deepEqual(runs(), [2, 3]);
});

test("a limited pair returns once its reset time passed; excluded limits still count", async () => {
  const { harness, runs, scripts, clock } = setup([fail("quota", LATER), fail("quota", MUCH_LATER)]);
  await rejection(harness.run(run));
  const again = await rejection(harness.run(run));
  assert.ok(again instanceof ProfileExhaustedError);
  assert.deepEqual(again.resetAt, LATER);
  assert.deepEqual(outcomes(again.attempts), ["excluded", "excluded"]);
  assert.deepEqual(runs(), [1, 1]);
  clock.now = LATER;
  scripts[0] = ok;
  assert.equal((await harness.run(run)).harness, "h1");
  assert.deepEqual(runs(), [2, 1]);
});

test("abort during an entry stops without fallback", async () => {
  const { harness, runs } = setup([{ hang: true }, ok]);
  const controller = new AbortController();
  const promise = rejection(harness.run({ ...run, signal: controller.signal }));
  setImmediate(() => controller.abort());
  const error = await promise;
  assert.equal(error.classification, "cancelled");
  assert.equal(error.attempts[0]!.classification, "cancelled");
  assert.deepEqual(runs(), [1, 0]);
});

test("abort between entries or before the run starts nothing more", async () => {
  const controller = new AbortController();
  const between = setup([fail("quota"), ok], () => controller.abort());
  assert.equal((await rejection(between.harness.run({ ...run, signal: controller.signal }))).classification, "cancelled");
  assert.deepEqual(between.runs(), [1, 0]);

  const before = setup([ok]);
  const error = await rejection(before.harness.run({ ...run, signal: AbortSignal.abort() }));
  assert.equal(error.classification, "cancelled");
  assert.deepEqual(before.runs(), [0]);
});

test("unknown profiles are refused at creation", () => {
  const registry = createHarnessRegistry();
  const profiles = { file: "/p.yaml", profiles: {} };
  assert.throws(() => createProfileHarness("missing", { profiles, registry }), /\/p\.yaml: Missing model profile: missing/);
  assert.throws(() => createProfileHarness("constructor", { profiles, registry }), /Missing model profile/);
});

test("unsupported harnesses are unavailable at run time", async () => {
  const registry = createHarnessRegistry();
  const fake = createFakeHarness(ok, "known");
  registry.register("known", { create: () => fake, available: () => true });
  const profiles = {
    file: "/p.yaml",
    profiles: {
      mixed: [{ harness: "cursor", model: "a" }, { harness: "known", model: "b" }],
      old: [{ harness: "cursor", model: "a" }, { harness: "custom", model: "c" }],
    },
  };
  const result = await createProfileHarness("mixed", { profiles, registry }).run(run);
  assert.deepEqual(outcomes(result.attempts), ["unavailable", "success"]);
  assert.equal(result.attempts[0]!.reason, "harness cursor is not supported by aio v3");
  assert.equal(fake.runs[0]!.prompt, "task");

  const error = await rejection(createProfileHarness("old", { profiles, registry }).run(run));
  assert.equal(error.classification, "model_unavailable");
  assert.equal(error instanceof ProfileExhaustedError, false);
  assert.match(error.message, /harness cursor is not supported by aio v3.*harness custom is not supported.*\/p\.yaml/);
  assert.deepEqual(outcomes(error.attempts), ["unavailable", "unavailable"]);
});

test("decides between sleeping and failing", () => {
  const sleep = decideExhaustion({ resetAt: LATER }, { now: NOW });
  assert.deepEqual(sleep, { action: "sleep", until: LATER });
  assert.deepEqual(decideExhaustion({ resetAt: LATER.toISOString() }, { now: NOW }), sleep);
  assert.deepEqual(decideExhaustion({ resetAt: NOW }, { now: LATER }), {
    action: "sleep", until: new Date(LATER.getTime() + 60_000),
  });
  assert.equal(decideExhaustion({}, { now: NOW }).action, "fail");
  assert.equal(decideExhaustion({ resetAt: "soon" }, { now: NOW }).action, "fail");
  assert.equal(decideExhaustion({ resetAt: MUCH_LATER }, { now: NOW, maxWaitMs: 3_600_000 }).action, "fail");
});
