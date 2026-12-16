import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../engine/config.ts";
import type { LoadResult } from "../engine/config.ts";
import { UnknownValidatorError } from "../engine/errors/unknown-validator.ts";
import { RESUME } from "../engine/machine.ts";
import type { StateMachine, StationDefinition, ValidatorDefinition } from "../engine/machine.ts";
import { HARNESS_RULES, failureBlock, stationPrompt } from "../engine/prompt.ts";
import { answerRun, startRun } from "../engine/run.ts";
import type { CarriedFailure, RunSnapshot } from "../engine/snapshot.ts";
import { CHECKS_APPEAR_LIMIT, CHECKS_FINISH_LIMIT, runValidators } from "../engine/validator.ts";
import type { CiFailure, ValidatorFailure } from "../engine/validator.ts";
import { MissingFileError } from "../host/host.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { claudeRunner } from "../runner/claude/claude.ts";
import type { ResumeRequest, RunnerTable, StationReport, StationRequest } from "../runner/runner.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds (PCR-0002).
// ---------------------------------------------------------------------------

const BRANCH = "feature";
const HEAD = "abc123";
const CONFIG_PATH = "/home/user/.config/harness/config.json";
/** What every failing command prints, which no prompt may hold. */
const PRINTED = "AssertionError: 41 is not 42";
/** Past every limit, so a wait that never gives up fails its test instead of hanging. */
const GIVE_UP_AFTER = 3 * 60 * 60_000;

interface Check {
  readonly name: string;
  readonly state: "pass" | "fail" | "pending" | "skipping" | "cancel";
  /** The GitHub Actions run the check belongs to. A check from another service has none. */
  readonly runId?: string;
}

/** What GitHub knows about the branch's PR. */
interface PullRequest {
  readonly head: string;
  readonly checks: readonly Check[];
}

/** A host whose clock moves only when the engine waits, and whose GitHub answers by that clock. */
class FakeHost implements Host {
  readonly files = new Map<string, string>();
  readonly snapshots = new Map<string, RunSnapshot>();
  /** Every shell command run, in order, without the `gh` calls. */
  readonly commands: string[] = [];
  /** What a command exits with, one per time it runs, the last one repeating. A command with no entry exits 0. */
  readonly exits = new Map<string, number[]>();
  /** The PR as GitHub reports it after this many milliseconds, or `undefined` when the branch has none. */
  github: (elapsed: number) => PullRequest | undefined = () => undefined;
  elapsed = 0;

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.branch, structuredClone(snapshot));
  }

  async loadSnapshot(branch: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.snapshots.get(branch));
  }

  async headCommit(): Promise<string> {
    return HEAD;
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(path: string): Promise<string> {
    const text = this.files.get(path);
    if (text === undefined) throw new MissingFileError(path);
    return text;
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }

  async wait(milliseconds: number): Promise<void> {
    this.elapsed += milliseconds;
    if (this.elapsed > GIVE_UP_AFTER) throw new Error("waited past every limit");
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    if (command === "gh") return this.#gh(args);
    const script = args[1];
    if (!/(^|\/)sh$/.test(command) || args[0] !== "-c" || script === undefined) {
      throw new Error(`the fake host runs only "gh" and "sh -c <command>", not "${command} ${args.join(" ")}"`);
    }
    this.commands.push(script);
    const exits = this.exits.get(script) ?? [0];
    const exit = (exits.length > 1 ? exits.shift() : exits[0]) ?? 0;
    return ended(exit === 0 ? "" : PRINTED, exit);
  }

  /** Answers `gh pr view` and `gh pr checks` with `--json`, the two ways to read a PR's checks. */
  #gh(args: readonly string[]): HostProcess {
    const kind = args.slice(0, 2).join(" ");
    if (!["pr view", "pr checks"].includes(kind) || !args.includes("--json") || args.includes("--jq") || args.includes("-q")) {
      throw new Error(`the fake gh answers "pr view" and "pr checks" with --json and no --jq, not "${args.join(" ")}"`);
    }
    const pr = this.github(this.elapsed);
    if (pr === undefined) return ended(`no pull requests found for branch "${BRANCH}"`, 1);
    if (kind === "pr view") {
      return ended(JSON.stringify({ number: 7, headRefOid: pr.head, statusCheckRollup: pr.checks.map(rollup) }), 0);
    }
    if (pr.checks.length === 0) return ended(`no checks reported on the '${BRANCH}' branch`, 1);
    const listed = pr.checks.map((check) => ({
      name: check.name,
      bucket: check.state,
      state: rollupState(check),
      link: linkOf(check),
      workflow: check.runId === undefined ? "" : "CI",
    }));
    return ended(JSON.stringify(listed), 0);
  }
}

