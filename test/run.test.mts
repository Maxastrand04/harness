import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import type { Host, HostProcess, ProcessEnvironment } from "../host/host.ts";
import type { AgentHook, HarnessHook, HarnessHookEntry, Outcome, StateMachine, StationDefinition } from "../engine/machine.ts";
import type { RunProblem, RunSnapshot, RunStatus } from "../engine/snapshot.ts";
import type {
  DeniedCall,
  ResumeRequest,
  RunnerTable,
  StationReport,
  StationRequest,
} from "../runner/runner.ts";
import { Engine } from "../engine/run.ts";
import type { ActiveRun, RunEnd } from "../engine/run.ts";
import type { Rejection, Verdict } from "../engine/handler.ts";
import { RESUME } from "../engine/machine.ts";
import { HARNESS_RULES } from "../engine/prompt.ts";
import { InputNameClashError } from "../engine/errors/input-name-clash.ts";
import { InvalidInputNameError } from "../engine/errors/invalid-input-name.ts";
import { MissingInputError } from "../engine/errors/missing-input.ts";
import { NoHaltedRunError } from "../engine/errors/no-halted-run.ts";
import { NoPausedRunError } from "../engine/errors/no-paused-run.ts";
import { NoUnfinishedRunError } from "../engine/errors/no-unfinished-run.ts";
import { RunInProgressError } from "../engine/errors/run-in-progress.ts";
import { UnknownAgentHookError } from "../engine/errors/unknown-agent-hook.ts";
import { UnknownHarnessHookError } from "../engine/errors/unknown-harness-hook.ts";
import { UnknownInputError } from "../engine/errors/unknown-input.ts";
import { UnknownRunnerError } from "../engine/errors/unknown-runner.ts";
import { UnknownStationError } from "../engine/errors/unknown-station.ts";
import { UnknownValidatorError } from "../engine/errors/unknown-validator.ts";
import { UnknownVersionControlError } from "../engine/errors/unknown-version-control.ts";
import { SessionDiedError } from "../runner/errors/session-died.ts";
import { SessionFailedError } from "../runner/errors/session-failed.ts";
import { NoBranchError } from "../vc/errors/no-branch.ts";
import type { VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

/** What every failing command prints, which no prompt may hold. */
const PRINTED = "AssertionError: 41 is not 42";
/** What a host that cannot save says. */
const SAVE_ERROR = "disk full";

/** A promise a test resolves by hand. */
interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

/** Let everything that can move on without outside help do so. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await turn();
}

/** A process that runs until it is stopped. */
interface LongProcess extends HostProcess {
  stopped: boolean;
  alive: boolean;
}

function ended(text: string, exit: number): HostProcess {
  return {
    output: (async function* () {
      yield text;
    })(),
    exited: Promise.resolve(exit),
    stop() {},
  };
}

type Variables = Readonly<Record<string, string>>;

/** A process the fake host started, with the environment it really got. */
interface StartedProcess {
  readonly command: string;
  readonly args: readonly string[];
  readonly variables: Variables;
}

/** One shell command the fake host ran, with the run statuses saved before it and a handle to release it. */
interface ShellRun {
  readonly script: string;
  readonly savedBefore: readonly RunStatus[];
  stopped: boolean;
  release(): void;
}

/** What a shell command exits with, given the environment it runs in. */
type Shell = (script: string, variables: Variables) => number;

class FakeHost implements Host {
  /** Every shell command run, in order. */
  readonly commands: string[] = [];
  /** Every shell command and (when wired up) session, in the order they started. */
  readonly log: string[] = [];
  /** Every process started, with its arguments and merged environment. */
  readonly started: StartedProcess[] = [];
  /** Every shell command run, with its lifecycle state and pre-start snapshot statuses. */
  readonly shells: ShellRun[] = [];
  /** What a command exits with, one per time it runs, the last one repeating. A command with no entry exits 0. */
  readonly exits = new Map<string, number[]>();
  /** What a command prints. A command with no entry prints nothing on 0 and `PRINTED` on non-zero. */
  readonly prints = new Map<string, string>();
  /** Shell commands that stay running until released or stopped. */
  readonly held = new Set<string>();
  readonly snapshots = new Map<string, RunSnapshot>();
  readonly saves: RunSnapshot[] = [];
  readonly progress: RunSnapshot[] = [];
  readonly processes: LongProcess[] = [];
  /** The environment of the program the host runs in. */
  surrounding: Variables = {};
  /** When set, decides each shell command's exit code from its script and environment. */
  shell: Shell | undefined = undefined;
  /** When true, every `sh` process stays running until stopped. */
  shellStaysRunning = false;
  /** What git prints, or `undefined` when the folder has none. */
  git: string | undefined = undefined;
  /** Holds a stopped process back from exiting until it opens. */
  exitGate: Promise<void> = Promise.resolve();
  /** When true, `wait` never resolves on its own. */
  waitHangs = false;
  /** The time `now()` reports. */
  currentTime = 0;
  progressFails = false;
  /** Which snapshots the host fails to save. */
  saveFails: (snapshot: RunSnapshot) => boolean = () => false;
  /** Holds back the save of a snapshot until the promise it gives resolves. */
  saveWaits: (snapshot: RunSnapshot) => Promise<void> | undefined = () => undefined;

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    if (this.saveFails(snapshot)) throw new Error(SAVE_ERROR);
    await this.saveWaits(snapshot);
    this.snapshots.set(snapshot.id, structuredClone(snapshot));
    this.saves.push(structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    const snapshot = this.snapshots.get(id);
    return snapshot === undefined ? undefined : structuredClone(snapshot);
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    const unfinished = [...this.snapshots.values()].find(({ status }) => status !== "ended");
    return unfinished === undefined ? undefined : structuredClone(unfinished);
  }

  async sendProgress(snapshot: RunSnapshot): Promise<void> {
    if (this.progressFails) throw new Error("pane is gone");
    this.progress.push(structuredClone(snapshot));
  }

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }

  startProcess(command: string, args: readonly string[], environment: ProcessEnvironment = {}): HostProcess {
    const merged = Object.entries({ ...this.surrounding, ...environment });
    const variables = Object.fromEntries(merged.filter((entry): entry is [string, string] => entry[1] !== undefined));
    this.started.push({ command, args: [...args], variables });
    if (command === "git") return ended(this.git ?? "git: command not found", this.git === undefined ? 127 : 0);
    if (command === "agent") return this.keepRunning();
    if (command === "sh" && this.shellStaysRunning) return this.keepRunning();
    const script = args[1];
    if (command !== "sh" || script === undefined) throw new Error(`the fake host cannot run "${command}"`);
    this.commands.push(script);
    this.log.push(script);
    let finish = (_code: number): void => {};
    const run: ShellRun = {
      script,
      savedBefore: this.saves.map(({ status }) => status),
      stopped: false,
      release: () => finish(0),
    };
    this.shells.push(run);
    const exit =
      this.shell !== undefined
        ? this.shell(script, variables)
        : (() => {
            const exits = this.exits.get(script) ?? [0];
            return (exits.length > 1 ? exits.shift() : exits[0]) ?? 0;
          })();
    const text = this.prints.has(script) ? (this.prints.get(script) ?? "") : exit === 0 ? "" : PRINTED;
    if (!this.held.has(script)) return ended(text, exit);
    const exited = new Promise<number>((resolve) => {
      finish = resolve;
    });
    return {
      output: (async function* () {
        if (text !== "") yield text;
        await exited;
      })(),
      exited,
      stop() {
        run.stopped = true;
        finish(143);
      },
    };
  }

  wait(): Promise<void> {
    return this.waitHangs ? new Promise(() => {}) : Promise.resolve();
  }

  async now(): Promise<number> {
    return this.currentTime;
  }

  /** The host after its program died and started again. Only what it stored is left. */
  restarted(): FakeHost {
    const host = new FakeHost();
    for (const [id, snapshot] of this.snapshots) host.snapshots.set(id, structuredClone(snapshot));
    return host;
  }

  private keepRunning(): HostProcess {
    const stopping = gate();
    const over = stopping.opened.then(() => this.exitGate);
    const process: LongProcess = {
      stopped: false,
      alive: true,
      output: (async function* () {
        await over;
      })(),
      exited: over.then(() => {
        process.alive = false;
        return 143;
      }),
      stop() {
        process.stopped = true;
        stopping.open();
      },
    };
    this.processes.push(process);
    return process;
  }
}

interface Call {
  readonly runner: string;
  readonly kind: "run" | "resume";
  readonly prompt: string;
  readonly model: string;
  readonly allow: readonly string[];
  readonly commands: readonly string[];
  readonly agentHooks: readonly AgentHook[];
  readonly sessionId: string | undefined;
}

type Reply = Omit<StationReport, "sessionId" | "denied"> & {
  readonly sessionId?: string;
  readonly denied?: readonly DeniedCall[];
};
type Step = Reply | Error | ((request: StationRequest | ResumeRequest, host: Host) => Reply | Promise<Reply>);

const pass = (denied?: readonly DeniedCall[]): Reply => ({ result: "pass", reason: "done", question: undefined, denied });
const fail = (reason: string): Reply => ({ result: "fail", reason, question: undefined });
const halt = (question: string, denied?: readonly DeniedCall[]): Reply => ({
  result: "halt",
  reason: "needs input",
  question,
  denied,
});

/** A station whose agent works until its process is stopped, and then does `after`. */
const working = (after: Step = halt("the session ended early")): Step => async (request, host) => {
  await host.startProcess("agent", []).exited;
  if (after instanceof Error) throw after;
  return typeof after === "function" ? after(request, host) : after;
};

/**
 * One scripted fake runner per name. Each run or resume takes the next step
 * from that runner's script. A new session gets the id `<runner>-<n>`, and a
 * resume reports the id it was asked for unless the step says otherwise.
 */
