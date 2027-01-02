import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { MissingFileError } from "../host/errors/missing-file.ts";
import type { Host, HostProcess } from "../host/host.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Runner, RunnerTable, StationReport } from "../runner/runner.ts";
import { loadConfig, readKeybindings, readWorktrees } from "../engine/config.ts";
import type { ConfigProblem, KeybindingsResult, LoadResult, LoadedConfig } from "../engine/config.ts";
import { RESUME } from "../engine/machine.ts";
import type { AgentHook } from "../engine/machine.ts";
import type { VersionControlFactory, VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

const HOME = "/home/user";
const DEFAULT_PATH = "/home/user/.config/harness/config.json";
const CUSTOM_PATH = "/elsewhere/harness.json";
const REPO = "/work/repo";
const REPO_PATH = "/work/repo/.harness/config.json";

class FakeHost implements Host {
  readonly files = new Map<string, string>();
  readonly readErrors = new Map<string, Error>();
  readonly env = new Map<string, string>();
  readonly snapshots = new Map<string, RunSnapshot>();

  async readTextFile(path: string): Promise<string> {
    const error = this.readErrors.get(path);
    if (error !== undefined) throw error;
    const text = this.files.get(path);
    if (text === undefined) throw new MissingFileError(path);
    return text;
  }

  async environmentVariable(name: string): Promise<string | undefined> {
    return this.env.get(name);
  }

  async folderExists(): Promise<boolean> {
    return true;
  }

  async homeFolder(): Promise<string> {
    return HOME;
  }

  async saveSnapshot(snapshot: RunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.id, structuredClone(snapshot));
  }

  async loadSnapshot(id: string): Promise<RunSnapshot | undefined> {
    return this.snapshots.get(id);
  }

  async thisOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async ownerPresence(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async becomeOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return [...this.snapshots.values()].find(({ status }) => status !== "ended");
  }

  async sendProgress(): Promise<void> {}

  startProcess(): HostProcess {
    throw new Error("the fake host starts no process");
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }
}

/** Runners that pass every station. `installed` says which report themselves installed, `hookProblems` gives any agent hook refusal per runner. */
function fakeRunners(installed: Record<string, boolean>, hookProblems: Record<string, string> = {}): RunnerTable {
  const runners: Record<string, RunnerTable[string]> = {};
  for (const [name, isInstalled] of Object.entries(installed)) {
    runners[name] = (): Runner => ({
      async run(): Promise<StationReport> {
        return { result: "pass", reason: "done", question: undefined, sessionId: `${name}-1`, denied: [] };
      },
      async resume(): Promise<StationReport> {
        throw new Error("no resume in these tests");
      },
      async installed(): Promise<boolean> {
        return isInstalled;
      },
      agentHookProblem: () => hookProblems[name],
      skillCall: (skill) => `/${skill}`,
    });
  }
  return runners;
}

const passingModule: VersionControlFactory = () => ({
  requirement: "Every check must pass.",
  commands: [],
  judge: async () => ({ passed: true }),
});

/** The version control modules the harness has in these tests. */
const VERSION_CONTROLS: VersionControlTable = { hub: passingModule, forge: passingModule };

type Json = Record<string, any>;

/** A valid global config: two machines over three shared stations, on runners `claude` and `codex`. */
function globalConfig(): Json {
  return {
    runners: {
      claude: { allow: ["Bash(npm test)"], deny: ["Read(~/.ssh/**)"], extraFolders: ["/tmp/shared"], budget: 5 },
      codex: {},
    },
    stations: {
      implement: { skill: "implement-ticket", runner: "claude", model: "opus", rerunModel: "opus-big", validators: ["tests"] },
      refactor: { skill: "refactor-ticket", runner: "claude", model: "sonnet", allow: ["Bash(git mv *)"] },
      review: { skill: "review-diff", runner: "codex", model: "gpt" },
    },
    stateMachines: {
      medium: {
        start: "implement",
        defaultVisitLimit: 2,
        inputs: { ticket: { required: true }, note: { required: false } },
        validators: { tests: { command: "npm test" }, ci: { ci: "hub" } },
        stations: {
          implement: { next: { pass: "refactor", fail: "implement" }, visitLimit: 3 },
          refactor: {},
        },
      },
      review: {
        start: "review",
        defaultVisitLimit: 1,
        stations: { review: {} },
      },
    },
  };
}

interface Setup {
  readonly global?: Json | string;
  readonly repo?: Json | string;
  readonly env?: Record<string, string>;
  readonly installed?: Record<string, boolean>;
  readonly hookProblems?: Record<string, string>;
  readonly machine?: string;
  readonly at?: string;
  readonly repoRoot?: string;
}

/** Write the files into a fake host and load the config. */
async function load(setup: Setup = {}): Promise<LoadResult> {
  const host = new FakeHost();
  const global = setup.global ?? globalConfig();
  host.files.set(setup.at ?? DEFAULT_PATH, typeof global === "string" ? global : JSON.stringify(global));
  if (setup.repo !== undefined) {
    host.files.set(REPO_PATH, typeof setup.repo === "string" ? setup.repo : JSON.stringify(setup.repo));
  }
  for (const [name, value] of Object.entries(setup.env ?? {})) host.env.set(name, value);
  const runners = fakeRunners(setup.installed ?? { claude: true, codex: true }, setup.hookProblems);
  return loadConfig({
    machine: setup.machine ?? "medium",
    repoRoot: setup.repoRoot ?? REPO,
    host,
    runners,
    versionControls: VERSION_CONTROLS,
  });
}

function loaded(result: LoadResult): LoadedConfig {
  assert.ok(result.ok, `expected the config to load, got ${JSON.stringify(result.ok ? [] : result.problems)}`);
  return result.config;
}

function problems(result: LoadResult): readonly ConfigProblem[] {
  assert.ok(!result.ok, "expected the config to be refused");
  return result.problems;
}

function kinds(result: LoadResult): string[] {
  return problems(result).map((p) => p.kind);
}

function pointers(result: LoadResult): string[] {
  return problems(result).map((p) => p.pointer);
}

// ---------------------------------------------------------------------------
// Finding and reading the files
// ---------------------------------------------------------------------------