function ended(text: string, exit: number): HostProcess {
  return {
    output: (async function* () {
      if (text !== "") yield* text.split("\n");
    })(),
    exited: Promise.resolve(exit),
    stop() {},
  };
}

function linkOf({ runId }: Check): string {
  return runId === undefined
    ? "https://deploys.example.com/status"
    : `https://github.com/owner/repo/actions/runs/${runId}/job/9${runId}`;
}

function rollupState({ state }: Check): string {
  return { pass: "SUCCESS", fail: "FAILURE", pending: "PENDING", skipping: "SKIPPED", cancel: "CANCELLED" }[state];
}

/** One check in the two shapes `statusCheckRollup` mixes: a check run, or a status another service set. */
function rollup(check: Check): Record<string, string> {
  if (check.runId === undefined) {
    return { __typename: "StatusContext", context: check.name, state: rollupState(check), targetUrl: linkOf(check) };
  }
  const pending = check.state === "pending";
  return {
    __typename: "CheckRun",
    name: check.name,
    status: pending ? "IN_PROGRESS" : "COMPLETED",
    conclusion: pending ? "" : rollupState(check),
    detailsUrl: linkOf(check),
    workflowName: "CI",
  };
}

interface Call {
  readonly kind: "run" | "resume";
  readonly prompt: string;
  readonly model: string;
  readonly commands: readonly string[];
  readonly sessionId: string | undefined;
}

type Reply = Pick<StationReport, "result" | "reason" | "question">;

const pass = (): Reply => ({ result: "pass", reason: "done", question: undefined });
const fail = (reason: string): Reply => ({ result: "fail", reason, question: undefined });
const ask = (question: string): Reply => ({ result: "halt", reason: "needs input", question });

/** One runner, `fake`, that gives these replies in turn. Its new sessions are `session-1`, `session-2` and so on. */
function scripted(...replies: Reply[]): { runners: RunnerTable; calls: Call[] } {
  const calls: Call[] = [];
  let sessions = 0;
  const next = (kind: Call["kind"], request: StationRequest | ResumeRequest, sessionId: string): StationReport => {
    const resumed = kind === "resume" ? sessionId : undefined;
    calls.push({ kind, prompt: request.prompt, model: request.model, commands: request.commands, sessionId: resumed });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("the fake runner ran out of replies");
    return { ...reply, sessionId, denied: [] };
  };
  const runners: RunnerTable = {
    fake: () => ({
      run: async (request) => next("run", request, `session-${(sessions += 1)}`),
      resume: async (request) => next("resume", request, request.sessionId),
      installed: async () => true,
    }),
  };
  return { runners, calls };
}

const VALIDATORS: Record<string, ValidatorDefinition> = {
  "unit-checks": { command: "npm test" },
  style: { command: "npm run lint" },
  pipeline: { ci: true },
};

/** A machine whose first station is the start, with every validator in `VALIDATORS` defined. */
function machine(stations: Record<string, Partial<StationDefinition>>, changes: Partial<StateMachine> = {}): StateMachine {
  const names = Object.keys(stations);
  return {
    name: "test-machine",
    start: names[0] ?? "",
    defaultVisitLimit: 5,
    inputs: {},
    validators: VALIDATORS,
    stations: Object.fromEntries(
      names.map((name) => [name, { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...stations[name] }]),
    ),
    ...changes,
  };
}