function fakeRunners(script: Record<string, Step[]>, log?: string[]): { runners: RunnerTable; calls: Call[] } {
  const calls: Call[] = [];
  const runners: Record<string, RunnerTable[string]> = {};
  for (const [name, steps] of Object.entries(script)) {
    const queue = [...steps];
    let sessions = 0;
    const next = async (request: StationRequest | ResumeRequest, host: Host): Promise<Reply> => {
      const step = queue.shift();
      if (step === undefined) throw new Error(`runner "${name}" ran out of scripted steps`);
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step(request, host) : step;
    };
    runners[name] = (host) => ({
      async run(request) {
        calls.push({ runner: name, kind: "run", ...request, sessionId: undefined });
        log?.push(`session ${request.model}`);
        sessions += 1;
        const sessionId = `${name}-${sessions}`;
        const reply = await next(request, host);
        return { ...reply, denied: reply.denied ?? [], sessionId: reply.sessionId ?? sessionId };
      },
      async resume(request) {
        calls.push({ runner: name, kind: "resume", ...request });
        log?.push(`resume ${request.model}`);
        const reply = await next(request, host);
        return { ...reply, denied: reply.denied ?? [], sessionId: reply.sessionId ?? request.sessionId };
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

type StationSpec = Partial<StationDefinition>;

/** A machine whose first station is the start, every station on runner `fake` and model `m1`. */
function machine(
  stations: Record<string, StationSpec>,
  defaultVisitLimit = 5,
  inputs: StateMachine["inputs"] = {},
): StateMachine {
  const names = Object.keys(stations);
  const full: Record<string, StationDefinition> = {};
  for (const name of names) {
    full[name] = { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...stations[name] };
  }
  return { name: "test-machine", start: names[0] ?? "", defaultVisitLimit, stations: full, inputs, validators: {} };
}

const ONE_STATION = { plan: {} };
const TWO_STATIONS = { plan: { next: { pass: "build" } }, build: {} };
const HUB_REQUIREMENT = "Every hub pipeline must be green, so upload your work.";

/** A table whose one version control module, `hub`, gives these verdicts in turn, repeating the last. */
function hub(...verdicts: (Verdict | Error | "wait")[]): VersionControlTable {
  const queue = verdicts.length === 0 ? [{ passed: true } as Verdict] : [...verdicts];
  return {
    hub: (host) => ({
      requirement: HUB_REQUIREMENT,
      commands: ["hub status"],
      async judge() {
        const verdict = queue.length > 1 ? queue.shift() : queue[0];
        if (verdict === "wait") {
          await host.wait(1000);
          return { passed: true };
        }
        if (verdict instanceof Error) throw verdict;
        return verdict ?? { passed: true };
      },
    }),
  };
}

function start(
  engine: Engine,
  m: StateMachine,
  runners: RunnerTable,
  inputs: Record<string, string> = {},
): Promise<ActiveRun> {
  return engine.start({ machine: m, inputs, runners });
}

/** Start a run and wait until it ends or halts. */
async function runToStop(
  m: StateMachine,
  host: FakeHost,
  runners: RunnerTable,
  inputs: Record<string, string> = {},
  versionControls: VersionControlTable = hub(),
): Promise<RunEnd & { readonly id: string }> {
  const active = await start(new Engine(host, versionControls), m, runners, inputs);
  return { id: active.id, ...(await active.finished) };
}

function answer(
  engine: Engine,
  id: string,
  text: string,
  runners: RunnerTable,
): Promise<ActiveRun> {
  return engine.answer({ id, answer: text, runners });
}

/** Give a halted run an answer and wait until it stops again. */
async function answerToStop(
  id: string,
  text: string,
  host: FakeHost,
  runners: RunnerTable,
  versionControls: VersionControlTable = hub(),
): Promise<RunEnd> {
  const active = await answer(new Engine(host, versionControls), id, text, runners);
  return active.finished;
}

/** Retry a paused run and wait until it stops again. */
async function retryToStop(
  id: string,
  host: FakeHost,
  runners: RunnerTable,
  startOver = false,
  versionControls: VersionControlTable = hub(),
): Promise<RunEnd> {
  const active = await new Engine(host, versionControls).retry({ id, startOver, runners });
  return active.finished;
}

/** The snapshot stored under a run's id. */
function stored(host: FakeHost, id: string): RunSnapshot {
  const snapshot = host.snapshots.get(id);
  assert.ok(snapshot, `expected a snapshot stored under "${id}"`);
  return snapshot;
}

/** Start a run and wait until its first station halts. Returns the run's id. */
async function haltedRun(
  engine: Engine,
  runners: RunnerTable,
  m: StateMachine = machine(ONE_STATION),
): Promise<string> {
  const run = await start(engine, m, runners);
  assert.equal((await run.finished).outcome, "halt");
  return run.id;
}

/** Start a run and wait until its agent's process runs. */
async function workingRun(
  engine: Engine,
  host: FakeHost,
  runners: RunnerTable,
  m: StateMachine = machine(ONE_STATION),
): Promise<ActiveRun> {
  const run = await start(engine, m, runners);
  await settle();
  assert.equal(host.processes.length, 1, "expected one live process");
  return run;
}

/** Check that a refusal is of this class and names this id. */
function names(errorClass: new (id: string) => Error & { readonly id: string }, id: string) {
  return (error: unknown): boolean => error instanceof errorClass && error.id === id;
}

// ---------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------

describe("starting a run", () => {
  test("runs to its end in a folder with no version control", async () => {
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const run = await start(new Engine(new FakeHost(), {}), machine(TWO_STATIONS), runners);
    assert.deepEqual(await run.finished, { outcome: "pass", station: "build", question: undefined });
  });

  test("hands over the id while the first station still works", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [working()] });
    const run = await start(new Engine(host, hub()), machine(ONE_STATION), runners);
    assert.equal(stored(host, run.id).status, "running");
  });

  test("gives every run an id of its own", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const first = await start(engine, machine(ONE_STATION), runners);
    await first.finished;
    const second = await start(engine, machine(ONE_STATION), runners);
    assert.notEqual(first.id, second.id);
  });

  test("stores every transition under the run's id", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const run = await start(new Engine(host, hub()), machine(TWO_STATIONS), runners);
    await run.finished;
    assert.deepEqual(
      host.saves.map(({ id, current, status }) => [id, current, status]),
      [
        [run.id, "plan", "running"],
        [run.id, "build", "running"],
        [run.id, "build", "ended"],
      ],
    );
  });

  test("names the run by its id in every progress update", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const run = await start(new Engine(host, hub()), machine(ONE_STATION), runners);
    await run.finished;
    assert.deepEqual(host.progress.map(({ id }) => id), [run.id, run.id]);
  });

  test("the first snapshot saved names the start station as current", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(host.saves[0]?.current, "plan");
  });

  test("the first snapshot saved marks the start station as running", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(host.saves[0]?.stations["plan"], "running");
  });

  test("the start station runs on its runner with its model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine({ plan: { model: "big" } }), host, runners);
    assert.deepEqual(calls.map((c) => [c.runner, c.kind, c.model]), [["fake", "run", "big"]]);
  });

  test("the prompt names the station's skill", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine({ plan: { skill: "architect-ticket" } }), host, runners);
    assert.match(calls[0]?.prompt ?? "", /architect-ticket/);
  });

  test("the prompt opens with the skill call as the station's runner spells it", async () => {
    /** Each runner starts skills its own way, so the engine takes the spelling from it. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(calls[0]?.prompt.split("\n")[0], "run:plan-skill");
  });

  test("the option lines follow the skill call in config order, before the inputs and rules", async () => {
    /** The options are the skill call's arguments, so nothing may come between them. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine({ plan: { options: ["Option: orchestrated", "Option: brief"] } }, 5, { ticket: { required: true } });
    await runToStop(m, host, runners, { ticket: "#42" });
    const opening = "run:plan-skill\nOption: orchestrated\nOption: brief\n\nInputs:";
    assert.equal(calls[0]?.prompt.slice(0, opening.length), opening);
  });

  test("a station with no option lines gets the skill call and no options", async () => {
    /** The block after the call is the rules, with nothing in between. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine(ONE_STATION), host, runners);
    assert.deepEqual(calls[0]?.prompt.split("\n").slice(0, 3), ["run:plan-skill", "", "Rules:"]);
  });

  test("a station entered again in a new session gets the same skill call and option lines", async () => {
    /** A new session has loaded nothing, so it needs the whole opening again. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("broken"), pass()] });
    const m = machine({ build: { options: ["Option: orchestrated"], next: { fail: "build" } } });
    await runToStop(m, host, runners);
    const openings = calls.map((call) => call.prompt.split("\n\n")[0]);
    assert.deepEqual(openings, Array(2).fill("run:build-skill\nOption: orchestrated"));
  });

  test("a resumed session gets only the new message", async () => {
    /** Its skill is already loaded, so neither the call nor the options are sent again. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const { id } = await runToStop(machine({ plan: { options: ["Option: orchestrated"] } }), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.deepEqual(
      [calls[0]?.prompt.split("\n\n")[0], calls[1]?.prompt],
      ["run:plan-skill\nOption: orchestrated", "postgres"],
    );
  });

  test("the prompt holds the first input's value", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { ticket: { required: true }, level: { required: true } });
    await runToStop(m, host, runners, { ticket: "#42", level: "medium" });
    assert.match(calls[0]?.prompt ?? "", /#42/);
  });

  test("the prompt holds a later input's value", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { ticket: { required: true }, level: { required: true } });
    await runToStop(m, host, runners, { ticket: "#42", level: "medium" });
    assert.match(calls[0]?.prompt ?? "", /medium/);
  });

  test("the prompt has no inputs section when the run has no inputs", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine(ONE_STATION), host, runners);
    assert.doesNotMatch(calls[0]?.prompt ?? "", /Inputs/);
  });

  test("the runner gets the station's allow-list additions", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine({ plan: { allow: ["Bash(npm test)"] } }), host, runners);
    assert.deepEqual(calls[0]?.allow, ["Bash(npm test)"]);
  });

  test("the snapshot records the session id the runner reported", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(stored(host, id).session?.id, "fake-1");
  });

  test("is allowed once the folder's earlier run has ended", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [fail("red"), pass()] });
    await (await start(engine, machine(ONE_STATION), runners)).finished;
    const run = await start(engine, machine(ONE_STATION), runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("a pass", () => {
  test("moves the run to the station the pass transition names", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(machine(TWO_STATIONS), host, runners);
    assert.match(calls[1]?.prompt ?? "", /build-skill/);
  });

  test("saves a snapshot with the next station current and running", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(machine(TWO_STATIONS), host, runners);
    assert.ok(host.saves.some((s) => s.current === "build" && s.stations["build"] === "running"));
  });

  test("sends a progress update once the run moves to the next station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(machine(TWO_STATIONS), host, runners);
    assert.ok(host.progress.some((s) => s.current === "build"));
  });

  test("while a station runs, the stored snapshot names it as current", async () => {
    const host = new FakeHost();
    let seen: string | undefined;
    const { runners } = fakeRunners({
      fake: [
        pass(),
        async () => {
          seen = (await host.loadUnfinished())?.current;
          return pass();
        },
      ],
    });
    await runToStop(machine(TWO_STATIONS), host, runners);
    assert.equal(seen, "build");
  });

  test("does not carry an earlier failure's reason past it", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("missing null check"), pass(), pass()] });
    const m = machine({ review: { next: { fail: "fix" } }, fix: { next: { pass: "ship" } }, ship: {} });
    await runToStop(m, host, runners);
    assert.doesNotMatch(calls[2]?.prompt ?? "", /missing null check/);
  });
});

describe("a fail", () => {
  test("moves the run to the station the fail transition names", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("tests red"), pass()] });
    await runToStop(machine({ review: { next: { fail: "fix" } }, fix: {} }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /fix-skill/);
  });

  test("puts the failing station's reason into the next station's prompt", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("missing null check in parse"), pass()] });
    await runToStop(machine({ review: { next: { fail: "fix" } }, fix: {} }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /missing null check in parse/);
  });
});

describe("a halt", () => {
  test("reports the question when a station halts", async () => {
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    const run = await start(new Engine(new FakeHost(), hub()), machine(ONE_STATION), runners);
    assert.deepEqual(await run.finished, { outcome: "halt", station: "plan", question: "which db?" });
  });

  test("runs no further station", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await runToStop(machine(TWO_STATIONS), host, runners);
    assert.equal(calls.length, 1);
  });

  test("saves the snapshot as halted", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(stored(host, id).status, "halted");
  });

  test("saves the question in the snapshot", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(stored(host, id).question, "which db?");
  });

  test("asks with the reason when the station gave no question", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [{ result: "halt", reason: "no database set", question: undefined }] });
    const end = await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(end.question, "no database set");
  });

  test("sends the question in a progress update", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(host.progress.at(-1)?.question, "which db?");
  });
});

// ---------------------------------------------------------------------------
// Answering
// ---------------------------------------------------------------------------

describe("answering a halted run", () => {
  test("sends the answer into the session that asked", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    await (await answer(engine, id, "postgres", runners)).finished;
    const last = calls.at(-1);
    assert.deepEqual([last?.kind, last?.prompt, last?.sessionId], ["resume", "postgres", "fake-1"]);
  });

  test("drives the run on to its end", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass(), pass()] });
    const id = await haltedRun(engine, runners, machine(TWO_STATIONS));
    const run = await answer(engine, id, "postgres", runners);
    assert.deepEqual(await run.finished, { outcome: "pass", station: "build", question: undefined });
  });

  test("keeps the run's id", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    assert.equal((await answer(engine, id, "postgres", runners)).id, id);
  });

  test("returns while the station works again", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), working()] });
    const id = await haltedRun(engine, runners);
    await answer(engine, id, "postgres", runners);
    assert.equal(stored(host, id).status, "running");
  });

  test("works again when the run halts a second time", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), halt("which port?"), pass()] });
    const id = await haltedRun(engine, runners);
    await (await answer(engine, id, "postgres", runners)).finished;
    const run = await answer(engine, id, "5432", runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("works after the host restarted", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(new Engine(host, hub()), runners);
    const run = await answer(new Engine(host, hub()), id, "postgres", runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("works after the user committed by hand during the halt", async () => {
    const host = new FakeHost();
    host.git = "commit-before";
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    host.git = "commit-by-hand";
    const run = await answer(engine, id, "postgres", runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("records every answer under the station that asked, oldest first", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), halt("which version?"), halt("sure?")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await answerToStop(id, "postgres", host, runners);
    await answerToStop(id, "17", host, runners);
    assert.deepEqual(stored(host, id).answers["plan"], [
      { question: "which db?", answer: "postgres" },
      { question: "which version?", answer: "17" },
    ]);
  });

  test("resumes on the runner and model the halted session ran on", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({
      fake: [fail("broken"), pass()],
      strong: [halt("which db?"), pass()],
    });
    const m = machine({
      build: { rerunRunner: "strong", rerunModel: "m2", next: { fail: "fix" } },
      fix: { next: { pass: "build" } },
    });
    const { id } = await runToStop(m, host, runners);
    await answerToStop(id, "postgres", host, runners);
    const resume = calls.find((c) => c.kind === "resume");
    assert.deepEqual([resume?.runner, resume?.model, resume?.sessionId], ["strong", "m2", "strong-1"]);
  });

  test("resumes with the station's allow-list additions", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const { id } = await runToStop(machine({ plan: { allow: ["Bash(npm test)"] } }), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.deepEqual(calls[1]?.allow, ["Bash(npm test)"]);
  });
});

describe("refusing an answer", () => {
  test("names an id no run has", async () => {
    const engine = new Engine(new FakeHost(), hub());
    await assert.rejects(answer(engine, "ghost", "postgres", fakeRunners({}).runners), names(NoHaltedRunError, "ghost"));
  });

  test("names an empty id", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await haltedRun(engine, runners);
    await assert.rejects(answer(engine, "", "postgres", runners), names(NoHaltedRunError, ""));
  });

  test("when the run has ended", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [pass()] });
    const run = await start(engine, machine(ONE_STATION), runners);
    await run.finished;
    await assert.rejects(answer(engine, run.id, "postgres", runners), names(NoHaltedRunError, run.id));
  });

  test("when the run's station is working", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [working()] });
    const { id } = await workingRun(engine, host, runners);
    await assert.rejects(answer(engine, id, "postgres", runners), names(NoHaltedRunError, id));
  });

  test("when the user ended the halted run", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    await engine.end(id);
    await assert.rejects(answer(engine, id, "postgres", runners), names(NoHaltedRunError, id));
  });

  test("lets only one of two answers at the same moment through", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), working(), working()] });
    const id = await haltedRun(engine, runners);
    const answers = await Promise.allSettled([
      answer(engine, id, "postgres", runners),
      answer(engine, id, "mysql", runners),
    ]);
    const refusals = answers.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(refusals.map((error) => error instanceof NoHaltedRunError), [true]);
  });

  test("when the runner table lacks a station's runner", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const id = await haltedRun(engine, fakeRunners({ fake: [halt("which db?")] }).runners);
    await assert.rejects(answer(engine, id, "postgres", {}), UnknownRunnerError);
  });

  test("when the version control table lacks a CI validator's module", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(new Engine(host, hub()), runners, validated(ONE_STATION));
    await assert.rejects(answer(new Engine(host, {}), id, "postgres", runners), UnknownVersionControlError);
  });

  test("leaves the run waiting for its answer", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    await answer(engine, id, "postgres", {}).catch(() => {});
    const run = await answer(engine, id, "postgres", runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

// ---------------------------------------------------------------------------
// Ending
// ---------------------------------------------------------------------------

describe("ending a halted run", () => {
  test("saves it as stopped", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const id = await haltedRun(engine, fakeRunners({ fake: [halt("which db?")] }).runners);
    await engine.end(id);
    assert.deepEqual([stored(host, id).status, stored(host, id).outcome], ["ended", "stopped"]);
  });

  test("leaves no question waiting", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const id = await haltedRun(engine, fakeRunners({ fake: [halt("which db?")] }).runners);
    await engine.end(id);
    assert.equal(stored(host, id).question, undefined);
  });

  test("keeps the station's own halt", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const id = await haltedRun(engine, fakeRunners({ fake: [halt("which db?")] }).runners);
    await engine.end(id);
    assert.equal(stored(host, id).stations["plan"], "halt");
  });

  test("frees the folder for a new run", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    await engine.end(await haltedRun(engine, runners));
    const run = await start(engine, machine(ONE_STATION), runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("sends a progress update", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const id = await haltedRun(engine, fakeRunners({ fake: [halt("which db?")] }).runners);
    await engine.end(id);
    assert.deepEqual([host.progress.at(-1)?.id, host.progress.at(-1)?.outcome], [id, "stopped"]);
  });
});

describe("ending a run whose station is working", () => {
  test("stops the station's process", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    await engine.end(id);
    assert.equal(host.processes[0]?.stopped, true);
  });

  test("stops the station of a run that was answered", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), working()] });
    const id = await haltedRun(engine, runners);
    await answer(engine, id, "postgres", runners);
    await settle();
    await engine.end(id);
    assert.equal(host.processes[0]?.stopped, true);
  });

  test("tells whoever started the run that it was stopped", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const run = await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    await engine.end(run.id);
    assert.deepEqual(await run.finished, { outcome: "stopped", station: "plan", question: undefined });
  });

  test("waits until the process has exited", async () => {
    const host = new FakeHost();
    const exit = gate();
    host.exitGate = exit.opened;
    const engine = new Engine(host, hub());
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    let ended = false;
    const ending = engine.end(id).then(() => {
      ended = true;
    });
    await settle();
    const endedEarly = ended;
    exit.open();
    await ending;
    assert.equal(endedEarly, false);
  });

  test("marks the cut-off station as stopped", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    await engine.end(id);
    assert.equal(stored(host, id).stations["plan"], "stopped");
  });

  test("keeps the run stopped when the cut-off session still reports", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [working(halt("the session ended early"))] }).runners);
    await engine.end(id);
    await settle();
    assert.equal(stored(host, id).outcome, "stopped");
  });

  test("keeps the run stopped when the cut-off session fails", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [working(new Error("the process was killed"))] }).runners);
    await engine.end(id);
    await settle();
    assert.equal(stored(host, id).outcome, "stopped");
  });

  test("starts no further station", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners, calls } = fakeRunners({ fake: [working(pass()), pass()] });
    const { id } = await workingRun(engine, host, runners, machine(TWO_STATIONS));
    await engine.end(id);
    await settle();
    assert.equal(calls.length, 1);
  });

  test("leaves no process behind when the station was about to start one", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const ready = gate();
    const late: Step = async (request, onHost) => {
      await ready.opened;
      return (working() as (r: StationRequest | ResumeRequest, h: Host) => Promise<Reply>)(request, onHost);
    };
    const run = await start(engine, machine(ONE_STATION), fakeRunners({ fake: [late] }).runners);
    await settle();
    const ending = engine.end(run.id);
    ready.open();
    await ending;
    await settle();
    assert.equal(host.processes.filter(({ alive }) => alive).length, 0);
  });

  test("frees the folder for a new run", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [working(), pass()] });
    const { id } = await workingRun(engine, host, runners);
    await engine.end(id);
    const run = await start(engine, machine(ONE_STATION), runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("ending a run whose validators are working", () => {
  test("stops the validator's command", async () => {
    const host = new FakeHost();
    host.shellStaysRunning = true;
    const engine = new Engine(host, hub());
    const m = validated({ plan: { validators: ["unit-checks"] } });
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [pass()] }).runners, m);
    await engine.end(id);
    assert.equal(host.processes[0]?.stopped, true);
  });

  test("does not wait for CI checks that never appear", async () => {
    const host = new FakeHost();
    host.waitHangs = true;
    const engine = new Engine(host, hub("wait"));
    const m = validated({ plan: { validators: ["pipeline"] } });
    const run = await start(engine, m, fakeRunners({ fake: [pass()] }).runners);
    await settle();
    await engine.end(run.id);
    assert.equal((await run.finished).outcome, "stopped");
  });
});

describe("ending a run while the host still saves its last move", () => {
  /** End a run whose save of the matching snapshot finishes only after the end was asked for. */
  async function endDuringSave(
    host: FakeHost,
    m: StateMachine,
    runners: RunnerTable,
    held: (snapshot: RunSnapshot) => boolean,
  ): Promise<{ readonly run: ActiveRun; readonly ending: PromiseSettledResult<void> }> {
    const saved = gate();
    host.saveWaits = (snapshot) => (held(snapshot) ? saved.opened : undefined);
    const engine = new Engine(host, hub());
    const run = await start(engine, m, runners);
    await settle();
    const ending = Promise.allSettled([engine.end(run.id)]);
    await settle();
    saved.open();
    const [result] = await ending;
    await settle();
    return { run, ending: result };
  }

  test("keeps the run stopped when it was halting", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    const { run } = await endDuringSave(host, machine(ONE_STATION), runners, ({ status }) => status === "halted");
    assert.equal(stored(host, run.id).outcome, "stopped");
  });

  test("keeps the run stopped when it was moving to its next station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const moving = ({ current, status }: RunSnapshot): boolean => current === "build" && status === "running";
    const { run } = await endDuringSave(host, machine(TWO_STATIONS), runners, moving);
    assert.equal(stored(host, run.id).outcome, "stopped");
  });

  test("is refused when the run was ending by itself", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const { run, ending } = await endDuringSave(host, machine(ONE_STATION), runners, ({ outcome }) => outcome === "pass");
    assert.ok(ending.status === "rejected" && names(NoUnfinishedRunError, run.id)(ending.reason));
  });
});

describe("ending a run whose process died with the host", () => {
  test("saves it as stopped", async () => {
    const host = new FakeHost();
    const { id } = await workingRun(new Engine(host, hub()), host, fakeRunners({ fake: [working()] }).runners);
    await new Engine(host, hub()).end(id);
    assert.deepEqual([stored(host, id).status, stored(host, id).outcome], ["ended", "stopped"]);
  });

  test("frees the folder for a new run", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [working(), pass()] });
    const { id } = await workingRun(new Engine(host, hub()), host, runners);
    const restarted = new Engine(host, hub());
    await restarted.end(id);
    const run = await start(restarted, machine(ONE_STATION), runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("refusing to end a run", () => {
  test("names an id no run has", async () => {
    const engine = new Engine(new FakeHost(), hub());
    await assert.rejects(engine.end("ghost"), names(NoUnfinishedRunError, "ghost"));
  });

  test("when the run ended by itself", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const run = await start(engine, machine(ONE_STATION), fakeRunners({ fake: [pass()] }).runners);
    await run.finished;
    await assert.rejects(engine.end(run.id), names(NoUnfinishedRunError, run.id));
  });

  test("when the user already ended it", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const id = await haltedRun(engine, fakeRunners({ fake: [halt("which db?")] }).runners);
    await engine.end(id);
    await assert.rejects(engine.end(id), names(NoUnfinishedRunError, id));
  });

  test("lets only one of two ends at the same moment through", async () => {
    const host = new FakeHost();
    const exit = gate();
    host.exitGate = exit.opened;
    const engine = new Engine(host, hub());
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    const first = engine.end(id);
    const second = engine.end(id);
    exit.open();
    const results = await Promise.allSettled([first, second]);
    const refusals = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(refusals.map(names(NoUnfinishedRunError, id)), [true]);
  });

  test("leaves the folder's working run alone", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    await engine.end("ghost").catch(() => {});
    assert.equal(host.processes[0]?.stopped, false);
  });
});

describe("an answer and an end at the same moment", () => {
  test("refuses the answer when the end came first", async () => {
    /** A run the user ended is not brought back by an answer that overlaps the end. */
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    const [, answered] = await Promise.allSettled([engine.end(id), answer(engine, id, "postgres", runners)]);
    assert.ok(answered.status === "rejected" && answered.reason instanceof NoHaltedRunError);
  });

  test("does not resume the session when the end came first", async () => {
    /** The agent of an ended run does not go back to work. */
    const engine = new Engine(new FakeHost(), hub());
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    await Promise.allSettled([engine.end(id), answer(engine, id, "postgres", runners)]);
    await settle();
    assert.deepEqual(calls.map(({ kind }) => kind), ["run"]);
  });

  test("leaves the run stopped when the answer came first", async () => {
    /** An end that overlaps an answer stops the run the answer continued. */
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), working()] });
    const id = await haltedRun(engine, runners);
    await Promise.allSettled([answer(engine, id, "postgres", runners), engine.end(id)]);
    await settle();
    assert.equal(stored(host, id).outcome, "stopped");
  });

  test("leaves no process behind when the answer came first", async () => {
    /** The session the answer resumed does not outlive the end. */
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), working()] });
    const id = await haltedRun(engine, runners);
    await Promise.allSettled([answer(engine, id, "postgres", runners), engine.end(id)]);
    await settle();
    assert.equal(host.processes.filter(({ alive }) => alive).length, 0);
  });
});

