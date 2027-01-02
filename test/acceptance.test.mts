import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig, readWorktrees } from "../engine/config.ts";
import { RunFolderMissingError } from "../engine/errors/run-folder-missing.ts";
import type { StateMachine } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { ActiveRun } from "../engine/run.ts";
import type { RunFolder, RunOwner, RunSnapshot } from "../engine/snapshot.ts";
import { MissingBranchError } from "../host/errors/missing-branch.ts";
import { MissingFileError } from "../host/errors/missing-file.ts";
import { RunCommandError } from "../host/errors/run-command.ts";
import { WorktreesOffError } from "../host/errors/worktrees-off.ts";
import type { Host, HostProcess, OwnerPresence, ProcessEnvironment } from "../host/host.ts";
import { finish } from "../host/process.ts";
import { parseRunCommand } from "../host/run-command.ts";
import { Runs } from "../host/runs.ts";
import { SessionFailedError } from "../runner/errors/session-failed.ts";
import type { RunnerTable, StationReport } from "../runner/runner.ts";
import { runSection } from "../ui/run-section.ts";
import { formFields } from "../ui/start-section.ts";
import { ciHandler } from "../vc/vc.ts";
import type { VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds (PCR-0002).
// ---------------------------------------------------------------------------

const PROJECT = "/work/shop";
const HOME = "/home/user";
const GLOBAL_CONFIG = `${HOME}/.config/harness/config.json`;
const REPO_CONFIG = `${PROJECT}/.harness/config.json`;
const WORKTREE: RunFolder = { path: `${HOME}/.harness/worktrees/shop/login`, worktree: "login" };
const OWNER: RunOwner = { processId: 1, startedAt: "Fri Jan  1 10:00:00 2027" };

interface Started {
  /** The command and its arguments, joined by spaces. */
  readonly line: string;
  readonly folder: string | undefined;
}

/** A host with files, one stored run, and processes that all exit 0 at once. */
class FakeHost implements Host {
  readonly files = new Map<string, string>();
  readonly started: Started[] = [];
  /** Folders the user has deleted. */
  readonly deleted = new Set<string>();
  stored: RunSnapshot | undefined;
  presence: OwnerPresence = "exists";

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.stored = structuredClone(snapshot);
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return this.stored?.id === id ? structuredClone(this.stored) : undefined;
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return this.stored?.status === "ended" ? undefined : structuredClone(this.stored);
  }

  async thisOwner(): Promise<RunOwner> {
    return OWNER;
  }

  async ownerPresence(): Promise<OwnerPresence> {
    return this.presence;
  }

  async becomeOwner(snapshot: RunSnapshot): Promise<boolean> {
    await this.saveSnapshot(snapshot);
    return true;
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
    return HOME;
  }

  async folderExists(path: string): Promise<boolean> {
    return !this.deleted.has(path);
  }

  startProcess(command: string, args: readonly string[], _?: ProcessEnvironment, folder?: string): HostProcess {
    this.started.push({ line: [command, ...args].join(" "), folder });
    return { output: (async function* () {})(), exited: Promise.resolve(0), stop() {} };
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }

  /** The folder of the last process whose command line holds `text`. */
  folderOf(text: string): string | undefined {
    const process = this.started.findLast(({ line }) => line.includes(text));
    assert.ok(process, `expected a process running "${text}"`);
    return process.folder;
  }
}

type Reply = "pass" | "halt" | "cannot start" | "never ends";

/** A runner whose every session starts a process called `agent`, then takes the next reply. */
function agents(...replies: Reply[]): RunnerTable {
  return {
    fake: (host) => {
      const session = async (onSession: (id: string) => void): Promise<StationReport> => {
        await finish(host.startProcess("agent", []));
        const reply = replies.shift();
        if (reply === undefined) throw new Error("the fake runner ran out of replies");
        if (reply === "cannot start") throw new SessionFailedError("no session", "not logged in");
        onSession("session-1");
        if (reply === "never ends") return new Promise(() => {});
        const question = reply === "halt" ? "Which database?" : undefined;
        return { result: reply, reason: "scripted", question, sessionId: "session-1", denied: [] };
      };
      return {
        run: ({ onSession }) => session(onSession),
        resume: ({ onSession }) => session(onSession),
        installed: async () => true,
        agentHookProblem: () => undefined,
        skillCall: (skill) => skill,
      };
    },
  };
}