describe("finding the global config", () => {
  test("the global config is read from the home folder's .config/harness/config.json when HARNESS_CONFIG is not set", async () => {
    const result = await load();
    assert.equal(loaded(result).machine.start, "implement");
  });

  test("the global config is read from the path HARNESS_CONFIG names", async () => {
    const result = await load({ env: { HARNESS_CONFIG: CUSTOM_PATH }, at: CUSTOM_PATH });
    assert.equal(loaded(result).machine.start, "implement");
  });

  test("HARNESS_CONFIG wins over a file at the default path", async () => {
    const host = new FakeHost();
    host.files.set(DEFAULT_PATH, JSON.stringify({ ...globalConfig(), stateMachines: {} }));
    host.files.set(CUSTOM_PATH, JSON.stringify(globalConfig()));
    host.env.set("HARNESS_CONFIG", CUSTOM_PATH);
    const runners = fakeRunners({ claude: true, codex: true });
    const result = await loadConfig({ machine: "medium", repoRoot: REPO, host, runners, versionControls: VERSION_CONTROLS });
    assert.equal(loaded(result).machine.start, "implement");
  });

  test("an empty HARNESS_CONFIG falls back to the default path", async () => {
    const result = await load({ env: { HARNESS_CONFIG: "" } });
    assert.equal(loaded(result).machine.start, "implement");
  });

  test("a repo with no repo config loads", async () => {
    const result = await load();
    assert.ok(result.ok);
  });

  test("a repo root written with a trailing slash still finds the repo config", async () => {
    const config = globalConfig();
    config["stations"].refactor.validators = ["lint"];
    const result = await load({
      global: config,
      repo: { validators: { lint: { command: "npm run lint" } } },
      repoRoot: `${REPO}/`,
    });
    assert.ok(result.ok);
  });
});

describe("a missing global config", () => {
  test("a missing global config is refused as a missing file", async () => {
    const result = await load({ at: "/nowhere.json" });
    assert.deepEqual(kinds(result), ["missing-file"]);
  });

  test("a missing global config names the default path it looked for", async () => {
    const result = await load({ at: "/nowhere.json" });
    assert.equal(problems(result)[0]?.file, DEFAULT_PATH);
  });

  test("a missing global config names the HARNESS_CONFIG path it looked for", async () => {
    const result = await load({ env: { HARNESS_CONFIG: CUSTOM_PATH } });
    assert.equal(problems(result)[0]?.file, CUSTOM_PATH);
  });
});

/** Load the config with one of its files failing to read. */
async function loadUnreadable(path: string, why: string): Promise<readonly ConfigProblem[]> {
  const host = new FakeHost();
  host.files.set(DEFAULT_PATH, JSON.stringify(globalConfig()));
  host.readErrors.set(path, new Error(why));
  const runners = fakeRunners({ claude: true, codex: true });
  return problems(await loadConfig({ machine: "medium", repoRoot: REPO, host, runners, versionControls: VERSION_CONTROLS }));
}

describe("an unreadable config file", () => {
  test("an unreadable global config is refused as an unreadable file", async () => {
    const found = await loadUnreadable(DEFAULT_PATH, "permission denied");
    assert.deepEqual(found.map((p) => [p.kind, p.file]), [["unreadable-file", DEFAULT_PATH]]);
  });

  test("an unreadable global config's problem says why it could not be read", async () => {
    const found = await loadUnreadable(DEFAULT_PATH, "permission denied");
    assert.match(found[0]?.message ?? "", /permission denied/);
  });

  test("an unreadable repo config is refused as an unreadable file naming its path", async () => {
    const found = await loadUnreadable(REPO_PATH, "is a directory");
    assert.deepEqual(found.map((p) => [p.kind, p.file]), [["unreadable-file", REPO_PATH]]);
  });

  test("an unreadable repo config's problem says why it could not be read", async () => {
    const found = await loadUnreadable(REPO_PATH, "is a directory");
    assert.match(found[0]?.message ?? "", /is a directory/);
  });
});

// ---------------------------------------------------------------------------
// Building the requested machine
// ---------------------------------------------------------------------------

describe("building the requested state machine", () => {
  test("the machine carries the requested machine's name", async () => {
    assert.equal(loaded(await load()).machine.name, "medium");
  });

  test("the machine carries the requested machine's start station", async () => {
    assert.equal(loaded(await load({ machine: "review" })).machine.start, "review");
  });

  test("the machine carries its default visit limit", async () => {
    assert.equal(loaded(await load()).machine.defaultVisitLimit, 2);
  });

  test("the machine holds exactly the stations it lists", async () => {
    assert.deepEqual(Object.keys(loaded(await load()).machine.stations).sort(), ["implement", "refactor"]);
  });

  test("a station gets its skill from the global stations section", async () => {
    assert.equal(loaded(await load()).machine.stations["implement"]?.skill, "implement-ticket");
  });

  test("a station gets its runner from the global stations section", async () => {
    assert.equal(loaded(await load()).machine.stations["implement"]?.runner, "claude");
  });

  test("a station gets its model from the global stations section", async () => {
    assert.equal(loaded(await load()).machine.stations["refactor"]?.model, "sonnet");
  });

  test("a station gets its rerun runner from the global stations section", async () => {
    const config = globalConfig();
    config["stations"].implement.rerunRunner = "codex";
    assert.equal(loaded(await load({ global: config })).machine.stations["implement"]?.rerunRunner, "codex");
  });

  test("a station gets its rerun model from the global stations section", async () => {
    assert.equal(loaded(await load()).machine.stations["implement"]?.rerunModel, "opus-big");
  });

  test("a station gets its allow-list additions from the global stations section", async () => {
    assert.deepEqual(loaded(await load()).machine.stations["refactor"]?.allow, ["Bash(git mv *)"]);
  });

  test("a station gets its option lines from the global stations section", async () => {
    const config = globalConfig();
    config["stations"].implement.options = ["Option: orchestrated", "Option: brief"];
    const { stations } = loaded(await load({ global: config })).machine;
    assert.deepEqual(stations["implement"]?.options, ["Option: orchestrated", "Option: brief"]);
  });

  test("an empty option line is a config problem", async () => {
    const config = globalConfig();
    config["stations"].implement.options = [""];
    assert.deepEqual(pointers(await load({ global: config })), ["/stations/implement/options/0"]);
  });

  test("an option that spans several lines is a config problem", async () => {
    const config = globalConfig();
    config["stations"].implement.options = ["Option: orchestrated\nOption: brief", "Option: a\rb"];
    assert.deepEqual(pointers(await load({ global: config })), [
      "/stations/implement/options/0",
      "/stations/implement/options/1",
    ]);
  });

  test("a station gets its validator names from the global stations section", async () => {
    assert.deepEqual(loaded(await load()).machine.stations["implement"]?.validators, ["tests"]);
  });

  test("a station gets its transitions from the machine", async () => {
    const next = loaded(await load()).machine.stations["implement"]?.next;
    assert.deepEqual(next, { pass: "refactor", fail: "implement" });
  });

  test("a station the machine gives no transitions ends the run on every outcome", async () => {
    assert.deepEqual(loaded(await load()).machine.stations["refactor"]?.next, {});
  });

  test("a station gets its visit limit from the machine", async () => {
    assert.equal(loaded(await load()).machine.stations["implement"]?.visitLimit, 3);
  });

  test("a station carries its model", async () => {
    assert.equal(loaded(await load()).machine.stations["implement"]?.model, "opus");
  });

  test("the machine carries its declared inputs", async () => {
    const inputs = loaded(await load()).machine.inputs;
    assert.deepEqual(inputs, { ticket: { required: true }, note: { required: false } });
  });

  test("a machine that declares no inputs carries none", async () => {
    assert.deepEqual(loaded(await load({ machine: "review" })).machine.inputs, {});
  });

  test("the machine carries a validator only the repo config defines", async () => {
    const result = await load({ repo: { validators: { lint: { command: "npm run lint" } } } });
    assert.deepEqual(loaded(result).machine.validators["lint"], { command: "npm run lint" });
  });

  test("the repo config's validator wins over the machine's of the same name", async () => {
    const result = await load({ repo: { validators: { tests: { command: "npm run test:all" } } } });
    assert.deepEqual(loaded(result).machine.validators["tests"], { command: "npm run test:all" });
  });
});