describe("a snapshot the host cannot save", () => {
  test("does not hold the folder when it is a new run's first", async () => {
    /** Once saving works again, a new run can start. */
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [pass()] });
    host.saveFails = () => true;
    await start(engine, machine(ONE_STATION), runners).catch(() => {});
    host.saveFails = () => false;
    const run = await start(engine, machine(ONE_STATION), runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("leaves the run waiting when it is an answer's first", async () => {
    /** Once saving works again, the same question can be answered. */
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    host.saveFails = () => true;
    await answer(engine, id, "postgres", runners).catch(() => {});
    host.saveFails = () => false;
    const run = await answer(engine, id, "postgres", runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("fails the promise of where the run stops when it is a later one", async () => {
    /** Whoever started the run hears that it broke off, and why. */
    const host = new FakeHost();
    host.saveFails = ({ status }) => status === "ended";
    const { runners } = fakeRunners({ fake: [pass()] });
    const run = await start(new Engine(host, hub()), machine(ONE_STATION), runners);
    const ending = await Promise.race([run.finished.catch((error: unknown) => error), settle()]);
    assert.ok(ending instanceof Error && ending.message === SAVE_ERROR);
  });

  test("leaves the run to be ended by its id when it is a later one", async () => {
    /** The stored run still says running, and ending it frees the folder. */
    const host = new FakeHost();
    host.saveFails = ({ status }) => status === "ended";
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const { id } = await start(engine, machine(ONE_STATION), runners);
    await settle();
    host.saveFails = () => false;
    await engine.end(id);
    const run = await start(engine, machine(ONE_STATION), runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("lets the user end the run again when it is the end's own", async () => {
    /** An end that could not be saved is not the last chance to free the folder. */
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { id } = await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    host.saveFails = () => true;
    await engine.end(id).catch(() => {});
    host.saveFails = () => false;
    await engine.end(id);
    assert.equal(stored(host, id).outcome, "stopped");
  });

  test("still tells whoever started the run it was stopped when it is the end's own", async () => {
    /** The station is stopped even though the host could not write that down. */
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const run = await workingRun(engine, host, fakeRunners({ fake: [working()] }).runners);
    host.saveFails = () => true;
    await engine.end(run.id).catch(() => {});
    const ending = await Promise.race([run.finished, settle()]);
    assert.equal(ending?.outcome, "stopped");
  });
});

describe("a resume the runner cannot continue", () => {
  test("pauses the run when the resume throws", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), new Error("No conversation found")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    const end = await answerToStop(id, "postgres", host, runners);
    assert.deepEqual([end.outcome, end.station], ["paused", "plan"]);
  });

  test("pauses the run when the resume reports a different session id", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), { ...pass(), sessionId: "fresh-session" }] });
    const { id } = await runToStop(machine(TWO_STATIONS), host, runners);
    const end = await answerToStop(id, "postgres", host, runners);
    assert.deepEqual([end.outcome, end.station], ["paused", "plan"]);
  });

  test("the problem for a resume that throws carries the error's message", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), new Error("No conversation found")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.match(stored(host, id).problem?.printed ?? "", /No conversation found/);
  });

  test("the problem for a resume with a different session id says so", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), { ...pass(), sessionId: "fresh-session" }] });
    const { id } = await runToStop(machine(TWO_STATIONS), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.match(stored(host, id).problem?.printed ?? "", /fresh-session/);
  });

  test("the problem carries what the resume rejected with when it is not an Error", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({
      fake: [halt("which db?"), () => Promise.reject("session pruned")],
    });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.match(stored(host, id).problem?.printed ?? "", /session pruned/);
  });

  test("leaves the run paused, so it takes no further answer", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), new Error("No conversation found")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.equal(stored(host, id).status, "paused");
  });
});

describe("an outcome with no transition", () => {
  test("ends the run with pass when a pass has nowhere to go", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const { id: _id, ...end } = await runToStop(machine(ONE_STATION), host, runners);
    assert.deepEqual(end, { outcome: "pass", station: "plan", question: undefined });
  });

  test("ends the run with fail when a fail has nowhere to go", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("broken")] });
    const { id: _id, ...end } = await runToStop(machine(TWO_STATIONS), host, runners);
    assert.deepEqual(end, { outcome: "fail", station: "plan", question: undefined });
  });

  test("saves the snapshot as ended with that outcome", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("broken")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    const snapshot = stored(host, id);
    assert.deepEqual([snapshot.status, snapshot.outcome], ["ended", "fail"]);
  });
});

// ---------------------------------------------------------------------------
// Visit limits (ADR-0004)
// ---------------------------------------------------------------------------

describe("visit limits", () => {
  const loop = (limit: StationSpec) => machine({ implement: { next: { fail: "implement" }, ...limit } });

  test("entering a station past its limit ends the run as a halt", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red")] });
    const end = await runToStop(loop({ visitLimit: 2 }), host, runners);
    assert.deepEqual([end.outcome, end.station], ["halt", "implement"]);
  });

  test("the limit halt's question names the station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red")] });
    const end = await runToStop(loop({ visitLimit: 2 }), host, runners);
    assert.match(end.question ?? "", /implement/);
  });

  test("the limit halt's question names the limit", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red")] });
    const end = await runToStop(loop({ visitLimit: 3 }), host, runners);
    assert.match(end.question ?? "", /\b3\b/);
  });

  test("the station is not run past its limit", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red")] });
    await runToStop(loop({ visitLimit: 2 }), host, runners);
    assert.equal(calls.length, 2);
  });

  test("a station without its own limit uses the machine's default", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red"), fail("red")] });
    await runToStop(machine({ implement: { next: { fail: "implement" } } }, 3), host, runners);
    assert.equal(calls.length, 3);
  });

  test("a station's own limit wins over the machine's default", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), fail("red"), fail("red")] });
    await runToStop(machine({ implement: { visitLimit: 1, next: { fail: "implement" } } }, 3), host, runners);
    assert.equal(calls.length, 1);
  });

  test("a limit of zero ends the run before the station runs", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const end = await runToStop(machine({ plan: { visitLimit: 0 } }), host, runners);
    assert.deepEqual([end.outcome, calls.length], ["halt", 0]);
  });

  test("a run ended by a limit takes no answer", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red")] });
    const { id } = await runToStop(loop({ visitLimit: 1 }), host, runners);
    await assert.rejects(answerToStop(id, "try again", host, runners), NoHaltedRunError);
  });

  test("resuming a halted station counts as a visit to it", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const { id } = await runToStop(machine({ plan: { visitLimit: 1 } }), host, runners);
    const end = await answerToStop(id, "postgres", host, runners);
    assert.deepEqual([end.outcome, calls.length], ["halt", 1]);
  });

  test("the snapshot counts each entry of a station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("red"), fail("red"), halt("stuck?")] });
    const { id } = await runToStop(loop({ visitLimit: 5 }), host, runners);
    assert.equal(stored(host, id).visits["implement"], 3);
  });
});

// ---------------------------------------------------------------------------
// Rerun runner and model
// ---------------------------------------------------------------------------

describe("re-entering a station", () => {
  test("after it failed, runs on its rerun runner and rerun model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), pass()], strong: [pass()] });
    const m = machine({
      build: { rerunRunner: "strong", rerunModel: "m2", next: { fail: "fix" } },
      fix: { next: { pass: "build" } },
    });
    await runToStop(m, host, runners);
    assert.deepEqual([calls[2]?.runner, calls[2]?.model], ["strong", "m2"]);
  });

  test("after it failed, with only a rerun model, keeps its runner and uses that model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), pass()] });
    await runToStop(machine({ build: { rerunModel: "m2", next: { fail: "build" } } }), host, runners);
    assert.deepEqual([calls[1]?.runner, calls[1]?.model], ["fake", "m2"]);
  });

  test("after it failed, with no rerun settings, uses its own runner and model", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [fail("red"), pass()] });
    await runToStop(machine({ build: { next: { fail: "build" } } }), host, runners);
    assert.deepEqual([calls[1]?.runner, calls[1]?.model], ["fake", "m1"]);
  });

  test("after it passed, uses its own runner even when it has a rerun runner", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass(), fail("red"), pass(), pass()], strong: [pass()] });
    const m = machine({
      build: { rerunRunner: "strong", next: { pass: "review" } },
      review: { next: { fail: "build" } },
    });
    await runToStop(m, host, runners);
    assert.equal(calls[2]?.runner, "fake");
  });
});

// ---------------------------------------------------------------------------
// Refusals at start
// ---------------------------------------------------------------------------

describe("refusing to start a run", () => {
  test("names the halted run the folder already has", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    await assert.rejects(start(engine, machine(ONE_STATION), runners), names(RunInProgressError, id));
  });

  test("names the working run the folder already has", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [working(), pass()] });
    const { id } = await workingRun(engine, host, runners);
    await assert.rejects(start(engine, machine(ONE_STATION), runners), names(RunInProgressError, id));
  });

  test("names the unfinished run from before the host restarted", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(new Engine(host, hub()), runners);
    await assert.rejects(start(new Engine(host, hub()), machine(ONE_STATION), runners), names(RunInProgressError, id));
  });

  test("lets only one of two starts at the same moment through", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [working(), working()] });
    const starts = await Promise.allSettled([
      start(engine, machine(ONE_STATION), runners),
      start(engine, machine(ONE_STATION), runners),
    ]);
    const refusals = starts.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(refusals.map((error) => error instanceof RunInProgressError), [true]);
  });

  test("names the halted run to both of two starts at the same moment", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [halt("which db?")] });
    const id = await haltedRun(engine, runners);
    const results = await Promise.allSettled([
      start(engine, machine(ONE_STATION), runners),
      start(engine, machine(ONE_STATION), runners),
    ]);
    const refusals = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(refusals.map(names(RunInProgressError, id)), [true, true]);
  });

  test("leaves the unfinished run as it was", async () => {
    const host = new FakeHost();
    const engine = new Engine(host, hub());
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const id = await haltedRun(engine, runners);
    const before = structuredClone(stored(host, id));
    await start(engine, machine(ONE_STATION), runners).catch(() => {});
    assert.deepEqual([...host.snapshots.values()], [before]);
  });

  test("when the runner table lacks a station's runner", async () => {
    const engine = new Engine(new FakeHost(), hub());
    await assert.rejects(start(engine, machine(ONE_STATION), {}), UnknownRunnerError);
  });

  test("when a station names a rerun runner the table lacks", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await assert.rejects(runToStop(machine({ plan: { rerunRunner: "ghost" } }), host, runners), UnknownRunnerError);
  });

  test("before saving any snapshot, when a runner is unknown", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(machine({ plan: { runner: "ghost" } }), host, runners).catch(() => {});
    assert.equal(host.saves.length, 0);
  });

  test("when a required input has no value", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const m = machine(ONE_STATION, 5, { ticket: { required: true } });
    await assert.rejects(start(engine, m, fakeRunners({ fake: [pass()] }).runners), MissingInputError);
  });

  test("the refusal of a missing required input names the input", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { ticket: { required: true } });
    await assert.rejects(runToStop(m, host, runners, {}), (error: unknown) => error instanceof MissingInputError && error.input === "ticket");
  });

  test("when an input is not declared", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const refused = start(engine, machine(ONE_STATION), fakeRunners({ fake: [pass()] }).runners, { colour: "red" });
    await assert.rejects(refused, UnknownInputError);
  });

  test("the refusal of an undeclared input names the input", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { ticket: { required: true } });
    await assert.rejects(
      runToStop(m, host, runners, { ticket: "#5", colour: "red" }),
      (error: unknown) => error instanceof UnknownInputError && error.input === "colour",
    );
  });

  test("a run with an undeclared input starts no station", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { ticket: { required: true } });
    await runToStop(m, host, runners, { ticket: "#5", colour: "red" }).catch(() => {});
    assert.equal(calls.length, 0);
  });

  test("before saving any snapshot, when a required input has no value", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { ticket: { required: true } });
    await runToStop(m, host, runners, {}).catch(() => {});
    assert.equal(host.saves.length, 0);
  });

  const INVALID_INPUT_NAMES = ["", "test command", "test.command", "test=command", "tést", "$check", "line\nbreak"];
  const CLASHING_INPUTS: readonly (readonly [first: string, second: string])[] = [
    ["test-command", "test_command"],
    ["ticket", "Ticket"],
  ];

  function withOptionalInputs(names: readonly string[]): StateMachine {
    return machine(ONE_STATION, 5, Object.fromEntries(names.map((name) => [name, { required: false }])));
  }

  for (const name of INVALID_INPUT_NAMES) {
    test(`when an input name is ${JSON.stringify(name)}`, async () => {
      const { runners } = fakeRunners({ fake: [pass()] });
      await assert.rejects(runToStop(withOptionalInputs([name]), new FakeHost(), runners), InvalidInputNameError);
    });
  }

  test("the refusal of an invalid input name names the input", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    await assert.rejects(
      runToStop(withOptionalInputs(["ticket", "test command"]), new FakeHost(), runners),
      (error: unknown) => error instanceof InvalidInputNameError && error.input === "test command",
    );
  });

  for (const [first, second] of CLASHING_INPUTS) {
    test(`when inputs ${first} and ${second} clash`, async () => {
      const { runners } = fakeRunners({ fake: [pass()] });
      await assert.rejects(runToStop(withOptionalInputs([first, second]), new FakeHost(), runners), InputNameClashError);
    });
  }

  test("the refusal of clashing inputs holds their names in declaration order", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    await assert.rejects(
      runToStop(withOptionalInputs(["test-command", "ticket", "test_command"]), new FakeHost(), runners),
      (error: unknown) =>
        error instanceof InputNameClashError &&
        error.inputs.length === 2 &&
        error.inputs[0] === "test-command" &&
        error.inputs[1] === "test_command",
    );
  });

  test("the refusal of clashing inputs holds the shared variable", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    await assert.rejects(
      runToStop(withOptionalInputs(["test-command", "test_command"]), new FakeHost(), runners),
      (error: unknown) => error instanceof InputNameClashError && error.variable === "HARNESS_INPUT_TEST_COMMAND",
    );
  });

  test("before saving any snapshot, when an input name is invalid", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(withOptionalInputs(["test command"]), host, runners).catch(() => {});
    assert.equal(host.snapshots.size, 0);
  });

  test("before saving any snapshot, when input names clash", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(withOptionalInputs(["test-command", "test_command"]), host, runners).catch(() => {});
    assert.equal(host.snapshots.size, 0);
  });

  test("when the start station is not in the machine", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = { ...machine(ONE_STATION), start: "ghost" };
    await assert.rejects(runToStop(m, host, runners), UnknownStationError);
  });

  test("when a transition names an unknown station", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const m = machine({ plan: { next: { pass: "ghost" } } });
    await assert.rejects(start(engine, m, fakeRunners({ fake: [pass()] }).runners), UnknownStationError);
  });

  test("before saving any snapshot, when a station is unknown", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(machine({ plan: { next: { pass: "ghost" } } }), host, runners).catch(() => {});
    assert.equal(host.saves.length, 0);
  });

  test("when a station names an unknown validator", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const m = machine({ plan: { validators: ["ghost"] } });
    await assert.rejects(start(engine, m, fakeRunners({ fake: [pass()] }).runners), UnknownValidatorError);
  });

  test("when a CI validator names an unknown version control module", async () => {
    const engine = new Engine(new FakeHost(), {});
    const m = { ...machine(ONE_STATION), validators: { ci: { ci: "ghost" } } };
    await assert.rejects(start(engine, m, fakeRunners({ fake: [pass()] }).runners), UnknownVersionControlError);
  });

  test("does not hold the folder", async () => {
    const engine = new Engine(new FakeHost(), hub());
    const { runners } = fakeRunners({ fake: [pass()] });
    await start(engine, machine(ONE_STATION), {}).catch(() => {});
    const run = await start(engine, machine(ONE_STATION), runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("starting a run with declared inputs", () => {
  test("is allowed without an optional input", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { notes: { required: false } });
    const end = await runToStop(m, host, runners, {});
    assert.equal(end.outcome, "pass");
  });

  test("a run without an optional input starts its first station", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = machine(ONE_STATION, 5, { ticket: { required: true }, notes: { required: false } });
    await runToStop(m, host, runners, { ticket: "#5" });
    assert.equal(calls[0]?.kind, "run");
  });
});

describe("a new session the runner cannot start", () => {
  test("pauses the run in that station", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [new Error("claude: command not found")] });
    const end = await runToStop(machine(ONE_STATION), host, runners);
    assert.deepEqual([end.outcome, end.station], ["paused", "plan"]);
  });

  test("says in the problem that the station could not start", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [new Error("claude: command not found")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.match(stored(host, id).problem?.printed ?? "", /claude: command not found/);
  });

  test("leaves the run paused, so no new run can start in the folder", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [new Error("claude: command not found"), pass()] });
    await runToStop(machine(ONE_STATION), host, runners);
    await assert.rejects(runToStop(machine(ONE_STATION), host, runners), RunInProgressError);
  });
});

describe("a progress update that fails to send", () => {
  test("does not stop the run", async () => {
    const host = new FakeHost();
    host.progressFails = true;
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const end = await runToStop(machine(TWO_STATIONS), host, runners);
    assert.deepEqual([end.outcome, end.station], ["pass", "build"]);
  });
});

// ---------------------------------------------------------------------------
// Validators (ADR-0009, ADR-0020)
// ---------------------------------------------------------------------------

/** A machine with two command validators and a CI validator for its stations to name. */
function validated(stations: Record<string, StationSpec>): StateMachine {
  const validators = { "unit-checks": { command: "npm test" }, style: { command: "npm run lint" }, pipeline: { ci: "hub" } };
  return { ...machine(stations), validators };
}

/** `build`, judged by `npm test`, then `review`, with `fix` as the fixer. */
function withFixer(build: StationSpec = {}): StateMachine {
  return validated({
    build: { validators: ["unit-checks"], next: { pass: "review", fail: "fix" }, ...build },
    review: {},
    fix: {},
  });
}

/** A host on which `npm test` exits 17 every time. */
function hostWithRedTests(): FakeHost {
  const host = new FakeHost();
  host.exits.set("npm test", [17]);
  return host;
}

/** A host on which `npm test` exits 17 once, then 0. */
function hostWithOneRedRun(): FakeHost {
  const host = new FakeHost();
  host.exits.set("npm test", [17, 0]);
  return host;
}

/** Run `withFixer` with red tests and give back the prompt `fix` got. */
async function fixerPrompt(): Promise<string> {
  const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
  await runToStop(withFixer(), hostWithRedTests(), runners);
  return calls[1]?.prompt ?? "";
}

/** Halt a machine on red tests, answer, and give back every call the runner got. */
async function answeredValidatorHalt(next: StationDefinition["next"]): Promise<Call[]> {
  const host = hostWithOneRedRun();
  const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
  const { id } = await runToStop(withFixer({ onValidatorFail: "halt", next }), host, runners);
  await answerToStop(id, "the date test is wrong", host, runners);
  return calls;
}

/** Run `withFixer` halting on red tests, and give back where the run stopped. */
function haltedOnRedTests(host: FakeHost = hostWithRedTests()) {
  const { runners } = fakeRunners({ fake: [pass(), pass()] });
  return runToStop(withFixer({ onValidatorFail: "halt" }), host, runners);
}

