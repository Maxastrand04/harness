import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { UnknownValidatorError } from "../engine/errors/unknown-validator.ts";
import type { StateMachine } from "../engine/machine.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import { CHECKS_APPEAR_LIMIT, CHECKS_FINISH_LIMIT, runValidators } from "../engine/validator.ts";
import type { CiFailure, ValidatorFailure } from "../engine/validator.ts";
import type { Host, HostProcess } from "../host/host.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

const BRANCH = "feature";
const HEAD = "abc123";
/** Past every limit, so a wait that never gives up fails its test instead of hanging. */
const GIVE_UP_AFTER = 3 * 60 * 60_000;

interface Check {
  readonly name: string;
  readonly state: "pass" | "fail" | "pending" | "skipping" | "cancel" | "neutral" | "expected";
  /** The GitHub Actions run the check belongs to. A check from another service has none. */
  readonly runId?: string;
}

/** What GitHub knows about the branch's PR. */
interface PullRequest {
  readonly head: string;
  readonly checks: readonly Check[];
}

/** A host whose clock moves only when the validator waits, and whose `gh pr view` answers by that clock. */
class FakeHost implements Host {
  /** The PR as GitHub reports it after this many milliseconds, or `undefined` when the branch has none. */
  github: (elapsed: number) => PullRequest | undefined = () => undefined;
  /** When set, `gh pr view` fails transiently with this message and exit code 1. */
  transientError: ((elapsed: number) => string | undefined) | undefined;
  /** A line `gh` prints to stderr ahead of its JSON. */
  warning: string | undefined;
  elapsed = 0;

  async headCommit(): Promise<string> {
    return HEAD;
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    if (command !== "gh" || args.slice(0, 2).join(" ") !== "pr view") {
      throw new Error(`the fake host runs only "gh pr view", not "${command} ${args.join(" ")}"`);
    }
    const transient = this.transientError?.(this.elapsed);
    if (transient !== undefined) return ended([transient], 1);
    const pr = this.github(this.elapsed);
    if (pr === undefined) return ended([`no pull requests found for branch "${BRANCH}"`], 1);
    const json = JSON.stringify({ headRefOid: pr.head, statusCheckRollup: pr.checks.map(rollup) });
    return ended(this.warning === undefined ? [json] : [this.warning, json], 0);
  }

  async wait(milliseconds: number): Promise<void> {
    this.elapsed += milliseconds;
    if (this.elapsed > GIVE_UP_AFTER) throw new Error("waited past every limit");
  }

  async saveSnapshot(): Promise<void> {}

  async loadSnapshot(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }
}

function ended(lines: readonly string[], exit: number): HostProcess {
  return {
    output: (async function* () {
      yield* lines;
    })(),
    exited: Promise.resolve(exit),
    stop() {},
  };
}

/** One check in the two shapes `statusCheckRollup` mixes: a check run, or a status another service set. */
function rollup({ name, state, runId }: Check): Record<string, string> {
  const result = {
    pass: "SUCCESS",
    fail: "FAILURE",
    pending: "PENDING",
    skipping: "SKIPPED",
    cancel: "CANCELLED",
    neutral: "NEUTRAL",
    expected: "EXPECTED",
  }[state];
  if (runId === undefined) return { context: name, state: result };
  const pending = state === "pending";
  return {
    name,
    status: pending ? "IN_PROGRESS" : "COMPLETED",
    conclusion: pending ? "" : result,
    detailsUrl: `https://github.com/owner/repo/actions/runs/${runId}/job/9${runId}`,
  };
}

/** Judge a station whose only validator is the PR's CI checks. */
function judge(host: FakeHost): Promise<readonly ValidatorFailure[]> {
  const machine: StateMachine = {
    name: "test-machine",
    start: "build",
    defaultVisitLimit: 5,
    inputs: {},
    validators: { pipeline: { ci: true } },
    stations: { build: { skill: "build-skill", runner: "fake", model: "m1", next: {}, validators: ["pipeline"] } },
  };
  return runValidators({ machine, station: "build", branch: BRANCH, host });
}

async function ciFailure(host: FakeHost): Promise<CiFailure> {
  const [failure] = await judge(host);
  assert.ok(failure?.kind === "ci", "expected the CI validator to fail");
  return failure;
}

function hostWithChecks(...checks: Check[]): FakeHost {
  const host = new FakeHost();
  host.github = () => ({ head: HEAD, checks });
  return host;
}

const GREEN: Check = { name: "test", state: "pass", runId: "111" };
const RED: Check = { name: "test", state: "fail", runId: "111" };
const PENDING: Check = { name: "test", state: "pending", runId: "111" };

