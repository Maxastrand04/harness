import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import { RESUME } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { ActiveRun, RunEnd } from "../engine/run.ts";
import type { ProblemStep, RunProblem, RunSnapshot } from "../engine/snapshot.ts";
import type { Verdict } from "../engine/handler.ts";
import { NoHaltedRunError } from "../engine/errors/no-halted-run.ts";
import { NoPausedRunError } from "../engine/errors/no-paused-run.ts";
import { RunInProgressError } from "../engine/errors/run-in-progress.ts";
import { UnknownRunnerError } from "../engine/errors/unknown-runner.ts";
import { UnknownVersionControlError } from "../engine/errors/unknown-version-control.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { claudeRunner } from "../runner/claude/claude.ts";
import { SessionDiedError } from "../runner/errors/session-died.ts";
import { SessionFailedError } from "../runner/errors/session-failed.ts";
import type { DeniedCall, ResumeRequest, Runner, RunnerTable, StationReport, StationRequest } from "../runner/runner.ts";
import { problemView } from "../ui/start-section.ts";
import type { VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds (PCR-0002).
// ---------------------------------------------------------------------------

/** What a process prints and exits with. */
interface Script {
  readonly lines: readonly string[];
  readonly exit: number;
}

class FakeHost implements Host {
  /** Every shell command run, in order. */
  readonly commands: string[] = [];
  /** What the next processes do. Without one, a process prints nothing and exits 0. */
  readonly scripts: Script[] = [];
  /** Stored as text, as a host that outlives its own process has to. */
  private readonly snapshots = new Map<string, string>();

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.id, JSON.stringify(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    const text = this.snapshots.get(id);
    return text === undefined ? undefined : (JSON.parse(text) as RunSnapshot);
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return [...this.snapshots.values()]
      .map((text) => JSON.parse(text) as RunSnapshot)
      .find(({ status }) => status !== "ended");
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

  startProcess(command: string, args: readonly string[]): HostProcess {
    if (command === "sh") this.commands.push(args[1] ?? "");
    const { lines, exit } = this.scripts.shift() ?? { lines: [], exit: 0 };
    return {
      output: (async function* () {
        yield* lines;
      })(),
      exited: Promise.resolve(exit),
      stop() {},
    };
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }
}

/** One time a fake runner was asked to run or resume a session. */
interface Call {
  readonly runner: string;
  readonly kind: "run" | "resume";
  readonly prompt: string;
  readonly sessionId: string | undefined;
}

type Reply = Pick<StationReport, "result" | "reason" | "question"> & { readonly sessionId?: string };

const PASS: Reply = { result: "pass", reason: "done", question: undefined };
const FAIL: Reply = { result: "fail", reason: "broken build", question: undefined };
const ASK: Reply = { result: "halt", reason: "needs input", question: "Which database?" };

const PRINTED = "You are not logged in";
const DENIED: DeniedCall = { tool: "Bash", target: "curl a.example" };
const cannotStart = (): Error => new SessionFailedError("Claude ended without a session", PRINTED);
const cannotResume = (): Error => new SessionFailedError('Claude has no session "fake-1"', "");
const died = (): Error => new SessionDiedError("The session ended early with exit code 134", "fake-1", "out of memory", [DENIED]);

/** Runners that take the next scripted step at each run or resume. New sessions are `<runner>-1`, `<runner>-2` and so on. */
function fakeRunners(script: Record<string, (Reply | Error)[]>): { runners: RunnerTable; calls: Call[] } {
  const calls: Call[] = [];
  const runners: Record<string, RunnerTable[string]> = {};
  for (const [name, steps] of Object.entries(script)) {
    const queue = [...steps];
    let sessions = 0;
    const next = (sessionId: string): StationReport => {
      const step = queue.shift();
      if (step === undefined) throw new Error(`runner "${name}" ran out of scripted steps`);
      if (step instanceof Error) throw step;
      return { denied: [], sessionId, ...step };
    };
    runners[name] = () => ({
      async run({ prompt }: StationRequest) {
        calls.push({ runner: name, kind: "run", prompt, sessionId: undefined });
        sessions += 1;
        return next(`${name}-${sessions}`);
      },
      async resume({ prompt, sessionId }: ResumeRequest) {
        calls.push({ runner: name, kind: "resume", prompt, sessionId });
        return next(sessionId);
      },
      async installed() {
        return true;
      },
      agentHookProblem: () => undefined,
      skillCall: (skill) => `run:${skill}`,
    });
  }
  return { runners, calls };
}

/** A machine that starts at its first station. `tests` is a command and `pipeline` is a CI validator on `hub`. */
function machine(stations: Record<string, Partial<StationDefinition>>): StateMachine {
  const full = Object.entries(stations).map(([name, station]): [string, StationDefinition] => [
    name,
    { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...station },
  ]);
  return {
    name: "made-up",
    start: full[0]?.[0] ?? "",
    defaultVisitLimit: 5,
    stations: Object.fromEntries(full),
    inputs: {},
    validators: { tests: { command: "run-tests" }, pipeline: { ci: "hub" } },
  };
}

const ONE = machine({ plan: {} });
const TWO = machine({ plan: { next: { pass: "build" } }, build: {} });
const JUDGED = machine({ plan: { validators: ["tests", "pipeline"], next: { pass: "build" } }, build: {} });

const NO_BRANCH = "The folder is on no branch";

/** A version control table whose module `hub` gives these verdicts in turn, and passes once they run out. */
function hub(...verdicts: (Verdict | Error)[]): VersionControlTable {
  const queue = [...verdicts];
  return {
    hub: () => ({
      requirement: "The pipeline must be green.",
      commands: [],
      async judge() {
        const verdict = queue.shift() ?? { passed: true };
        if (verdict instanceof Error) throw verdict;
        return verdict;
      },
    }),
  };
}

const noBranch = (): VersionControlTable => hub(new Error(NO_BRANCH));

/** A run under test, with every call its runners got. */
class Bench {
  readonly host = new FakeHost();
  readonly calls: Call[];
  readonly runners: RunnerTable;
  engine: Engine;
  id = "";

  constructor(script: Record<string, (Reply | Error)[]>, versionControls: VersionControlTable = hub()) {
    const { runners, calls } = fakeRunners(script);
    this.runners = runners;
    this.calls = calls;
    this.engine = new Engine(this.host, versionControls);
  }

  async start(m: StateMachine): Promise<RunEnd> {
    return this.stop(await this.engine.start({ machine: m, inputs: {}, runners: this.runners }));
  }

  async answer(text: string): Promise<RunEnd> {
    return this.stop(await this.engine.answer({ id: this.id, answer: text, runners: this.runners }));
  }

  async retry(startOver = false): Promise<RunEnd> {
    return this.stop(await this.engine.retry({ id: this.id, startOver, runners: this.runners }));
  }

  async run(): Promise<RunSnapshot> {
    const run = await this.host.loadSnapshot(this.id);
    assert.ok(run, "expected a stored run");
    return run;
  }

  /** The problem the run is paused on. Fails the test when it is not paused. */
  async problem(): Promise<RunProblem> {
    const { status, problem } = await this.run();
    assert.equal(status, "paused");
    assert.ok(problem, "expected a paused run to hold its problem");
    return problem;
  }

  private stop(active: ActiveRun): Promise<RunEnd> {
    this.id = active.id;
    return active.finished;
  }
}

/** A run paused because its first session could not start. */
async function pausedAtStart(m: StateMachine = ONE, ...after: (Reply | Error)[]): Promise<Bench> {
  const bench = new Bench({ fake: [cannotStart(), ...after] });
  await bench.start(m);
  await bench.problem();
  return bench;
}

/** A run paused because the answer to its question could not resume the session. */
async function pausedAtResume(...after: (Reply | Error)[]): Promise<Bench> {
  const bench = new Bench({ fake: [ASK, cannotResume(), ...after] });
  await bench.start(ONE);
  await bench.answer("postgres");
  await bench.problem();
  return bench;
}

/** A run paused because a validator could not run. */
async function pausedAtValidators(vc: VersionControlTable, m: StateMachine, ...after: (Reply | Error)[]): Promise<Bench> {
  const bench = new Bench({ fake: [PASS, ...after] }, vc);
  await bench.start(m);
  await bench.problem();
  return bench;
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

describe("a step that breaks", () => {
  test("pauses the run when a session cannot start", async () => {
    /** A run whose session can't start stops as paused, not as a halt. */
    const end = await new Bench({ fake: [cannotStart()] }).start(ONE);
    assert.equal(end.outcome, "paused");
  });

  test("names the station the run paused in", async () => {
    /** The problem says which station the run was in. */
    const bench = new Bench({ fake: [PASS, cannotStart()] });
    await bench.start(TWO);
    assert.equal((await bench.problem()).station, "build");
  });

  test("shows the station as paused", async () => {
    /** The station that broke is neither running nor halted. */
    const bench = await pausedAtStart();
    assert.equal((await bench.run()).stations["plan"], "paused");
  });

  test("keeps what was printed", async () => {
    /** The problem holds what the runner printed as it broke. */
    const bench = await pausedAtStart();
    assert.match((await bench.problem()).printed, new RegExp(PRINTED));
  });

  test("keeps the error's message when nothing was printed", async () => {
    /** A step that printed nothing still says what went wrong. */
    const bench = await pausedAtResume();
    assert.match((await bench.problem()).printed, /no session "fake-1"/);
  });

  test("is the start step when a session cannot start", async () => {
    /** A new session that can't start broke the start step. */
    const bench = await pausedAtStart();
    assert.equal((await bench.problem()).step, "start");
  });

  test("is the resume step when a session cannot be resumed", async () => {
    /** An earlier session that can't go on broke the resume step. */
    const bench = await pausedAtResume();
    assert.equal((await bench.problem()).step, "resume");
  });

  test("is the resume step when another session answers", async () => {
    /** A fresh session in place of the one asked for counts as a failed resume (ADR-0013). */
    const bench = new Bench({ fake: [ASK, { ...PASS, sessionId: "stranger" }] });
    await bench.start(ONE);
    await bench.answer("postgres");
    assert.equal((await bench.problem()).step, "resume");
  });

  test("is the session step when a session dies before it reports", async () => {
    /** A session that started and died is a problem of its own kind, since it can be resumed. */
    const bench = new Bench({ fake: [died()] });
    await bench.start(ONE);
    assert.equal((await bench.problem()).step, "session");
  });

  test("is the validators step when a validator cannot run", async () => {
    /** A validator that can't run at all pauses the run, and is no verdict on the work. */
    const bench = await pausedAtValidators(noBranch(), JUDGED);
    assert.equal((await bench.problem()).step, "validators");
  });

  test("keeps why a validator could not run", async () => {
    /** The problem holds the validator's own error. */
    const bench = await pausedAtValidators(noBranch(), JUDGED);
    assert.match((await bench.problem()).printed, new RegExp(NO_BRANCH));
  });

  test("keeps the denied calls of a session that died", async () => {
    /** Calls refused before the session died are still listed under its station. */
    const bench = new Bench({ fake: [died()] });
    await bench.start(ONE);
    await bench.problem();
    assert.deepEqual((await bench.run()).denied, { plan: [DENIED] });
  });

  test("keeps the folder taken while the run is paused", async () => {
    /** A paused run has not ended, so no other run may start in its folder. */
    const bench = new Bench({ fake: [cannotStart(), PASS] });
    await bench.start(ONE);
    await assert.rejects(bench.start(ONE), RunInProgressError);
  });
});

describe("retrying a paused run", () => {
  test("starts the session again and carries on", async () => {
    /** Once the start works, the run goes through its remaining stations. */
    const bench = await pausedAtStart(TWO, PASS, PASS);
    const end = await bench.retry();
    assert.deepEqual([end.outcome, end.station], ["pass", "build"]);
  });

  test("starts the session with the same prompt", async () => {
    /** The retried start gives the station what the first try would have. */
    const bench = await pausedAtStart(ONE, PASS);
    await bench.retry();
    assert.equal(bench.calls[1]?.prompt, bench.calls[0]?.prompt);
  });

  test("starts on the rerun runner when that is what broke", async () => {
    /** A station entered again after it failed keeps its rerun settings over a retry. */
    const m = machine({ plan: { rerunRunner: "other", next: { fail: "plan" } } });
    const bench = new Bench({ fake: [FAIL], other: [cannotStart(), PASS] });
    await bench.start(m);
    await bench.problem();
    await bench.retry();
    assert.deepEqual(bench.calls.map(({ runner }) => runner), ["fake", "other", "other"]);
  });

  test("resumes a session that died", async () => {
    /** A dead session goes on where it was, and is not replaced by a new one. */
    const bench = new Bench({ fake: [died(), PASS] });
    await bench.start(ONE);
    await bench.problem();
    await bench.retry();
    assert.deepEqual([bench.calls[1]?.kind, bench.calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("sends the user's answer again when the resume broke", async () => {
    /** The answer the user gave is not lost with the resume that failed. */
    const bench = await pausedAtResume(PASS);
    await bench.retry();
    assert.deepEqual(bench.calls[2], { runner: "fake", kind: "resume", prompt: "postgres", sessionId: "fake-1" });
  });

  test("starts on the rerun runner after another station made the fix", async () => {
    /** A station that failed earlier keeps its rerun settings, though the failure itself is settled by now. */
    const m = machine({ review: { rerunRunner: "other", next: { fail: "fix" } }, fix: { next: { pass: "review" } } });
    const bench = new Bench({ fake: [FAIL, PASS], other: [cannotStart(), PASS] });
    await bench.start(m);
    await bench.problem();
    await bench.retry();
    assert.deepEqual(bench.calls.map(({ runner }) => runner), ["fake", "fake", "other", "other"]);
  });

  test("sends the failure again, not an earlier answer, when the resume broke", async () => {
    /** The session is told what it was about to be told (ADR-0013). */
    const vc = hub({ passed: false, reason: "Lint is red", commands: [] });
    const bench = new Bench({ fake: [ASK, PASS, cannotResume(), PASS] }, vc);
    await bench.start(machine({ plan: { validators: ["pipeline"] } }));
    await bench.answer("postgres");
    await bench.problem();
    await bench.retry();
    assert.match(bench.calls[2]?.prompt ?? "", /Lint is red/);
    assert.equal(bench.calls[3]?.prompt, bench.calls[2]?.prompt);
  });

  test("does not send an answer again that the dead session already got", async () => {
    /** The session died after the answer reached it, so a later retry repeats only the words to go on. */
    const bench = new Bench({ fake: [ASK, died(), cannotResume(), PASS] });
    await bench.start(ONE);
    await bench.answer("postgres");
    await bench.retry();
    await bench.problem();
    await bench.retry();
    assert.notEqual(bench.calls[2]?.prompt, "postgres");
    assert.equal(bench.calls[3]?.prompt, bench.calls[2]?.prompt);
  });

  test("does not run the session again when a validator broke", async () => {
    /** The station's work is done, so only the judging is repeated. */
    const bench = await pausedAtValidators(noBranch(), machine({ plan: { validators: ["pipeline"] } }));
    await bench.retry();
    assert.equal(bench.calls.length, 1);
  });

  test("runs every validator of the station again", async () => {
    /** The fix may have changed files, so earlier passes no longer count. */
    const bench = await pausedAtValidators(noBranch(), JUDGED, PASS);
    await bench.retry();
    assert.deepEqual(bench.host.commands, ["run-tests", "run-tests"]);
  });

  test("goes on to the next station once the validators pass", async () => {
    /** The run carries on as if the validator had never broken. */
    const bench = await pausedAtValidators(noBranch(), JUDGED, PASS);
    const end = await bench.retry();
    assert.deepEqual([end.outcome, end.station], ["pass", "build"]);
  });

  test("follows the fail transition when a validator then rejects the work", async () => {
    /** A verdict after a retry is a verdict like any other (ADR-0020). */
    const vc = hub(new Error(NO_BRANCH), { passed: false, reason: "Lint is red", commands: [] });
    const m = machine({ plan: { validators: ["pipeline"], next: { fail: "fix" } }, fix: {} });
    const bench = await pausedAtValidators(vc, m, PASS);
    assert.equal((await bench.retry()).station, "fix");
  });

  test("follows the fail transition when the station then reports fail", async () => {
    /** A station's own fail follows the state machine, retry or not. */
    const bench = await pausedAtStart(machine({ plan: { next: { fail: "fix" } }, fix: {} }), FAIL, PASS);
    assert.equal((await bench.retry()).station, "fix");
  });

  test("halts on the station's own question", async () => {
    /** A question after a retry waits for the user, and is no problem. */
    const bench = await pausedAtStart(ONE, ASK);
    await bench.retry();
    assert.equal((await bench.run()).status, "halted");
  });

  test("does not count as a station visit", async () => {
    /** The station was entered once, however often its step was repeated. */
    const bench = await pausedAtStart(ONE, PASS);
    await bench.retry();
    assert.deepEqual((await bench.run()).visits, { plan: 1 });
  });

  test("is allowed on a station at its visit limit", async () => {
    /** A visit limit counts entries, so it never blocks a retry. */
    const bench = await pausedAtStart(machine({ plan: { visitLimit: 1 } }), PASS);
    assert.equal((await bench.retry()).outcome, "pass");
  });

  test("leaves the visit limit to end the run", async () => {
    /** A station that reaches its limit after a retry ends the run, and does not pause it. */
    const m = machine({ plan: { visitLimit: 1, next: { fail: RESUME } } });
    const bench = await pausedAtStart(m, FAIL);
    await bench.retry();
    assert.deepEqual([(await bench.run()).status, (await bench.run()).outcome], ["ended", "halt"]);
  });

  test("clears the problem", async () => {
    /** A run that carried on holds no problem any more. */
    const bench = await pausedAtStart(ONE, PASS);
    await bench.retry();
    assert.equal((await bench.run()).problem, undefined);
  });

  test("works after the host restarted", async () => {
    /** A new engine that only has the stored run can still retry it. */
    const bench = new Bench({ fake: [ASK, cannotResume(), PASS] });
    await bench.start(ONE);
    await bench.answer("postgres");
    await bench.problem();
    bench.engine = new Engine(bench.host, hub());
    await bench.retry();
    assert.equal(bench.calls[2]?.prompt, "postgres");
  });
});

describe("starting a station over", () => {
  test("runs the station in a new session", async () => {
    /** With the user's agreement, a station whose session is gone begins again. */
    const bench = await pausedAtResume(PASS);
    await bench.retry(true);
    assert.equal(bench.calls[2]?.kind, "run");
  });

  test("gives the new session the station's full prompt", async () => {
    /** The new session knows nothing, so it gets what the first one got. */
    const bench = await pausedAtResume(PASS);
    await bench.retry(true);
    assert.match(bench.calls[2]?.prompt ?? "", /^run:plan-skill/);
  });

  test("does not count as a station visit", async () => {
    /** Starting over is a retry, so it costs no visit either. */
    const bench = await pausedAtResume(PASS);
    const { visits } = await bench.run();
    await bench.retry(true);
    assert.deepEqual((await bench.run()).visits, visits);
  });
});

describe("a step that breaks again", () => {
  test("pauses the run again", async () => {
    /** A retry that breaks leaves the run waiting for the next one. */
    const bench = await pausedAtStart(ONE, cannotStart());
    assert.equal((await bench.retry()).outcome, "paused");
  });

  test("counts the first time as one", async () => {
    /** The count includes the break it is saved with. */
    const bench = await pausedAtStart();
    assert.equal((await bench.problem()).timesInARow, 1);
  });

  test("counts every time in a row", async () => {
    /** Three breaks of the same step in a row make three. */
    const bench = await pausedAtStart(ONE, cannotStart(), cannotStart());
    await bench.retry();
    await bench.retry();
    assert.equal((await bench.problem()).timesInARow, 3);
  });

  test("counts from one when another step breaks", async () => {
    /** A session that started has got past the start step, so its death is a first. */
    const bench = await pausedAtStart(ONE, died());
    await bench.retry();
    assert.equal((await bench.problem()).timesInARow, 1);
  });

  test("counts from one again in a later station", async () => {
    /** A step that went through is not in the same row as the next station's. */
    const bench = await pausedAtStart(TWO, PASS, cannotStart());
    await bench.retry();
    assert.equal((await bench.problem()).timesInARow, 1);
  });
});

describe("ending a paused run", () => {
  test("ends it as stopped", async () => {
    /** The user can give up on a paused run. */
    const bench = await pausedAtStart();
    await bench.engine.end(bench.id);
    const { status, outcome } = await bench.run();
    assert.deepEqual([status, outcome], ["ended", "stopped"]);
  });
});

describe("a retry or answer that is refused", () => {
  test("refuses to retry a run that does not exist", async () => {
    /** An unknown id names no paused run. */
    const { engine, runners } = new Bench({ fake: [] });
    await assert.rejects(engine.retry({ id: "ghost", startOver: false, runners }), NoPausedRunError);
  });

  test("refuses to retry a halted run", async () => {
    /** A question takes an answer, never a retry. */
    const bench = new Bench({ fake: [ASK] });
    await bench.start(ONE);
    await assert.rejects(bench.retry(), NoPausedRunError);
  });

  test("refuses to retry a run that has ended", async () => {
    /** An ended run stays ended. */
    const bench = new Bench({ fake: [PASS] });
    await bench.start(ONE);
    await assert.rejects(bench.retry(), NoPausedRunError);
  });

  test("refuses the second of two retries at once", async () => {
    /** One problem gets one retry, so the step never runs twice side by side. */
    const bench = await pausedAtStart(ONE, PASS, PASS);
    const both = await Promise.allSettled([bench.retry(), bench.retry()]);
    const refusals = both.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(refusals.map((reason) => reason instanceof NoPausedRunError), [true]);
  });

  test("refuses to answer a paused run", async () => {
    /** A problem takes a retry, never an answer. */
    const bench = await pausedAtStart();
    await assert.rejects(bench.answer("postgres"), NoHaltedRunError);
  });

  test("refuses a retry when a station's runner is missing", async () => {
    /** The runner table is checked before the run moves. */
    const bench = await pausedAtStart();
    await assert.rejects(bench.engine.retry({ id: bench.id, startOver: false, runners: {} }), UnknownRunnerError);
  });

  test("refuses a retry when a CI validator's module is missing", async () => {
    /** An engine without the module can't judge the run's stations. */
    const bench = await pausedAtStart();
    bench.engine = new Engine(bench.host, {});
    await assert.rejects(bench.retry(), UnknownVersionControlError);
  });
});

// ---------------------------------------------------------------------------
// The Claude runner
// ---------------------------------------------------------------------------

const SESSION = "0ea63afd-ede6-487f-b1d2-c303b1d2e7a4";
const OPENING = JSON.stringify({ type: "system", subtype: "init", cwd: "/work/repo", session_id: SESSION });
const CRASH = "FATAL ERROR: out of memory";

/** The message a session closes with. */
function closing(fields: Record<string, unknown>): string {
  const usual = { type: "result", subtype: "success", is_error: false, api_error_status: null, permission_denials: [] };
  return JSON.stringify({ ...usual, session_id: SESSION, result: "", ...fields });
}

const crashed: Script = { lines: [OPENING, CRASH], exit: 134 };
const unreadable: Script = { lines: [OPENING, closing({ structured_output: { result: "done" } })], exit: 0 };
const overBudget: Script = {
  lines: [
    OPENING,
    closing({
      subtype: "error_max_budget_usd",
      is_error: true,
      errors: ["Reached maximum budget ($5)"],
      permission_denials: [{ tool_name: "Bash", tool_use_id: "t0", tool_input: { command: "curl a.example" } }],
    }),
  ],
  exit: 1,
};

/** Run or resume a Claude session that plays the script, and give back the error it dies with. */
async function deathOf(script: Script, kind: "run" | "resume" = "run"): Promise<SessionDiedError> {
  const host = new FakeHost();
  host.scripts.push(script);
  const runner: Runner = claudeRunner({ allow: [], deny: [], extraFolders: [], budget: undefined })(host);
  const request = { prompt: "Do it.", model: "sonnet", allow: [], commands: [], agentHooks: [] };
  const going = kind === "run" ? runner.run(request) : runner.resume({ ...request, sessionId: SESSION });
  const outcome: unknown = await going.catch((error: unknown) => error);
  assert.ok(outcome instanceof SessionDiedError, "expected the session to die");
  return outcome;
}

describe("a Claude session that ends without a readable report", () => {
  test("dies with its session id when it crashes", async () => {
    /** The id is what a retry resumes. */
    assert.equal((await deathOf(crashed)).sessionId, SESSION);
  });

  test("dies with what it printed", async () => {
    /** The main agent sees why the session crashed. */
    assert.equal((await deathOf(crashed)).printed, CRASH);
  });

  test("dies when its report cannot be read", async () => {
    /** A final message outside the report schema is no outcome. */
    await deathOf(unreadable);
  });

  test("dies when it runs out of budget", async () => {
    /** A spent budget is a practical problem, not the station's question. */
    await deathOf(overBudget);
  });

  test("dies with the calls it was refused", async () => {
    /** Denied calls are not lost with the session. */
    assert.deepEqual((await deathOf(overBudget)).denied, [DENIED]);
  });

  test("dies when a resumed session crashes", async () => {
    /** A resumed session that dies can be resumed once more. */
    assert.equal((await deathOf(crashed, "resume")).sessionId, SESSION);
  });
});

// ---------------------------------------------------------------------------
// What the pane says about a paused run
// ---------------------------------------------------------------------------

/** A run paused on this step. */
function pausedOn(step: ProblemStep): RunSnapshot {
  return {
    id: "run-1",
    machine: ONE,
    inputs: {},
    status: "paused",
    current: "plan",
    enteredAt: 0,
    stations: { plan: "paused" },
    visits: { plan: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: { station: "plan", step, printed: PRINTED, timesInARow: 1 },
    outcome: undefined,
    session: undefined,
    denied: {},
  };
}

describe("the pane's view of a paused run", () => {
  test("names the station", () => {
    /** The user sees where the run stands. */
    assert.equal(problemView(pausedOn("start")).station, "plan");
  });

  test("shows what was printed", () => {
    /** The user sees the problem itself. */
    assert.equal(problemView(pausedOn("start")).printed, PRINTED);
  });

  test("says what broke in different words for each step", () => {
    /** The four steps read as four different problems. */
    const steps: ProblemStep[] = ["start", "resume", "session", "validators"];
    assert.equal(new Set(steps.map((step) => problemView(pausedOn(step)).summary)).size, 4);
  });

  test("offers starting over when the session cannot be resumed", () => {
    /** With the session gone, a new one may be the only way on. */
    assert.equal(problemView(pausedOn("resume")).offersStartOver, true);
  });

  for (const step of ["start", "session", "validators"] as const) {
    test(`does not offer starting over on the ${step} step`, () => {
      /** Repeating the step loses no work, so there is nothing to agree to. */
      assert.equal(problemView(pausedOn(step)).offersStartOver, false);
    });
  }
});
