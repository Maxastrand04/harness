import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { NoUnfinishedRunError } from "../engine/errors/no-unfinished-run.ts";
import { OwnerGoneError } from "../engine/errors/owner-gone.ts";
import { RunOwnedElsewhereError } from "../engine/errors/run-owned-elsewhere.ts";
import type { StateMachine } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { RunOwner, RunSnapshot } from "../engine/snapshot.ts";
import { UnidentifiedSessionError } from "../host/errors/unidentified-session.ts";
import type { Host, HostProcess, OwnerPresence } from "../host/host.ts";
import type { RunnerTable, StationReport } from "../runner/runner.ts";
import { runSection } from "../ui/run-section.ts";

// ---------------------------------------------------------------------------
// One computer with several sessions open in the same folder (PCR-0003)
// ---------------------------------------------------------------------------

const A: RunOwner = { processId: 100, startedAt: "Fri Jan  1 10:00:00 2027" };
const B: RunOwner = { processId: 200, startedAt: "Fri Jan  1 11:00:00 2027" };
const C: RunOwner = { processId: 300, startedAt: "Fri Jan  1 12:00:00 2027" };

/** What every session on the computer shares: the stored runs and the running processes. */
class Computer {
  readonly snapshots = new Map<string, RunSnapshot>();
  readonly processes = new Map([A, B, C].map(({ processId, startedAt }) => [processId, startedAt]));
  /** When true, no session can find out whether another process exists. */
  cannotTell = false;

  unfinished(): RunSnapshot | undefined {
    return [...this.snapshots.values()].find(({ status }) => status !== "ended");
  }

  /** The one run stored. */
  get run(): RunSnapshot {
    const [run] = this.snapshots.values();
    assert.ok(run, "expected a stored run");
    return structuredClone(run);
  }
}

class SessionHost implements Host {
  /** When false, the host cannot find its own process. */
  identified = true;
  readonly computer: Computer;
  readonly owner: RunOwner;

  constructor(computer: Computer, owner: RunOwner) {
    this.computer = computer;
    this.owner = owner;
  }

  async thisOwner(): Promise<RunOwner> {
    if (!this.identified) throw new UnidentifiedSessionError("ps: command not found");
    return { ...this.owner };
  }

  async ownerPresence({ processId, startedAt }: RunOwner): Promise<OwnerPresence> {
    if (this.computer.cannotTell) return "unknown";
    return this.computer.processes.get(processId) === startedAt ? "exists" : "gone";
  }

  async becomeOwner(snapshot: RunSnapshot, seen: RunSnapshot | undefined): Promise<boolean> {
    const now = this.computer.unfinished();
    if (now?.id !== seen?.id || now?.owner?.processId !== seen?.owner?.processId) return false;
    this.computer.snapshots.set(snapshot.id, structuredClone(snapshot));
    return true;
  }

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.computer.snapshots.set(snapshot.id, structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.computer.snapshots.get(id));
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return structuredClone(this.computer.unfinished());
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

  startProcess(): HostProcess {
    throw new Error("the fake host starts no process");
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }
}

type Step = "works" | "asks" | "passes" | "breaks";

/** One session's engine, and every agent session it set going. */
interface Session {
  readonly host: SessionHost;
  readonly engine: Engine;
  readonly runners: RunnerTable;
  readonly agents: ("run" | "resume")[];
}

/** Open a session whose agents take these steps in turn, and then pass. */
function session(computer: Computer, owner: RunOwner, steps: readonly Step[] = []): Session {
  const host = new SessionHost(computer, owner);
  const agents: Session["agents"] = [];
  const queue = [...steps];
  const act = async (onSession: (id: string) => void): Promise<StationReport> => {
    const step = queue.shift() ?? "passes";
    if (step === "breaks") throw new Error("not logged in");
    onSession("agent-1");
    if (step === "works") return new Promise(() => {});
    const asks = step === "asks";
    return {
      result: asks ? "halt" : "pass",
      reason: "done",
      question: asks ? "Keep it?" : undefined,
      denied: [],
      sessionId: "agent-1",
    };
  };
  const runners: RunnerTable = {
    fake: () => ({
      run(request) {
        agents.push("run");
        return act(request.onSession);
      },
      resume(request) {
        agents.push("resume");
        return act(request.onSession);
      },
      installed: async () => true,
      agentHookProblem: () => undefined,
      skillCall: (skill) => skill,
    }),
  };
  return { host, engine: new Engine(host, {}), runners, agents };
}