describe("a station that reports pass", () => {
  test("has its validators' commands run in the order it names them", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(validated({ build: { validators: ["style", "unit-checks"] } }), host, runners);
    assert.deepEqual(host.commands, ["npm run lint", "npm test"]);
  });

  test("moves on along its pass transition when every validator passes", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(withFixer(), host, runners);
    assert.deepEqual([host.commands, calls[1]?.prompt.includes("review-skill")], [["npm test"], true]);
  });

  test("has its later validators run even when an earlier one fails", async () => {
    const host = hostWithRedTests();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(withFixer({ validators: ["unit-checks", "style"] }), host, runners);
    assert.deepEqual(host.commands, ["npm test", "npm run lint"]);
  });

  test("with onValidatorFail set to yolo moves on with no validator run", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], onValidatorFail: "yolo", next: { pass: "review" } },
      review: { validators: ["style"] },
    });
    await runToStop(m, host, runners);
    assert.deepEqual(host.commands, ["npm run lint"]);
  });

  test("passes its command validators in a folder where no git process can start", async () => {
    const host = new FakeHost();
    const startProcess = host.startProcess.bind(host);
    host.startProcess = (command, args) => {
      if (command === "git") throw new Error("git cannot start");
      return startProcess(command, args);
    };
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await runToStop(validated({ build: { validators: ["unit-checks", "style"] } }), host, runners);
    assert.deepEqual([end.outcome, host.commands], ["pass", ["npm test", "npm run lint"]]);
  });

  test("pauses the run when its validators cannot run", async () => {
    const host = new FakeHost();
    host.startProcess = () => {
      throw new Error("no shell");
    };
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await runToStop(validated({ build: { validators: ["unit-checks"] } }), host, runners);
    assert.deepEqual([end.outcome, stored(host, end.id).problem?.printed.includes("no shell")], ["paused", true]);
  });
});

describe("a station that does not report pass", () => {
  test("has no validator run when it reports fail", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [fail("stuck"), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], next: { fail: "fix" } },
      fix: { validators: ["style"] },
    });
    await runToStop(m, host, runners);
    assert.deepEqual(host.commands, ["npm run lint"]);
  });

  test("has no validator run when it reports halt, only once it passes", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const { id } = await runToStop(validated({ build: { validators: ["unit-checks"] } }), host, runners);
    const beforeAnswer = [...host.commands];
    await answerToStop(id, "Postgres", host, runners);
    assert.deepEqual([beforeAnswer, host.commands], [[], ["npm test"]]);
  });
});

describe("a validator failure with a fixer", () => {
  test("starts the fixer in a new session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(withFixer(), hostWithRedTests(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.prompt.includes("fix-skill")], ["run", true]);
  });

  test("tells the fixer the validator's name", async () => {
    assert.match(await fixerPrompt(), /unit-checks/);
  });

  test("tells the fixer about every validator that failed", async () => {
    const host = hostWithRedTests();
    host.exits.set("npm run lint", [2]);
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(withFixer({ validators: ["unit-checks", "style"] }), host, runners);
    assert.match(calls[1]?.prompt ?? "", /npm test[^]*npm run lint/);
  });

  test("never copies what the validator printed into the prompt", async () => {
    const prompt = await fixerPrompt();
    assert.deepEqual([prompt.includes("npm test"), prompt.includes(PRINTED)], [true, false]);
  });

  test("marks the station as failed in the snapshot", async () => {
    const host = hostWithRedTests();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const { id } = await runToStop(withFixer(), host, runners);
    assert.equal(stored(host, id).stations["build"], "fail");
  });

  test("puts the station on its rerun model when the run comes back to it", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], rerunModel: "big", next: { fail: "fix" } },
      fix: { next: { pass: "build" } },
    });
    await runToStop(m, hostWithOneRedRun(), runners);
    assert.deepEqual(calls.map((c) => c.model), ["m1", "m1", "big"]);
  });
});

describe("a fail transition set to resume", () => {
  const resuming = () => validated({ build: { validators: ["unit-checks"], next: { fail: RESUME } } });

  test("continues the same session after a validator failure", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(resuming(), hostWithOneRedRun(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("sends the failures into the session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(resuming(), hostWithOneRedRun(), runners);
    assert.match(calls[1]?.prompt ?? "", /npm test/);
  });

  test("follows the pass transition once the validators pass", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
    await runToStop(withFixer({ next: { pass: "review", fail: RESUME } }), hostWithOneRedRun(), runners);
    assert.match(calls[2]?.prompt ?? "", /review-skill/);
  });

  test("counts each resume as a visit, so the visit limit ends the run", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass(), pass()] });
    const m = validated({ build: { validators: ["unit-checks"], next: { fail: RESUME }, visitLimit: 2 } });
    const end = await runToStop(m, hostWithRedTests(), runners);
    assert.deepEqual([end.outcome, calls.length], ["halt", 2]);
  });

  test("continues the same session when the station itself reports fail", async () => {
    const { runners, calls } = fakeRunners({ fake: [fail("half done"), pass()] });
    await runToStop(machine({ build: { next: { fail: RESUME } } }), new FakeHost(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });
});

describe("a validator failure with no fail transition", () => {
  test("a validator failure with no fail transition continues the same session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(validated({ build: { validators: ["unit-checks"] } }), hostWithOneRedRun(), runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });
});

describe("a validator failure with onValidatorFail set to halt", () => {
  test("stops the run in that station as a halt", async () => {
    const end = await haltedOnRedTests();
    assert.deepEqual([end.outcome, end.station], ["halt", "build"]);
  });

  test("names the failed validator in the question", async () => {
    assert.match((await haltedOnRedTests()).question ?? "", /unit-checks/);
  });

  test("leaves the run waiting for an answer", async () => {
    const host = hostWithRedTests();
    const { id } = await haltedOnRedTests(host);
    assert.equal(stored(host, id).status, "halted");
  });

  test("saves the failure it asks about in the snapshot", async () => {
    const host = hostWithRedTests();
    const { id } = await haltedOnRedTests(host);
    assert.deepEqual(stored(host, id).haltedOn, [
      { validator: "unit-checks", reason: "The command `npm test` exited 17", commands: ["npm test"] },
    ]);
  });
});

describe("answering a validator halt", () => {
  test("starts the fixer the fail transition names", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: "fix" });
    assert.deepEqual([calls[1]?.kind, calls[1]?.prompt.includes("fix-skill")], ["run", true]);
  });

  test("gives the fixer the answer", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: "fix" });
    assert.match(calls[1]?.prompt ?? "", /the date test is wrong/);
  });

  test("gives the fixer the failure", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: "fix" });
    assert.match(calls[1]?.prompt ?? "", /npm test/);
  });

  test("continues the same session when the fail transition is resume", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: RESUME });
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("gives a resumed session the answer and the failure", async () => {
    const calls = await answeredValidatorHalt({ pass: "review", fail: RESUME });
    const message = calls[1]?.prompt ?? "";
    assert.deepEqual([message.includes("the date test is wrong"), message.includes("npm test")], [true, true]);
  });

  test("continues the same session when there is no fail transition", async () => {
    const calls = await answeredValidatorHalt({ pass: "review" });
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("a station's own question is answered in its own session, even after a validator halt and with a fixer", async () => {
    const host = hostWithRedTests();
    const { runners, calls } = fakeRunners({ fake: [pass(), halt("which db?"), pass()] });
    const m = validated({
      build: { validators: ["unit-checks"], onValidatorFail: "halt", next: { fail: "fix" } },
      fix: { onValidatorFail: "halt", next: { fail: "build" } },
    });
    const { id } = await runToStop(m, host, runners);
    await answerToStop(id, "fix the date", host, runners);
    await answerToStop(id, "Postgres", host, runners);
    assert.deepEqual([calls[2]?.kind, calls[2]?.sessionId, calls[2]?.prompt], ["resume", "fake-2", "Postgres"]);
  });
});

describe("a CI validator", () => {
  const judged = { validators: ["pipeline"] } as const;

  test("lets a station's pass stand when the module passes the checks", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await runToStop(validated({ build: judged }), new FakeHost(), runners, {}, hub({ passed: true }));
    assert.equal(end.outcome, "pass");
  });

  test("judges only the stations that name a CI validator", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const m = validated({ draft: { next: { pass: "build" } }, build: judged });
    const end = await runToStop(m, host, runners, {}, hub(new NoBranchError("made-up cause")));
    assert.deepEqual([end.outcome, end.station, stored(host, end.id).problem?.printed.includes("made-up cause")], [
      "paused",
      "build",
      true,
    ]);
  });

  test("pauses when there is no branch, whatever the fail transition", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    const m = withFixer({ ...judged, onValidatorFail: "fail" });
    const end = await runToStop(m, host, runners, {}, hub(new NoBranchError("made-up cause")));
    assert.deepEqual([end.outcome, calls.length, stored(host, end.id).problem?.printed.includes("made-up cause")], [
      "paused",
      1,
      true,
    ]);
  });
});

describe("a run with a command validator and a CI validator", () => {
  const both = { validators: ["unit-checks", "pipeline"] } as const;
  const REJECTED: Rejection = {
    passed: false,
    reason: "Failed pipelines: integration-suite",
    commands: ["hub logs 41", "hub logs 42"],
  };

  /** Fail `build` on red tests and a red pipeline, and give back both sessions' calls. */
  async function callsAfterFailure(next: StationDefinition["next"] = { fail: "fix" }): Promise<[Call, Call]> {
    const { runners, calls } = fakeRunners({ fake: [pass(), halt("which db?")] });
    await runToStop(withFixer({ ...both, next }), hostWithRedTests(), runners, {}, hub(REJECTED));
    const [first, second] = calls;
    assert.ok(first && second, "expected the failures to reach a second session");
    return [first, second];
  }

  test("tells the first session about both before it works", async () => {
    const [{ prompt }] = await callsAfterFailure();
    assert.deepEqual([prompt.includes("npm test"), prompt.includes(HUB_REQUIREMENT)], [true, true]);
  });

  test("lets the first session run the up-front commands of both", async () => {
    const [{ commands }] = await callsAfterFailure();
    assert.deepEqual(commands, ["npm test", "hub status"]);
  });

  test("tells the next session why each one failed", async () => {
    const [, { prompt }] = await callsAfterFailure();
    assert.deepEqual([/\b17\b/.test(prompt), prompt.includes(REJECTED.reason)], [true, true]);
  });

  test("tells the next session every command that looks into the failures", async () => {
    const [, { prompt }] = await callsAfterFailure();
    const missing = ["npm test", ...REJECTED.commands].filter((command) => !prompt.includes(`\`${command}\``));
    assert.deepEqual(missing, []);
  });

  test("lets the next session run every command that looks into the failures", async () => {
    const [, { commands }] = await callsAfterFailure();
    assert.deepEqual(commands, ["npm test", ...REJECTED.commands]);
  });

  test("lets a session resumed after the failures run their commands and its own", async () => {
    const [, { kind, commands }] = await callsAfterFailure({ fail: RESUME });
    assert.deepEqual([kind, commands], ["resume", ["npm test", "hub status", ...REJECTED.commands]]);
  });

  test("lets a session resumed with the user's answer run the up-front commands of both", async () => {
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("which db?"), pass()] });
    const { id } = await runToStop(validated({ build: both }), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.deepEqual(calls[1]?.commands, ["npm test", "hub status"]);
  });

  test("fails the station when the module finds no checks, never passes it", async () => {
    const noChecks: Rejection = { passed: false, reason: "There are no CI checks", commands: [] };
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    await runToStop(withFixer({ validators: ["pipeline"] }), new FakeHost(), runners, {}, hub(noChecks));
    assert.match(calls[1]?.prompt ?? "", /fix-skill/);
  });
});

describe("a made-up version control module under another name", () => {
  test("judges a run through the same contract", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass(), pass()] });
    const { hub: forge } = hub({ passed: false, reason: "The forge is cold", commands: [] });
    const m = { ...withFixer({ validators: ["smelter"] }), validators: { smelter: { ci: "forge" } } };
    assert.ok(forge);
    await runToStop(m, new FakeHost(), runners, {}, { ...hub(), forge });
    assert.match(calls[1]?.prompt ?? "", /smelter.*The forge is cold/);
  });
});

describe("the rules in a station's prompt", () => {
  test("holds every one of the harness's rules", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine({ build: {} }), new FakeHost(), runners);
    assert.deepEqual(HARNESS_RULES.filter((rule) => !calls[0]?.prompt.includes(rule)), []);
  });

  test("holds the user's own rules in order, after the harness's", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    const m = { ...machine({ build: {} }), stationRules: ["Never amend an ADR.", "Write in British English."] };
    await runToStop(m, new FakeHost(), runners);
    const prompt = calls[0]?.prompt ?? "";
    const found = [HARNESS_RULES.at(-1) ?? "", "Never amend an ADR.", "Write in British English."].map((rule) => prompt.indexOf(rule));
    assert.ok(!found.includes(-1) && found.every((at, n) => n === 0 || at > (found[n - 1] ?? 0)), `found at ${found}`);
  });
});

describe("the commands a session may run", () => {
  test("include the station's own validator commands in a new session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(validated({ build: { validators: ["unit-checks", "style"] } }), new FakeHost(), runners);
    assert.deepEqual(calls[0]?.commands, ["npm test", "npm run lint"]);
  });
});

// ---------------------------------------------------------------------------
// Process environments for inputs
// ---------------------------------------------------------------------------

const INPUT_CHECK = 'sh -c "$HARNESS_INPUT_CHECK"';

/** A machine with one station, judged by one command, taking these optional inputs. */
function inputMachine(inputs: readonly string[], visitLimit = 1): StateMachine {
  return {
    ...machine({ build: { validators: ["check"] } }, visitLimit, Object.fromEntries(inputs.map((name) => [name, { required: false }]))),
    validators: { check: { command: INPUT_CHECK } },
  };
}

/** A station step that starts one `agent` process on the host (with optional extra variables) and replies. */
function agentStep(reply: Reply = pass(), environment?: ProcessEnvironment): Step {
  return async (_request, host) => {
    const process = host.startProcess("agent", [], environment);
    process.stop();
    await process.exited;
    return reply;
  };
}

function hostWith(surrounding: Variables = {}, shell?: Shell): FakeHost {
  const host = new FakeHost();
  host.surrounding = surrounding;
  host.shell = shell;
  return host;
}

/** Every environment a process of this command got, in the order they started. */
function processEnvironments(host: FakeHost, command: "sh" | "agent"): Variables[] {
  return host.started.filter((process) => process.command === command).map(({ variables }) => variables);
}

describe("a validator command's environment", () => {
  test("holds the input the run was started with", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["check"]), host, runners, { check: "npm test" });
    assert.deepEqual(processEnvironments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });

  test("holds every input the run was started with", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["check", "ticket"]), host, runners, { check: "npm test", ticket: "42" });
    assert.deepEqual(processEnvironments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test", HARNESS_INPUT_TICKET: "42" }]);
  });

  test("names an input's variable in capitals, with dashes as underscores", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["acceptance-command"]), host, runners, { "acceptance-command": "npm test" });
    assert.deepEqual(processEnvironments(host, "sh"), [{ HARNESS_INPUT_ACCEPTANCE_COMMAND: "npm test" }]);
  });

  test("holds an input whose name starts with a digit or has an underscore", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["2nd_try"]), host, runners, { "2nd_try": "yes" });
    assert.deepEqual(processEnvironments(host, "sh"), [{ HARNESS_INPUT_2ND_TRY: "yes" }]);
  });

  test("keeps the surrounding PATH when an input is named path", async () => {
    const host = hostWith({ PATH: "/usr/bin" });
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["path"]), host, runners, { path: "src" });
    assert.deepEqual(processEnvironments(host, "sh"), [{ PATH: "/usr/bin", HARNESS_INPUT_PATH: "src" }]);
  });

  test("holds the run's value when the surrounding environment has another", async () => {
    const host = hostWith({ HARNESS_INPUT_CHECK: "stale" });
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["check"]), host, runners, { check: "npm test" });
    assert.deepEqual(processEnvironments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });

  test("leaves an optional input the run was not given unset, whatever the surrounding environment has", async () => {
    const host = hostWith({ HARNESS_INPUT_CHECK: "stale" });
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["check"]), host, runners);
    assert.deepEqual(processEnvironments(host, "sh"), [{}]);
  });

  test("holds an input given as empty text as an empty value", async () => {
    const host = hostWith({ HARNESS_INPUT_CHECK: "stale" });
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["check"]), host, runners, { check: "" });
    assert.deepEqual(processEnvironments(host, "sh"), [{ HARNESS_INPUT_CHECK: "" }]);
  });

  test("gets quotes and shell characters as a plain value, with the command's text as the config has it", async () => {
    const hostile = `"; touch owned; echo '$(whoami)' \`id\` \\ | & \n done`;
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    await runToStop(inputMachine(["check"]), host, runners, { check: hostile });
    const shells = host.started.filter(({ command }) => command === "sh");
    assert.deepEqual(shells, [{ command: "sh", args: ["-c", INPUT_CHECK], variables: { HARNESS_INPUT_CHECK: hostile } }]);
  });
});

describe("a validator command that reads an input", () => {
  const onlyGood: Shell = (_script, variables) => (variables["HARNESS_INPUT_CHECK"] === "good" ? 0 : 3);
  const onlyBadFails: Shell = (_script, variables) => (variables["HARNESS_INPUT_CHECK"] === "bad" ? 3 : 0);

  test("passes the station on a value it accepts", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await runToStop(inputMachine(["check"]), hostWith({}, onlyGood), runners, { check: "good" });
    assert.equal(end.outcome, "pass");
  });

  test("does not pass the station on a value it refuses", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    const end = await runToStop(inputMachine(["check"]), hostWith({}, onlyBadFails), runners, { check: "bad" });
    assert.notEqual(end.outcome, "pass");
  });
});

