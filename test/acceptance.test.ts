import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { MissingInputError } from "../engine/errors/missing-input.ts";
import { NoHaltedRunError } from "../engine/errors/no-halted-run.ts";
import { NoUnfinishedRunError } from "../engine/errors/no-unfinished-run.ts";
import { RunInProgressError } from "../engine/errors/run-in-progress.ts";
import { UnknownInputError } from "../engine/errors/unknown-input.ts";
import { UnknownRunnerError } from "../engine/errors/unknown-runner.ts";
import { UnknownStationError } from "../engine/errors/unknown-station.ts";
import { UnknownValidatorError } from "../engine/errors/unknown-validator.ts";
import { UnknownVersionControlError } from "../engine/errors/unknown-version-control.ts";
import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Host, HostProcess } from "../host/host.ts";
import type { RunnerTable, StationReport } from "../runner/runner.ts";
import type { VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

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

/**
 * A project folder, with no version control unless a test sets `git`. Besides
 * git it can run two commands: `agent`, a runner's CLI, and `sh`, a
 * validator's shell. Each runs until it is stopped, except an `sh` while
 * `shellExits` is set.
 */
class FakeHost implements Host {
  readonly snapshots = new Map<string, RunSnapshot>();
  readonly saves: RunSnapshot[] = [];
  readonly progress: RunSnapshot[] = [];
  readonly processes: LongProcess[] = [];
  /** What every `sh` exits with at once, or `undefined` to keep it running. */
  shellExits: number | undefined = 0;
  /** What git prints, or `undefined` when the folder has none. */
  git: string | undefined = undefined;
  /** Holds a stopped process back from exiting until it opens. */
  exitGate: Promise<void> = Promise.resolve();

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.id, structuredClone(snapshot));
    this.saves.push(structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.snapshots.get(id));
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return structuredClone([...this.snapshots.values()].find(({ status }) => status !== "ended"));
  }

  async sendProgress(snapshot: RunSnapshot): Promise<void> {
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

  startProcess(command: string): HostProcess {
    if (command === "git") return exited(this.git ?? "git: command not found", this.git === undefined ? 127 : 0);
    if (command === "sh" && this.shellExits !== undefined) return exited("", this.shellExits);
    if (command !== "sh" && command !== "agent") throw new Error(`the fake host cannot run "${command}"`);
    return this.keepRunning();
  }

  /** Time never passes, so whatever waits for it waits for good. */
  wait(): Promise<void> {
    return new Promise(() => {});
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

function exited(text: string, exit: number): HostProcess {
  return {
    output: (async function* () {
      yield text;
    })(),
    exited: Promise.resolve(exit),
    stop() {},
  };
}

interface Call {
  readonly kind: "run" | "resume";
  readonly prompt: string;
  readonly sessionId: string | undefined;
}

type Reply = Pick<StationReport, "result" | "reason" | "question">;
/** What a station does. It gets the host its runner was built on. */
type Step = (host: Host) => Reply | Promise<Reply>;

const pass: Step = () => ({ result: "pass", reason: "done", question: undefined });
const fail: Step = () => ({ result: "fail", reason: "red", question: undefined });
const halt = (question: string): Step => () => ({ result: "halt", reason: "needs input", question });

/** A station whose agent works until its process is stopped, and then does `after`. */
const working = (after: Step = halt("the session ended early")): Step => async (host) => {
  await host.startProcess("agent", []).exited;
  return after(host);
};

/** One runner, `fake`, whose sessions take the steps in order. Its sessions are named `session-1` and up. */
function fakeRunner(...steps: Step[]): { runners: RunnerTable; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...steps];
  let sessions = 0;
  const next = async (host: Host): Promise<Reply> => {
    const step = queue.shift();
    if (step === undefined) throw new Error("the fake runner ran out of scripted steps");
    return step(host);
  };
  const runners: RunnerTable = {
    fake: (host) => ({
      async run({ prompt }) {
        calls.push({ kind: "run", prompt, sessionId: undefined });
        sessions += 1;
        const sessionId = `session-${sessions}`;
        return { ...(await next(host)), denied: [], sessionId };
      },
      async resume({ prompt, sessionId }) {
        calls.push({ kind: "resume", prompt, sessionId });
        return { ...(await next(host)), denied: [], sessionId };
      },
      async installed() {
        return true;
      },
    }),
  };
  return { runners, calls };
}

/** A machine whose first station is the start, every station on runner `fake`. */
function machine(stations: Record<string, Partial<StationDefinition>>, changes: Partial<StateMachine> = {}): StateMachine {
  const full: Record<string, StationDefinition> = {};
  for (const [name, station] of Object.entries(stations)) {
    full[name] = { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...station };
  }
  return {
    name: "test-machine",
    start: Object.keys(stations)[0] ?? "",
    defaultVisitLimit: 5,
    stations: full,
    inputs: {},
    validators: {},
    ...changes,
  };
}

const ONE_STATION = { plan: {} };
const TWO_STATIONS = { plan: { next: { pass: "build" } }, build: {} };

function start(
  engine: Engine,
  runners: RunnerTable,
  m: StateMachine = machine(ONE_STATION),
  { inputs = {}, versionControls = {} }: { inputs?: Record<string, string>; versionControls?: VersionControlTable } = {},
) {
  return engine.start({ machine: m, inputs, runners, versionControls });
}

function answer(engine: Engine, runners: RunnerTable, id: string, text = "postgres", versionControls: VersionControlTable = {}) {
  return engine.answer({ id, answer: text, runners, versionControls });
}

/** The snapshot stored under a run's id. */
function stored(host: FakeHost, id: string): RunSnapshot {
  const snapshot = host.snapshots.get(id);
  assert.ok(snapshot, `expected a snapshot stored under "${id}"`);
  return snapshot;
}

/** Start a run and wait until its first station halts. Returns the run's id. */
async function haltedRun(engine: Engine, runners: RunnerTable, m?: StateMachine): Promise<string> {
  const run = await start(engine, runners, m);
  assert.equal((await run.finished).outcome, "halt");
  return run.id;
}

/** Start a run and wait until its agent's process runs. */
async function workingRun(engine: Engine, host: FakeHost, runners: RunnerTable, m?: StateMachine) {
  const run = await start(engine, runners, m);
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
    /** A run needs no git, and no other version control. */
    const { runners } = fakeRunner(pass, pass);
    const run = await start(new Engine(new FakeHost()), runners, machine(TWO_STATIONS));
    assert.deepEqual(await run.finished, { outcome: "pass", station: "build", question: undefined });
  });

  test("hands over the id while the first station still works", async () => {
    /** Whoever started the run can name it before any station is done. */
    const host = new FakeHost();
    const { runners } = fakeRunner(working());
    const run = await start(new Engine(host), runners);
    assert.equal(stored(host, run.id).status, "running");
  });

  test("gives every run an id of its own", async () => {
    /** Two runs in one folder, one after the other, never share an id. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(pass, pass);
    const first = await start(engine, runners);
    await first.finished;
    const second = await start(engine, runners);
    assert.notEqual(first.id, second.id);
  });

  test("reports the question when a station halts", async () => {
    /** The promise of where the run stops also covers a halt. */
    const { runners } = fakeRunner(halt("which db?"));
    const run = await start(new Engine(new FakeHost()), runners);
    assert.deepEqual(await run.finished, { outcome: "halt", station: "plan", question: "which db?" });
  });

  test("stores every transition under the run's id", async () => {
    /** Each move of the run replaces the snapshot stored under its id. */
    const host = new FakeHost();
    const { runners } = fakeRunner(pass, pass);
    const run = await start(new Engine(host), runners, machine(TWO_STATIONS));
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
    /** The host can tell which run a progress update is about. */
    const host = new FakeHost();
    const { runners } = fakeRunner(pass);
    const run = await start(new Engine(host), runners);
    await run.finished;
    assert.deepEqual(host.progress.map(({ id }) => id), [run.id, run.id]);
  });

  test("is allowed once the folder's earlier run has ended", async () => {
    /** A run that ended by itself frees the folder. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(fail, pass);
    await (await start(engine, runners)).finished;
    const run = await start(engine, runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("refusing to start a run", () => {
  test("names the halted run the folder already has", async () => {
    /** A halted run holds the folder, and the refusal carries its id. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(engine, runners);
    await assert.rejects(start(engine, runners), names(RunInProgressError, id));
  });

  test("names the working run the folder already has", async () => {
    /** A run with a station working holds the folder, and the refusal carries its id. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { runners } = fakeRunner(working(), pass);
    const { id } = await workingRun(engine, host, runners);
    await assert.rejects(start(engine, runners), names(RunInProgressError, id));
  });

  test("names the unfinished run from before the host restarted", async () => {
    /** An engine finds an unfinished run it did not start itself. */
    const host = new FakeHost();
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(new Engine(host), runners);
    await assert.rejects(start(new Engine(host), runners), names(RunInProgressError, id));
  });

  test("lets only one of two starts at the same moment through", async () => {
    /** Two starts that overlap never both get the folder. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(working(), working());
    const starts = await Promise.allSettled([start(engine, runners), start(engine, runners)]);
    const refusals = starts.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(refusals.map((error) => error instanceof RunInProgressError), [true]);
  });

  test("leaves the unfinished run as it was", async () => {
    /** A refused start changes nothing about the run that holds the folder. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(engine, runners);
    const before = structuredClone(stored(host, id));
    await start(engine, runners).catch(() => {});
    assert.deepEqual([...host.snapshots.values()], [before]);
  });

  test("when the runner table lacks a station's runner", async () => {
    /** A run never starts with a runner it cannot find. */
    const engine = new Engine(new FakeHost());
    await assert.rejects(start(engine, {}), UnknownRunnerError);
  });

  test("when a required input has no value", async () => {
    /** A run never starts without an input its machine requires. */
    const engine = new Engine(new FakeHost());
    const m = machine(ONE_STATION, { inputs: { ticket: { required: true } } });
    await assert.rejects(start(engine, fakeRunner(pass).runners, m), MissingInputError);
  });

  test("when an input is not declared", async () => {
    /** A run never starts with an input its machine does not know. */
    const engine = new Engine(new FakeHost());
    const refused = start(engine, fakeRunner(pass).runners, machine(ONE_STATION), { inputs: { colour: "red" } });
    await assert.rejects(refused, UnknownInputError);
  });

  test("when a transition names an unknown station", async () => {
    /** A run never starts on a machine with a dead end. */
    const engine = new Engine(new FakeHost());
    const m = machine({ plan: { next: { pass: "ghost" } } });
    await assert.rejects(start(engine, fakeRunner(pass).runners, m), UnknownStationError);
  });

  test("when a station names an unknown validator", async () => {
    /** A run never starts with a check nobody defined. */
    const engine = new Engine(new FakeHost());
    const m = machine({ plan: { validators: ["ghost"] } });
    await assert.rejects(start(engine, fakeRunner(pass).runners, m), UnknownValidatorError);
  });

  test("when a CI validator names an unknown version control module", async () => {
    /** A run never starts with a CI check nothing can read. */
    const engine = new Engine(new FakeHost());
    const m = machine(ONE_STATION, { validators: { ci: { ci: "ghost" } } });
    await assert.rejects(start(engine, fakeRunner(pass).runners, m), UnknownVersionControlError);
  });

  test("does not hold the folder", async () => {
    /** After a refused start, a correct one goes through. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(pass);
    await start(engine, {}).catch(() => {});
    const run = await start(engine, runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

// ---------------------------------------------------------------------------
// Answering
// ---------------------------------------------------------------------------

describe("answering a halted run", () => {
  test("sends the answer into the session that asked", async () => {
    /** The station goes on in the same session, with the answer as its message. */
    const engine = new Engine(new FakeHost());
    const { runners, calls } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(engine, runners);
    await (await answer(engine, runners, id)).finished;
    assert.deepEqual(calls.at(-1), { kind: "resume", prompt: "postgres", sessionId: "session-1" });
  });

  test("drives the run on to its end", async () => {
    /** The answered run goes through its remaining stations. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass, pass);
    const id = await haltedRun(engine, runners, machine(TWO_STATIONS));
    const run = await answer(engine, runners, id);
    assert.deepEqual(await run.finished, { outcome: "pass", station: "build", question: undefined });
  });

  test("keeps the run's id", async () => {
    /** An answer continues the same run and never makes a new one. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(engine, runners);
    assert.equal((await answer(engine, runners, id)).id, id);
  });

  test("returns while the station works again", async () => {
    /** Whoever answered does not have to wait for the station. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { runners } = fakeRunner(halt("which db?"), working());
    const id = await haltedRun(engine, runners);
    await answer(engine, runners, id);
    assert.equal(stored(host, id).status, "running");
  });

  test("works again when the run halts a second time", async () => {
    /** One run can ask and be answered more than once under its id. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), halt("which port?"), pass);
    const id = await haltedRun(engine, runners);
    await (await answer(engine, runners, id)).finished;
    const run = await answer(engine, runners, id, "5432");
    assert.equal((await run.finished).outcome, "pass");
  });

  test("works after the host restarted", async () => {
    /** The id and the host's storage are enough to continue a run. */
    const host = new FakeHost();
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(new Engine(host), runners);
    const run = await answer(new Engine(host), runners, id);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("works after the user committed by hand during the halt", async () => {
    /** What the user does to the files while a run is halted never stops it. */
    const host = new FakeHost();
    host.git = "commit-before";
    const engine = new Engine(host);
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(engine, runners);
    host.git = "commit-by-hand";
    const run = await answer(engine, runners, id);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("refusing an answer", () => {
  test("names an id no run has", async () => {
    /** A mistyped id is refused by name. */
    const engine = new Engine(new FakeHost());
    await assert.rejects(answer(engine, fakeRunner().runners, "ghost"), names(NoHaltedRunError, "ghost"));
  });

  test("names an empty id", async () => {
    /** An empty id names no run, even while one is halted. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass);
    await haltedRun(engine, runners);
    await assert.rejects(answer(engine, runners, ""), names(NoHaltedRunError, ""));
  });

  test("when the run has ended", async () => {
    /** A run that is over takes no answer. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(pass);
    const run = await start(engine, runners);
    await run.finished;
    await assert.rejects(answer(engine, runners, run.id), names(NoHaltedRunError, run.id));
  });

  test("when the run's station is working", async () => {
    /** A run that asked nothing takes no answer. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { runners } = fakeRunner(working());
    const { id } = await workingRun(engine, host, runners);
    await assert.rejects(answer(engine, runners, id), names(NoHaltedRunError, id));
  });

  test("when the user ended the halted run", async () => {
    /** An ended run's question can no longer be answered. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(engine, runners);
    await engine.end(id);
    await assert.rejects(answer(engine, runners, id), names(NoHaltedRunError, id));
  });

  test("lets only one of two answers at the same moment through", async () => {
    /** One question never resumes its session twice. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), working(), working());
    const id = await haltedRun(engine, runners);
    const answers = await Promise.allSettled([answer(engine, runners, id), answer(engine, runners, id, "mysql")]);
    const refusals = answers.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.deepEqual(refusals.map((error) => error instanceof NoHaltedRunError), [true]);
  });

  test("when the runner table lacks a station's runner", async () => {
    /** A run never continues with a runner it cannot find. */
    const engine = new Engine(new FakeHost());
    const id = await haltedRun(engine, fakeRunner(halt("which db?")).runners);
    await assert.rejects(answer(engine, {}, id), UnknownRunnerError);
  });

  test("when the version control table lacks a CI validator's module", async () => {
    /** A run never continues with a CI check nothing can read. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass);
    const m = machine(ONE_STATION, { validators: { ci: { ci: "hub" } } });
    const run = await start(engine, runners, m, { versionControls: hub() });
    await run.finished;
    await assert.rejects(answer(engine, runners, run.id), UnknownVersionControlError);
  });

  test("leaves the run waiting for its answer", async () => {
    /** After a refused answer, a correct one goes through. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass);
    const id = await haltedRun(engine, runners);
    await answer(engine, {}, id).catch(() => {});
    const run = await answer(engine, runners, id);
    assert.equal((await run.finished).outcome, "pass");
  });
});

/** A version control module, `hub`, that waits for checks that never appear. */
function hub(): VersionControlTable {
  return {
    hub: (host) => ({
      requirement: "Every hub pipeline must be green.",
      commands: [],
      async judge() {
        await host.wait(1000);
        return { passed: true };
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// Ending
// ---------------------------------------------------------------------------

describe("ending a halted run", () => {
  test("saves it as stopped", async () => {
    /** The stored run says it is over, and that the user ended it. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const id = await haltedRun(engine, fakeRunner(halt("which db?")).runners);
    await engine.end(id);
    assert.deepEqual([stored(host, id).status, stored(host, id).outcome], ["ended", "stopped"]);
  });

  test("leaves no question waiting", async () => {
    /** A question nobody can answer any more is not shown as open. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const id = await haltedRun(engine, fakeRunner(halt("which db?")).runners);
    await engine.end(id);
    assert.equal(stored(host, id).question, undefined);
  });

  test("keeps the station's own halt", async () => {
    /** A station that had already halted was not cut off. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const id = await haltedRun(engine, fakeRunner(halt("which db?")).runners);
    await engine.end(id);
    assert.equal(stored(host, id).stations["plan"], "halt");
  });

  test("frees the folder for a new run", async () => {
    /** A new run can start where the ended one was. */
    const engine = new Engine(new FakeHost());
    const { runners } = fakeRunner(halt("which db?"), pass);
    await engine.end(await haltedRun(engine, runners));
    const run = await start(engine, runners);
    assert.equal((await run.finished).outcome, "pass");
  });

  test("sends a progress update", async () => {
    /** The host can show that the run is over. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const id = await haltedRun(engine, fakeRunner(halt("which db?")).runners);
    await engine.end(id);
    assert.deepEqual([host.progress.at(-1)?.id, host.progress.at(-1)?.outcome], [id, "stopped"]);
  });
});

describe("ending a run whose station is working", () => {
  test("stops the station's process", async () => {
    /** The agent does not go on working for a run nobody wants. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { id } = await workingRun(engine, host, fakeRunner(working()).runners);
    await engine.end(id);
    assert.equal(host.processes[0]?.stopped, true);
  });

  test("stops the station of a run that was answered", async () => {
    /** The engine knows the live process of a continued run too. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { runners } = fakeRunner(halt("which db?"), working());
    const id = await haltedRun(engine, runners);
    await answer(engine, runners, id);
    await settle();
    await engine.end(id);
    assert.equal(host.processes[0]?.stopped, true);
  });

  test("tells whoever started the run that it was stopped", async () => {
    /** The promise from the start settles, with no question to answer. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const run = await workingRun(engine, host, fakeRunner(working()).runners);
    await engine.end(run.id);
    assert.deepEqual(await run.finished, { outcome: "stopped", station: "plan", question: undefined });
  });

  test("waits until the process has exited", async () => {
    /** The folder is not reported free while the old agent can still change files. */
    const host = new FakeHost();
    const exit = gate();
    host.exitGate = exit.opened;
    const engine = new Engine(host);
    const { id } = await workingRun(engine, host, fakeRunner(working()).runners);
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
    /** The stored run does not show the station as still running. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { id } = await workingRun(engine, host, fakeRunner(working()).runners);
    await engine.end(id);
    assert.equal(stored(host, id).stations["plan"], "stopped");
  });

  test("keeps the run stopped when the cut-off session still reports", async () => {
    /** A report that arrives after the end does not bring the run back. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { id } = await workingRun(engine, host, fakeRunner(working(halt("the session ended early"))).runners);
    await engine.end(id);
    await settle();
    assert.equal(stored(host, id).outcome, "stopped");
  });

  test("keeps the run stopped when the cut-off session fails", async () => {
    /** A runner that throws because its process died does not turn the end into a halt. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const crash: Step = () => {
      throw new Error("the process was killed");
    };
    const { id } = await workingRun(engine, host, fakeRunner(working(crash)).runners);
    await engine.end(id);
    await settle();
    assert.equal(stored(host, id).outcome, "stopped");
  });

  test("starts no further station", async () => {
    /** A pass that arrives after the end does not move the run on. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { runners, calls } = fakeRunner(working(pass), pass);
    const { id } = await workingRun(engine, host, runners, machine(TWO_STATIONS));
    await engine.end(id);
    await settle();
    assert.equal(calls.length, 1);
  });

  test("leaves no process behind when the station was about to start one", async () => {
    /** An agent whose process comes up just after the end does not live on. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const ready = gate();
    const late: Step = async (onHost) => {
      await ready.opened;
      return working()(onHost);
    };
    const run = await start(engine, fakeRunner(late).runners);
    await settle();
    const ending = engine.end(run.id);
    ready.open();
    await ending;
    await settle();
    assert.equal(host.processes.filter(({ alive }) => alive).length, 0);
  });

  test("frees the folder for a new run", async () => {
    /** A new run can start where the stopped one was. */
    const host = new FakeHost();
    const engine = new Engine(host);
    const { runners } = fakeRunner(working(), pass);
    const { id } = await workingRun(engine, host, runners);
    await engine.end(id);
    const run = await start(engine, runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("ending a run whose validators are working", () => {
  test("stops the validator's command", async () => {
    /** A long test command does not outlive its run. */
    const host = new FakeHost();
    host.shellExits = undefined;
    const engine = new Engine(host);
    const m = machine({ plan: { validators: ["tests"] } }, { validators: { tests: { command: "npm test" } } });
    const { id } = await workingRun(engine, host, fakeRunner(pass).runners, m);
    await engine.end(id);
    assert.equal(host.processes[0]?.stopped, true);
  });

  test("does not wait for CI checks that never appear", async () => {
    /** A run that waits for CI, with no process to stop, ends at once. */
    const engine = new Engine(new FakeHost());
    const m = machine({ plan: { validators: ["ci"] } }, { validators: { ci: { ci: "hub" } } });
    const run = await start(engine, fakeRunner(pass).runners, m, { versionControls: hub() });
    await settle();
    await engine.end(run.id);
    assert.equal((await run.finished).outcome, "stopped");
  });
});

describe("ending a run whose process died with the host", () => {
  test("saves it as stopped", async () => {
    /** A run stored as running with nothing alive behind it can still be ended. */
    const host = new FakeHost();
    const { id } = await workingRun(new Engine(host), host, fakeRunner(working()).runners);
    await new Engine(host).end(id);
    assert.deepEqual([stored(host, id).status, stored(host, id).outcome], ["ended", "stopped"]);
  });

  test("frees the folder for a new run", async () => {
    /** A host restart never leaves a folder stuck. */
    const host = new FakeHost();
    const { runners } = fakeRunner(working(), pass);
    const { id } = await workingRun(new Engine(host), host, runners);
    const restarted = new Engine(host);
    await restarted.end(id);
    const run = await start(restarted, runners);
    assert.equal((await run.finished).outcome, "pass");
  });
});

describe("refusing to end a run", () => {
  test("names an id no run has", async () => {
    /** A mistyped id is refused by name. */
    const engine = new Engine(new FakeHost());
    await assert.rejects(engine.end("ghost"), names(NoUnfinishedRunError, "ghost"));
  });

  test("when the run ended by itself", async () => {
    /** A run that finished first keeps its own outcome. */
    const engine = new Engine(new FakeHost());
    const run = await start(engine, fakeRunner(pass).runners);
    await run.finished;
    await assert.rejects(engine.end(run.id), names(NoUnfinishedRunError, run.id));
  });

  test("when the user already ended it", async () => {
    /** Ending a run twice is refused the second time. */
    const engine = new Engine(new FakeHost());
    const id = await haltedRun(engine, fakeRunner(halt("which db?")).runners);
    await engine.end(id);
    await assert.rejects(engine.end(id), names(NoUnfinishedRunError, id));
  });

  test("leaves the folder's working run alone", async () => {
    /** A mistyped id never stops another run. */
    const host = new FakeHost();
    const engine = new Engine(host);
    await workingRun(engine, host, fakeRunner(working()).runners);
    await engine.end("ghost").catch(() => {});
    assert.equal(host.processes[0]?.stopped, false);
  });
});