const MACHINE: StateMachine = {
  name: "full",
  start: "build",
  defaultVisitLimit: 5,
  stations: { build: { skill: "build-it", runner: "fake", model: "m", next: {} } },
  inputs: {},
  validators: {},
};

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await turn();
}

const start = ({ engine, runners }: Session) => engine.start({ machine: MACHINE, inputs: {}, runners });
const recover = ({ engine, runners }: Session) => engine.recover({ loadRunners: async () => runners });
const takeOver = ({ engine, runners }: Session, id: string) => engine.takeOver({ id, loadRunners: async () => runners });
const answer = ({ engine, runners }: Session, id: string) => engine.answer({ id, answer: "yes", runners });
const retry = ({ engine, runners }: Session, id: string) => engine.retry({ id, startOver: false, runners });

/** A run session A started, whose first agent took this step. */
async function runOfA(step: Step) {
  const computer = new Computer();
  const a = session(computer, A, [step]);
  await start(a);
  await settle();
  return { computer, a, id: computer.run.id };
}

/** The same, with A's process gone since. */
async function runWithOwnerGone(step: Step) {
  const { computer, id } = await runOfA(step);
  computer.processes.delete(A.processId);
  return { computer, id };
}

/** Check that a refusal is of this class and names this run. */
function names(errorClass: new (id: string) => Error & { readonly id: string }, id: string) {
  return (error: unknown): boolean => error instanceof errorClass && error.id === id;
}

/** Everything that acts on a run, with how A's run has to stand for it. */
const ACTIONS: readonly (readonly [what: string, step: Step, act: (s: Session, id: string) => Promise<unknown>])[] = [
  ["starting another", "works", (s) => start(s)],
  ["answering it", "asks", answer],
  ["retrying it", "breaks", retry],
  ["ending it", "asks", (s, id) => s.engine.end(id)],
];

// ---------------------------------------------------------------------------
// Owning a run
// ---------------------------------------------------------------------------

describe("the owner of a run", () => {
  for (const [how, step] of [["working", "works"], ["halted", "asks"], ["paused", "breaks"]] as const) {
    test(`is the session that started it, while it is ${how}`, async () => {
      /** The stored run says whose process holds it, wherever it stands. */
      const { computer } = await runOfA(step);
      assert.deepEqual(computer.run.owner, A);
    });
  }

  test("stays the same when the mod reloads, and the run recovers at once", async () => {
    /** A reload keeps the process, so nothing has to be taken over. */
    const { computer } = await runOfA("works");
    const reloaded = session(computer, A, ["works"]);
    await recover(reloaded);
    await settle();
    assert.deepEqual([computer.run.owner, reloaded.agents], [A, ["resume"]]);
  });

  test("is the next session to start a run once the last run has ended", async () => {
    /** An ended run leaves the folder free for any session. */
    const { computer } = await runOfA("passes");
    await start(session(computer, B, ["works"]));
    await settle();
    assert.deepEqual(computer.unfinished()?.owner, B);
  });

  test("is only one of two sessions that start a run at the same moment", async () => {
    /** The second one is told that another session got the folder. */
    const computer = new Computer();
    const both = [session(computer, A, ["works"]), session(computer, B, ["works"])];
    const results = await Promise.allSettled(both.map(start));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.ok(refused.length === 1 && names(RunOwnedElsewhereError, computer.run.id)(refused[0]));
  });
});

