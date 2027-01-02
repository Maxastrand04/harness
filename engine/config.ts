import type { Host } from "../host/host.ts";
import type { RunnerTable } from "../runner/runner.ts";
import type { VersionControlTable } from "../vc/vc.ts";
import { checkGlobal, checkRepo } from "./config-checks.ts";
import type { GlobalConfig, MachineSource, RepoConfig, RunnerSource } from "./config-checks.ts";
import { globalConfigPath, readGlobalConfig, readJson, schemaProblems, withoutTrailingSlash } from "./config-files.ts";
import {
  harnessHookDefinitionProblems,
  inputClashProblems,
  machinePointer,
  nameProblems,
  ownValue,
  unknownMachine,
  versionControlProblems,
} from "./config-names.ts";
import type { InputDeclaration, StateMachine, StationDefinition } from "./machine.ts";

/** One runner's settings from the global config's `runners` section (ADR-0002). */
export interface RunnerSettings {
  /** Tools a session on this runner may use, in the runner's own syntax. Empty when the config sets none. */
  readonly allow: readonly string[];
  /** Tools a session on this runner may never use, in the runner's own syntax. Empty when the config sets none. */
  readonly deny: readonly string[];
  /** Folders outside the project a session may read. Empty when the config sets none. */
  readonly extraFolders: readonly string[];
  /** The most one session may spend, in US dollars, or `undefined` for no limit. */
  readonly budget: number | undefined;
}

/** What the loader found when the config is good: the requested machine and the sections the host reads. */
export interface LoadedConfig {
  /** The requested state machine, every station's settings filled in from the global `stations` section. */
  readonly machine: StateMachine;
  /** Every runner's settings, keyed by runner name. */
  readonly runners: Readonly<Record<string, RunnerSettings>>;
  /** The global config's `keybindings` section: action names mapped to chords, spelling unchecked, for the host (ADR-0015). Empty when the config sets none. */
  readonly keybindings: Readonly<Record<string, string>>;
  /** The global config's `hosts` section as written, keyed by host name, each block unchecked, for each host. Empty when the config sets none. */
  readonly hosts: Readonly<Record<string, unknown>>;
}

/** What kind of problem the loader found. */
export type ConfigProblemKind =
  | "missing-file"
  | "unreadable-file"
  | "invalid-json"
  | "schema"
  | "unknown-machine"
  | "unknown-station"
  | "unknown-runner"
  | "runner-not-installed"
  | "unknown-validator"
  | "unknown-agent-hook"
  | "unsupported-agent-hook"
  | "unknown-harness-hook"
  | "misplaced-hook-setting"
  | "unknown-version-control"
  | "reserved-station-name"
  | "input-name-clash";

/** One thing wrong with the config, and where it is. */
export interface ConfigProblem {
  /** What kind of problem it is. */
  readonly kind: ConfigProblemKind;
  /** The absolute path of the file the problem is in, or was looked for at. */
  readonly file: string;
  /** A JSON Pointer to the value at fault, such as `/stations/implement/model`. Empty for the whole file. */
  readonly pointer: string;
  /** What is wrong, in words for the user. */
  readonly message: string;
}

/** The loader's answer: the config the engine accepts, or every problem found. */
export type LoadResult =
  | { readonly ok: true; readonly config: LoadedConfig }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

/** What `loadConfig` needs to find and check the config. */
export interface LoadConfigOptions {
  /** The name of the state machine to run, a key in the global config's `stateMachines`. */
  readonly machine: string;
  /** The project repo's root folder. Its repo config is `.harness/config.json` under it. */
  readonly repoRoot: string;
  /**
   * The host the files, the `HARNESS_CONFIG` variable and the home folder are
   * read through (ADR-0006), and each runner is built on. The global config is
   * at `HARNESS_CONFIG`, or else `.config/harness/config.json` in the home folder.
   */
  readonly host: Host;
  /** Every runner a station may name. Each one the machine names is asked whether it is installed (ADR-0016). */
  readonly runners: RunnerTable;
  /** Every version control module the harness has. Every CI validator in either file must name one, used or not. */
  readonly versionControls: VersionControlTable;
}

/**
 * Read the global config and the repo config, check both against the config
 * schema and each other, and build the requested state machine. Call it
 * before `Engine.start`, and start no run when it reports problems.
 *
 * @param options The machine's name, where to find both files, the host, the runner table and the version control table.
 * @returns The machine and the host's sections, or every problem found in both files.
 */
export async function loadConfig(options: LoadConfigOptions): Promise<LoadResult> {
  const { machine: machineName, repoRoot, host, runners, versionControls } = options;
  const globalPath = await globalConfigPath(host);
  const repoPath = repoConfigPath(repoRoot);

  const globalFile = await readJson(host, globalPath, "required");
  const repoFile = await readJson(host, repoPath, "optional");
  const fileProblems = [
    ...globalFile.problems,
    ...repoFile.problems,
    ...schemaProblems(globalPath, globalFile.value, checkGlobal),
    ...schemaProblems(repoPath, repoFile.value, checkRepo),
  ];
  if (fileProblems.length > 0) return { ok: false, problems: fileProblems };

  const config = globalFile.value as GlobalConfig;
  const repoConfig = (repoFile.value ?? {}) as RepoConfig;
  const globalProblems = [
    ...harnessHookDefinitionProblems(globalPath, config.harnessHooks),
    ...Object.entries(config.stateMachines).flatMap(([name, source]) =>
      inputClashProblems(globalPath, `${machinePointer(name)}/inputs`, source.inputs),
    ),
    ...Object.entries(config.stateMachines).flatMap(([name, source]) =>
      versionControlProblems(globalPath, `${machinePointer(name)}/validators`, source.validators, versionControls),
    ),
    ...versionControlProblems(repoPath, "/validators", repoConfig.validators, versionControls),
  ];
  const machine = ownValue(config.stateMachines, machineName);
  if (machine === undefined) {
    return {
      ok: false,
      problems: [unknownMachine(globalPath, machineName, Object.keys(config.stateMachines)), ...globalProblems],
    };
  }

  const validators = { ...machine.validators, ...repoConfig.validators };
  const broken = await nameProblems({ machineName, machine, config, validators, host, runners });
  const problems = [...broken.map((problem) => ({ ...problem, file: globalPath })), ...globalProblems];
  if (problems.length > 0) return { ok: false, problems };

  return {
    ok: true,
    config: {
      machine: buildMachine(machineName, machine, config, validators),
      runners: Object.fromEntries(
        Object.entries(config.runners).map(([name, source]) => [name, runnerSettings(source)]),
      ),
      keybindings: { ...config.keybindings },
      hosts: { ...config.hosts },
    },
  };
}