function start(m: StateMachine, host: FakeHost, runners: RunnerTable) {
  return startRun({ machine: m, branch: BRANCH, inputs: {}, host, runners });
}

function answer(text: string, host: FakeHost, runners: RunnerTable) {
  return answerRun({ branch: BRANCH, answer: text, host, runners });
}

/** A host on which `npm test` exits 17 every time. */
function hostWithRedTests(): FakeHost {
  const host = new FakeHost();
  host.exits.set("npm test", [17]);
  return host;
}

/** `build`, judged by `npm test`, then `review`, with `fix` as the fixer. */
function withFixer(build: Partial<StationDefinition> = {}): StateMachine {
  return machine({
    build: { validators: ["unit-checks"], next: { pass: "review", fail: "fix" }, ...build },
    review: {},
    fix: {},
  });
}

/** Run `withFixer` with red tests and give back the prompt `fix` got. */
async function fixerPrompt(): Promise<string> {
  const { runners, calls } = scripted(pass(), pass());
  await start(withFixer(), hostWithRedTests(), runners);
  return calls[1]?.prompt ?? "";
}

/** Halt a machine on red tests, answer, and give back every call the runner got. */
async function answeredHalt(next: StationDefinition["next"]): Promise<Call[]> {
  const host = new FakeHost();
  host.exits.set("npm test", [17, 0]);
  const { runners, calls } = scripted(pass(), pass(), pass());
  await start(withFixer({ onValidatorFail: "halt", next }), host, runners);
  await answer("the date test is wrong", host, runners).catch(() => undefined);
  return calls;
}

/** The snapshot of a run that has just entered a station. */
function entered(m: StateMachine, station: string, changes: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    branch: BRANCH,
    machine: m,
    inputs: {},
    status: "running",
    current: station,
    stations: {},
    visits: { [station]: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    outcome: undefined,
    head: HEAD,
    session: undefined,
    ...changes,
  };
}

/** Judge a station whose only validator is the PR's CI checks. */
function judgeCi(host: FakeHost): Promise<readonly ValidatorFailure[]> {
  return runValidators({ machine: machine({ build: { validators: ["pipeline"] } }), station: "build", branch: BRANCH, host });
}