describe("the CI validator", () => {
  test("passes when every check on the head commit passed", async () => {
    assert.deepEqual(await judge(hostWithChecks(GREEN, { name: "types", state: "pass", runId: "222" })), []);
  });

  test("counts a skipped check as passed", async () => {
    assert.deepEqual(await judge(hostWithChecks(GREEN, { name: "deploy", state: "skipping", runId: "222" })), []);
  });

  test("counts a neutral check as passed", async () => {
    assert.deepEqual(await judge(hostWithChecks(GREEN, { name: "advice", state: "neutral", runId: "222" })), []);
  });

  test("waits for a running check and passes when it passes", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: HEAD, checks: [elapsed < 5 * 60_000 ? PENDING : GREEN] });
    assert.deepEqual(await judge(host), []);
  });

  test("waits for a status another service still expects", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({
      head: HEAD,
      checks: [{ name: "preview-deploy", state: elapsed < 5 * 60_000 ? "expected" : "pass" }],
    });
    assert.deepEqual(await judge(host), []);
  });

  test("fails with the run id of a failed check", async () => {
    assert.deepEqual((await ciFailure(hostWithChecks(RED))).runIds, ["111"]);
  });

  test("fails when a check was cancelled", async () => {
    const failure = await ciFailure(hostWithChecks(GREEN, { name: "types", state: "cancel", runId: "222" }));
    assert.deepEqual(failure.runIds, ["222"]);
  });

  test("names a run once when two of its checks failed", async () => {
    const failure = await ciFailure(hostWithChecks(RED, { name: "types", state: "fail", runId: "111" }));
    assert.deepEqual(failure.runIds, ["111"]);
  });

  test("waits for every check to finish before it fails, so it names every failed run", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({
      head: HEAD,
      checks: [RED, { name: "types", state: elapsed < 5 * 60_000 ? "pending" : "fail", runId: "222" }],
    });
    assert.deepEqual([...(await ciFailure(host)).runIds].sort(), ["111", "222"]);
  });

  test("keeps the failed run ids when another check never finishes", async () => {
    const failure = await ciFailure(hostWithChecks(RED, { name: "types", state: "pending", runId: "222" }));
    assert.deepEqual(failure.runIds, ["111"]);
  });

  test("fails on a failed check from another service, naming the check", async () => {
    const failure = await ciFailure(hostWithChecks(GREEN, { name: "preview-deploy", state: "fail" }));
    assert.match(failure.reason, /preview-deploy/);
  });

  test("names the commit it judged", async () => {
    assert.equal((await ciFailure(hostWithChecks(RED))).commit, HEAD);
  });

  test("reads the checks past a warning gh prints beside them", async () => {
    const host = hostWithChecks(GREEN);
    host.warning = "A new release of gh is available";
    assert.deepEqual(await judge(host), []);
  });

  test("passes when checks appear shortly after the push", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: HEAD, checks: elapsed < CHECKS_APPEAR_LIMIT / 2 ? [] : [GREEN] });
    assert.deepEqual(await judge(host), []);
  });

  test("fails with no run ids when the head commit never gets a check", async () => {
    assert.deepEqual((await ciFailure(hostWithChecks())).runIds, []);
  });

  test("says that there were no checks when the head commit never gets one", async () => {
    assert.match((await ciFailure(hostWithChecks())).reason, /\bno\b.*\bchecks?\b/i);
  });

  test("gives a commit with no checks the whole appear limit and little more", async () => {
    const host = hostWithChecks();
    await judge(host);
    assert.ok(host.elapsed >= CHECKS_APPEAR_LIMIT && host.elapsed <= 2 * CHECKS_APPEAR_LIMIT, `waited ${host.elapsed} ms`);
  });

  test("fails with no run ids when a check never finishes", async () => {
    assert.deepEqual((await ciFailure(hostWithChecks(PENDING))).runIds, []);
  });

  test("gives running checks the whole finish limit and little more", async () => {
    const host = hostWithChecks(PENDING);
    await judge(host);
    const most = CHECKS_FINISH_LIMIT + 2 * CHECKS_APPEAR_LIMIT;
    assert.ok(host.elapsed >= CHECKS_FINISH_LIMIT && host.elapsed <= most, `waited ${host.elapsed} ms`);
  });

  test("does not count an older commit's checks, so an unpushed commit fails", async () => {
    const host = new FakeHost();
    host.github = () => ({ head: "0ld0ld", checks: [GREEN] });
    assert.deepEqual((await ciFailure(host)).runIds, []);
  });

  test("passes when GitHub catches up with the head commit within the limit", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: elapsed < CHECKS_APPEAR_LIMIT / 2 ? "0ld0ld" : HEAD, checks: [GREEN] });
    assert.deepEqual(await judge(host), []);
  });

  test("fails when the branch has no PR", async () => {
    const host = new FakeHost();
    assert.equal((await ciFailure(host)).validator, "pipeline");
  });

  test("reads the checks past a warning with braces", async () => {
    const host = hostWithChecks(GREEN);
    host.warning = "warning: ignoring {legacy} config";
    assert.deepEqual(await judge(host), []);
  });

  test("survives scattered gh errors during a long CI wait", async () => {
    const host = new FakeHost();
    const blips = new Set([60_000, 120_000, 180_000, 240_000, 300_000, 360_000, 420_000]);
    host.transientError = (elapsed) => (blips.has(elapsed) ? "HTTP 502: Bad Gateway" : undefined);
    host.github = (elapsed) => ({ head: HEAD, checks: [elapsed < 500_000 ? PENDING : GREEN] });
    assert.deepEqual(await judge(host), []);
  });
});

describe("command validators and definitions", () => {
  test("throws UnknownValidatorError when a station names an undefined validator", async () => {
    const machine: StateMachine = {
      name: "test-machine",
      start: "build",
      defaultVisitLimit: 5,
      inputs: {},
      validators: {},
      stations: { build: { skill: "build-skill", runner: "fake", model: "m1", next: {}, validators: ["missing"] } },
    };
    await assert.rejects(
      runValidators({ machine, station: "build", branch: BRANCH, host: new FakeHost() }),
      UnknownValidatorError,
    );
  });
});