/** One state machine of the global config, as a host lists it before a run starts. */
export interface MachineSummary {
  /** The machine's name, a key in the global config's `stateMachines`. */
  readonly name: string;
  /** The names of its stations, in the order the config writes them. */
  readonly stations: readonly string[];
  /** Every input it declares, keyed by name. */
  readonly inputs: Readonly<Record<string, InputDeclaration>>;
}

/** The lister's answer: every state machine the config holds, or the problems that keep it from being read. */
export type ListResult =
  | { readonly ok: true; readonly machines: readonly MachineSummary[] }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

/**
 * Read the global config and list its state machines. Call it to show what a
 * run can start. It checks the file against the schema only, so a machine it
 * lists can still be refused by `loadConfig`, which checks the names it uses.
 *
 * @param host The host the global config is read through.
 * @returns Every state machine, or the problems found reading the file.
 */
export async function listMachines(host: Host): Promise<ListResult> {
  const { value, problems } = await readGlobalConfig(host, "required");
  if (problems.length > 0) return { ok: false, problems };
  const { stateMachines } = value as GlobalConfig;
  return {
    ok: true,
    machines: Object.entries(stateMachines).map(([name, source]) => ({
      name,
      stations: Object.keys(source.stations),
      inputs: { ...source.inputs },
    })),
  };
}

/** The reader's answer: the `keybindings` section as written, or the problems that keep the config from being read. */
export type KeybindingsResult =
  | { readonly ok: true; readonly keybindings: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

/**
 * Read the keybindings section of the global config, for a host that binds its
 * keys before any run starts. A host calls it once, when it loads.
 *
 * @param host The host the global config is read through.
 * @returns Action names mapped to chords, their spelling unchecked, empty when the user has set none. Or the problems found reading the file.
 */
export async function readKeybindings(host: Host): Promise<KeybindingsResult> {
  const { value, problems } = await readGlobalConfig(host, "optional");
  if (problems.length > 0) return { ok: false, problems };
  const config = value as GlobalConfig | undefined;
  return { ok: true, keybindings: { ...config?.keybindings } };
}

/** The reader's answer: whether the project's runs work in worktrees, or the problems that keep its repo config from being read. */
export type WorktreesResult =
  | { readonly ok: true; readonly worktrees: boolean }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

/**
 * Read from a project's repo config whether its runs work in worktrees
 * (ADR-0039). Call it before a start, to know whether it has to name a branch,
 * and when drawing the start form.
 *
 * @param host The host the repo config is read through.
 * @param projectFolder The absolute path of the project folder, never of a run's worktree.
 * @returns Whether worktrees are on, or the problems found reading the file.
 */
export async function readWorktrees(host: Host, projectFolder: string): Promise<WorktreesResult> {
  const path = repoConfigPath(projectFolder);
  const file = await readJson(host, path, "optional");
  const problems = [...file.problems, ...schemaProblems(path, file.value, checkRepo)];
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, worktrees: (file.value as RepoConfig | undefined)?.worktrees ?? false };
}

function repoConfigPath(repoRoot: string): string {
  return `${withoutTrailingSlash(repoRoot)}/.harness/config.json`;
}

// ---------------------------------------------------------------------------
// Building what the loader returns
// ---------------------------------------------------------------------------

function buildMachine(
  name: string,
  source: MachineSource,
  { stations, agentHooks, harnessHooks, onValidatorFail, stationRules }: GlobalConfig,
  validators: StateMachine["validators"],
): StateMachine {
  const built: Record<string, StationDefinition> = {};
  for (const [stationName, transitions] of Object.entries(source.stations)) {
    const station = ownValue(stations, stationName);
    if (station === undefined) continue;
    const fallback = onValidatorFail === undefined ? {} : { onValidatorFail };
    built[stationName] = { ...fallback, ...station, next: {}, ...transitions };
  }
  return {
    name,
    start: source.start,
    defaultVisitLimit: source.defaultVisitLimit,
    stations: built,
    inputs: { ...source.inputs },
    validators,
    ...(agentHooks === undefined ? {} : { agentHooks }),
    ...(harnessHooks === undefined ? {} : { harnessHooks }),
    ...(stationRules === undefined ? {} : { stationRules }),
  };
}

function runnerSettings(source: RunnerSource): RunnerSettings {
  return {
    allow: source.allow ?? [],
    deny: source.deny ?? [],
    extraFolders: source.extraFolders ?? [],
    budget: source.budget,
  };
}