async function ciFailure(host: FakeHost): Promise<CiFailure> {
  const [failure] = await judgeCi(host);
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

// ---------------------------------------------------------------------------
// Running validators
// ---------------------------------------------------------------------------

describe("a station that reports pass", () => {
  test("has its validators' commands run in the order it names them", async () => {
    const host = new FakeHost();
    await start(machine({ build: { validators: ["style", "unit-checks"] } }), host, scripted(pass()).runners);
    assert.deepEqual(host.commands, ["npm run lint", "npm test"]);
  });

  test("moves on along its pass transition when every validator passes", async () => {
    const host = new FakeHost();
    const { runners, calls } = scripted(pass(), pass());
    await start(withFixer(), host, runners);
    assert.deepEqual([host.commands, calls[1]?.prompt.includes("review-skill")], [["npm test"], true]);
  });

  test("has its later validators run even when an earlier one fails", async () => {
    const host = hostWithRedTests();
    await start(withFixer({ validators: ["unit-checks", "style"] }), host, scripted(pass(), pass()).runners);
    assert.deepEqual(host.commands, ["npm test", "npm run lint"]);
  });

  test("with onValidatorFail set to yolo moves on with no validator run", async () => {
    const host = new FakeHost();
    const m = machine({
      build: { validators: ["unit-checks"], onValidatorFail: "yolo", next: { pass: "review" } },
      review: { validators: ["style"] },
    });
    await start(m, host, scripted(pass(), pass()).runners);
    assert.deepEqual(host.commands, ["npm run lint"]);
  });
});

describe("a station that does not report pass", () => {
  test("has no validator run when it reports fail", async () => {
    const host = new FakeHost();
    const m = machine({
      build: { validators: ["unit-checks"], next: { fail: "fix" } },
      fix: { validators: ["style"] },
    });
    await start(m, host, scripted(fail("stuck"), pass()).runners);
    assert.deepEqual(host.commands, ["npm run lint"]);
  });

  test("has no validator run when it reports halt, only once it passes", async () => {
    const host = new FakeHost();
    const { runners } = scripted(ask("which db?"), pass());
    await start(machine({ build: { validators: ["unit-checks"] } }), host, runners);
    const beforeAnswer = [...host.commands];
    await answer("Postgres", host, runners);
    assert.deepEqual([beforeAnswer, host.commands], [[], ["npm test"]]);
  });
});

test("a run is refused when a station names a validator the machine does not define", async () => {
  const m = machine({ build: { validators: ["nope"] } });
  await assert.rejects(start(m, new FakeHost(), scripted(pass()).runners), UnknownValidatorError);
});

// ---------------------------------------------------------------------------
// Where a validator failure goes
// ---------------------------------------------------------------------------

describe("a validator failure with a fixer", () => {
  test("starts the fixer in a new session", async () => {
    const { runners, calls } = scripted(pass(), pass());
    await start(withFixer(), hostWithRedTests(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.prompt.includes("fix-skill")], ["run", true]);
  });

  test("tells the fixer the validator's name", async () => {
    assert.match(await fixerPrompt(), /unit-checks/);
  });

  test("tells the fixer the command to rerun", async () => {
    assert.match(await fixerPrompt(), /npm test/);
  });

  test("tells the fixer the exit code", async () => {
    assert.match(await fixerPrompt(), /\b17\b/);
  });

  test("tells the fixer the commit", async () => {
    assert.match(await fixerPrompt(), new RegExp(HEAD));
  });

  test("tells the fixer about every validator that failed", async () => {
    const host = hostWithRedTests();
    host.exits.set("npm run lint", [2]);
    const { runners, calls } = scripted(pass(), pass());
    await start(withFixer({ validators: ["unit-checks", "style"] }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /npm test[^]*npm run lint/);
  });

  test("never copies what the validator printed into the prompt", async () => {
    const prompt = await fixerPrompt();
    assert.deepEqual([prompt.includes("npm test"), prompt.includes(PRINTED)], [true, false]);
  });

  test("lets the fixer rerun the failed command", async () => {
    const { runners, calls } = scripted(pass(), pass());
    await start(withFixer(), hostWithRedTests(), runners);
    assert.deepEqual(calls[1]?.commands, ["npm test"]);
  });

  test("marks the station as failed in the snapshot", async () => {
    const host = hostWithRedTests();
    await start(withFixer(), host, scripted(pass(), pass()).runners);
    assert.equal(host.snapshots.get(BRANCH)?.stations["build"], "fail");
  });

  test("puts the station on its rerun model when the run comes back to it", async () => {
    const host = new FakeHost();
    host.exits.set("npm test", [17, 0]);
    const m = machine({
      build: { validators: ["unit-checks"], rerunModel: "big", next: { fail: "fix" } },
      fix: { next: { pass: "build" } },
    });
    const { runners, calls } = scripted(pass(), pass(), pass());
    await start(m, host, runners);
    assert.deepEqual(calls.map((c) => c.model), ["m1", "m1", "big"]);
  });
});

describe("a fail transition set to resume", () => {
  test("continues the same session after a validator failure", async () => {
    const { runners, calls } = scripted(pass(), pass());
    const host = new FakeHost();
    host.exits.set("npm test", [17, 0]);
    await start(machine({ build: { validators: ["unit-checks"], next: { fail: RESUME } } }), host, runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "session-1"]);
  });

  test("sends the failures into the session", async () => {
    const { runners, calls } = scripted(pass(), pass());
    const host = new FakeHost();
    host.exits.set("npm test", [17, 0]);
    await start(machine({ build: { validators: ["unit-checks"], next: { fail: RESUME } } }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /npm test/);
  });

  test("follows the pass transition once the validators pass", async () => {
    const { runners, calls } = scripted(pass(), pass(), pass());
    const host = new FakeHost();
    host.exits.set("npm test", [17, 0]);
    await start(withFixer({ next: { pass: "review", fail: RESUME } }), host, runners);
    assert.match(calls[2]?.prompt ?? "", /review-skill/);
  });

  test("counts each resume as a visit, so the visit limit ends the run", async () => {
    const { runners, calls } = scripted(pass(), pass(), pass());
    const m = machine({ build: { validators: ["unit-checks"], next: { fail: RESUME }, visitLimit: 2 } });
    const end = await start(m, hostWithRedTests(), runners);
    assert.deepEqual([end.outcome, calls.length], ["halt", 2]);
  });

  test("continues the same session when the station itself reports fail", async () => {
    const { runners, calls } = scripted(fail("half done"), pass());
    await start(machine({ build: { next: { fail: RESUME } } }), new FakeHost(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "session-1"]);
  });
});

test("a validator failure with no fail transition continues the same session", async () => {
  const { runners, calls } = scripted(pass(), pass());
  const host = new FakeHost();
  host.exits.set("npm test", [17, 0]);
  await start(machine({ build: { validators: ["unit-checks"] } }), host, runners);
  assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "session-1"]);
});