describe("the sections the host reads", () => {
  test("a runner's settings carry its allow list", async () => {
    assert.deepEqual(loaded(await load()).runners["claude"]?.allow, ["Bash(npm test)"]);
  });

  test("a runner's settings carry its deny list", async () => {
    assert.deepEqual(loaded(await load()).runners["claude"]?.deny, ["Read(~/.ssh/**)"]);
  });

  test("a runner's settings carry its extra folders", async () => {
    assert.deepEqual(loaded(await load()).runners["claude"]?.extraFolders, ["/tmp/shared"]);
  });

  test("a runner's settings carry its budget", async () => {
    assert.equal(loaded(await load()).runners["claude"]?.budget, 5);
  });

  test("a runner that sets no allow list gets an empty one", async () => {
    assert.deepEqual(loaded(await load()).runners["codex"]?.allow, []);
  });

  test("a runner that sets no deny list gets an empty one", async () => {
    assert.deepEqual(loaded(await load()).runners["codex"]?.deny, []);
  });

  test("a runner that sets no extra folders gets an empty list", async () => {
    assert.deepEqual(loaded(await load()).runners["codex"]?.extraFolders, []);
  });

  test("a runner that sets no budget has none", async () => {
    const codex = loaded(await load()).runners["codex"];
    assert.ok(codex !== undefined && codex.budget === undefined);
  });

  test("the keybindings section reaches the host as written", async () => {
    const result = await load({ global: { ...globalConfig(), keybindings: { "pane.toggle": "ctrl+h" } } });
    assert.deepEqual(loaded(result).keybindings, { "pane.toggle": "ctrl+h" });
  });

  test("a config with no keybindings section gives none", async () => {
    assert.deepEqual(loaded(await load()).keybindings, {});
  });

  test("the hosts section reaches the host as written, whatever each block holds", async () => {
    const hosts = { claudeCode: { paneWidth: 40, nested: { anything: [1, "two"] } }, opencode: "dark" };
    const result = await load({ global: { ...globalConfig(), hosts } });
    assert.deepEqual(loaded(result).hosts, hosts);
  });

  test("a config with no hosts section gives none", async () => {
    assert.deepEqual(loaded(await load()).hosts, {});
  });
});

// ---------------------------------------------------------------------------
// A config that breaks the schema
// ---------------------------------------------------------------------------

describe("a config that breaks the schema", () => {
  test("a value of the wrong type is a schema problem", async () => {
    const config = globalConfig();
    config["stations"].implement.model = 5;
    assert.deepEqual(kinds(await load({ global: config })), ["schema"]);
  });

  test("a schema problem points at the value at fault", async () => {
    const config = globalConfig();
    config["stations"].implement.model = 5;
    assert.deepEqual(pointers(await load({ global: config })), ["/stations/implement/model"]);
  });

  test("a schema problem names the global config's path", async () => {
    const config = globalConfig();
    config["stations"].implement.model = 5;
    assert.equal(problems(await load({ global: config }))[0]?.file, DEFAULT_PATH);
  });

  test("every schema problem in the file is listed", async () => {
    const config = globalConfig();
    config["stations"].implement.model = 5;
    config["runners"].claude.budget = "lots";
    const found = pointers(await load({ global: config })).sort();
    assert.deepEqual(found, ["/runners/claude/budget", "/stations/implement/model"]);
  });

  test("a station missing a required setting is a schema problem", async () => {
    const config = globalConfig();
    delete config["stations"].refactor.model;
    assert.deepEqual(kinds(await load({ global: config })), ["schema"]);
  });

  test("an unknown key is a schema problem", async () => {
    const config = globalConfig();
    config["stations"].implement.modle = "opus";
    assert.deepEqual(kinds(await load({ global: config })), ["schema"]);
  });

  test("a $schema key is not an unknown key", async () => {
    const result = await load({ global: { ...globalConfig(), $schema: "./config.schema.json" } });
    assert.ok(result.ok);
  });

  test("a config missing a required section is a schema problem", async () => {
    const config = globalConfig();
    delete config["stations"];
    assert.deepEqual(kinds(await load({ global: config })), ["schema"]);
  });

  test("a visit limit of zero is a schema problem", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.stations.implement.visitLimit = 0;
    assert.deepEqual(pointers(await load({ global: config })), ["/stateMachines/medium/stations/implement/visitLimit"]);
  });

  test("a validator that is neither a command nor CI is a schema problem", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.validators.tests = { script: "npm test" };
    assert.deepEqual(kinds(await load({ global: config })), ["schema"]);
  });

  test("a keybinding whose chord is not text is a schema problem", async () => {
    const result = await load({ global: { ...globalConfig(), keybindings: { "pane.toggle": 7 } } });
    assert.deepEqual(pointers(result), ["/keybindings/pane.toggle"]);
  });

  test("a schema problem in the repo config names the repo config's path", async () => {
    const result = await load({ repo: { validators: { lint: { command: 3 } } } });
    assert.equal(problems(result)[0]?.file, REPO_PATH);
  });

  test("an unknown key in the repo config is a schema problem", async () => {
    const result = await load({ repo: { stations: {} } });
    assert.deepEqual(kinds(result), ["schema"]);
  });

  test("a global config that is not JSON is refused as invalid JSON", async () => {
    assert.deepEqual(kinds(await load({ global: "{ not json" })), ["invalid-json"]);
  });

  test("a repo config that is not JSON is refused as invalid JSON naming its path", async () => {
    const found = problems(await load({ repo: "{ not json" }));
    assert.deepEqual(found.map((p) => [p.kind, p.file]), [["invalid-json", REPO_PATH]]);
  });
});