/** A version control module that asks a program called `hub` for its checks. */
const HUB: VersionControlTable = {
  hub: (host) =>
    ciHandler(async () => {
      await finish(host.startProcess("hub", []));
      return { passed: true };
    }),
};

const MACHINE: StateMachine = {
  name: "quick",
  start: "build",
  defaultVisitLimit: 3,
  inputs: {},
  stations: {
    build: {
      skill: "build-it",
      runner: "fake",
      model: "m1",
      next: {},
      harnessHooks: ["setup"],
      validators: ["unit", "pipeline"],
    },
  },
  validators: { unit: { command: "check-units" }, pipeline: { ci: "hub" } },
  harnessHooks: { setup: { on: "enter", command: "set-up" } },
};

/** Start a run in the worktree on a fresh host. */
async function startInWorktree(...replies: Reply[]): Promise<{ host: FakeHost; run: ActiveRun }> {
  const host = new FakeHost();
  const run = await new Engine(host, HUB).start({
    machine: MACHINE,
    inputs: {},
    folder: WORKTREE,
    runners: agents(...replies),
  });
  return { host, run };
}

/** A run in the worktree that has stopped, and an engine to act on it with. */
async function stoppedInWorktree(...replies: Reply[]) {
  const { host, run } = await startInWorktree(...replies);
  await run.finished;
  return { host, id: run.id, engine: new Engine(host, HUB) };
}

/** A run whose host died while its agent worked. */
async function cutOffInWorktree() {
  const { host, run } = await startInWorktree("never ends");
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.stored?.session?.id, "session-1", "expected the run to be cut off mid-session");
  return { host, id: run.id, engine: new Engine(host, HUB) };
}

const loading =
  (...replies: Reply[]) =>
  async (): Promise<RunnerTable> =>
    agents(...replies);

// ---------------------------------------------------------------------------

describe("the branch in the run command", () => {
  for (const [place, typed] of [
    ["before the inputs", "tdd --branch login ticket=65 note=x"],
    ["between the inputs", "tdd ticket=65 --branch login note=x"],
    ["after the inputs", "tdd ticket=65 note=x --branch login"],
  ] as const) {
    test(`is read ${place}`, () => {
      /** The user need not remember an order. */
      assert.deepEqual(parseRunCommand(typed), {
        machine: "tdd",
        branch: "login",
        inputs: { ticket: "65", note: "x" },
      });
    });
  }

  test("is read without its quotes", () => {
    /** Quotes work for the branch as they do for an input. */
    assert.equal(parseRunCommand('tdd --branch "feature/login"').branch, "feature/login");
  });

  test("is kept apart from an input called branch", () => {
    /** A state machine may declare an input with that name. */
    const { branch, inputs } = parseRunCommand("tdd --branch login branch=main");
    assert.deepEqual([branch, inputs], ["login", { branch: "main" }]);
  });

  for (const [problem, typed] of [
    ["has no name after it", "tdd --branch"],
    ["has an empty name", 'tdd --branch ""'],
    ["is given twice", "tdd --branch login --branch main"],
  ] as const) {
    test(`is refused when it ${problem}`, () => {
      /** The refusal is about the branch, not about a malformed input. */
      assert.throws(
        () => parseRunCommand(typed),
        (error) => error instanceof RunCommandError && /branch/i.test(error.message) && !/input/i.test(error.message),
      );
    });
  }
});

describe("the worktrees setting", () => {
  const withRepoConfig = (text?: string): FakeHost => {
    const host = new FakeHost();
    if (text !== undefined) host.files.set(REPO_CONFIG, text);
    return host;
  };

  for (const [value, text] of [
    [true, '{ "worktrees": true }'],
    [false, '{ "worktrees": false }'],
    [false, "{}"],
    [false, undefined],
  ] as const) {
    test(`is ${value} for ${text ?? "a project without a repo config"}`, async () => {
      /** Worktrees are off until the project turns them on. */
      assert.deepEqual(await readWorktrees(withRepoConfig(text), PROJECT), { ok: true, worktrees: value });
    });
  }

  test("is a problem when it is not true or false", async () => {
    /** A mistyped setting is not taken for off. */
    const read = await readWorktrees(withRepoConfig('{ "worktrees": "yes" }'), PROJECT);
    assert.deepEqual(read.ok ? [] : read.problems.map(({ pointer }) => pointer), ["/worktrees"]);
  });

  test("is a problem when the repo config is not valid JSON", async () => {
    /** The user learns what is wrong with the file. */
    const read = await readWorktrees(withRepoConfig("{"), PROJECT);
    assert.deepEqual(read.ok ? [] : read.problems.map(({ kind }) => kind), ["invalid-json"]);
  });

  test("is accepted by the config loader", async () => {
    /** A repo config with the setting does not keep a run from starting. */
    const host = withRepoConfig('{ "worktrees": true }');
    host.files.set(GLOBAL_CONFIG, globalConfig());
    const loaded = await loadConfig({ machine: "quick", repoRoot: PROJECT, host, runners: agents(), versionControls: {} });
    assert.deepEqual(loaded.ok ? [] : loaded.problems, []);
  });
});