// ---------------------------------------------------------------------------
// Validator halts
// ---------------------------------------------------------------------------

describe("a validator failure with onValidatorFail set to halt", () => {
  test("stops the run in that station as a halt", async () => {
    const end = await start(withFixer({ onValidatorFail: "halt" }), hostWithRedTests(), scripted(pass(), pass()).runners);
    assert.deepEqual([end.outcome, end.station], ["halt", "build"]);
  });

  test("names the failed validator in the question", async () => {
    const end = await start(withFixer({ onValidatorFail: "halt" }), hostWithRedTests(), scripted(pass(), pass()).runners);
    assert.match(end.question ?? "", /unit-checks/);
  });

  test("leaves the run waiting for an answer", async () => {
    const host = hostWithRedTests();
    await start(withFixer({ onValidatorFail: "halt" }), host, scripted(pass(), pass()).runners);
    assert.equal(host.snapshots.get(BRANCH)?.status, "halted");
  });

  test("saves the failure it asks about in the snapshot", async () => {
    const host = hostWithRedTests();
    await start(withFixer({ onValidatorFail: "halt" }), host, scripted(pass(), pass()).runners);
    assert.deepEqual(host.snapshots.get(BRANCH)?.haltedOn, [
      { kind: "command", validator: "unit-checks", command: "npm test", exitCode: 17, commit: HEAD },
    ]);
  });
});

describe("answering a validator halt", () => {
  test("starts the fixer the fail transition names", async () => {
    const calls = await answeredHalt({ pass: "review", fail: "fix" });
    assert.deepEqual([calls[1]?.kind, calls[1]?.prompt.includes("fix-skill")], ["run", true]);
  });

  test("gives the fixer the answer", async () => {
    const calls = await answeredHalt({ pass: "review", fail: "fix" });
    assert.match(calls[1]?.prompt ?? "", /the date test is wrong/);
  });

  test("gives the fixer the failure", async () => {
    const calls = await answeredHalt({ pass: "review", fail: "fix" });
    assert.match(calls[1]?.prompt ?? "", /npm test/);
  });

  test("continues the same session when the fail transition is resume", async () => {
    const calls = await answeredHalt({ pass: "review", fail: RESUME });
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "session-1"]);
  });

  test("gives a resumed session the answer and the failure", async () => {
    const calls = await answeredHalt({ pass: "review", fail: RESUME });
    const message = calls[1]?.prompt ?? "";
    assert.deepEqual([message.includes("the date test is wrong"), message.includes("npm test")], [true, true]);
  });

  test("continues the same session when there is no fail transition", async () => {
    const calls = await answeredHalt({ pass: "review" });
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "session-1"]);
  });
});