// ---------------------------------------------------------------------------
// Names that point at nothing
// ---------------------------------------------------------------------------

describe("a state machine that names what does not exist", () => {
  test("a requested machine the config does not define is refused", async () => {
    assert.deepEqual(kinds(await load({ machine: "huge" })), ["unknown-machine"]);
  });

  test("an unknown machine's problem lists the available state machines", async () => {
    assert.match(problems(await load({ machine: "huge" }))[0]?.message ?? "", /Available state machines: medium, review/);
  });

  test("an empty machine name's problem says no name was given and lists the available state machines", async () => {
    assert.match(
      problems(await load({ machine: "" }))[0]?.message ?? "",
      /No state machine name was given\. Available state machines: medium, review/,
    );
  });

  test("an unknown machine's problem omits the available list when the config defines none", async () => {
    const config = globalConfig();
    config["stateMachines"] = {};
    assert.doesNotMatch(problems(await load({ global: config, machine: "huge" }))[0]?.message ?? "", /Available state machines/);
  });

  test("a requested machine named like an inherited object property is refused", async () => {
    assert.deepEqual(kinds(await load({ machine: "constructor" })), ["unknown-machine"]);
  });

  test("a transition naming a station the machine does not list is refused", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.stations.refactor = { next: { pass: "deploy" } };
    assert.deepEqual(kinds(await load({ global: config })), ["unknown-station"]);
  });

  test("a refused transition points at the transition", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.stations.refactor = { next: { pass: "deploy" } };
    assert.deepEqual(pointers(await load({ global: config })), ["/stateMachines/medium/stations/refactor/next/pass"]);
  });

  test("a start naming a station the machine does not list is refused", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.start = "review";
    assert.deepEqual(kinds(await load({ global: config })), ["unknown-station"]);
  });

  test("a machine listing a station the global stations section lacks is refused", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.stations.deploy = {};
    assert.deepEqual(pointers(await load({ global: config })), ["/stateMachines/medium/stations/deploy"]);
  });

  test("a machine listing a station the global stations section lacks names the stations section", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.stations.deploy = {};
    assert.match(problems(await load({ global: config }))[0]?.message ?? "", /stations section/);
  });

  test("a station naming a runner the runners section lacks is refused", async () => {
    const config = globalConfig();
    config["stations"].refactor.runner = "gemini";
    const found = await load({ global: config, installed: { claude: true, codex: true, gemini: true } });
    assert.deepEqual(kinds(found), ["unknown-runner"]);
  });

  test("a station naming a validator neither its machine nor the repo config defines is refused", async () => {
    const config = globalConfig();
    config["stations"].refactor.validators = ["lint"];
    assert.deepEqual(kinds(await load({ global: config })), ["unknown-validator"]);
  });

  test("a station naming a validator only the repo config defines loads", async () => {
    const config = globalConfig();
    config["stations"].refactor.validators = ["lint"];
    const result = await load({ global: config, repo: { validators: { lint: { command: "npm run lint" } } } });
    assert.deepEqual(loaded(result).machine.stations["refactor"]?.validators, ["lint"]);
  });

  test("a refused validator points at the station's validator entry", async () => {
    const config = globalConfig();
    config["stations"].refactor.validators = ["tests", "lint"];
    assert.deepEqual(pointers(await load({ global: config })), ["/stations/refactor/validators/1"]);
  });

  test("a validator another machine defines does not count for this machine", async () => {
    const config = globalConfig();
    config["stateMachines"].review.validators = { lint: { command: "npm run lint" } };
    config["stations"].refactor.validators = ["lint"];
    assert.deepEqual(kinds(await load({ global: config })), ["unknown-validator"]);
  });

  test("a station of another machine naming an unknown validator does not stop this machine", async () => {
    const config = globalConfig();
    config["stations"].review.validators = ["lint"];
    assert.ok((await load({ global: config })).ok);
  });

  test("every broken name in the machine is listed", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.stations.refactor = { next: { pass: "deploy" } };
    config["stations"].refactor.validators = ["lint"];
    assert.deepEqual(kinds(await load({ global: config })).sort(), ["unknown-station", "unknown-validator"]);
  });
});

/** The global config, with the `medium` machine's CI validator naming this module. No station uses the validator. */
function configNaming(module: unknown): Json {
  const config = globalConfig();
  config["stateMachines"].medium.validators.ci = { ci: module };
  return config;
}

/** Where each problem is, without its wording. */
function places(result: LoadResult): object[] {
  return problems(result).map(({ kind, file, pointer }) => ({ kind, file, pointer }));
}

