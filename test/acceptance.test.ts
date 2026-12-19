import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../engine/config.ts";
import type { ConfigProblem } from "../engine/config.ts";
import { InputNameClashError } from "../engine/errors/input-name-clash.ts";
import { InvalidInputNameError } from "../engine/errors/invalid-input-name.ts";
import type { StateMachine } from "../engine/machine.ts";
import { Engine } from "../engine/run.ts";
import type { RunEnd } from "../engine/run.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import { MissingFileError } from "../host/host.ts";
import type { Host, HostProcess, ProcessEnvironment } from "../host/host.ts";
import type { Runner, RunnerTable, StationReport } from "../runner/runner.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

type Variables = Readonly<Record<string, string>>;

/** A process the fake host started, with the environment it really got. */
interface Started {
  readonly command: string;
  readonly args: readonly string[];
  readonly variables: Variables;
}

/** What a shell command exits with, given the environment it runs in. */
type Shell = (script: string, variables: Variables) => number;

const CONFIG_PATH = "/home/user/.config/harness/config.json";

class FakeHost implements Host {
  readonly started: Started[] = [];
  readonly files = new Map<string, string>();
  readonly snapshots = new Map<string, RunSnapshot>();
  /** The environment of the program the host runs in. */
  readonly surrounding: Variables;
  readonly #shell: Shell;

  constructor(surrounding: Variables = {}, shell: Shell = () => 0) {
    this.surrounding = surrounding;
    this.#shell = shell;
  }