/** A global config with one state machine, whose station runs on the named runner. */
function globalConfig(runner = "fake"): string {
  return JSON.stringify({
    runners: { [runner]: {} },
    stations: { build: { skill: "build-it", runner, model: "m1" } },
    stateMachines: { quick: { start: "build", defaultVisitLimit: 3, stations: { build: {} } } },
  });
}

describe("naming a branch for a start", () => {
  function runsWith(repoConfig?: string): { host: FakeHost; runs: Runs } {
    const host = new FakeHost();
    host.files.set(GLOBAL_CONFIG, globalConfig("claude"));
    if (repoConfig !== undefined) host.files.set(REPO_CONFIG, repoConfig);
    return { host, runs: new Runs(host, PROJECT, async () => {}) };
  }

  for (const [when, repoConfig] of [
    ["there is no repo config", undefined],
    ["the repo config turns worktrees off", '{ "worktrees": false }'],
  ] as const) {
    test(`is refused when ${when}`, async () => {
      /** A branch is not silently ignored. */
      const { runs } = runsWith(repoConfig);
      await assert.rejects(runs.start({ machine: "quick", branch: "login", inputs: {} }), WorktreesOffError);
    });
  }

  test("names the setting when it is refused", async () => {
    /** The user learns what to change. */
    const { runs } = runsWith();
    await assert.rejects(
      runs.start({ machine: "quick", branch: "login", inputs: {} }),
      /"worktrees".*\.harness\/config\.json/,
    );
  });

  for (const [when, branch] of [
    ["none is named", undefined],
    ["the name is empty", ""],
  ] as const) {
    test(`is required with worktrees on, so a start is refused when ${when}`, async () => {
      /** No run works in the project folder once worktrees are on. */
      const { runs } = runsWith('{ "worktrees": true }');
      await assert.rejects(runs.start({ machine: "quick", branch, inputs: {} }), MissingBranchError);
    });
  }

  for (const worktrees of [true, false]) {
    test(`can be looked up by a form while worktrees are ${worktrees ? "on" : "off"}`, async () => {
      /** A form learns whether to show the field. */
      const { runs } = runsWith(JSON.stringify({ worktrees }));
      assert.deepEqual(await runs.worktrees(), { ok: true, worktrees });
    });
  }
});

describe("the start form with worktrees on", () => {
  const ticketed = { name: "ticketed", stations: ["build"], inputs: { ticket: { required: true } } };

  test("asks for the branch first", () => {
    /** The branch decides where the run works, so it comes before the inputs. */
    assert.deepEqual(
      formFields(ticketed, true).map(({ kind, name }) => [kind, name]),
      [["branch", "branch"], ["input", "ticket"]],
    );
  });

  test("marks the branch as required", () => {
    /** The user knows before pressing Start. */
    assert.match(formFields(ticketed, true).find(({ kind }) => kind === "branch")?.label ?? "", /required/);
  });

  test("keeps the branch apart from an input called branch", () => {
    /** Both fields show, and can be told apart. */
    const machine = { ...ticketed, inputs: { branch: { required: false } } };
    assert.deepEqual(formFields(machine, true).map(({ kind }) => kind), ["branch", "input"]);
  });
});