describe("a CI validator", () => {
  const CI_POINTER = "/stateMachines/medium/validators/ci/ci";

  test("names the version control module it uses", async () => {
    assert.deepEqual(loaded(await load()).machine.validators["ci"], { ci: "hub" });
  });

  test("is refused when it names no module", async () => {
    const result = await load({ global: configNaming(true) });
    assert.deepEqual(places(result), [{ kind: "schema", file: DEFAULT_PATH, pointer: CI_POINTER }]);
  });

  test("is refused when the name is empty", async () => {
    const result = await load({ global: configNaming("") });
    assert.match(problems(result)[0]?.message ?? "", /empty/i);
  });

  test("is a config problem when it names a module the harness lacks", async () => {
    const config = configNaming("hubb");
    config["stations"].refactor.validators = ["ci"];
    const result = await load({ global: config });
    assert.deepEqual(places(result), [{ kind: "unknown-version-control", file: DEFAULT_PATH, pointer: CI_POINTER }]);
  });

  test("lists the modules the harness has when it names an unknown one", async () => {
    const result = await load({ global: configNaming("hubb") });
    assert.match(problems(result)[0]?.message ?? "", /(?=.*\bhub\b)(?=.*\bforge\b)/s);
  });

  test("is checked when no station uses it", async () => {
    assert.deepEqual(kinds(await load({ global: configNaming("hubb") })), ["unknown-version-control"]);
  });

  test("is checked in a state machine that is not the one to run", async () => {
    const result = await load({ global: configNaming("hubb"), machine: "review" });
    assert.deepEqual(places(result), [{ kind: "unknown-version-control", file: DEFAULT_PATH, pointer: CI_POINTER }]);
  });

  test("is reported in the repo config when the typo is there", async () => {
    const result = await load({ repo: { validators: { pipeline: { ci: "hubb" } } } });
    assert.deepEqual(places(result), [
      { kind: "unknown-version-control", file: REPO_PATH, pointer: "/validators/pipeline/ci" },
    ]);
  });

  test("is checked in both files before either is reported", async () => {
    const result = await load({ global: configNaming("hubb"), repo: { validators: { extra: { ci: "forgge" } } } });
    const found = problems(result).map(({ kind, file }) => `${kind} in ${file}`);
    assert.deepEqual(found.sort(), [
      `unknown-version-control in ${DEFAULT_PATH}`,
      `unknown-version-control in ${REPO_PATH}`,
    ]);
  });

  test("does not mistake a name every object has for a module", async () => {
    assert.deepEqual(kinds(await load({ global: configNaming("toString") })), ["unknown-version-control"]);
  });
});

describe("a runner that is not installed", () => {
  test("a station on a runner that reports itself not installed is refused", async () => {
    const result = await load({ installed: { claude: false, codex: true } });
    assert.deepEqual(kinds(result), ["runner-not-installed"]);
  });

  test("a station on a runner the runner table lacks is refused as not installed", async () => {
    const result = await load({ installed: { codex: true } });
    assert.deepEqual(kinds(result), ["runner-not-installed"]);
  });

  test("a station whose rerun runner is not installed is refused", async () => {
    const config = globalConfig();
    config["stations"].implement.rerunRunner = "codex";
    const result = await load({ global: config, installed: { claude: true, codex: false } });
    assert.deepEqual(kinds(result), ["runner-not-installed"]);
  });

  test("a runner only another machine uses need not be installed", async () => {
    const result = await load({ installed: { claude: true, codex: false } });
    assert.ok(result.ok);
  });

  test("a station whose runner throws during its installed check is refused as not installed", async () => {
    const found = await loadWithFailingCheck();
    assert.deepEqual(found.map((p) => p.kind), ["runner-not-installed"]);
  });

  test("a runner whose installed check throws is reported with what it threw", async () => {
    const found = await loadWithFailingCheck();
    assert.match(found[0]?.message ?? "", /spawn failed/);
  });

  /** Load the config with a `claude` runner whose installed check throws. */
  async function loadWithFailingCheck(): Promise<readonly ConfigProblem[]> {
    const host = new FakeHost();
    host.files.set(DEFAULT_PATH, JSON.stringify(globalConfig()));
    const runners: RunnerTable = {
      claude: (): Runner => ({
        async run(): Promise<StationReport> {
          throw new Error("no run");
        },
        async resume(): Promise<StationReport> {
          throw new Error("no resume");
        },
        async installed(): Promise<boolean> {
          throw new Error("spawn failed");
        },
        agentHookProblem: () => undefined,
        skillCall: (skill) => `/${skill}`,
      }),
    };
    return problems(await loadConfig({ machine: "medium", repoRoot: REPO, host, runners, versionControls: VERSION_CONTROLS }));
  }
});

describe("what a station does when a validator fails", () => {
  test("gives a station the top-level onValidatorFail when it sets none", async () => {
    const result = await load({ global: { ...globalConfig(), onValidatorFail: "halt" } });
    assert.equal(loaded(result).machine.stations["implement"]?.onValidatorFail, "halt");
  });

  test("lets a station's own onValidatorFail win over the top-level one", async () => {
    const config = globalConfig();
    config["stations"].implement.onValidatorFail = "yolo";
    const result = await load({ global: { ...config, onValidatorFail: "halt" } });
    assert.equal(loaded(result).machine.stations["implement"]?.onValidatorFail, "yolo");
  });

  test("refuses an unknown onValidatorFail, naming the values it takes", async () => {
    const result = await load({ global: { ...globalConfig(), onValidatorFail: "skip" } });
    assert.match(problems(result)[0]?.message ?? "", /fail.*halt.*yolo/);
  });

  test("accepts resume as a fail transition", async () => {
    const config = globalConfig();
    config["stateMachines"].medium.stations.implement.next.fail = RESUME;
    assert.equal(loaded(await load({ global: config })).machine.stations["implement"]?.next.fail, RESUME);
  });

  test("refuses a station named resume", async () => {
    const config = globalConfig();
    config["stations"][RESUME] = config["stations"].refactor;
    config["stateMachines"].medium.stations[RESUME] = {};
    assert.deepEqual(kinds(await load({ global: config })), ["reserved-station-name"]);
  });
});

describe("the user's station rules", () => {
  test("gives the machine the user's station rules", async () => {
    const result = await load({ global: { ...globalConfig(), stationRules: ["Never amend an ADR."] } });
    assert.deepEqual(loaded(result).machine.stationRules, ["Never amend an ADR."]);
  });

  test("station rules that are not a list are a schema problem", async () => {
    const result = await load({ global: { ...globalConfig(), stationRules: "Never amend an ADR." } });
    assert.deepEqual(pointers(result), ["/stationRules"]);
  });
});

/** The global config with these optional inputs declared on `medium` and `review`. */
function configWithInputs(medium: readonly string[], review: readonly string[] = []): Json {
  const declare = (names: readonly string[]): Json =>
    Object.fromEntries(names.map((name) => [name, { required: false }]));
  const config = globalConfig();
  config["stateMachines"].medium.inputs = declare(medium);
  config["stateMachines"].review.inputs = declare(review);
  return config;
}