test("a station's own question is answered in its own session, even after a validator halt and with a fixer", async () => {
  const host = hostWithRedTests();
  const { runners, calls } = scripted(pass(), ask("which db?"), pass());
  const m = machine({
    build: { validators: ["unit-checks"], onValidatorFail: "halt", next: { fail: "fix" } },
    fix: { onValidatorFail: "halt", next: { fail: "build" } },
  });
  await start(m, host, runners);
  await answer("fix the date", host, runners).catch(() => undefined);
  await answer("Postgres", host, runners).catch(() => undefined);
  assert.deepEqual([calls[2]?.kind, calls[2]?.sessionId, calls[2]?.prompt], ["resume", "session-2", "Postgres"]);
});

// ---------------------------------------------------------------------------
// The PR's CI checks
// ---------------------------------------------------------------------------

describe("the CI validator", () => {
  test("passes when every check on the head commit passed", async () => {
    assert.deepEqual(await judgeCi(hostWithChecks(GREEN, { name: "types", state: "pass", runId: "222" })), []);
  });

  test("counts a skipped check as passed", async () => {
    assert.deepEqual(await judgeCi(hostWithChecks(GREEN, { name: "deploy", state: "skipping", runId: "222" })), []);
  });

  test("waits for a running check and passes when it passes", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: HEAD, checks: [elapsed < 5 * 60_000 ? PENDING : GREEN] });
    assert.deepEqual(await judgeCi(host), []);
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

  test("fails on a failed check from another service, naming the check", async () => {
    const failure = await ciFailure(hostWithChecks(GREEN, { name: "preview-deploy", state: "fail" }));
    assert.match(failure.reason, /preview-deploy/);
  });

  test("names the commit it judged", async () => {
    assert.equal((await ciFailure(hostWithChecks(RED))).commit, HEAD);
  });

  test("passes when checks appear shortly after the push", async () => {
    const host = new FakeHost();
    host.github = (elapsed) => ({ head: HEAD, checks: elapsed < CHECKS_APPEAR_LIMIT / 2 ? [] : [GREEN] });
    assert.deepEqual(await judgeCi(host), []);
  });

  test("fails with no run ids when the head commit never gets a check", async () => {
    assert.deepEqual((await ciFailure(hostWithChecks())).runIds, []);
  });

  test("says that there were no checks when the head commit never gets one", async () => {
    assert.match((await ciFailure(hostWithChecks())).reason, /\bno\b.*\bchecks?\b/i);
  });

  test("gives a commit with no checks the whole appear limit and little more", async () => {
    const host = hostWithChecks();
    await judgeCi(host);
    assert.ok(host.elapsed >= CHECKS_APPEAR_LIMIT && host.elapsed <= 2 * CHECKS_APPEAR_LIMIT, `waited ${host.elapsed} ms`);
  });

  test("fails with no run ids when a check never finishes", async () => {
    assert.deepEqual((await ciFailure(hostWithChecks(PENDING))).runIds, []);
  });

  test("gives running checks the whole finish limit and little more", async () => {
    const host = hostWithChecks(PENDING);
    await judgeCi(host);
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
    assert.deepEqual(await judgeCi(host), []);
  });

  test("fails when the branch has no PR", async () => {
    assert.equal((await ciFailure(new FakeHost())).validator, "pipeline");
  });
});

describe("a CI failure", () => {
  const withCi = (): StateMachine => withFixer({ validators: ["pipeline"] });

  test("tells the fixer the command that reads the failed run's log", async () => {
    const { runners, calls } = scripted(pass(), pass());
    await start(withCi(), hostWithChecks(RED), runners);
    assert.match(calls[1]?.prompt ?? "", /gh run view 111 --log-failed/);
  });

  test("lets the fixer run the command that reads the failed run's log", async () => {
    const { runners, calls } = scripted(pass(), pass());
    await start(withCi(), hostWithChecks(RED), runners);
    assert.deepEqual(calls[1]?.commands, ["gh run view 111 --log-failed"]);
  });

  test("with no checks fails the station, never passes it", async () => {
    const { runners, calls } = scripted(pass(), pass());
    await start(withCi(), hostWithChecks(), runners);
    assert.match(calls[1]?.prompt ?? "", /fix-skill/);
  });

  test("with no verdict tells the fixer why", () => {
    const failure: CiFailure = { kind: "ci", validator: "pipeline", commit: HEAD, runIds: [], reason: "checks never ended" };
    const block = failureBlock({ station: "build", reason: undefined, validators: [failure], answer: undefined });
    assert.match(block, /checks never ended/);
  });
});