describe("a station session's environment", () => {
  test("holds the run's inputs in a new session", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [agentStep()] });
    await runToStop(inputMachine(["check"]), host, runners, { check: "npm test" });
    assert.deepEqual(processEnvironments(host, "agent"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });

  test("leaves an optional input the run was not given unset, whatever the surrounding environment has", async () => {
    const host = hostWith({ HARNESS_INPUT_CHECK: "stale" });
    const { runners } = fakeRunners({ fake: [agentStep()] });
    await runToStop(inputMachine(["check"]), host, runners);
    assert.deepEqual(processEnvironments(host, "agent"), [{}]);
  });

  test("keeps a runner's own process variables alongside the run's inputs", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [agentStep(pass(), { RUNNER_FLAG: "1" })] });
    await runToStop(inputMachine(["check"]), host, runners, { check: "npm test" });
    assert.deepEqual(processEnvironments(host, "agent"), [{ HARNESS_INPUT_CHECK: "npm test", RUNNER_FLAG: "1" }]);
  });

  test("gives a rerun of a failed command the exit code the engine got", async () => {
    const shell: Shell = (_script, variables) => ({ bad: 3 })[variables["HARNESS_INPUT_CHECK"] ?? ""] ?? 99;
    const host = hostWith({}, shell);
    const { runners } = fakeRunners({ fake: [agentStep(), agentStep()] });
    await runToStop(inputMachine(["check"], 2), host, runners, { check: "bad" });
    const resumed = processEnvironments(host, "agent")[1];
    assert.ok(resumed, "expected the failed validator to resume the session");
    assert.equal(shell(INPUT_CHECK, resumed), 3);
  });

  test("holds the run's inputs after the user answered, even on an engine that did not start the run", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [agentStep(halt("Which one?")), agentStep()] });
    const { id } = await runToStop(inputMachine(["check"], 2), host, runners, { check: "npm test" });
    await answerToStop(id, "That one", host, runners);
    assert.deepEqual(processEnvironments(host, "agent")[1], { HARNESS_INPUT_CHECK: "npm test" });
  });

  test("holds the run's inputs for the validator command that runs after an answer", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [agentStep(halt("Which one?")), agentStep()] });
    const { id } = await runToStop(inputMachine(["check"], 2), host, runners, { check: "npm test" });
    await answerToStop(id, "That one", host, runners);
    assert.deepEqual(processEnvironments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });
});

describe("recording denied calls on the snapshot", () => {
  const publish: DeniedCall = { tool: "Bash", target: "npm publish" };
  const fetchDocs: DeniedCall = { tool: "WebFetch", target: "https://example.com" };

  test("omits a station that had no denied calls", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.deepEqual(stored(host, id).denied, {});
  });

  test("stores a station's denied calls under its name", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass([publish])] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.deepEqual(stored(host, id).denied, { plan: [publish] });
  });

  test("combines and deduplicates a station's denied calls across visits", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("Go on?", [publish]), pass([publish, fetchDocs])] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await answerToStop(id, "Yes", host, runners);
    assert.deepEqual(stored(host, id).denied, { plan: [publish, fetchDocs] });
  });

  test("keeps each station's denied calls under its own name", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass([publish]), pass([fetchDocs])] });
    const { id } = await runToStop(machine(TWO_STATIONS), host, runners);
    assert.deepEqual(stored(host, id).denied, { plan: [publish], build: [fetchDocs] });
  });
});

describe("recording when a station started", () => {
  test("records host.now() as enteredAt when entering the first station", async () => {
    const host = new FakeHost();
    host.currentTime = 1_500_000;
    const { runners } = fakeRunners({ fake: [pass()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(stored(host, id).enteredAt, 1_500_000);
  });

  test("updates enteredAt when moving to the next station", async () => {
    const host = new FakeHost();
    host.currentTime = 1_000;
    const { runners } = fakeRunners({
      fake: [
        () => {
          host.currentTime = 2_500;
          return pass();
        },
        pass(),
      ],
    });
    const { id } = await runToStop(machine(TWO_STATIONS), host, runners);
    assert.equal(stored(host, id).enteredAt, 2_500);
  });

  test("updates enteredAt when an answer resumes a halted station", async () => {
    const host = new FakeHost();
    host.currentTime = 1_000;
    const { runners } = fakeRunners({ fake: [halt("Go on?"), pass()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    host.currentTime = 9_000;
    await answerToStop(id, "Yes", host, runners);
    assert.equal(stored(host, id).enteredAt, 9_000);
  });

  test("does not save the next station when end lands during host.now()", async () => {
    const host = new FakeHost();
    let calls = 0;
    let releaseNow!: (time: number) => void;
    const pausedInNow = new Promise<void>((resolve) => {
      host.now = () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(1_000);
        resolve();
        return new Promise<number>((done) => {
          releaseNow = done;
        });
      };
    });
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const engine = new Engine(host, hub());
    const { id, finished } = await engine.start({
      machine: machine(TWO_STATIONS),
      inputs: {},
      runners,
    });
    await pausedInNow;
    const ending = engine.end(id);
    releaseNow(2_000);
    await Promise.all([ending, finished]);
    assert.deepEqual(stored(host, id).stations, { plan: "stopped", build: "pending" });
  });
});

// ---------------------------------------------------------------------------
// Agent hooks
// ---------------------------------------------------------------------------

const GUARD_HOOK: AgentHook = { event: "PreToolUse", matcher: "Edit|Write", command: "guard.py --allow-new" };
const PUSHED_HOOK: AgentHook = { event: "Stop", command: "check-pushed.sh" };

function machineWithHooks(stations: Record<string, StationSpec>): StateMachine {
  return { ...machine(stations), agentHooks: { guard: GUARD_HOOK, pushed: PUSHED_HOOK } };
}

describe("agent hooks in a run", () => {
  test("a station's session gets the agent hooks the station lists, and no others", async () => {
    /** The runner gets full definitions, since it never sees the config. */
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machineWithHooks({ build: { agentHooks: ["guard"] } }), new FakeHost(), runners);
    assert.deepEqual(calls[0]?.agentHooks, [GUARD_HOOK]);
  });

  test("a session gets its agent hooks in the order the station lists them", async () => {
    /** The runner can then pass that order on. */
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machineWithHooks({ build: { agentHooks: ["pushed", "guard"] } }), new FakeHost(), runners);
    assert.deepEqual(calls[0]?.agentHooks, [PUSHED_HOOK, GUARD_HOOK]);
  });

  test("a station with no agent hooks passes an empty list to its session", async () => {
    const { runners, calls } = fakeRunners({ fake: [pass()] });
    await runToStop(machine(ONE_STATION), new FakeHost(), runners);
    assert.deepEqual(calls[0]?.agentHooks, []);
  });

  test("a session resumed after a halt gets the same agent hooks", async () => {
    /** An answer never lifts a guard. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("Which?"), pass()] });
    const { id } = await runToStop(machineWithHooks({ build: { agentHooks: ["guard", "pushed"] } }), host, runners);
    await answerToStop(id, "This one.", host, runners);
    assert.deepEqual(calls[1]?.agentHooks, [GUARD_HOOK, PUSHED_HOOK]);
  });

  test("a station with agent hooks still has its validators run after it passes", async () => {
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const m: StateMachine = {
      ...validated({ build: { agentHooks: ["guard"], validators: ["unit-checks"] } }),
      agentHooks: { guard: GUARD_HOOK },
    };
    await runToStop(m, host, runners);
    assert.deepEqual(host.commands, ["npm test"]);
  });

  test("a run is refused when a station names an agent hook the machine does not define", async () => {
    /** A missing guard stops the run before any session starts. */
    const { runners } = fakeRunners({ fake: [pass()] });
    const run = start(new Engine(new FakeHost(), hub()), machineWithHooks({ build: { agentHooks: ["gaurd"] } }), runners);
    await assert.rejects(run, UnknownAgentHookError);
  });

  test("a run is refused when a station names an agent hook like an inherited object property", async () => {
    const { runners } = fakeRunners({ fake: [pass()] });
    const run = start(new Engine(new FakeHost(), hub()), machineWithHooks({ build: { agentHooks: ["toString"] } }), runners);
    await assert.rejects(run, UnknownAgentHookError);
  });

  test("a run is refused when a later station names an unknown agent hook", async () => {
    const { runners } = fakeRunners({ fake: [pass(), pass()] });
    const m = machineWithHooks({ plan: { next: { pass: "build" } }, build: { agentHooks: ["gaurd"] } });
    await assert.rejects(start(new Engine(new FakeHost(), hub()), m, runners), UnknownAgentHookError);
  });
});

// ---------------------------------------------------------------------------
// Pausing on a problem, retrying and starting over
// ---------------------------------------------------------------------------

const PROBLEM_PRINTED = "You are not logged in";
const PROBLEM_DENIED: DeniedCall = { tool: "Bash", target: "curl a.example" };
const NO_BRANCH = "The folder is on no branch";
const cannotStart = (): Error => new SessionFailedError("Claude ended without a session", PROBLEM_PRINTED);
const cannotResume = (): Error => new SessionFailedError('Claude has no session "fake-1"', "");
const sessionDied = (): Error =>
  new SessionDiedError("The session ended early with exit code 134", "fake-1", "out of memory", [PROBLEM_DENIED]);

const JUDGED = validated({ plan: { validators: ["unit-checks", "pipeline"], next: { pass: "build" } }, build: {} });

/** The problem a paused run holds, failing the test if the run is not paused. */
function problemOf(host: FakeHost, id: string): RunProblem {
  const run = stored(host, id);
  assert.equal(run.status, "paused");
  assert.ok(run.problem, "expected a paused run to hold its problem");
  return run.problem;
}

/** A run paused because its first session could not start. */
async function pausedAtStart(m: StateMachine = machine(ONE_STATION), ...after: Step[]) {
  const host = new FakeHost();
  const { runners, calls } = fakeRunners({ fake: [cannotStart(), ...after] });
  const { id } = await runToStop(m, host, runners);
  problemOf(host, id);
  return { host, runners, calls, id };
}

/** A run paused because the answer to its question could not resume the session. */
async function pausedAtResume(...after: Step[]) {
  const host = new FakeHost();
  const { runners, calls } = fakeRunners({ fake: [halt("Which database?"), cannotResume(), ...after] });
  const { id } = await runToStop(machine(ONE_STATION), host, runners);
  await answerToStop(id, "postgres", host, runners);
  problemOf(host, id);
  return { host, runners, calls, id };
}

/** A run paused because a validator could not run. */
async function pausedAtValidators(vc: VersionControlTable, m: StateMachine, ...after: Step[]) {
  const host = new FakeHost();
  const { runners, calls } = fakeRunners({ fake: [pass(), ...after] });
  const { id } = await runToStop(m, host, runners, {}, vc);
  problemOf(host, id);
  return { host, runners, calls, id, vc };
}

describe("a step that breaks", () => {
  test("names the station the run paused in", async () => {
    /** The problem says which station the run was in. */
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass(), cannotStart()] });
    const { id } = await runToStop(machine(TWO_STATIONS), host, runners);
    assert.equal(problemOf(host, id).station, "build");
  });

  test("shows the station as paused", async () => {
    /** The station that broke is neither running nor halted. */
    const { host, id } = await pausedAtStart();
    assert.equal(stored(host, id).stations["plan"], "paused");
  });

  test("keeps what was printed", async () => {
    /** The problem holds what the runner printed as it broke. */
    const { host, id } = await pausedAtStart();
    assert.match(problemOf(host, id).printed, new RegExp(PROBLEM_PRINTED));
  });

  test("keeps the error's message when nothing was printed", async () => {
    /** A step that printed nothing still says what went wrong. */
    const { host, id } = await pausedAtResume();
    assert.match(problemOf(host, id).printed, /no session "fake-1"/);
  });

  test("is the start step when a session cannot start", async () => {
    /** A new session that can't start broke the start step. */
    const { host, id } = await pausedAtStart();
    assert.equal(problemOf(host, id).step, "start");
  });

  test("is the resume step when a session cannot be resumed", async () => {
    /** An earlier session that can't go on broke the resume step. */
    const { host, id } = await pausedAtResume();
    assert.equal(problemOf(host, id).step, "resume");
  });

  test("is the resume step when another session answers", async () => {
    /** A fresh session in place of the one asked for counts as a failed resume (ADR-0013). */
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("Which database?"), { ...pass(), sessionId: "stranger" }] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await answerToStop(id, "postgres", host, runners);
    assert.equal(problemOf(host, id).step, "resume");
  });

  test("is the session step when a session dies before it reports", async () => {
    /** A session that started and died is a problem of its own kind, since it can be resumed. */
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [sessionDied()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.equal(problemOf(host, id).step, "session");
  });

  test("is the validators step when a validator cannot run", async () => {
    /** A validator that can't run at all pauses the run, and is no verdict on the work. */
    const { host, id } = await pausedAtValidators(hub(new NoBranchError(NO_BRANCH)), JUDGED);
    assert.equal(problemOf(host, id).step, "validators");
  });

  test("keeps the denied calls of a session that died", async () => {
    /** Calls refused before the session died are still listed under its station. */
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [sessionDied()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    assert.deepEqual(stored(host, id).denied, { plan: [PROBLEM_DENIED] });
  });
});

describe("retrying a paused run", () => {
  test("starts the session again and carries on", async () => {
    /** Once the start works, the run goes through its remaining stations. */
    const { host, runners, id } = await pausedAtStart(machine(TWO_STATIONS), pass(), pass());
    const end = await retryToStop(id, host, runners);
    assert.deepEqual([end.outcome, end.station], ["pass", "build"]);
  });

  test("starts the session with the same prompt", async () => {
    /** The retried start gives the station what the first try would have. */
    const { host, runners, calls, id } = await pausedAtStart(machine(ONE_STATION), pass());
    await retryToStop(id, host, runners);
    assert.equal(calls[1]?.prompt, calls[0]?.prompt);
  });

  test("starts on the rerun runner when that is what broke", async () => {
    /** A station entered again after it failed keeps its rerun settings over a retry. */
    const host = new FakeHost();
    const m = machine({ plan: { rerunRunner: "other", next: { fail: "plan" } } });
    const { runners, calls } = fakeRunners({ fake: [fail("broken")], other: [cannotStart(), pass()] });
    const { id } = await runToStop(m, host, runners);
    await retryToStop(id, host, runners);
    assert.deepEqual(
      calls.map(({ runner }) => runner),
      ["fake", "other", "other"],
    );
  });

  test("resumes a session that died", async () => {
    /** A dead session goes on where it was, and is not replaced by a new one. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [sessionDied(), pass()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await retryToStop(id, host, runners);
    assert.deepEqual([calls[1]?.kind, calls[1]?.sessionId], ["resume", "fake-1"]);
  });

  test("sends the user's answer again when the resume broke", async () => {
    /** The answer the user gave is not lost with the resume that failed. */
    const { host, runners, calls, id } = await pausedAtResume(pass());
    await retryToStop(id, host, runners);
    assert.deepEqual([calls[2]?.runner, calls[2]?.kind, calls[2]?.prompt, calls[2]?.sessionId], [
      "fake",
      "resume",
      "postgres",
      "fake-1",
    ]);
  });

  test("starts on the rerun runner after another station made the fix", async () => {
    /** A station that failed earlier keeps its rerun settings, though the failure itself is settled by now. */
    const host = new FakeHost();
    const m = machine({ review: { rerunRunner: "other", next: { fail: "fix" } }, fix: { next: { pass: "review" } } });
    const { runners, calls } = fakeRunners({ fake: [fail("broken"), pass()], other: [cannotStart(), pass()] });
    const { id } = await runToStop(m, host, runners);
    await retryToStop(id, host, runners);
    assert.deepEqual(
      calls.map(({ runner }) => runner),
      ["fake", "fake", "other", "other"],
    );
  });

  test("sends the failure again, not an earlier answer, when the resume broke", async () => {
    /** The session is told what it was about to be told (ADR-0013). */
    const host = new FakeHost();
    const vc = hub({ passed: false, reason: "Lint is red", commands: [] }, { passed: true });
    const { runners, calls } = fakeRunners({ fake: [halt("Which database?"), pass(), cannotResume(), pass()] });
    const { id } = await runToStop(validated({ plan: { validators: ["pipeline"] } }), host, runners, {}, vc);
    await answerToStop(id, "postgres", host, runners, vc);
    await retryToStop(id, host, runners, false, vc);
    assert.deepEqual([/Lint is red/.test(calls[2]?.prompt ?? ""), calls[3]?.prompt === calls[2]?.prompt], [true, true]);
  });

  test("does not send an answer again that the dead session already got", async () => {
    /** The session died after the answer reached it, so a later retry repeats only the words to go on. */
    const host = new FakeHost();
    const { runners, calls } = fakeRunners({ fake: [halt("Which database?"), sessionDied(), cannotResume(), pass()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await answerToStop(id, "postgres", host, runners);
    await retryToStop(id, host, runners);
    await retryToStop(id, host, runners);
    assert.deepEqual([calls[2]?.prompt !== "postgres", calls[3]?.prompt === calls[2]?.prompt], [true, true]);
  });

  test("does not run the session again when a validator broke", async () => {
    /** The station's work is done, so only the judging is repeated. */
    const vc = hub(new NoBranchError(NO_BRANCH), { passed: true });
    const { host, runners, calls, id } = await pausedAtValidators(vc, validated({ plan: { validators: ["pipeline"] } }));
    await retryToStop(id, host, runners, false, vc);
    assert.equal(calls.length, 1);
  });

  test("runs every validator of the station again", async () => {
    /** The fix may have changed files, so earlier passes no longer count. */
    const vc = hub(new NoBranchError(NO_BRANCH), { passed: true });
    const { host, runners, id } = await pausedAtValidators(vc, JUDGED, pass());
    await retryToStop(id, host, runners, false, vc);
    assert.deepEqual(host.commands, ["npm test", "npm test"]);
  });

  test("goes on to the next station once the validators pass", async () => {
    /** The run carries on as if the validator had never broken. */
    const vc = hub(new NoBranchError(NO_BRANCH), { passed: true });
    const { host, runners, id } = await pausedAtValidators(vc, JUDGED, pass());
    const end = await retryToStop(id, host, runners, false, vc);
    assert.deepEqual([end.outcome, end.station], ["pass", "build"]);
  });

  test("follows the fail transition when a validator then rejects the work", async () => {
    /** A verdict after a retry is a verdict like any other (ADR-0020). */
    const vc = hub(new NoBranchError(NO_BRANCH), { passed: false, reason: "Lint is red", commands: [] });
    const m = validated({ plan: { validators: ["pipeline"], next: { fail: "fix" } }, fix: {} });
    const { host, runners, id } = await pausedAtValidators(vc, m, pass());
    assert.equal((await retryToStop(id, host, runners, false, vc)).station, "fix");
  });

  test("follows the fail transition when the station then reports fail", async () => {
    /** A station's own fail follows the state machine, retry or not. */
    const m = machine({ plan: { next: { fail: "fix" } }, fix: {} });
    const { host, runners, id } = await pausedAtStart(m, fail("broken"), pass());
    assert.equal((await retryToStop(id, host, runners)).station, "fix");
  });

  test("halts on the station's own question", async () => {
    /** A question after a retry waits for the user, and is no problem. */
    const { host, runners, id } = await pausedAtStart(machine(ONE_STATION), halt("Which database?"));
    await retryToStop(id, host, runners);
    assert.equal(stored(host, id).status, "halted");
  });

  test("does not count as a station visit", async () => {
    /** The station was entered once, however often its step was repeated. */
    const { host, runners, id } = await pausedAtStart(machine(ONE_STATION), pass());
    await retryToStop(id, host, runners);
    assert.deepEqual(stored(host, id).visits, { plan: 1 });
  });

  test("is allowed on a station at its visit limit", async () => {
    /** A visit limit counts entries, so it never blocks a retry. */
    const { host, runners, id } = await pausedAtStart(machine({ plan: { visitLimit: 1 } }), pass());
    assert.equal((await retryToStop(id, host, runners)).outcome, "pass");
  });

  test("leaves the visit limit to end the run", async () => {
    /** A station that reaches its limit after a retry ends the run, and does not pause it. */
    const m = machine({ plan: { visitLimit: 1, next: { fail: RESUME } } });
    const { host, runners, id } = await pausedAtStart(m, fail("broken"));
    await retryToStop(id, host, runners);
    const run = stored(host, id);
    assert.deepEqual([run.status, run.outcome], ["ended", "halt"]);
  });

  test("clears the problem", async () => {
    /** A run that carried on holds no problem any more. */
    const { host, runners, id } = await pausedAtStart(machine(ONE_STATION), pass());
    await retryToStop(id, host, runners);
    assert.equal(stored(host, id).problem, undefined);
  });

  test("works after the host restarted", async () => {
    /** A new engine that only has the stored run can still retry it. */
    const { host, runners, calls, id } = await pausedAtResume(pass());
    const restarted = new Engine(host, hub());
    await (await restarted.retry({ id, startOver: false, runners })).finished;
    assert.equal(calls[2]?.prompt, "postgres");
  });
});

describe("starting a station over", () => {
  test("runs the station in a new session", async () => {
    /** With the user's agreement, a station whose session is gone begins again. */
    const { host, runners, calls, id } = await pausedAtResume(pass());
    await retryToStop(id, host, runners, true);
    assert.equal(calls[2]?.kind, "run");
  });

  test("gives the new session the station's full prompt", async () => {
    /** The new session knows nothing, so it gets what the first one got. */
    const { host, runners, calls, id } = await pausedAtResume(pass());
    await retryToStop(id, host, runners, true);
    assert.match(calls[2]?.prompt ?? "", /^run:plan-skill/);
  });

  test("does not count as a station visit", async () => {
    /** Starting over is a retry, so it costs no visit either. */
    const { host, runners, id } = await pausedAtResume(pass());
    const { visits } = stored(host, id);
    await retryToStop(id, host, runners, true);
    assert.deepEqual(stored(host, id).visits, visits);
  });

  test("includes the station's earlier questions and answers in the new session's prompt", async () => {
    /** A fresh session replacing a lost one still knows what the user already decided. */
    const { host, runners, calls, id } = await pausedAtResume(pass());
    await retryToStop(id, host, runners, true);
    assert.match(calls[2]?.prompt ?? "", /Which database\?[\s\S]*postgres/);
  });

  test("does not duplicate a validator halt's answer in the new session's prompt", async () => {
    /** A validator halt's answer already travels in the carried failure block. */
    const host = new FakeHost();
    const vc = hub({ passed: false, reason: "Lint is red", commands: [] }, { passed: true });
    const { runners, calls } = fakeRunners({ fake: [pass(), cannotResume(), pass()] });
    const m = validated({ plan: { validators: ["pipeline"], onValidatorFail: "halt" } });
    const { id } = await runToStop(m, host, runners, {}, vc);
    await answerToStop(id, "fix the lint error", host, runners, vc);
    await retryToStop(id, host, runners, true, vc);
    const matches = (calls[2]?.prompt ?? "").match(/fix the lint error/g) ?? [];
    assert.equal(matches.length, 1);
  });
});

describe("a step that breaks again", () => {
  test("pauses the run again", async () => {
    /** A retry that breaks leaves the run waiting for the next one. */
    const { host, runners, id } = await pausedAtStart(machine(ONE_STATION), cannotStart());
    assert.equal((await retryToStop(id, host, runners)).outcome, "paused");
  });

  test("counts the first time as one", async () => {
    /** The count includes the break it is saved with. */
    const { host, id } = await pausedAtStart();
    assert.equal(problemOf(host, id).timesInARow, 1);
  });

  test("counts every time in a row", async () => {
    /** Three breaks of the same step in a row make three. */
    const { host, runners, id } = await pausedAtStart(machine(ONE_STATION), cannotStart(), cannotStart());
    await retryToStop(id, host, runners);
    await retryToStop(id, host, runners);
    assert.equal(problemOf(host, id).timesInARow, 3);
  });

  test("counts from one when another step breaks", async () => {
    /** A session that started has got past the start step, so its death is a first. */
    const { host, runners, id } = await pausedAtStart(machine(ONE_STATION), sessionDied());
    await retryToStop(id, host, runners);
    assert.equal(problemOf(host, id).timesInARow, 1);
  });

  test("counts from one again in a later station", async () => {
    /** A step that went through is not in the same row as the next station's. */
    const { host, runners, id } = await pausedAtStart(machine(TWO_STATIONS), pass(), cannotStart());
    await retryToStop(id, host, runners);
    assert.equal(problemOf(host, id).timesInARow, 1);
  });
});

describe("ending a paused run", () => {
  test("ends it as stopped", async () => {
    /** The user can give up on a paused run. */
    const { host, id } = await pausedAtStart();
    await new Engine(host, hub()).end(id);
    const { status, outcome } = stored(host, id);
    assert.deepEqual([status, outcome], ["ended", "stopped"]);
  });

  test("marks the paused station as stopped and clears the problem", async () => {
    /** An ended run leaves no station waiting on a problem. */
    const { host, id } = await pausedAtStart();
    await new Engine(host, hub()).end(id);
    const run = stored(host, id);
    assert.deepEqual([run.stations["plan"], run.problem], ["stopped", undefined]);
  });
});

describe("a retry or answer that is refused", () => {
  test("refuses to retry a run that does not exist", async () => {
    /** An unknown id names no paused run. */
    const { runners } = fakeRunners({ fake: [] });
    await assert.rejects(new Engine(new FakeHost(), hub()).retry({ id: "ghost", startOver: false, runners }), NoPausedRunError);
  });

  test("refuses to retry a halted run", async () => {
    /** A question takes an answer, never a retry. */
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [halt("Which database?")] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await assert.rejects(retryToStop(id, host, runners), NoPausedRunError);
  });

  test("refuses to retry a run that has ended", async () => {
    /** An ended run stays ended. */
    const host = new FakeHost();
    const { runners } = fakeRunners({ fake: [pass()] });
    const { id } = await runToStop(machine(ONE_STATION), host, runners);
    await assert.rejects(retryToStop(id, host, runners), NoPausedRunError);
  });

  test("refuses the second of two retries at once", async () => {
    /** One problem gets one retry, so the step never runs twice side by side. */
    const { host, runners, id } = await pausedAtStart(machine(ONE_STATION), pass(), pass());
    const engine = new Engine(host, hub());
    const both = await Promise.allSettled([
      engine.retry({ id, startOver: false, runners }),
      engine.retry({ id, startOver: false, runners }),
    ]);
    const refusals = both.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(
      refusals.map((reason) => reason instanceof NoPausedRunError),
      [true],
    );
  });

  test("refuses to answer a paused run", async () => {
    /** A problem takes a retry, never an answer. */
    const { host, runners, id } = await pausedAtStart();
    await assert.rejects(answerToStop(id, "postgres", host, runners), NoHaltedRunError);
  });

  test("refuses a retry when a station's runner is missing", async () => {
    /** The runner table is checked before the run moves. */
    const { host, id } = await pausedAtStart();
    await assert.rejects(new Engine(host, hub()).retry({ id, startOver: false, runners: {} }), UnknownRunnerError);
  });

  test("refuses a retry when a CI validator's module is missing", async () => {
    /** An engine without the module can't judge the run's stations. */
    const { host, runners, id } = await pausedAtStart(JUDGED);
    await assert.rejects(retryToStop(id, host, runners, false, {}), UnknownVersionControlError);
  });
});

// ---------------------------------------------------------------------------
// Harness hooks
// ---------------------------------------------------------------------------

const HOOK_TESTS = "npm test";
const ALL_OUTCOMES: readonly Outcome[] = ["pass", "fail", "halt"];

const enterHook = (command: string, rest: Partial<HarnessHook> = {}): HarnessHook => ({ on: "enter", command, ...rest });
const reportHook = (command: string, rest: Partial<HarnessHook> = {}): HarnessHook => ({ on: "report", command, ...rest });
const exitHook = (command: string, rest: Partial<HarnessHook> = {}): HarnessHook => ({ on: "exit", command, ...rest });

/** A machine whose stations use their own names as models so `host.log` names each station's session. */
function hookMachine(
  harnessHooks: Readonly<Record<string, HarnessHook>>,
  stations: Record<string, StationSpec>,
  inputs: StateMachine["inputs"] = {},
): StateMachine {
  const named = Object.fromEntries(Object.entries(stations).map(([name, spec]) => [name, { model: name, ...spec }]));
  return { ...machine(named, 5, inputs), validators: { tests: { command: HOOK_TESTS } }, harnessHooks };
}

/** A host, engine and runner set whose sessions report `outcomes` in turn, sharing `host.log`. */
function hookEnv(...outcomes: Outcome[]) {
  const host = new FakeHost();
  const engine = new Engine(host, {});
  const steps = outcomes.map((outcome): Reply => (outcome === "halt" ? halt("Which one?") : outcome === "fail" ? fail("it broke") : pass()));
  const { runners, calls } = fakeRunners({ fake: steps }, host.log);
  const latest = (): RunSnapshot => {
    const run = host.saves.at(-1);
    assert.ok(run, "no snapshot was saved");
    return run;
  };
  const variablesOf = (command: string): Variables => {
    const started = host.started.find((one) => one.args[1] === command);
    assert.ok(started, `"${command}" never ran`);
    return started.variables;
  };
  return {
    host,
    calls,
    latest,
    variablesOf,
    start: async (m: StateMachine, inputs: Record<string, string> = {}): Promise<RunEnd> =>
      (await start(engine, m, runners, inputs)).finished,
    answer: async (text: string): Promise<RunEnd> => (await answer(engine, latest().id, text, runners)).finished,
    retry: async (startOver = false): Promise<RunEnd> => {
      assert.equal(latest().status, "paused");
      return (await engine.retry({ id: latest().id, startOver, runners })).finished;
    },
    end: (): Promise<void> => engine.end(latest().id),
  };
}

/** Start a run and let it move as far as a held command allows. */
async function startHeld(
  env: ReturnType<typeof hookEnv>,
  m: StateMachine,
): Promise<{ engineDone: Promise<RunEnd> }> {
  const engineDone = env.start(m);
  await settle();
  return { engineDone };
}

describe("when harness hooks run", () => {
  test("an enter hook runs before the session starts", async () => {
    /** The engine runs enter hooks as the station is entered. */
    const env = hookEnv("pass");
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    assert.deepEqual(env.host.log, ["prepare", "session build"]);
  });

  test("a report hook runs after the session reports and before the validators", async () => {
    /** A validator judges the work as the report hook left it, such as pushed. */
    const env = hookEnv("pass");
    await env.start(hookMachine({ push: reportHook("push") }, { build: { validators: ["tests"], harnessHooks: ["push"] } }));
    assert.deepEqual(env.host.log, ["session build", "push", HOOK_TESTS]);
  });

  test("an exit hook runs after the validators", async () => {
    /** The outcome is final only once the validators have judged the pass. */
    const env = hookEnv("pass");
    await env.start(hookMachine({ merge: exitHook("merge") }, { build: { validators: ["tests"], harnessHooks: ["merge"] } }));
    assert.deepEqual(env.host.log, ["session build", HOOK_TESTS, "merge"]);
  });

  test("an exit hook runs before the next station starts", async () => {
    /** The run moves on only after the exit hook is done. */
    const env = hookEnv("pass", "pass");
    const stations = { build: { harnessHooks: ["merge"], next: { pass: "review" } }, review: {} };
    await env.start(hookMachine({ merge: exitHook("merge") }, stations));
    assert.deepEqual(env.host.log, ["session build", "merge", "session review"]);
  });

  test("a report hook runs at a station that skips its validators", async () => {
    /** `yolo` turns off validators, not harness hooks. */
    const env = hookEnv("pass");
    const build: StationSpec = { validators: ["tests"], onValidatorFail: "yolo", harnessHooks: ["push"] };
    await env.start(hookMachine({ push: reportHook("push") }, { build }));
    assert.deepEqual(env.host.log, ["session build", "push"]);
  });

  test("hooks for the same moment run in the order the station lists them", async () => {
    /** The station's list sets the order, not the definitions. */
    const env = hookEnv("pass");
    const hooks = { first: enterHook("first"), second: enterHook("second") };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["second", "first"] } }));
    assert.deepEqual(env.host.log, ["second", "first", "session build"]);
  });

  test("a hook waits until the one before it has exited", async () => {
    /** Hooks for the same moment run one at a time. */
    const env = hookEnv("pass");
    env.host.held.add("first");
    const hooks = { first: enterHook("first"), second: enterHook("second") };
    const { engineDone } = await startHeld(env, hookMachine(hooks, { build: { harnessHooks: ["first", "second"] } }));
    const whileHeld = [...env.host.log];
    env.host.shells[0]?.release();
    await engineDone;
    assert.deepEqual(whileHeld, ["first"]);
  });
});