describe("a state machine's input names", () => {
  const INVALID_NAMES = ["", "test command", "test.command", "test=command", "tést", "$check", "line\nbreak"];
  const CLASHES: readonly (readonly [first: string, second: string])[] = [
    ["test-command", "test_command"],
    ["ticket", "Ticket"],
  ];

  for (const name of INVALID_NAMES) {
    test(`reports ${JSON.stringify(name)} as a schema problem`, async () => {
      assert.deepEqual(kinds(await load({ global: configWithInputs([name]) })), ["schema"]);
    });
  }

  test("points at the input with the invalid name", async () => {
    const result = await load({ global: configWithInputs(["ticket", "test command"]) });
    assert.deepEqual(pointers(result), ["/stateMachines/medium/inputs/test command"]);
  });

  for (const [first, second] of CLASHES) {
    test(`reports ${first} and ${second} as an input name clash`, async () => {
      assert.deepEqual(kinds(await load({ global: configWithInputs([first, second]) })), ["input-name-clash"]);
    });
  }

  test("names both clashing inputs in the message", async () => {
    const message = problems(await load({ global: configWithInputs(["test-command", "test_command"]) }))[0]?.message ?? "";
    assert.match(message, /test-command.*test_command/s);
  });

  test("points into the inputs of the machine that declares the clash", async () => {
    const pointer = problems(await load({ global: configWithInputs(["test-command", "test_command"]) }))[0]?.pointer ?? "";
    assert.match(pointer, /^\/stateMachines\/medium\/inputs/);
  });

  test("gives the global config as the file of a clash", async () => {
    const result = await load({ global: configWithInputs(["test-command", "test_command"]) });
    assert.equal(problems(result)[0]?.file, DEFAULT_PATH);
  });

  test("reports a clash in a machine the run does not use", async () => {
    const result = await load({ global: configWithInputs(["ticket"], ["test-command", "test_command"]) });
    assert.deepEqual(kinds(result), ["input-name-clash"]);
  });
});

// ---------------------------------------------------------------------------
// Agent hooks
// ---------------------------------------------------------------------------

const GUARD_HOOK: AgentHook = { event: "PreToolUse", matcher: "Edit|Write", command: "guard.py --allow-new" };
const PUSHED_HOOK: AgentHook = { event: "Stop", command: "check-pushed.sh" };

/** The global config with these agent hooks defined, and `implement` listing `listed`. */
function configWithHooks(defined: Json, listed: unknown = Object.keys(defined), station: Json = {}): Json {
  const config = globalConfig();
  config["agentHooks"] = defined;
  config["stations"].implement = { ...config["stations"].implement, agentHooks: listed, ...station };
  return config;
}

function placed(result: LoadResult): [kind: string, pointer: string][] {
  return problems(result).map(({ kind, pointer }) => [kind, pointer]);
}

describe("agent hooks in the global config", () => {
  test("a station carries the agent hooks it lists", async () => {
    /** The names reach the machine in the order the station lists them. */
    const result = await load({ global: configWithHooks({ guard: GUARD_HOOK, pushed: PUSHED_HOOK }, ["pushed", "guard"]) });
    assert.deepEqual(loaded(result).machine.stations["implement"]?.agentHooks, ["pushed", "guard"]);
  });

  test("the machine carries each agent hook as the config defines it", async () => {
    /** The event, matcher and command arrive unchanged. */
    const result = await load({ global: configWithHooks({ guard: GUARD_HOOK, pushed: PUSHED_HOOK }) });
    assert.deepEqual(loaded(result).machine.agentHooks, { guard: GUARD_HOOK, pushed: PUSHED_HOOK });
  });

  test("a station that names an undefined agent hook is refused", async () => {
    /** The problem points at the name in the station's list. */
    const result = await load({ global: configWithHooks({ guard: GUARD_HOOK }, ["guard", "gaurd"]) });
    assert.deepEqual(placed(result), [["unknown-agent-hook", "/stations/implement/agentHooks/1"]]);
  });

  test("an undefined agent hook's problem names it", async () => {
    /** The user can see which name is misspelled. */
    const [problem] = problems(await load({ global: configWithHooks({ guard: GUARD_HOOK }, ["gaurd"]) }));
    assert.match(problem?.message ?? "", /"gaurd"/);
  });

  test("an agent hook named like a built-in object property is still undefined", async () => {
    /** Only names the config itself defines count. */
    const result = await load({ global: configWithHooks({ guard: GUARD_HOOK }, ["toString"]) });
    assert.deepEqual(placed(result), [["unknown-agent-hook", "/stations/implement/agentHooks/0"]]);
  });

  test("an agent hook the station's runner cannot run is refused", async () => {
    /** The problem points at the hook in the station's list. */
    const result = await load({ global: configWithHooks({ guard: GUARD_HOOK }), hookProblems: { claude: "no such event" } });
    assert.deepEqual(placed(result), [["unsupported-agent-hook", "/stations/implement/agentHooks/0"]]);
  });

  test("an agent hook the station's rerun runner cannot run is refused", async () => {
    /** A rerun would otherwise go on without the hook. */
    const result = await load({
      global: configWithHooks({ guard: GUARD_HOOK }, ["guard"], { rerunRunner: "codex" }),
      hookProblems: { codex: "no hooks" },
    });
    assert.deepEqual(placed(result), [["unsupported-agent-hook", "/stations/implement/agentHooks/0"]]);
  });

  test("an unsupported agent hook's problem gives the runner's reason", async () => {
    /** Only the runner knows what is wrong with the hook. */
    const [problem] = problems(
      await load({
        global: configWithHooks({ guard: GUARD_HOOK }),
        hookProblems: { claude: "it has no event PreTolUse" },
      }),
    );
    assert.match(problem?.message ?? "", /it has no event PreTolUse/);
  });

  test("an agent hook no station lists is not held against the runner", async () => {
    /** A hook meant for another runner may sit unused in the config. */
    const result = await load({ global: configWithHooks({ guard: GUARD_HOOK }, []), hookProblems: { claude: "no hooks" } });
    assert.deepEqual(loaded(result).machine.stations["implement"]?.agentHooks, []);
  });

  test("a station with an agent hook on a missing runner is still refused as not installed", async () => {
    /** Checking hooks skips a runner the runner table lacks. */
    const result = await load({
      global: configWithHooks({ guard: GUARD_HOOK }),
      installed: { codex: true },
    });
    assert.deepEqual(kinds(result), ["runner-not-installed"]);
  });
});