describe("opening a session while another one owns the folder's run", () => {
  test("starts no second agent on a working station", async () => {
    /** The bug this ticket fixes. */
    const { computer } = await runOfA("works");
    const b = session(computer, B, ["works"]);
    await recover(b);
    await settle();
    assert.deepEqual(b.agents, []);
  });

  test("starts no second agent when the host can't tell whether the owner exists", async () => {
    /** A run that may be owned counts as owned. */
    const { computer } = await runOfA("works");
    computer.cannotTell = true;
    const b = session(computer, B, ["works"]);
    await recover(b);
    await settle();
    assert.deepEqual(b.agents, []);
  });
});

describe("opening a session once the owner is gone", () => {
  for (const [how, step, status] of [
    ["cut-off", "works", "running"],
    ["halted", "asks", "halted"],
    ["paused", "breaks", "paused"],
  ] as const) {
    test(`takes over a ${how} run`, async () => {
      /** The new session owns the run, which stands where it stood. */
      const { computer } = await runWithOwnerGone(step);
      await recover(session(computer, B, ["works"]));
      await settle();
      assert.deepEqual([computer.run.owner, computer.run.status], [B, status]);
    });
  }

  test("takes over when another process has the owner's id", async () => {
    /** The system reuses process ids, so the start time has to match too. */
    const { computer } = await runOfA("asks");
    computer.processes.set(A.processId, "Fri Jan  1 15:30:00 2027");
    await recover(session(computer, B));
    assert.deepEqual(computer.run.owner, B);
  });

  test("takes over a run stored without an owner", async () => {
    /** Runs from before this change belong to nobody. */
    const { computer, id } = await runOfA("asks");
    const { owner: _, ...ownerless } = computer.run;
    computer.snapshots.set(id, ownerless);
    await recover(session(computer, B));
    assert.deepEqual(computer.run.owner, B);
  });

  test("starts one agent when two sessions open at the same moment", async () => {
    /** Only the session that got the run carries it on. */
    const { computer } = await runWithOwnerGone("works");
    const both = [session(computer, B, ["works"]), session(computer, C, ["works"])];
    await Promise.allSettled(both.map(recover));
    await settle();
    assert.equal(both.flatMap(({ agents }) => agents).length, 1);
  });
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

describe("acting on the folder's run from a session that does not own it", () => {
  for (const [what, step, act] of ACTIONS) {
    test(`refuses ${what} while its owner exists`, async () => {
      /** The refusal says another session owns this run. */
      const { computer, id } = await runOfA(step);
      await assert.rejects(act(session(computer, B), id), names(RunOwnedElsewhereError, id));
    });

    test(`refuses ${what} while its owner is gone`, async () => {
      /** The refusal says to take this run over first. */
      const { computer, id } = await runWithOwnerGone(step);
      await assert.rejects(act(session(computer, B), id), names(OwnerGoneError, id));
    });
  }

  test("refuses when the host can't tell whether the owner exists", async () => {
    /** A run that may be owned counts as owned. */
    const { computer, id } = await runOfA("asks");
    computer.cannotTell = true;
    await assert.rejects(answer(session(computer, B), id), names(RunOwnedElsewhereError, id));
  });

  test("leaves the run as it was", async () => {
    /** A refused end stops nothing. */
    const { computer, id } = await runOfA("works");
    const before = computer.run;
    await session(computer, B).engine.end(id).catch(() => {});
    assert.deepEqual(computer.run, before);
  });
});

describe("a session that can't identify its own process", () => {
  /** A run of A's, and A's session after a reload that can't find its process. */
  async function unidentified(step: Step) {
    const { computer, id } = await runOfA(step);
    const a = session(computer, A);
    a.host.identified = false;
    return { computer, a, id };
  }

  for (const [what, step, act] of ACTIONS) {
    test(`is refused ${what}`, async () => {
      /** Without an identity it can't show that the run is its own. */
      const { a, id } = await unidentified(step);
      await assert.rejects(act(a, id), UnidentifiedSessionError);
    });
  }

  test("is refused starting a run in a free folder", async () => {
    /** Nobody could tell later whether that owner still exists. */
    const b = session(new Computer(), B);
    b.host.identified = false;
    await assert.rejects(start(b), UnidentifiedSessionError);
  });

  test("is refused taking over a run", async () => {
    /** It could not be stored as the owner. */
    const { computer, id } = await runWithOwnerGone("asks");
    const b = session(computer, B);
    b.host.identified = false;
    await assert.rejects(takeOver(b, id), UnidentifiedSessionError);
  });

  test("is refused recovering a run whose owner is gone", async () => {
    /** Opening the session can't make it the owner either. */
    const { computer } = await runWithOwnerGone("works");
    const b = session(computer, B, ["works"]);
    b.host.identified = false;
    await assert.rejects(recover(b), UnidentifiedSessionError);
  });
});

// ---------------------------------------------------------------------------
// Taking over
// ---------------------------------------------------------------------------

describe("taking over a run", () => {
  test("makes this session its owner", async () => {
    /** From here on the run is this session's. */
    const { computer, id } = await runWithOwnerGone("asks");
    await takeOver(session(computer, B), id);
    assert.deepEqual(computer.run.owner, B);
  });

  test("hands back the run as stored", async () => {
    /** Whoever took it over can see where it stands. */
    const { computer, id } = await runWithOwnerGone("asks");
    const { run } = await takeOver(session(computer, B), id);
    assert.deepEqual([run.owner, run.status, run.question], [B, "halted", "Keep it?"]);
  });

  test("leaves a halted run ready for an answer", async () => {
    /** The answer then carries the run to its end. */
    const { computer, id } = await runWithOwnerGone("asks");
    const b = session(computer, B);
    await takeOver(b, id);
    assert.equal((await (await answer(b, id)).finished).outcome, "pass");
  });

  test("leaves a paused run ready for a retry", async () => {
    /** The retry then carries the run to its end. */
    const { computer, id } = await runWithOwnerGone("breaks");
    const b = session(computer, B);
    await takeOver(b, id);
    assert.equal((await (await retry(b, id)).finished).outcome, "pass");
  });

  test("recovers nothing when the run is halted", async () => {
    /** It waits for the user, as before. */
    const { computer, id } = await runWithOwnerGone("asks");
    assert.equal((await takeOver(session(computer, B), id)).recovering, undefined);
  });

  test("carries a cut-off run on to its end", async () => {
    /** The same recovery as when a session opens. */
    const { computer, id } = await runWithOwnerGone("works");
    const { recovering } = await takeOver(session(computer, B), id);
    assert.equal((await recovering?.finished)?.outcome, "pass");
  });

  test("is refused while the owner exists", async () => {
    /** A run never changes owner under a session that is still open. */
    const { computer, id } = await runOfA("works");
    await assert.rejects(takeOver(session(computer, B), id), names(RunOwnedElsewhereError, id));
  });

  test("is refused when the host can't tell whether the owner exists", async () => {
    /** A run that may be owned counts as owned. */
    const { computer, id } = await runOfA("works");
    computer.cannotTell = true;
    await assert.rejects(takeOver(session(computer, B), id), names(RunOwnedElsewhereError, id));
  });

  test("gives the run to only one of two sessions at the same moment", async () => {
    /** The other is told that another session owns it now. */
    const { computer, id } = await runWithOwnerGone("asks");
    const both = [session(computer, B), session(computer, C)];
    const results = await Promise.allSettled(both.map((each) => takeOver(each, id)));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    assert.ok(refused.length === 1 && names(RunOwnedElsewhereError, id)(refused[0]));
  });

  test("starts no second agent on a run this session already works on", async () => {
    /** Asking twice changes nothing. */
    const { a, id } = await runOfA("works");
    await takeOver(a, id);
    await settle();
    assert.deepEqual(a.agents, ["run"]);
  });

  test("refuses an id no run has", async () => {
    /** There is nothing to own. */
    await assert.rejects(takeOver(session(new Computer(), B), "ghost"), names(NoUnfinishedRunError, "ghost"));
  });

  test("refuses a run that has ended", async () => {
    /** An ended run needs no owner. */
    const { computer, id } = await runWithOwnerGone("passes");
    await assert.rejects(takeOver(session(computer, B), id), names(NoUnfinishedRunError, id));
  });
});

// ---------------------------------------------------------------------------
// What the pane knows and shows
// ---------------------------------------------------------------------------

describe("looking up the folder's run", () => {
  test("gives nothing in a folder without a run", async () => {
    /** The pane then offers the state machines. */
    assert.equal(await session(new Computer(), B).engine.folderRun(), undefined);
  });

  test("gives nothing once the run has ended", async () => {
    /** The folder is free again. */
    const { computer } = await runOfA("passes");
    assert.equal(await session(computer, B).engine.folderRun(), undefined);
  });

  test("gives the run as its owner last stored it", async () => {
    /** Another session sees the same run. */
    const { computer } = await runOfA("asks");
    assert.deepEqual((await session(computer, B).engine.folderRun())?.run, computer.run);
  });

  test("says when the run is this session's", async () => {
    const { a } = await runOfA("asks");
    assert.equal((await a.engine.folderRun())?.ownership, "this-session");
  });

  test("says when the run is another session's", async () => {
    const { computer } = await runOfA("asks");
    assert.equal((await session(computer, B).engine.folderRun())?.ownership, "another-session");
  });

  test("says when the owner is gone", async () => {
    const { computer } = await runWithOwnerGone("asks");
    assert.equal((await session(computer, B).engine.folderRun())?.ownership, "gone");
  });

  test("counts the run as another session's when the host can't tell", async () => {
    const { computer } = await runOfA("asks");
    computer.cannotTell = true;
    assert.equal((await session(computer, B).engine.folderRun())?.ownership, "another-session");
  });
});

describe("the run's section for a session that does not own it", () => {
  const texts = (section: ReturnType<typeof runSection>) =>
    [section.title, section.note, ...section.rows.flatMap(({ text, note }) => [text, note])].join("\n");

  test("says another session owns the run", async () => {
    /** The user learns why there is nothing to do here. */
    const { computer } = await runOfA("works");
    assert.match(texts(runSection(computer.run, 0, "another-session")), /another session owns/i);
  });

  test("says to act on the run in the session that owns it", async () => {
    /** The user learns where to go. */
    const { computer } = await runOfA("works");
    assert.match(texts(runSection(computer.run, 0, "another-session")), /act on it in that session/i);
  });

  test("shows no station of another session's run", async () => {
    /** Its progress belongs in the other session's pane. */
    const { computer } = await runOfA("works");
    assert.doesNotMatch(texts(runSection(computer.run, 0, "another-session")), /build/);
  });

  test("marks a cut-off station as interrupted once the owner is gone", async () => {
    /** Nothing works on it any more. */
    const { computer } = await runWithOwnerGone("works");
    const row = runSection(computer.run, 0, "gone").rows.find(({ text }) => text === "build");
    assert.equal(row?.note, "interrupted");
  });

  test("shows nothing as running once the owner is gone", async () => {
    /** A cut-off station's parts have stopped too. */
    const { computer } = await runWithOwnerGone("works");
    assert.doesNotMatch(texts(runSection(computer.run, 0, "gone")), /running/);
  });

  test("still shows a halted station as halted once the owner is gone", async () => {
    /** The run waits for its answer, whoever owns it. */
    const { computer } = await runWithOwnerGone("asks");
    const row = runSection(computer.run, 0, "gone").rows.find(({ text }) => text === "build");
    assert.equal(row?.note, "halted");
  });
});