// ---------------------------------------------------------------------------
// The station prompt
// ---------------------------------------------------------------------------

describe("the station prompt", () => {
  test("holds every one of the harness's rules", async () => {
    const { runners, calls } = scripted(pass());
    await start(machine({ build: {} }), new FakeHost(), runners);
    assert.deepEqual(HARNESS_RULES.filter((rule) => !calls[0]?.prompt.includes(rule)), []);
  });

  test("holds the user's own rules in order, after the harness's", async () => {
    const { runners, calls } = scripted(pass());
    const m = machine({ build: {} }, { stationRules: ["Never amend an ADR.", "Write in British English."] });
    await start(m, new FakeHost(), runners);
    const prompt = calls[0]?.prompt ?? "";
    const found = [HARNESS_RULES.at(-1) ?? "", "Never amend an ADR.", "Write in British English."].map((rule) => prompt.indexOf(rule));
    assert.ok(!found.includes(-1) && found.every((at, n) => n === 0 || at > (found[n - 1] ?? 0)), `found at ${found}`);
  });

  test("lists the commands of the station's own validators", async () => {
    const { runners, calls } = scripted(pass());
    await start(machine({ build: { validators: ["unit-checks"] } }), new FakeHost(), runners);
    assert.match(calls[0]?.prompt ?? "", /npm test/);
  });

  test("says that the PR's CI checks judge a station with a CI validator", () => {
    assert.match(stationPrompt(entered(machine({ build: { validators: ["pipeline"] } }), "build")), /\bCI\b/);
  });

  test("does not list another station's validators", () => {
    const m = machine({ build: { validators: ["unit-checks"] }, review: { validators: ["style"] } });
    assert.doesNotMatch(stationPrompt(entered(m, "build")), /npm run lint/);
  });

  test("lists no validators for a yolo station", () => {
    const m = machine({ build: { validators: ["unit-checks"], onValidatorFail: "yolo" } });
    assert.doesNotMatch(stationPrompt(entered(m, "build")), /npm test/);
  });

  test("holds the failure block when a failure led to the station", () => {
    const carried: CarriedFailure = { station: "review", reason: "missing null check", validators: [], answer: undefined };
    const run = entered(machine({ fix: {} }), "fix", { carried });
    assert.ok(stationPrompt(run).includes(failureBlock(carried)));
  });
});

describe("the failure block", () => {
  test("holds the station's own reason when it reported the fail itself", () => {
    const block = failureBlock({ station: "review", reason: "missing null check", validators: [], answer: undefined });
    assert.match(block, /missing null check/);
  });

  test("names the station that failed", () => {
    const block = failureBlock({ station: "review", reason: "missing null check", validators: [], answer: undefined });
    assert.match(block, /review/);
  });
});

describe("the commands a session may run", () => {
  test("include the station's own validator commands in a new session", async () => {
    const { runners, calls } = scripted(pass());
    await start(machine({ build: { validators: ["unit-checks", "style"] } }), new FakeHost(), runners);
    assert.deepEqual(calls[0]?.commands, ["npm test", "npm run lint"]);
  });

  test("include the station's own validator commands in a resumed session", async () => {
    const host = new FakeHost();
    const { runners, calls } = scripted(ask("which db?"), pass());
    await start(machine({ build: { validators: ["unit-checks"] } }), host, runners);
    await answer("Postgres", host, runners);
    assert.deepEqual(calls[1]?.commands, ["npm test"]);
  });
});

// ---------------------------------------------------------------------------
// Claude's allow rules for those commands
// ---------------------------------------------------------------------------