describe("an agent hook written wrong", () => {
  const cases: [what: string, source: Json, pointer: string][] = [
    ["with no event", configWithHooks({ guard: { command: "guard.py" } }), "/agentHooks/guard"],
    ["with no command", configWithHooks({ guard: { event: "Stop" } }), "/agentHooks/guard"],
    ["with an empty event", configWithHooks({ guard: { ...GUARD_HOOK, event: "" } }), "/agentHooks/guard/event"],
    ["with an empty command", configWithHooks({ guard: { ...GUARD_HOOK, command: "" } }), "/agentHooks/guard/command"],
    ["with a matcher that is not text", configWithHooks({ guard: { ...GUARD_HOOK, matcher: ["Edit"] } }), "/agentHooks/guard/matcher"],
    ["with a key the file does not accept", configWithHooks({ guard: { ...GUARD_HOOK, when: "now" } }), "/agentHooks/guard/when"],
    ["that is only a path", configWithHooks({ guard: "guard.py" }), "/agentHooks/guard"],
    ["as an empty name in a station's list", configWithHooks({ guard: GUARD_HOOK }, [""]), "/stations/implement/agentHooks/0"],
  ];
  for (const [what, source, pointer] of cases) {
    test(`an agent hook ${what} is refused where it stands`, async () => {
      /** The schema problem points at the value at fault, and there is no other. */
      assert.deepEqual(placed(await load({ global: source })), [["schema", pointer]]);
    });
  }
});

// ---------------------------------------------------------------------------
// Harness hooks
// ---------------------------------------------------------------------------

const PREPARE_HOOK = { on: "enter", command: "prepare.sh" };
const PUSH_HOOK = { on: "report", command: "push.sh" };
const MERGE_HOOK = { on: "exit", command: "merge.sh" };

/** The global config with these harness hooks defined, and `implement` listing `entries`. */
function configWithHarnessHooks(defined: Json, entries: readonly unknown[] = []): Json {
  const config = globalConfig();
  config["harnessHooks"] = defined;
  config["stations"].implement = { ...config["stations"].implement, harnessHooks: entries };
  return config;
}

describe("harness hooks in the global config", () => {
  test("reach the machine as written", async () => {
    /** The snapshot then holds the hooks the run started with (ADR-0027). */
    const hooks = { prepare: PREPARE_HOOK, push: { ...PUSH_HOOK, outcomes: ["pass", "fail", "halt"], onFail: "ignore" } };
    const result = await load({ global: configWithHarnessHooks(hooks, ["prepare"]) });
    assert.deepEqual(loaded(result).machine.harnessHooks, hooks);
  });

  test("reach the station as listed, overrides included", async () => {
    /** Both forms of an entry are accepted in one list. */
    const entries = ["push", { name: "prepare", onResume: false, onFail: "ignore" }, { name: "push", outcomes: ["halt"] }];
    const result = await load({ global: configWithHarnessHooks({ prepare: PREPARE_HOOK, push: PUSH_HOOK }, entries) });
    assert.deepEqual(loaded(result).machine.stations["implement"]?.harnessHooks, entries);
  });

  test("a station naming one the config does not define is a problem", async () => {
    /** No run starts with a hook that can't run. */
    const result = await load({ global: configWithHarnessHooks({ push: PUSH_HOOK }, ["push", "missing"]) });
    assert.deepEqual(placed(result), [["unknown-harness-hook", "/stations/implement/harnessHooks/1"]]);
  });

  test("a station overriding one the config does not define is a problem", async () => {
    /** The pointer leads to the name at fault. */
    const result = await load({ global: configWithHarnessHooks({ push: PUSH_HOOK }, [{ name: "missing" }]) });
    assert.deepEqual(placed(result), [["unknown-harness-hook", "/stations/implement/harnessHooks/0/name"]]);
  });

  test("a harness hook named like a built-in object property is still undefined", async () => {
    /** Only names the config itself defines count. */
    const result = await load({ global: configWithHarnessHooks({ push: PUSH_HOOK }, ["toString"]) });
    assert.deepEqual(placed(result), [["unknown-harness-hook", "/stations/implement/harnessHooks/0"]]);
  });

  test("an enter hook that sets outcomes is a problem", async () => {
    /** A station being entered has no outcome yet. A hook no station lists is checked too. */
    const result = await load({ global: configWithHarnessHooks({ prepare: { ...PREPARE_HOOK, outcomes: ["pass"] } }) });
    assert.deepEqual(placed(result), [["misplaced-hook-setting", "/harnessHooks/prepare/outcomes"]]);
  });

  test("a station setting outcomes on an enter hook is a problem", async () => {
    /** An override follows the same rule as the definition. */
    const result = await load({
      global: configWithHarnessHooks({ prepare: PREPARE_HOOK }, [{ name: "prepare", outcomes: ["pass"] }]),
    });
    assert.deepEqual(placed(result), [["misplaced-hook-setting", "/stations/implement/harnessHooks/0/outcomes"]]);
  });

  for (const [moment, hook] of [["report", PUSH_HOOK], ["exit", MERGE_HOOK]] as const) {
    test(`setting whether a hook runs on a continued session is a problem on ${moment}`, async () => {
      /** The setting means something only as a station is entered. */
      const result = await load({ global: configWithHarnessHooks({ late: { ...hook, onResume: true } }) });
      assert.deepEqual(placed(result), [["misplaced-hook-setting", "/harnessHooks/late/onResume"]]);
    });

    test(`a station overriding whether a hook runs on a continued session is a problem on ${moment}`, async () => {
      /** An override follows the same rule as the definition. */
      const result = await load({
        global: configWithHarnessHooks({ late: hook }, [{ name: "late", onResume: true }]),
      });
      assert.deepEqual(placed(result), [["misplaced-hook-setting", "/stations/implement/harnessHooks/0/onResume"]]);
    });
  }

  const badHooks: [string, Json, string][] = [
    ["an empty outcomes list", { ...PUSH_HOOK, outcomes: [] }, "/outcomes"],
    ["an outcome that does not exist", { ...PUSH_HOOK, outcomes: ["pass", "paused"] }, "/outcomes/1"],
    ["outcomes that are not a list", { ...PUSH_HOOK, outcomes: "pass" }, "/outcomes"],
    ["a failure setting that does not exist", { ...PUSH_HOOK, onFail: "fail" }, "/onFail"],
    ["a continued-session setting that is not true or false", { ...PREPARE_HOOK, onResume: "yes" }, "/onResume"],
    ["a moment that does not exist", { ...PUSH_HOOK, on: "leave" }, "/on"],
    ["no moment", { command: "push.sh" }, ""],
    ["no command", { on: "report" }, ""],
    ["an empty command", { ...PUSH_HOOK, command: "" }, "/command"],
    ["a key hooks do not have", { ...PUSH_HOOK, event: "Stop" }, "/event"],
  ];
  for (const [what, hook, at] of badHooks) {
    test(`a hook with ${what} is a problem`, async () => {
      /** The loader checks what the schema says (ADR-0017). */
      const result = await load({ global: configWithHarnessHooks({ hook }) });
      assert.deepEqual(placed(result), [["schema", `/harnessHooks/hook${at}`]]);
    });
  }

  const badEntries: [string, unknown, string][] = [
    ["overrides the moment", { name: "push", on: "exit" }, "/on"],
    ["overrides the command", { name: "push", command: "other.sh" }, "/command"],
    ["sets an empty outcomes list", { name: "push", outcomes: [] }, "/outcomes"],
    ["sets an outcome that does not exist", { name: "push", outcomes: ["stopped"] }, "/outcomes/0"],
    ["sets a failure setting that does not exist", { name: "push", onFail: "fail" }, "/onFail"],
    ["leaves out the name", { onFail: "ignore" }, ""],
    ["is an empty name", "", ""],
    ["is neither a name nor an object", 3, ""],
  ];
  for (const [what, entry, at] of badEntries) {
    test(`a station's entry that ${what} is a problem`, async () => {
      /** A station may change three settings and nothing else (ADR-0037). */
      const result = await load({ global: configWithHarnessHooks({ push: PUSH_HOOK }, [entry]) });
      assert.deepEqual(placed(result), [["schema", `/stations/implement/harnessHooks/0${at}`]]);
    });
  }
});