describe("a run with a folder of its own", () => {
  for (const [what, line] of [
    ["agent session", "agent"],
    ["harness hooks", "set-up"],
    ["command validators", "check-units"],
    ["CI checks", "hub"],
  ] as const) {
    test(`runs its ${what} in that folder`, async () => {
      /** Everything the run starts works on the same files. */
      const { host } = await stoppedInWorktree("pass");
      assert.equal(host.folderOf(line), WORKTREE.path);
    });
  }

  test("stays in that folder after an answer", async () => {
    /** The answered session goes on where it was. */
    const { host, id, engine } = await stoppedInWorktree("halt");
    host.started.length = 0;
    await (await engine.answer({ id, answer: "postgres", loadRunners: loading("pass") })).finished;
    assert.equal(host.folderOf("agent"), WORKTREE.path);
  });

  test("stays in that folder after a retry", async () => {
    /** The step that broke is repeated where it broke. */
    const { host, id, engine } = await stoppedInWorktree("cannot start");
    host.started.length = 0;
    await (await engine.retry({ id, startOver: false, loadRunners: loading("pass") })).finished;
    assert.equal(host.folderOf("agent"), WORKTREE.path);
  });

  test("stays in that folder after a recovery", async () => {
    /** A run that was cut off carries on where it was. */
    const { host, engine } = await cutOffInWorktree();
    host.started.length = 0;
    await (await engine.recover({ loadRunners: loading("pass") }))?.finished;
    assert.equal(host.folderOf("agent"), WORKTREE.path);
  });
});

describe("a run whose folder is gone", () => {
  const isMissing = (error: unknown): boolean =>
    error instanceof RunFolderMissingError && error.folder === WORKTREE.path && error.message.includes(WORKTREE.path);

  test("refuses an answer, naming the folder", async () => {
    /** The user learns what is missing instead of that a command is. */
    const { host, id, engine } = await stoppedInWorktree("halt");
    host.deleted.add(WORKTREE.path);
    await assert.rejects(engine.answer({ id, answer: "postgres", loadRunners: loading("pass") }), isMissing);
  });

  test("still waits for its answer after refusing one", async () => {
    /** The refusal does not use up the question. */
    const { host, id, engine } = await stoppedInWorktree("halt");
    host.deleted.add(WORKTREE.path);
    await assert.rejects(engine.answer({ id, answer: "postgres", loadRunners: loading("pass") }));
    assert.equal(host.stored?.question, "Which database?");
  });

  for (const startOver of [false, true]) {
    test(`refuses a ${startOver ? "start over" : "retry"}, naming the folder`, async () => {
      /** Nothing can be repeated without the folder. */
      const { host, id, engine } = await stoppedInWorktree("cannot start");
      host.deleted.add(WORKTREE.path);
      await assert.rejects(engine.retry({ id, startOver, loadRunners: loading("pass") }), isMissing);
    });
  }

  test("is paused by a recovery", async () => {
    /** Nobody asked for the recovery, so there is no action to refuse. */
    const { host, engine } = await cutOffInWorktree();
    host.deleted.add(WORKTREE.path);
    const recovering = await engine.recover({ loadRunners: loading("pass") });
    assert.equal((await recovering?.finished)?.outcome, "paused");
  });

  test("names the folder in the problem a recovery pauses on", async () => {
    /** The pane and the main agent show what is missing. */
    const { host, engine } = await cutOffInWorktree();
    host.deleted.add(WORKTREE.path);
    await (await engine.recover({ loadRunners: loading("pass") }))?.finished;
    assert.ok(host.stored?.problem?.printed.includes(WORKTREE.path));
  });

  test("is paused when a takeover would carry it on", async () => {
    /** Taking over a cut-off run meets the same missing folder. */
    const { host, id, engine } = await cutOffInWorktree();
    host.stored = { ...(host.stored as RunSnapshot), owner: { ...OWNER, processId: 2 } };
    host.presence = "gone";
    host.deleted.add(WORKTREE.path);
    const { recovering } = await engine.takeOver({ id, loadRunners: loading("pass") });
    assert.equal((await recovering?.finished)?.outcome, "paused");
  });

  test("can still be ended after an answer was refused", async () => {
    /** Ending needs nothing from the folder. */
    const { host, id, engine } = await stoppedInWorktree("halt");
    host.deleted.add(WORKTREE.path);
    await assert.rejects(engine.answer({ id, answer: "postgres", loadRunners: loading("pass") }));
    await engine.end(id);
    assert.equal(host.stored?.outcome, "stopped");
  });
});

describe("the pane's section for a run in a worktree", () => {
  test("shows the worktree's name above the title", async () => {
    /** The user can tell which branch the run works on. */
    const { host } = await stoppedInWorktree("pass");
    assert.equal(runSection(host.stored, 0).above, "login");
  });
});