describe("what a hook's command can read", () => {
  test("the station's name", async () => {
    /** One script can serve several stations. */
    const env = hookEnv("pass");
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    assert.equal(env.variablesOf("prepare")["HARNESS_STATION"], "build");
  });

  test("the run's inputs", async () => {
    /** A hook reads an input the way a validator does (ADR-0025). */
    const env = hookEnv("pass");
    const m = hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }, { ticket: { required: true } });
    await env.start(m, { ticket: "42" });
    assert.equal(env.variablesOf("prepare")["HARNESS_INPUT_TICKET"], "42");
  });

  test("no outcome in an enter hook, even when the host's own environment has one", async () => {
    /** Nothing has been reported yet, so a stray value must not leak in. */
    const env = hookEnv("pass");
    env.host.surrounding = { HARNESS_OUTCOME: "fail" };
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    assert.equal(env.variablesOf("prepare")["HARNESS_OUTCOME"], undefined);
  });

  test("the reported outcome in a report hook", async () => {
    /** The outcome so far is what the session said. */
    const env = hookEnv("fail");
    const hooks = { push: reportHook("push", { outcomes: ["fail"] }) };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["push"] } }));
    assert.equal(env.variablesOf("push")["HARNESS_OUTCOME"], "fail");
  });

  test("the final outcome in an exit hook", async () => {
    /** Failed validators turn a reported pass into a fail. */
    const env = hookEnv("pass", "pass");
    env.host.exits.set(HOOK_TESTS, [1]);
    const hooks = { clean: exitHook("clean", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["clean"], next: { fail: "fix" } };
    await env.start(hookMachine(hooks, { build, fix: {} }));
    assert.equal(env.variablesOf("clean")["HARNESS_OUTCOME"], "fail");
  });
});

describe("which outcomes a hook runs on", () => {
  for (const moment of ["report", "exit"] as const) {
    for (const outcome of ALL_OUTCOMES) {
      test(`${moment === "exit" ? "an exit" : "a report"} hook that lists all three runs on ${outcome}`, async () => {
        /** No outcome is off limits, and all three may be listed at once. */
        const env = hookEnv(outcome);
        const hooks = { any: { on: moment, command: "any", outcomes: ALL_OUTCOMES } };
        await env.start(hookMachine(hooks, { build: { harnessHooks: ["any"] } }));
        assert.deepEqual(env.host.log, ["session build", "any"]);
      });
    }

    test(`${moment === "exit" ? "an exit" : "a report"} hook that lists none runs only on pass`, async () => {
      /** The happy path is the default, and a skipped hook does not hold back the next one. */
      const env = hookEnv("fail");
      const hooks = { plain: { on: moment, command: "plain" }, any: { on: moment, command: "any", outcomes: ALL_OUTCOMES } };
      await env.start(hookMachine(hooks, { build: { harnessHooks: ["plain", "any"] } }));
      assert.deepEqual(env.host.log, ["session build", "any"]);
    });

    test(`${moment === "exit" ? "an exit" : "a report"} hook that lists none runs on pass`, async () => {
      /** Leaving the list out means pass. */
      const env = hookEnv("pass");
      const hooks = { plain: { on: moment, command: "plain" } };
      await env.start(hookMachine(hooks, { build: { harnessHooks: ["plain"] } }));
      assert.deepEqual(env.host.log, ["session build", "plain"]);
    });

    test(`${moment === "exit" ? "an exit" : "a report"} hook that writes pass out runs on pass`, async () => {
      /** Writing the default is allowed and changes nothing. */
      const env = hookEnv("pass");
      const hooks = { plain: { on: moment, command: "plain", outcomes: ["pass"] as const } };
      await env.start(hookMachine(hooks, { build: { harnessHooks: ["plain"] } }));
      assert.deepEqual(env.host.log, ["session build", "plain"]);
    });
  }

  test("a report hook goes by what the session reported, not by the validators", async () => {
    /** The validators have not run yet when a report hook does. */
    const env = hookEnv("pass", "pass");
    env.host.exits.set(HOOK_TESTS, [1]);
    const hooks = { passed: reportHook("passed"), failed: reportHook("failed", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["passed", "failed"], next: { fail: "fix" } };
    await env.start(hookMachine(hooks, { build, fix: {} }));
    assert.deepEqual(env.host.log, ["session build", "passed", HOOK_TESTS, "session fix"]);
  });

  test("an exit hook goes by the final outcome, not by what the session reported", async () => {
    /** Work whose validators failed never reaches a hook meant for a pass. */
    const env = hookEnv("pass", "pass");
    env.host.exits.set(HOOK_TESTS, [1]);
    const hooks = { passed: exitHook("passed"), failed: exitHook("failed", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["passed", "failed"], next: { fail: "fix" } };
    await env.start(hookMachine(hooks, { build, fix: {} }));
    assert.deepEqual(env.host.log, ["session build", HOOK_TESTS, "failed", "session fix"]);
  });

  test("a run that hits a visit limit runs no hooks for the visit it refused", async () => {
    /** The station was not entered again, so it has no new outcome. */
    const env = hookEnv("fail");
    const hooks = { prepare: enterHook("prepare"), any: exitHook("any", { outcomes: ALL_OUTCOMES }) };
    const build: StationSpec = { harnessHooks: ["prepare", "any"], next: { fail: "build" }, visitLimit: 1 };
    await env.start(hookMachine(hooks, { build }));
    assert.deepEqual(env.host.log, ["prepare", "session build", "any"]);
  });
});

describe("exit hooks at a station that asks about failed validators", () => {
  const hooks = { waiting: exitHook("waiting", { outcomes: ["halt"] }), failed: exitHook("failed", { outcomes: ["fail"] }) };
  const stations: Record<string, StationSpec> = {
    build: {
      validators: ["tests"],
      onValidatorFail: "halt",
      harnessHooks: ["waiting", "failed"],
      next: { fail: "fix" },
    },
    fix: {},
  };

  function failing() {
    const env = hookEnv("pass", "pass");
    env.host.exits.set(HOOK_TESTS, [1]);
    return env;
  }

  test("a hook for halt runs when the run stops to ask", async () => {
    /** Only the halt hook runs while the user has not answered. */
    const env = failing();
    await env.start(hookMachine(hooks, stations));
    assert.deepEqual(env.host.log, ["session build", HOOK_TESTS, "waiting"]);
  });

  test("a hook for halt runs before the user is asked", async () => {
    /** The question goes out only once the hook is done. */
    const env = failing();
    await env.start(hookMachine(hooks, stations));
    const waiting = env.host.shells.find(({ script }) => script === "waiting");
    assert.equal(waiting?.savedBefore.includes("halted"), false);
  });

  test("a hook for fail runs after the answer and before the next station", async () => {
    /** The answer turns the halt into a fail, which has its own hooks. */
    const env = failing();
    await env.start(hookMachine(hooks, stations));
    await env.answer("update the tests");
    assert.deepEqual(env.host.log, ["session build", HOOK_TESTS, "waiting", "failed", "session fix"]);
  });
});

describe("enter hooks when a visit continues a session", () => {
  test("run again when an answer continues the session", async () => {
    /** Every visit runs its enter hooks unless the hook says otherwise. */
    const env = hookEnv("halt", "pass");
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    await env.answer("this one");
    assert.deepEqual(env.host.log, ["prepare", "session build", "prepare", "resume build"]);
  });

  test("run again when a failed validator continues the session", async () => {
    /** A failure sent back into the session is a visit too (ADR-0020). */
    const env = hookEnv("pass", "pass");
    env.host.exits.set(HOOK_TESTS, [1, 0]);
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["prepare"] };
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build }));
    assert.deepEqual(env.host.log, ["prepare", "session build", HOOK_TESTS, "prepare", "resume build", HOOK_TESTS]);
  });

  test("are skipped when set to new sessions only", async () => {
    /** A script that is unsafe to run twice can stay out of a continued session. */
    const env = hookEnv("halt", "pass");
    const hooks = { fresh: enterHook("fresh", { onResume: false }) };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["fresh"] } }));
    await env.answer("this one");
    assert.deepEqual(env.host.log, ["fresh", "session build", "resume build"]);
  });

  test("set to new sessions only run when the station is entered again in a new session", async () => {
    /** The setting is about the session, not about the first visit. */
    const env = hookEnv("fail", "pass");
    const hooks = { fresh: enterHook("fresh", { onResume: false }) };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["fresh"], next: { fail: "build" } } }));
    assert.deepEqual(env.host.log, ["fresh", "session build", "fresh", "session build"]);
  });
});