  startProcess(command: string, args: readonly string[], environment: ProcessEnvironment = {}): HostProcess {
    const merged = Object.entries({ ...this.surrounding, ...environment });
    const variables = Object.fromEntries(merged.filter((entry): entry is [string, string] => entry[1] !== undefined));
    this.started.push({ command, args: [...args], variables });
    return {
      output: (async function* () {})(),
      exited: Promise.resolve(command === "sh" ? this.#shell(args[1] ?? "", variables) : 0),
      stop() {},
    };
  }

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.id, structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return structuredClone(this.snapshots.get(id));
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return [...this.snapshots.values()].find(({ status }) => status !== "ended");
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(path: string): Promise<string> {
    const text = this.files.get(path);
    if (text === undefined) throw new MissingFileError(path);
    return text;
  }

  async environmentVariable(name: string): Promise<string | undefined> {
    return this.surrounding[name];
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }

  async wait(): Promise<void> {}
}

type Result = StationReport["result"];

/**
 * A runner whose every session starts one `agent` process on the host it is
 * given and reports the next result, or `pass` once there are none left.
 */
function agentRunner(...results: Result[]): RunnerTable {
  const queue = [...results];
  const session = async (host: Host): Promise<StationReport> => {
    await host.startProcess("agent", []).exited;
    return { result: queue.shift() ?? "pass", reason: "done", question: "Which one?", sessionId: "s1", denied: [] };
  };
  return {
    fake: (host): Runner => ({
      run: () => session(host),
      resume: () => session(host),
      installed: async () => true,
    }),
  };
}

const CHECK = 'sh -c "$HARNESS_INPUT_CHECK"';

/** A machine with one station, judged by one command, that takes these inputs. None is required. */
function machine(inputs: readonly string[], visitLimit = 1): StateMachine {
  return {
    name: "test-machine",
    start: "build",
    defaultVisitLimit: visitLimit,
    stations: { build: { skill: "build", runner: "fake", model: "m1", validators: ["check"], next: {} } },
    inputs: Object.fromEntries(inputs.map((name) => [name, { required: false }])),
    validators: { check: { command: CHECK } },
  };
}

async function run(
  host: FakeHost,
  m: StateMachine,
  inputs: Variables = {},
  runners: RunnerTable = agentRunner(),
): Promise<RunEnd & { readonly id: string }> {
  const active = await new Engine(host).start({ machine: m, inputs, runners, versionControls: {} });
  return { id: active.id, ...(await active.finished) };
}

/** Every environment a process of this command got, in the order they started. */
function environments(host: FakeHost, command: "sh" | "agent"): Variables[] {
  return host.started.filter((process) => process.command === command).map(({ variables }) => variables);
}

// ---------------------------------------------------------------------------
// Validator commands
// ---------------------------------------------------------------------------

describe("a validator command's environment", () => {
  test("holds the input the run was started with", async () => {
    const host = new FakeHost();
    await run(host, machine(["check"]), { check: "npm test" });
    assert.deepEqual(environments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });

  test("holds every input the run was started with", async () => {
    const host = new FakeHost();
    await run(host, machine(["check", "ticket"]), { check: "npm test", ticket: "42" });
    assert.deepEqual(environments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test", HARNESS_INPUT_TICKET: "42" }]);
  });

  test("names an input's variable in capitals, with dashes as underscores", async () => {
    const host = new FakeHost();
    await run(host, machine(["acceptance-command"]), { "acceptance-command": "npm test" });
    assert.deepEqual(environments(host, "sh"), [{ HARNESS_INPUT_ACCEPTANCE_COMMAND: "npm test" }]);
  });

  test("holds an input whose name starts with a digit or has an underscore", async () => {
    const host = new FakeHost();
    await run(host, machine(["2nd_try"]), { "2nd_try": "yes" });
    assert.deepEqual(environments(host, "sh"), [{ HARNESS_INPUT_2ND_TRY: "yes" }]);
  });

  test("keeps the surrounding PATH when an input is named path", async () => {
    const host = new FakeHost({ PATH: "/usr/bin" });
    await run(host, machine(["path"]), { path: "src" });
    assert.deepEqual(environments(host, "sh"), [{ PATH: "/usr/bin", HARNESS_INPUT_PATH: "src" }]);
  });

  test("holds the run's value when the surrounding environment has another", async () => {
    const host = new FakeHost({ HARNESS_INPUT_CHECK: "stale" });
    await run(host, machine(["check"]), { check: "npm test" });
    assert.deepEqual(environments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });

  test("leaves an optional input the run was not given unset, whatever the surrounding environment has", async () => {
    const host = new FakeHost({ HARNESS_INPUT_CHECK: "stale" });
    await run(host, machine(["check"]));
    assert.deepEqual(environments(host, "sh"), [{}]);
  });

  test("holds an input given as empty text as an empty value", async () => {
    const host = new FakeHost({ HARNESS_INPUT_CHECK: "stale" });
    await run(host, machine(["check"]), { check: "" });
    assert.deepEqual(environments(host, "sh"), [{ HARNESS_INPUT_CHECK: "" }]);
  });

  test("gets quotes and shell characters as a plain value, with the command's text as the config has it", async () => {
    const hostile = `"; touch owned; echo '$(whoami)' \`id\` \\ | & \n done`;
    const host = new FakeHost();
    await run(host, machine(["check"]), { check: hostile });
    const shells = host.started.filter(({ command }) => command === "sh");
    assert.deepEqual(shells, [{ command: "sh", args: ["-c", CHECK], variables: { HARNESS_INPUT_CHECK: hostile } }]);
  });
});

describe("a validator command that reads an input", () => {
  const onlyGood: Shell = (_script, variables) => (variables["HARNESS_INPUT_CHECK"] === "good" ? 0 : 3);
  const onlyBadFails: Shell = (_script, variables) => (variables["HARNESS_INPUT_CHECK"] === "bad" ? 3 : 0);

  test("passes the station on a value it accepts", async () => {
    const end = await run(new FakeHost({}, onlyGood), machine(["check"]), { check: "good" });
    assert.equal(end.outcome, "pass");
  });

  test("does not pass the station on a value it refuses", async () => {
    const end = await run(new FakeHost({}, onlyBadFails), machine(["check"]), { check: "bad" });
    assert.notEqual(end.outcome, "pass");
  });
});

// ---------------------------------------------------------------------------
// Station sessions
// ---------------------------------------------------------------------------

describe("a station session's environment", () => {
  test("holds the run's inputs in a new session", async () => {
    const host = new FakeHost();
    await run(host, machine(["check"]), { check: "npm test" });
    assert.deepEqual(environments(host, "agent"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });

  test("leaves an optional input the run was not given unset, whatever the surrounding environment has", async () => {
    const host = new FakeHost({ HARNESS_INPUT_CHECK: "stale" });
    await run(host, machine(["check"]));
    assert.deepEqual(environments(host, "agent"), [{}]);
  });

  test("gives a rerun of a failed command the exit code the engine got", async () => {
    const shell: Shell = (_script, variables) => ({ bad: 3 })[variables["HARNESS_INPUT_CHECK"] ?? ""] ?? 99;
    const host = new FakeHost({}, shell);
    await run(host, machine(["check"], 2), { check: "bad" });
    const resumed = environments(host, "agent")[1];
    assert.ok(resumed, "expected the failed validator to resume the session");
    assert.equal(shell(CHECK, resumed), 3);
  });

  test("holds the run's inputs after the user answered, even on an engine that did not start the run", async () => {
    const host = new FakeHost();
    const runners = agentRunner("halt");
    const { id } = await run(host, machine(["check"], 2), { check: "npm test" }, runners);
    const resumed = await new Engine(host).answer({ id, answer: "That one", runners, versionControls: {} });
    await resumed.finished;
    assert.deepEqual(environments(host, "agent")[1], { HARNESS_INPUT_CHECK: "npm test" });
  });

  test("holds the run's inputs for the validator command that runs after an answer", async () => {
    const host = new FakeHost();
    const runners = agentRunner("halt");
    const { id } = await run(host, machine(["check"], 2), { check: "npm test" }, runners);
    const resumed = await new Engine(host).answer({ id, answer: "That one", runners, versionControls: {} });
    await resumed.finished;
    assert.deepEqual(environments(host, "sh"), [{ HARNESS_INPUT_CHECK: "npm test" }]);
  });
});

// ---------------------------------------------------------------------------
// Input names the engine refuses
// ---------------------------------------------------------------------------

const INVALID_NAMES = ["", "test command", "test.command", "test=command", "tést", "$check", "line\nbreak"];

/** Pairs that give one variable, with that variable. */
const CLASHES: readonly (readonly [first: string, second: string, variable: string])[] = [
  ["test-command", "test_command", "HARNESS_INPUT_TEST_COMMAND"],
  ["ticket", "Ticket", "HARNESS_INPUT_TICKET"],
];

/** The error a start is refused with. */
async function refusal(host: FakeHost, inputs: readonly string[]): Promise<unknown> {
  try {
    await run(host, machine(inputs));
  } catch (error) {
    return error;
  }
  return assert.fail("expected the start to be refused");
}

describe("starting a run with input names that cannot be variables", () => {
  for (const name of INVALID_NAMES) {
    test(`throws InvalidInputNameError for ${JSON.stringify(name)}`, async () => {
      assert.ok((await refusal(new FakeHost(), [name])) instanceof InvalidInputNameError);
    });
  }

  test("names the input at fault in the InvalidInputNameError", async () => {
    const error = await refusal(new FakeHost(), ["ticket", "test command"]);
    assert.equal((error as InvalidInputNameError).input, "test command");
  });

  for (const [first, second] of CLASHES) {
    test(`throws InputNameClashError for ${first} and ${second}`, async () => {
      assert.ok((await refusal(new FakeHost(), [first, second])) instanceof InputNameClashError);
    });
  }

  test("holds the clashing names in the InputNameClashError, in the order declared", async () => {
    const error = await refusal(new FakeHost(), ["test-command", "ticket", "test_command"]);
    assert.deepEqual((error as InputNameClashError).inputs, ["test-command", "test_command"]);
  });

  test("holds the shared variable in the InputNameClashError", async () => {
    const error = await refusal(new FakeHost(), ["test-command", "test_command"]);
    assert.equal((error as InputNameClashError).variable, "HARNESS_INPUT_TEST_COMMAND");
  });

  test("saves no run for an invalid name", async () => {
    const host = new FakeHost();
    await refusal(host, ["test command"]);
    assert.equal(host.snapshots.size, 0);
  });

  test("saves no run for names that clash", async () => {
    const host = new FakeHost();
    await refusal(host, ["test-command", "test_command"]);
    assert.equal(host.snapshots.size, 0);
  });
});

// ---------------------------------------------------------------------------
// Input names the config loader refuses
// ---------------------------------------------------------------------------

/** The problems found loading the machine `main`, when it and the machine `other` declare these inputs. */
async function problemsFor(main: readonly string[], other: readonly string[] = []): Promise<readonly ConfigProblem[]> {
  const declare = (names: readonly string[]): unknown => ({
    start: "build",
    defaultVisitLimit: 1,
    inputs: Object.fromEntries(names.map((name) => [name, { required: false }])),
    stations: { build: {} },
  });
  const host = new FakeHost();
  const config = {
    runners: { fake: {} },
    stations: { build: { skill: "build", runner: "fake", model: "m1" } },
    stateMachines: { main: declare(main), other: declare(other) },
  };
  host.files.set(CONFIG_PATH, JSON.stringify(config));
  const options = { machine: "main", repoRoot: "/work/repo", host, runners: agentRunner(), versionControls: {} };
  const result = await loadConfig(options);
  return result.ok ? [] : result.problems;
}

describe("loading a config with input names that cannot be variables", () => {
  for (const name of INVALID_NAMES) {
    test(`reports ${JSON.stringify(name)} as a schema problem`, async () => {
      assert.deepEqual((await problemsFor([name])).map(({ kind }) => kind), ["schema"]);
    });
  }

  test("points at the input with the invalid name", async () => {
    const pointers = (await problemsFor(["ticket", "test command"])).map(({ pointer }) => pointer);
    assert.deepEqual(pointers, ["/stateMachines/main/inputs/test command"]);
  });

  for (const [first, second] of CLASHES) {
    test(`reports ${first} and ${second} as an input name clash`, async () => {
      assert.deepEqual((await problemsFor([first, second])).map(({ kind }) => kind), ["input-name-clash"]);
    });
  }

  test("names both clashing inputs in the message", async () => {
    const message = (await problemsFor(["test-command", "test_command"]))[0]?.message ?? "";
    assert.match(message, /test-command.*test_command/s);
  });

  test("points into the inputs of the machine that declares the clash", async () => {
    const pointer = (await problemsFor(["test-command", "test_command"]))[0]?.pointer ?? "";
    assert.match(pointer, /^\/stateMachines\/main\/inputs/);
  });

  test("gives the global config as the file of a clash", async () => {
    assert.equal((await problemsFor(["test-command", "test_command"]))[0]?.file, CONFIG_PATH);
  });

  test("reports a clash in a machine the run does not use", async () => {
    const kinds = (await problemsFor(["ticket"], ["test-command", "test_command"])).map(({ kind }) => kind);
    assert.deepEqual(kinds, ["input-name-clash"]);
  });
});