/** The rules a Claude session is started with when it must be able to run these commands. */
async function allowedTools(commands: readonly string[], sessionId?: string): Promise<readonly string[]> {
  let args: readonly string[] = [];
  const host = new FakeHost();
  host.startProcess = (_command, given) => {
    args = given;
    const id = sessionId ?? "s1";
    const answer = { result: "pass", reason: "done", question: null };
    const last = { type: "result", subtype: "success", is_error: false, session_id: id, permission_denials: [], result: "", structured_output: answer };
    return ended(`${JSON.stringify({ type: "system", subtype: "init", cwd: "/work", session_id: id })}\n${JSON.stringify(last)}`, 0);
  };
  const runner = claudeRunner({ allow: [], deny: [], extraFolders: [], budget: undefined })(host);
  const request = { prompt: "Go.", model: "sonnet", allow: [], commands };
  await (sessionId === undefined ? runner.run(request) : runner.resume({ ...request, sessionId })).catch(() => undefined);
  const from = args.indexOf("--allowedTools") + 1;
  const length = args.slice(from).findIndex((arg) => arg.startsWith("--"));
  return args.slice(from, from + length);
}

describe("Claude's allow list", () => {
  test("gets a rule for each command in a new session", async () => {
    assert.ok((await allowedTools(["just lint"])).includes("Bash(just lint)"));
  });

  test("gets a rule for each command in a resumed session", async () => {
    assert.ok((await allowedTools(["just lint"], "s1")).includes("Bash(just lint)"));
  });

  test("gets one rule per part of a joined command, since Claude checks each part", async () => {
    const rules = await allowedTools(["just build && just lint"]);
    assert.deepEqual(["Bash(just build)", "Bash(just lint)"].filter((rule) => !rules.includes(rule)), []);
  });
});

// ---------------------------------------------------------------------------
// The global config
// ---------------------------------------------------------------------------

/** Load a machine of `build` and `review` from a global config with these changes. */
function load(top: object, build: object = {}, next: object = {}, extra: Record<string, object> = {}): Promise<LoadResult> {
  const station = { skill: "s", runner: "fake", model: "m1" };
  const host = new FakeHost();
  const extraStations = Object.fromEntries(Object.keys(extra).map((name) => [name, station]));
  const config = {
    runners: { fake: {} },
    stations: { build: { ...station, ...build }, review: station, ...extraStations },
    stateMachines: { main: { start: "build", defaultVisitLimit: 2, stations: { build: { next }, review: {}, ...extra } } },
    ...top,
  };
  host.files.set(CONFIG_PATH, JSON.stringify(config));
  return loadConfig({ machine: "main", repoRoot: "/work", host, runners: scripted().runners });
}

function loaded(result: LoadResult): StateMachine {
  assert.ok(result.ok, `expected the config to load, got ${JSON.stringify(result.ok ? [] : result.problems)}`);
  return result.config.machine;
}

describe("the global config", () => {
  test("gives a station the top-level onValidatorFail when it sets none", async () => {
    const m = loaded(await load({ onValidatorFail: "halt" }));
    assert.equal(m.stations["build"]?.onValidatorFail, "halt");
  });

  test("lets a station's own onValidatorFail win over the top-level one", async () => {
    const m = loaded(await load({ onValidatorFail: "halt" }, { onValidatorFail: "yolo" }));
    assert.equal(m.stations["build"]?.onValidatorFail, "yolo");
  });

  test("refuses an unknown onValidatorFail, naming the values it takes", async () => {
    const result = await load({ onValidatorFail: "skip" });
    assert.match(result.ok ? "" : (result.problems[0]?.message ?? ""), /fail.*halt.*yolo/);
  });

  test("accepts resume as a fail transition", async () => {
    const m = loaded(await load({}, {}, { fail: RESUME }));
    assert.equal(m.stations["build"]?.next.fail, RESUME);
  });

  test("refuses a station named resume", async () => {
    const result = await load({}, {}, {}, { [RESUME]: {} });
    assert.deepEqual(result.ok ? [] : result.problems.map((p) => p.kind), ["reserved-station-name"]);
  });

  test("gives the machine the user's station rules", async () => {
    const m = loaded(await load({ stationRules: ["Never amend an ADR."] }));
    assert.deepEqual(m.stationRules, ["Never amend an ADR."]);
  });
});