describe("settings a station overrides", () => {
  test("outcomes a station sets replace the hook's own", async () => {
    /** The station's list wins over the default. */
    const env = hookEnv("fail");
    const harnessHooks = [{ name: "push", outcomes: ["fail"] as const }];
    await env.start(hookMachine({ push: reportHook("push") }, { build: { harnessHooks } }));
    assert.deepEqual(env.host.log, ["session build", "push"]);
  });

  test("whether a hook runs on a continued session can differ per station", async () => {
    /** The station's setting wins over the default. */
    const env = hookEnv("halt", "pass");
    const harnessHooks = [{ name: "prepare", onResume: false }];
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks } }));
    await env.answer("this one");
    assert.deepEqual(env.host.log, ["prepare", "session build", "resume build"]);
  });

  test("what a failure does can differ per station", async () => {
    /** A hook that pauses by default can be ignored at one station. */
    const env = hookEnv("pass");
    env.host.exits.set("prepare", [1]);
    const harnessHooks = [{ name: "prepare", onFail: "ignore" as const }];
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks } }));
    assert.deepEqual(env.host.log, ["prepare", "session build"]);
  });

  test("an override at one station leaves the others on the hook's own settings", async () => {
    /** `build` moves the hook to halts, and `review` still runs it on a pass. */
    const env = hookEnv("pass", "pass");
    const stations: Record<string, StationSpec> = {
      build: { harnessHooks: [{ name: "push", outcomes: ["halt"] }], next: { pass: "review" } },
      review: { harnessHooks: ["push"] },
    };
    await env.start(hookMachine({ push: reportHook("push") }, stations));
    assert.deepEqual(env.host.log, ["session build", "session review", "push"]);
  });

  test("a setting the station leaves out stays the hook's own", async () => {
    /** Overriding one setting does not reset the others to the harness's defaults. */
    const env = hookEnv("fail");
    const hooks = { push: reportHook("push", { outcomes: ["fail"] }) };
    const harnessHooks = [{ name: "push", onFail: "ignore" as const }];
    await env.start(hookMachine(hooks, { build: { harnessHooks } }));
    assert.deepEqual(env.host.log, ["session build", "push"]);
  });

  test("a station may list one hook twice with different settings", async () => {
    /** Each entry stands on its own. */
    const env = hookEnv("pass");
    const harnessHooks: HarnessHookEntry[] = [{ name: "push", outcomes: ["fail"] }, "push", { name: "push", outcomes: ["pass"] }];
    await env.start(hookMachine({ push: reportHook("push") }, { build: { harnessHooks } }));
    assert.deepEqual(env.host.log, ["session build", "push", "push"]);
  });
});

describe("a hook that fails on halt", () => {
  const ENTER_HOOKS = { first: enterHook("first"), second: enterHook("second"), third: enterHook("third") };
  const LISTS_THREE = { build: { harnessHooks: ["first", "second", "third"] } };

  /** An environment where the command fails the first time and passes after that. */
  function failingOnce(command: string, ...outcomes: Outcome[]) {
    const env = hookEnv(...outcomes);
    env.host.exits.set(command, [1, 0]);
    env.host.prints.set(command, "not logged in");
    return env;
  }

  test("pauses the run", async () => {
    /** Halt is what a failure does when the hook sets nothing. */
    const end = await failingOnce("second", "pass").start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    assert.equal(end.outcome, "paused");
  });

  test("gives the hook's name and what it printed", async () => {
    /** The main agent needs both to fix it. */
    const env = failingOnce("second", "pass");
    await env.start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    assert.deepEqual(env.latest().problem, {
      station: "build",
      step: "hook",
      printed: "not logged in",
      timesInARow: 1,
      hook: { name: "second", moment: "enter", position: 1 },
    });
  });

  test("gives the exit code when the hook printed nothing", async () => {
    /** A silent script still leaves something to go on. */
    const env = hookEnv("pass");
    env.host.exits.set("first", [37]);
    env.host.prints.set("first", "");
    await env.start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    assert.match(env.latest().problem?.printed ?? "", /\b37\b/);
  });

  test("holds back the hooks after it and the session", async () => {
    /** Nothing goes on from a broken step. */
    const env = failingOnce("second", "pass");
    await env.start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    assert.deepEqual(env.host.log, ["first", "second"]);
  });

  test("runs again on a retry, and then the ones after it", async () => {
    /** The hooks that already passed do not repeat. */
    const env = failingOnce("second", "pass");
    await env.start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    await env.retry();
    assert.deepEqual(env.host.log, ["first", "second", "second", "third", "session build"]);
  });

  test("does not use up a visit when it is retried", async () => {
    /** A visit limit never ends a run for its breakages (ADR-0036). */
    const env = failingOnce("second", "pass");
    await env.start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    await env.retry();
    assert.equal(env.latest().visits["build"], 1);
  });

  test("counts how many times in a row it has failed", async () => {
    /** The main agent asks the user once its fixes keep failing. */
    const env = hookEnv("pass");
    env.host.exits.set("second", [1]);
    await env.start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    await env.retry();
    assert.equal(env.latest().problem?.timesInARow, 2);
  });

  test("starts the count again when a different hook fails", async () => {
    /** Fixing one hook is progress, even when the next one breaks. */
    const env = failingOnce("second", "pass");
    env.host.exits.set("third", [1]);
    await env.start(hookMachine(ENTER_HOOKS, LISTS_THREE));
    await env.retry();
    assert.deepEqual([env.latest().problem?.hook?.name, env.latest().problem?.timesInARow], ["third", 1]);
  });

  test("on enter still sends the user's answer into the session after a retry", async () => {
    /** The answer waits for the hook and is not lost. */
    const env = hookEnv("halt", "pass");
    env.host.exits.set("prepare", [0, 1, 0]);
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    await env.answer("this one");
    await env.retry();
    assert.deepEqual([env.host.log.at(-1), env.calls.at(-1)?.prompt], ["resume build", "this one"]);
  });

  test("on report goes on to the validators after a retry", async () => {
    /** The session's work stands, so it does not run again. */
    const env = failingOnce("push", "pass");
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["push"] };
    await env.start(hookMachine({ push: reportHook("push") }, { build }));
    await env.retry();
    assert.deepEqual(env.host.log, ["session build", "push", "push", HOOK_TESTS]);
  });

  test("on exit goes on to the next station after a retry", async () => {
    /** Neither the session nor the validators run again. */
    const env = failingOnce("merge", "pass", "pass");
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["merge"], next: { pass: "review" } };
    await env.start(hookMachine({ merge: exitHook("merge") }, { build, review: {} }));
    await env.retry();
    assert.deepEqual(env.host.log, ["session build", HOOK_TESTS, "merge", "merge", "session review"]);
  });

  test("on exit after a reported fail still carries the reason on after a retry", async () => {
    /** The next station learns why the last one failed. */
    const env = failingOnce("clean", "fail", "pass");
    const hooks = { clean: exitHook("clean", { outcomes: ["fail"] }) };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["clean"], next: { fail: "fix" } }, fix: {} }));
    await env.retry();
    assert.match(env.calls[1]?.prompt ?? "", /it broke/);
  });

  test("on exit after failed validators still carries them on after a retry", async () => {
    /** The next station learns which command failed. */
    const env = failingOnce("clean", "pass", "pass");
    env.host.exits.set(HOOK_TESTS, [1]);
    const hooks = { clean: exitHook("clean", { outcomes: ["fail"] }) };
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["clean"], next: { fail: "fix" } };
    await env.start(hookMachine(hooks, { build, fix: {} }));
    await env.retry();
    assert.match(env.calls[1]?.prompt ?? "", /npm test/);
  });

  test("on exit after an answer still carries the answer on after a retry", async () => {
    /** The user does not have to answer twice. */
    const env = failingOnce("clean", "pass", "pass");
    env.host.exits.set(HOOK_TESTS, [1]);
    const hooks = { clean: exitHook("clean", { outcomes: ["fail"] }) };
    const build: StationSpec = {
      validators: ["tests"],
      onValidatorFail: "halt",
      harnessHooks: ["clean"],
      next: { fail: "fix" },
    };
    await env.start(hookMachine(hooks, { build, fix: {} }));
    await env.answer("update the tests");
    await env.retry();
    assert.match(env.calls[1]?.prompt ?? "", /update the tests/);
  });

  test("on exit after a halt still asks the station's question after a retry", async () => {
    /** The question waits for the hook and is not lost. */
    const env = failingOnce("waiting", "halt");
    const hooks = { waiting: exitHook("waiting", { outcomes: ["halt"] }) };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["waiting"] } }));
    const end = await env.retry();
    assert.deepEqual([end.outcome, end.question], ["halt", "Which one?"]);
  });

  test("on enter runs again before the new session when the station starts over", async () => {
    /** Starting over replaces the session, not the hook that has to pass first. */
    const env = hookEnv("halt", "pass");
    env.host.exits.set("prepare", [0, 1, 0]);
    await env.start(hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }));
    await env.answer("this one");
    await env.retry(true);
    assert.deepEqual(env.host.log, ["prepare", "session build", "prepare", "prepare", "session build"]);
  });

  test("on enter runs an earlier new-sessions-only hook when the station starts over", async () => {
    /** A hook skipped on the continued session still runs once the retry starts a fresh one. */
    const env = hookEnv("halt", "pass");
    env.host.exits.set("check", [0, 1, 0]);
    const hooks = {
      setup: enterHook("setup", { onResume: false }),
      check: enterHook("check"),
    };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["setup", "check"] } }));
    await env.answer("this one");
    await env.retry(true);
    assert.deepEqual(env.host.log, ["setup", "check", "session build", "check", "setup", "check", "session build"]);
  });

  for (const moment of ["report", "exit"] as const) {
    test(`on ${moment} leaves the enter hooks out when the station starts over`, async () => {
      /** Starting over is not a new visit, so only the work and what follows it repeat. */
      const env = failingOnce("broken", "pass", "pass");
      const hooks = { prepare: enterHook("prepare"), broken: { on: moment, command: "broken" } };
      await env.start(hookMachine(hooks, { build: { harnessHooks: ["prepare", "broken"] } }));
      await env.retry(true);
      assert.deepEqual(env.host.log, ["prepare", "session build", "broken", "session build", "broken"]);
    });
  }
});

describe("a hook that fails on ignore", () => {
  const hooks = { push: reportHook("push", { onFail: "ignore" }), after: reportHook("after") };

  test("lets the run carry on", async () => {
    /** The hooks after it and the next station still run. */
    const env = hookEnv("pass", "pass");
    env.host.exits.set("push", [1]);
    const build: StationSpec = { harnessHooks: ["push", "after"], next: { pass: "review" } };
    await env.start(hookMachine(hooks, { build, review: {} }));
    assert.deepEqual(env.host.log, ["session build", "push", "after", "session review"]);
  });

  test("is kept with the run under its station", async () => {
    /** The pane reads the failure from the snapshot. */
    const env = hookEnv("pass");
    env.host.exits.set("push", [1]);
    env.host.prints.set("push", "no remote");
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["push"] } }));
    assert.deepEqual(env.latest().hookFailures, { build: [{ hook: "push", printed: "no remote" }] });
  });

  test("is dropped once a later visit's hook succeeds", async () => {
    /** The pane shows how the station's latest visit went. */
    const env = hookEnv("pass", "pass");
    env.host.exits.set("prepare", [1, 0]);
    env.host.exits.set(HOOK_TESTS, [1, 0]);
    const build: StationSpec = { validators: ["tests"], harnessHooks: ["prepare"] };
    await env.start(hookMachine({ prepare: enterHook("prepare", { onFail: "ignore" }) }, { build }));
    const shown = (run: RunSnapshot): boolean => (run.hookFailures?.["build"] ?? []).length > 0;
    assert.deepEqual([env.host.saves.some(shown), shown(env.latest())], [true, false]);
  });

  test("is dropped when the station starts over", async () => {
    /** A fresh session does not keep ignored failures from the abandoned attempt. */
    const env = hookEnv("pass", "pass");
    env.host.exits.set("broken", [1, 0]);
    env.host.exits.set("warn", [1, 0]);
    const hooks = {
      warn: reportHook("warn", { onFail: "ignore" }),
      broken: reportHook("broken"),
    };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["warn", "broken"] } }));
    assert.equal(env.latest().hookFailures?.["build"]?.length, 1);
    await env.retry(true);
    assert.equal(env.latest().hookFailures, undefined);
  });

  test("keeps the station running while report and exit hooks are still going", async () => {
    /** A station does not show pass before its validators and exit hooks finish. */
    const env = hookEnv("pass");
    env.host.exits.set("warnReport", [1]);
    env.host.exits.set("warnExit", [1]);
    const hooks = {
      warnReport: reportHook("warnReport", { onFail: "ignore" }),
      warnExit: exitHook("warnExit", { onFail: "ignore" }),
    };
    await env.start(hookMachine(hooks, { build: { harnessHooks: ["warnReport", "warnExit"] } }));
    const midRunSaves = env.host.saves.filter((run) => run.status === "running" && run.hookFailures?.["build"] !== undefined);
    assert.deepEqual(
      midRunSaves.map((run) => run.stations["build"]),
      ["running", "running"],
    );
    assert.equal(env.latest().stations["build"], "pass");
  });
});

describe("ending a run while a hook runs", () => {
  /** A run whose enter hook runs until something stops it. */
  async function midHook(): Promise<{ env: ReturnType<typeof hookEnv>; engineDone: Promise<RunEnd> }> {
    const env = hookEnv("pass");
    env.host.held.add("prepare");
    const { engineDone } = await startHeld(
      env,
      hookMachine({ prepare: enterHook("prepare") }, { build: { harnessHooks: ["prepare"] } }),
    );
    assert.deepEqual(env.host.log, ["prepare"]);
    return { env, engineDone };
  }

  test("stops the hook", async () => {
    /** No script outlives its run. */
    const { env } = await midHook();
    await env.end();
    assert.equal(env.host.shells[0]?.stopped, true);
  });

  test("ends the run as stopped, not paused", async () => {
    /** A hook the user stopped did not break. */
    const { env, engineDone } = await midHook();
    await env.end();
    assert.equal((await engineDone).outcome, "stopped");
  });

  test("starts no session after the hook", async () => {
    /** Nothing of the run goes on. */
    const { env, engineDone } = await midHook();
    await env.end();
    await engineDone;
    assert.deepEqual(env.host.log, ["prepare"]);
  });
});

describe("starting a machine that names an unknown harness hook", () => {
  for (const [form, entry] of [["a name", "missing"], ["an override", { name: "missing" }]] as const) {
    test(`is refused when the station lists it as ${form}`, async () => {
      /** The engine checks a machine that did not come through the loader. */
      const started = hookEnv("pass").start(hookMachine({}, { build: { harnessHooks: [entry] } }));
      await assert.rejects(started, (error) => error instanceof UnknownHarnessHookError && error.harnessHook === "missing");
    });
  }

  test("is refused when the station names a built-in object property", async () => {
    /** Only harness hooks the machine itself defines count. */
    const started = hookEnv("pass").start(hookMachine({}, { build: { harnessHooks: ["toString"] } }));
    await assert.rejects(started, (error) => error instanceof UnknownHarnessHookError && error.harnessHook === "toString");
  });
});

// ---------------------------------------------------------------------------
// Recording a running session and recovering after the host dies
// ---------------------------------------------------------------------------

const RECOVERY_CONTINUE = /continue where you left off/i;
const RECOVERY_SETUP = "npm ci";
const RECOVERY_CHECK = "npm test";
const RECOVERY_PLAN = machine(ONE_STATION);
const RECOVERY_HOOKED: StateMachine = {
  ...machine({ plan: { harnessHooks: ["setup"] } }),
  harnessHooks: { setup: { on: "enter", command: RECOVERY_SETUP } },
};