// ---------------------------------------------------------------------------
// The worktrees setting of the repo config
// ---------------------------------------------------------------------------

function withRepoConfig(text?: string): FakeHost {
  const host = new FakeHost();
  if (text !== undefined) host.files.set(REPO_PATH, text);
  return host;
}

describe("reading the worktrees setting", () => {
  for (const [value, text] of [
    [true, '{ "worktrees": true }'],
    [false, '{ "worktrees": false }'],
    [false, "{}"],
    [false, undefined],
  ] as const) {
    test(`is ${value} for ${text ?? "a project without a repo config"}`, async () => {
      /** Worktrees are off until the project turns them on. */
      assert.deepEqual(await readWorktrees(withRepoConfig(text), REPO), { ok: true, worktrees: value });
    });
  }

  test("is a problem when it is not true or false", async () => {
    /** A mistyped setting is not taken for off. */
    const read = await readWorktrees(withRepoConfig('{ "worktrees": "yes" }'), REPO);
    assert.deepEqual(read.ok ? [] : read.problems.map(({ pointer }) => pointer), ["/worktrees"]);
  });

  test("is a problem when the repo config is not valid JSON", async () => {
    /** The user learns what is wrong with the file. */
    const read = await readWorktrees(withRepoConfig("{"), REPO);
    assert.deepEqual(read.ok ? [] : read.problems.map(({ kind }) => kind), ["invalid-json"]);
  });

  test("is accepted by the config loader", async () => {
    /** A repo config with the setting does not keep a run from starting. */
    assert.ok((await load({ repo: { worktrees: true } })).ok);
  });
});

// ---------------------------------------------------------------------------
// Reading the keybindings section on its own
// ---------------------------------------------------------------------------

function keybindingsFrom(result: KeybindingsResult): Readonly<Record<string, string>> {
  assert.ok(result.ok, `expected keybindings, got ${JSON.stringify(result.ok ? [] : result.problems)}`);
  return result.keybindings;
}

function keybindingProblems(result: KeybindingsResult): readonly ConfigProblem[] {
  assert.ok(!result.ok, "expected problems, got keybindings");
  return result.problems;
}

describe("reading the keybindings section", () => {
  test("gives action names and chords as the user wrote them", async () => {
    const host = new FakeHost();
    host.files.set(DEFAULT_PATH, JSON.stringify({ ...globalConfig(), keybindings: { "pane.toggle": "Ctrl+H", nonsense: "?" } }));
    assert.deepEqual(keybindingsFrom(await readKeybindings(host)), { "pane.toggle": "Ctrl+H", nonsense: "?" });
  });

  test("gives none when the config sets none", async () => {
    const host = new FakeHost();
    host.files.set(DEFAULT_PATH, JSON.stringify(globalConfig()));
    assert.deepEqual(keybindingsFrom(await readKeybindings(host)), {});
  });

  test("gives none when there is no global config", async () => {
    assert.deepEqual(keybindingsFrom(await readKeybindings(new FakeHost())), {});
  });

  test("reads the file HARNESS_CONFIG names", async () => {
    const host = new FakeHost();
    host.files.set(CUSTOM_PATH, JSON.stringify({ ...globalConfig(), keybindings: { "pane.start": "g" } }));
    host.env.set("HARNESS_CONFIG", CUSTOM_PATH);
    assert.deepEqual(keybindingsFrom(await readKeybindings(host)), { "pane.start": "g" });
  });

  test("reports a config that is not JSON", async () => {
    const host = new FakeHost();
    host.files.set(DEFAULT_PATH, "{ not json");
    assert.deepEqual(keybindingProblems(await readKeybindings(host)).map(({ kind }) => kind), ["invalid-json"]);
  });

  test("reports a chord that is not text", async () => {
    const host = new FakeHost();
    host.files.set(DEFAULT_PATH, JSON.stringify({ ...globalConfig(), keybindings: { "pane.toggle": 7 } }));
    assert.deepEqual(keybindingProblems(await readKeybindings(host)).map(({ pointer }) => pointer), ["/keybindings/pane.toggle"]);
  });

  test("reports a file that cannot be read", async () => {
    const host = new FakeHost();
    host.readErrors.set(DEFAULT_PATH, new Error("EACCES"));
    assert.deepEqual(keybindingProblems(await readKeybindings(host)).map(({ kind }) => kind), ["unreadable-file"]);
  });

  test("reports a missing file when the home folder cannot be found", async () => {
    const host = new FakeHost();
    host.homeFolder = async () => Promise.reject(new Error("HOME is not set"));
    assert.deepEqual(keybindingProblems(await readKeybindings(host)).map(({ kind }) => kind), ["missing-file"]);
  });
});