const neverSettles = <T,>(): Promise<T> => new Promise<T>(() => {});
const workingNamed = (id = "session-1"): Step => (request) => {
  request.onSession(id);
  return neverSettles();
};
const workingUnnamed: Step = () => neverSettles();
const passesNamed = (id = "session-1"): Step => (request) => {
  request.onSession(id);
  return { ...pass(), sessionId: id };
};
const asksNamed = (question = "Which database?", id = "session-1"): Step => (request) => {
  request.onSession(id);
  return { ...halt(question), sessionId: id };
};
const answeredByAnother: Step = (request) => {
  request.onSession("stranger");
  return { ...pass(), sessionId: "stranger" };
};

function storedRun(host: FakeHost): RunSnapshot {
  const [run] = host.snapshots.values();
  assert.ok(run, "expected a stored run");
  return structuredClone(run);
}

/** Start a run, let it go as far as it can, and then have the host die and start again. */
async function killed(
  { before, after = [] }: { readonly before: readonly Step[]; readonly after?: readonly Step[] },
  m: StateMachine = RECOVERY_PLAN,
) {
  const runnerName = m.stations[m.start]?.runner ?? "fake";
  const { runners, calls } = fakeRunners({ [runnerName]: [...before, ...after] });
  const old = new FakeHost();
  const { id } = await start(new Engine(old, {}), m, runners);
  await settle();
  assert.equal(storedRun(old).status, "running", "expected the host to die mid-station");
  calls.length = 0;
  return { id, runners, calls, host: old.restarted() };
}

/** Halt a run on its question, answer it, and have the host die once the answered run can go no further. */
async function killedAfterAnswer(
  { before, after = [] }: { readonly before: readonly Step[]; readonly after?: readonly Step[] },
  m: StateMachine,
  held: readonly string[],
) {
  const { runners, calls } = fakeRunners({ fake: [asksNamed(), ...before, ...after] });
  const old = new FakeHost();
  const engine = new Engine(old, {});
  const { id, finished } = await start(engine, m, runners);
  await finished;
  for (const command of held) old.held.add(command);
  await answer(engine, id, "Postgres", runners);
  await settle();
  assert.equal(storedRun(old).status, "running", "expected the host to die mid-station");
  calls.length = 0;
  return { id, runners, calls, host: old.restarted() };
}

const recover = (host: FakeHost, runners: RunnerTable): Promise<ActiveRun | undefined> =>
  new Engine(host, {}).recover({ loadRunners: async () => runners });

async function recoverToStop(host: FakeHost, runners: RunnerTable): Promise<RunEnd> {
  const active = await recover(host, runners);
  assert.ok(active, "expected a run to recover");
  return active.finished;
}

describe("recording a session while it works", () => {
  test("stores the session's id, runner and model before the session ends", async () => {
    /** A host that dies later can find the session, and knows what it runs on. */
    const { host } = await killed({ before: [workingNamed("session-1")] }, machine({ plan: { runner: "other", model: "m2" } }));
    assert.deepEqual(storedRun(host).session, { id: "session-1", runner: "other", model: "m2" });
  });

  test("stores the id of a later station's session", async () => {
    /** Every station can be found again, not only the first. */
    const { host } = await killed({ before: [passesNamed("session-1"), workingNamed("session-2")] }, machine(TWO_STATIONS));
    assert.equal(storedRun(host).session?.id, "session-2");
  });
});

describe("recovering a station whose session had started", () => {
  test("resumes the recorded session on the runner and model it had", async () => {
    /** The session that did the work goes on with it (ADR-0008). */
    const m = machine({ plan: { runner: "other", model: "m2" } });
    const { host, runners, calls } = await killed({ before: [workingNamed()], after: [passesNamed()] }, m);
    await recoverToStop(host, runners);
    assert.deepEqual(
      calls.map(({ runner, kind, sessionId, model }) => ({ runner, kind, sessionId, model })),
      [{ runner: "other", kind: "resume", sessionId: "session-1", model: "m2" }],
    );
  });

  test("tells the session to continue where it left off", async () => {
    /** The session already holds its prompt, so it needs only a push. */
    const { host, runners, calls } = await killed({ before: [workingNamed()], after: [passesNamed()] });
    await recoverToStop(host, runners);
    assert.match(calls[0]?.prompt ?? "", RECOVERY_CONTINUE);
  });

  test("hands back the run's own id", async () => {
    /** The recovered run is the same run. */
    const { id, host, runners } = await killed({ before: [workingNamed()], after: [passesNamed()] });
    assert.equal((await recover(host, runners))?.id, id);
  });

  test("goes on to the next station", async () => {
    /** The run carries on as if the host had never died. */
    const { host, runners } = await killed({ before: [workingNamed()], after: [passesNamed(), passesNamed("session-2")] }, machine(TWO_STATIONS));
    assert.deepEqual(await recoverToStop(host, runners), { outcome: "pass", station: "build", question: undefined });
  });

  test("does not count as a station visit", async () => {
    /** A crash never brings a run closer to its visit limit. */
    const { host, runners } = await killed({ before: [workingNamed()], after: [passesNamed()] });
    await recoverToStop(host, runners);
    assert.deepEqual(storedRun(host).visits, { plan: 1 });
  });

  test("is allowed on a station at its visit limit", async () => {
    /** The last allowed visit may still be finished. */
    const m = machine({ plan: { visitLimit: 1 } });
    const { host, runners } = await killed({ before: [workingNamed()], after: [passesNamed()] }, m);
    assert.equal((await recoverToStop(host, runners)).outcome, "pass");
  });

  test("keeps the time the station was entered", async () => {
    /** The station's timer goes on from its real start (ADR-0029). */
    const { host, runners } = await killed({ before: [workingNamed()], after: [workingNamed()] });
    host.currentTime = 9_000;
    await recover(host, runners);
    await settle();
    assert.equal(storedRun(host).enteredAt, 0);
  });

  test("does not run its enter hooks again", async () => {
    /** The hooks had already let the session start. */
    const { host, runners } = await killed({ before: [workingNamed()], after: [passesNamed()] }, RECOVERY_HOOKED);
    await recoverToStop(host, runners);
    assert.deepEqual(host.commands, []);
  });

  test("resumes the session when the host died during the validators", async () => {
    /** The stored run does not say the session had reported, so the session reports again. */
    const m: StateMachine = {
      ...machine({ plan: { validators: ["tests"] } }),
      validators: { tests: { command: RECOVERY_CHECK } },
    };
    const { runners, calls } = fakeRunners({ fake: [passesNamed(), passesNamed()] });
    const old = new FakeHost();
    old.held.add(RECOVERY_CHECK);
    await start(new Engine(old, {}), m, runners);
    await settle();
    await recoverToStop(old.restarted(), runners);
    assert.deepEqual(calls.map(({ kind }) => kind), ["run", "resume"]);
  });

  test("works again when the host dies a second time", async () => {
    /** One crash does not use up the way back. */
    const { host, runners, calls } = await killed({ before: [workingNamed()], after: [workingNamed(), passesNamed()] });
    await recover(host, runners);
    await settle();
    await recoverToStop(host.restarted(), runners);
    assert.deepEqual(calls.map(({ sessionId }) => sessionId), ["session-1", "session-1"]);
  });
});

describe("recovering a station with no recorded session", () => {
  test("pauses the run in that station", async () => {
    /** Nobody knows how much a lost session did. */
    const { host, runners } = await killed({ before: [workingUnnamed] });
    assert.deepEqual(await recoverToStop(host, runners), { outcome: "paused", station: "plan", question: undefined });
  });

  test("starts no session on its own", async () => {
    /** A new session could redo or fight work the lost one pushed (ADR-0008). */
    const { host, runners, calls } = await killed({ before: [workingUnnamed] });
    await recoverToStop(host, runners);
    assert.deepEqual(calls, []);
  });

  test("pauses on the resume step", async () => {
    /** That is the step the pane and the main agent offer starting over on. */
    const { host, runners } = await killed({ before: [workingUnnamed] });
    await recoverToStop(host, runners);
    assert.equal(storedRun(host).problem?.step, "resume");
  });

  test("says that starting over is the way on", async () => {
    /** A plain retry has nothing to resume, so the user is told what does work. */
    const { host, runners } = await killed({ before: [workingUnnamed] });
    await recoverToStop(host, runners);
    assert.match(storedRun(host).problem?.printed ?? "", /start(ing)? over/i);
  });

  test("pauses again on a plain retry", async () => {
    /** The main agent may retry without asking, so a plain retry must not start afresh. */
    const { host, runners } = await killed({ before: [workingUnnamed], after: [passesNamed()] });
    await recoverToStop(host, runners);
    assert.equal((await retryToStop(storedRun(host).id, host, runners, false, {})).outcome, "paused");
  });

  test("runs the station in a new session once started over", async () => {
    /** The user has agreed to a fresh start. */
    const { host, runners, calls } = await killed({ before: [workingUnnamed], after: [passesNamed()] });
    await recoverToStop(host, runners);
    await retryToStop(storedRun(host).id, host, runners, true, {});
    assert.deepEqual(calls.map(({ kind }) => kind), ["run"]);
  });

  test("runs its enter hooks again once started over", async () => {
    /** The host may have died in the middle of one of them. */
    const { runners } = fakeRunners({ fake: [passesNamed()] });
    const old = new FakeHost();
    old.held.add(RECOVERY_SETUP);
    await start(new Engine(old, {}), RECOVERY_HOOKED, runners);
    await settle();
    const host = old.restarted();
    await recoverToStop(host, runners);
    await retryToStop(storedRun(host).id, host, runners, true, {});
    assert.deepEqual(host.commands, [RECOVERY_SETUP]);
  });
});

describe("recovering a session that cannot be resumed", () => {
  for (const [what, step] of [
    ["the resume fails", cannotResume()],
    ["another session answers", answeredByAnother],
  ] as const) {
    test(`pauses on the resume step when ${what}`, async () => {
      /** The run waits for someone instead of losing the session's work. */
      const { host, runners } = await killed({ before: [workingNamed()], after: [step] });
      await recoverToStop(host, runners);
      assert.equal(storedRun(host).problem?.step, "resume");
    });

    test(`sends the continue message to the same session on a retry after ${what}`, async () => {
      /** The cause may be fixed, and the session still holds the work. */
      const { host, runners, calls } = await killed({ before: [workingNamed()], after: [step, passesNamed()] });
      await recoverToStop(host, runners);
      await retryToStop(storedRun(host).id, host, runners, false, {});
      const { sessionId, prompt } = calls[1] ?? {};
      assert.deepEqual([sessionId, RECOVERY_CONTINUE.test(prompt ?? "")], ["session-1", true]);
    });
  }

  test("runs a new session once started over", async () => {
    /** With the session gone for good, the user can agree to a fresh start. */
    const { host, runners, calls } = await killed({ before: [workingNamed()], after: [cannotResume(), passesNamed()] });
    await recoverToStop(host, runners);
    await retryToStop(storedRun(host).id, host, runners, true, {});
    assert.deepEqual(calls.map(({ kind }) => kind), ["resume", "run"]);
  });
});

describe("recovering a station whose resumed session had not started", () => {
  test("sends the user's answer", async () => {
    /** The session never got the answer, and must not guess or ask again. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [], after: [passesNamed()] }, RECOVERY_HOOKED, [RECOVERY_SETUP]);
    await recoverToStop(host, runners);
    assert.deepEqual(calls.map(({ prompt }) => prompt), ["Postgres"]);
  });

  test("runs its enter hooks again", async () => {
    /** The host died in the middle of one, so it may be half done. */
    const { host, runners } = await killedAfterAnswer({ before: [], after: [passesNamed()] }, RECOVERY_HOOKED, [RECOVERY_SETUP]);
    await recoverToStop(host, runners);
    assert.deepEqual(host.commands, [RECOVERY_SETUP]);
  });

  test("sends the answer when the session was asked for but never came up", async () => {
    /** Only the session's own id shows that it got going. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [workingUnnamed], after: [passesNamed()] }, RECOVERY_PLAN, []);
    await recoverToStop(host, runners);
    assert.deepEqual(calls.map(({ prompt }) => prompt), ["Postgres"]);
  });

  test("sends the failed validators", async () => {
    /** The session learns what to fix, instead of being told to go on. */
    const m: StateMachine = {
      ...machine({ plan: { validators: ["unit-checks"] } }),
      validators: { "unit-checks": { command: RECOVERY_CHECK } },
    };
    const { runners, calls } = fakeRunners({ fake: [passesNamed(), workingUnnamed, passesNamed()] });
    const old = new FakeHost();
    old.exits.set(RECOVERY_CHECK, [1]);
    await start(new Engine(old, {}), m, runners);
    await settle();
    await recoverToStop(old.restarted(), runners);
    assert.match(calls[2]?.prompt ?? "", /unit-checks/);
  });

  test("tells the session to continue when it had started", async () => {
    /** It already has the answer, which is not sent twice. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [workingNamed()], after: [passesNamed()] }, RECOVERY_PLAN, []);
    await recoverToStop(host, runners);
    assert.match(calls[0]?.prompt ?? "", RECOVERY_CONTINUE);
  });

  test("still sends the answer on a retry after a broken config", async () => {
    /** Pausing on the config does not lose the answer. */
    const { host, runners, calls } = await killedAfterAnswer({ before: [workingUnnamed], after: [passesNamed()] }, RECOVERY_PLAN, []);
    const active = await new Engine(host, {}).recover({ loadRunners: () => Promise.reject(new Error("bad config")) });
    await active?.finished;
    await retryToStop(storedRun(host).id, host, runners, false, {});
    assert.deepEqual(calls.map(({ prompt }) => prompt), ["Postgres"]);
  });
});

describe("recovering when there is nothing to recover", () => {
  /** A host whose run was left halted, paused or ended, or that has none. */
  async function left(state: "halted" | "paused" | "ended" | "no run") {
    const step = { halted: asksNamed(), paused: cannotResume(), ended: passesNamed(), "no run": passesNamed() }[state];
    const { runners, calls } = fakeRunners({ fake: [step] });
    const old = new FakeHost();
    if (state !== "no run") {
      await (await start(new Engine(old, {}), RECOVERY_PLAN, runners)).finished;
      assert.equal(storedRun(old).status, state);
    }
    calls.length = 0;
    return { host: old.restarted(), runners, calls };
  }

  for (const state of ["halted", "paused", "ended", "no run"] as const) {
    test(`hands back nothing for ${state}`, async () => {
      /** The host learns that no run is on its way. */
      const { host, runners } = await left(state);
      assert.equal(await recover(host, runners), undefined);
    });
  }

  for (const state of ["halted", "paused", "ended"] as const) {
    test(`leaves a run that is ${state} as it was stored`, async () => {
      /** Such a run waits for the user or is over, and no process of it died. */
      const { host, runners } = await left(state);
      const before = storedRun(host);
      await recover(host, runners);
      await settle();
      assert.deepEqual(storedRun(host), before);
    });
  }

  test("does not read the config", async () => {
    /** A broken config is no concern of a host with nothing to recover. */
    const { host } = await left("halted");
    let reads = 0;
    const loadRunners = async (): Promise<RunnerTable> => {
      reads += 1;
      return {};
    };
    await new Engine(host, {}).recover({ loadRunners });
    assert.equal(reads, 0);
  });

  test("leaves a station the engine still has working", async () => {
    /** Its session is alive, so a resume would put two processes on it. */
    const { runners, calls } = fakeRunners({ fake: [workingNamed(), passesNamed()] });
    const engine = new Engine(new FakeHost(), {});
    await start(engine, RECOVERY_PLAN, runners);
    await settle();
    await engine.recover({ loadRunners: async () => runners });
    await settle();
    assert.deepEqual(calls.map(({ kind }) => kind), ["run"]);
  });

  test("resumes the session once when asked twice at the same time", async () => {
    /** The second call finds the run working. */
    const { host, runners, calls } = await killed({ before: [workingNamed()], after: [workingNamed(), workingNamed()] });
    const engine = new Engine(host, {});
    const loadRunners = async (): Promise<RunnerTable> => runners;
    await Promise.all([engine.recover({ loadRunners }), engine.recover({ loadRunners })]);
    await settle();
    assert.equal(calls.length, 1);
  });
});

describe("recovering on a config that no longer fits", () => {
  /** Recover on runners that cannot be loaded, and wait until the run stops. */
  async function onBrokenConfig(host: FakeHost): Promise<RunEnd | undefined> {
    const loadRunners = () => Promise.reject(new Error('No runner "fake" in config.json'));
    return (await new Engine(host, {}).recover({ loadRunners }))?.finished;
  }

  test("asks for the runners of the run's state machine", async () => {
    /** The host reads the config for the machine that is running. */
    const { host, runners } = await killed({ before: [workingNamed()], after: [passesNamed()] });
    const asked: string[] = [];
    const loadRunners = async (name: string): Promise<RunnerTable> => {
      asked.push(name);
      return runners;
    };
    await new Engine(host, {}).recover({ loadRunners });
    assert.deepEqual(asked, ["test-machine"]);
  });

  test("pauses the run when the config is broken", async () => {
    /** A refusal would leave it marked as running with nothing at work (ADR-0027). */
    const { host } = await killed({ before: [workingNamed()] });
    assert.equal((await onBrokenConfig(host))?.outcome, "paused");
  });

  test("keeps what is wrong with the config", async () => {
    /** Whoever fixes it sees the config's own problem. */
    const { host } = await killed({ before: [workingNamed()] });
    await onBrokenConfig(host);
    assert.equal(storedRun(host).problem?.printed, 'No runner "fake" in config.json');
  });

  test("continues the session on a retry once the config is fixed", async () => {
    /** The session is still there, and only the config was in the way. */
    const { host, runners, calls } = await killed({ before: [workingNamed()], after: [passesNamed()] });
    await onBrokenConfig(host);
    await retryToStop(storedRun(host).id, host, runners, false, {});
    const { sessionId, prompt } = calls[0] ?? {};
    assert.deepEqual([sessionId, RECOVERY_CONTINUE.test(prompt ?? "")], ["session-1", true]);
  });

  test("pauses the run when a station's runner is missing", async () => {
    /** A runner taken out of the harness must not leave the run stuck. */
    const { host } = await killed({ before: [workingNamed()] });
    assert.equal((await recoverToStop(host, {})).outcome, "paused");
  });

  test("pauses the run when a CI validator's module is missing", async () => {
    /** The same holds for the version control module. */
    const { runners } = fakeRunners({ fake: [workingNamed()] });
    const old = new FakeHost();
    const m: StateMachine = {
      ...machine({ plan: { validators: ["pipeline"] } }),
      validators: { pipeline: { ci: "hub" } },
    };
    await start(new Engine(old, hub()), m, runners);
    await settle();
    assert.equal((await recoverToStop(old.restarted(), runners)).outcome, "paused");
  });
});
