import { MissingFileError } from "../host/errors/missing-file.ts";
import type { Host } from "../host/host.ts";
import type { Runner, RunnerTable } from "../runner/runner.ts";
import type { VersionControlTable } from "../vc/vc.ts";
import { checkGlobal, checkRepo, escapePointer } from "./config-checks.ts";
import type {
  Check,
  GlobalConfig,
  MachineSource,
  RepoConfig,
  RunnerSource,
  StationSource,
  TransitionsSource,
} from "./config-checks.ts";
import { InputNameClashError } from "./errors/input-name-clash.ts";
import { UnknownVersionControlError } from "./errors/unknown-version-control.ts";
import { findInputClashes } from "./inputs.ts";
import { messageOf } from "./message.ts";
import { RESUME } from "./machine.ts";
import type { InputDeclaration, StateMachine, StationDefinition, ValidatorDefinition } from "./machine.ts";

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
  const repoPath = `${withoutTrailingSlash(repoRoot)}/.harness/config.json`;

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

// ---------------------------------------------------------------------------
// Finding and reading the files
// ---------------------------------------------------------------------------

async function globalConfigPath(host: Host): Promise<string> {
  const override = await host.environmentVariable("HARNESS_CONFIG");
  if (override !== undefined && override !== "") return override;
  return `${withoutTrailingSlash(await host.homeFolder())}/.config/harness/config.json`;
}

function withoutTrailingSlash(folder: string): string {
  return folder.replace(/\/+$/, "");
}

/** A config file's parsed value, `undefined` when there is none to check, and what went wrong reading it. */
interface JsonFile {
  readonly value: unknown;
  readonly problems: readonly ConfigProblem[];
}

type Presence = "required" | "optional";

/** Read the global config on its own and check it against the schema. A path that can't be worked out is a problem too. */
async function readGlobalConfig(host: Host, presence: Presence): Promise<JsonFile> {
  let path: string;
  try {
    path = await globalConfigPath(host);
  } catch (error) {
    return { value: undefined, problems: [wholeFileProblem("missing-file", "", messageOf(error))] };
  }
  const { value, problems } = await readJson(host, path, presence);
  return { value, problems: [...problems, ...schemaProblems(path, value, checkGlobal)] };
}

/** Read and parse one config file. A missing file is a problem only when it is required. */
async function readJson(host: Host, path: string, presence: Presence): Promise<JsonFile> {
  let text: string;
  try {
    text = await host.readTextFile(path);
  } catch (error) {
    if (error instanceof MissingFileError) {
      const missing = wholeFileProblem("missing-file", path, `No config file at ${path}`);
      return { value: undefined, problems: presence === "required" ? [missing] : [] };
    }
    const unreadable = wholeFileProblem("unreadable-file", path, `Could not read ${path}: ${messageOf(error)}`);
    return { value: undefined, problems: [unreadable] };
  }
  try {
    return { value: JSON.parse(text), problems: [] };
  } catch (error) {
    const invalid = wholeFileProblem("invalid-json", path, `${path} is not valid JSON: ${messageOf(error)}`);
    return { value: undefined, problems: [invalid] };
  }
}

function wholeFileProblem(kind: ConfigProblemKind, file: string, message: string): ConfigProblem {
  return { kind, file, pointer: "", message };
}

function schemaProblems(file: string, value: unknown, check: Check): ConfigProblem[] {
  if (value === undefined) return [];
  return check(value, "").map((finding) => ({ kind: "schema", file, ...finding }));
}

/** Check that no two inputs in one `inputs` section map to the same environment variable. */
function inputClashProblems(
  file: string,
  at: string,
  inputs: Readonly<Record<string, InputDeclaration>> | undefined,
): ConfigProblem[] {
  return findInputClashes(Object.keys(inputs ?? {})).map(({ inputs: clashing, variable }) => ({
    kind: "input-name-clash",
    file,
    pointer: at,
    message: new InputNameClashError(clashing, variable).message,
  }));
}

/** Check that every CI validator in one `validators` section names a module the harness has. */
function versionControlProblems(
  file: string,
  at: string,
  validators: Readonly<Record<string, ValidatorDefinition>> | undefined,
  versionControls: VersionControlTable,
): ConfigProblem[] {
  return Object.entries(validators ?? {}).flatMap(([name, definition]): ConfigProblem[] => {
    if (!("ci" in definition) || ownValue(versionControls, definition.ci) !== undefined) return [];
    const pointer = `${at}/${escapePointer(name)}/ci`;
    const { message } = new UnknownVersionControlError(definition.ci, Object.keys(versionControls));
    return [{ kind: "unknown-version-control", file, pointer, message }];
  });
}

// ---------------------------------------------------------------------------
// Checking the names the requested machine uses, all in the global config
// ---------------------------------------------------------------------------

type NameProblem = Omit<ConfigProblem, "file">;

/** The requested machine, and everything its names are looked up in. */
interface NameLookup {
  readonly machineName: string;
  readonly machine: MachineSource;
  readonly config: GlobalConfig;
  readonly validators: Readonly<Record<string, ValidatorDefinition>>;
  readonly host: Host;
  readonly runners: RunnerTable;
}

async function nameProblems(lookup: NameLookup): Promise<NameProblem[]> {
  const { machine, config, validators } = lookup;
  const machineAt = machinePointer(lookup.machineName);
  const problems: NameProblem[] = [];
  if (!Object.hasOwn(machine.stations, machine.start)) {
    problems.push(unknownStation(`${machineAt}/start`, machine.start));
  }
  const askedRunners = new Set<string>();
  for (const [name, transitions] of Object.entries(machine.stations)) {
    const entryAt = `${machineAt}/stations/${escapePointer(name)}`;
    if (name === RESUME) {
      const message = `No station may be named "${RESUME}", since a fail transition uses it to continue the same session`;
      problems.push({ kind: "reserved-station-name", pointer: entryAt, message });
    }
    problems.push(...transitionProblems(transitions, machine, entryAt));
    const station = ownValue(config.stations, name);
    if (station === undefined) {
      const message = `State machine "${lookup.machineName}" names the station "${name}", which the stations section does not define`;
      problems.push({ kind: "unknown-station", pointer: entryAt, message });
      continue;
    }
    problems.push(...(await runnerProblems(name, station, lookup, askedRunners)));
    problems.push(...validatorProblems(name, station, validators));
    problems.push(...agentHookProblems(name, station, lookup));
  }
  return problems;
}

function transitionProblems(transitions: TransitionsSource, machine: MachineSource, entryAt: string): NameProblem[] {
  const problems: NameProblem[] = [];
  for (const outcome of ["pass", "fail"] as const) {
    const target = transitions.next?.[outcome];
    const resumes = outcome === "fail" && target === RESUME;
    if (target !== undefined && !resumes && !Object.hasOwn(machine.stations, target)) {
      problems.push(unknownStation(`${entryAt}/next/${outcome}`, target));
    }
  }
  return problems;
}

/** Check a station's runners, adding each one it asks to `askedRunners` so that no runner is asked or reported twice. */
async function runnerProblems(
  name: string,
  station: StationSource,
  lookup: NameLookup,
  askedRunners: Set<string>,
): Promise<NameProblem[]> {
  const problems: NameProblem[] = [];
  for (const key of ["runner", "rerunRunner"] as const) {
    const runner = station[key];
    if (runner === undefined) continue;
    const pointer = `${stationPointer(name)}/${key}`;
    if (!Object.hasOwn(lookup.config.runners, runner)) {
      const message = `Station "${name}" names the runner "${runner}", which the runners section does not define`;
      problems.push({ kind: "unknown-runner", pointer, message });
    } else if (!askedRunners.has(runner)) {
      askedRunners.add(runner);
      const problem = await installedProblem(runner, name, pointer, lookup);
      if (problem !== undefined) problems.push(problem);
    }
  }
  return problems;
}

async function installedProblem(
  runner: string,
  station: string,
  pointer: string,
  { runners, host }: NameLookup,
): Promise<NameProblem | undefined> {
  const factory = ownValue(runners, runner);
  if (factory !== undefined) {
    try {
      if (await factory(host).installed()) return undefined;
    } catch (error) {
      const message = `Could not check whether runner "${runner}", which station "${station}" uses, is installed: ${messageOf(error)}`;
      return { kind: "runner-not-installed", pointer, message };
    }
  }
  const message = `The runner "${runner}", which station "${station}" uses, is not installed`;
  return { kind: "runner-not-installed", pointer, message };
}

function validatorProblems(
  name: string,
  station: StationSource,
  validators: Readonly<Record<string, ValidatorDefinition>>,
): NameProblem[] {
  return (station.validators ?? []).flatMap((validator, index): NameProblem[] => {
    if (Object.hasOwn(validators, validator)) return [];
    const pointer = `${stationPointer(name)}/validators/${index}`;
    const message = `Station "${name}" names the validator "${validator}", which neither the state machine nor the repo config defines`;
    return [{ kind: "unknown-validator", pointer, message }];
  });
}

/** A runner of the runner table, with the name stations give it. */
interface NamedRunner {
  readonly runnerName: string;
  readonly runner: Runner;
}

/** The station's runner and rerun runner, each once, without any the runner table lacks. */
function runnersOf({ runner, rerunRunner = runner }: StationSource, { runners, host }: NameLookup): NamedRunner[] {
  return [...new Set([runner, rerunRunner])].flatMap((runnerName) => {
    const factory = ownValue(runners, runnerName);
    return factory === undefined ? [] : [{ runnerName, runner: factory(host) }];
  });
}

/** Check that every agent hook a station lists is defined, and that each of its runners can run it (ADR-0034). */
function agentHookProblems(name: string, station: StationSource, lookup: NameLookup): NameProblem[] {
  const defined = lookup.config.agentHooks ?? {};
  const stationRunners = runnersOf(station, lookup);
  return (station.agentHooks ?? []).flatMap((hookName, index): NameProblem[] => {
    const pointer = `${stationPointer(name)}/agentHooks/${index}`;
    const hook = ownValue(defined, hookName);
    if (hook === undefined) {
      const message = `Station "${name}" names the agent hook "${hookName}", which the agentHooks section does not define`;
      return [{ kind: "unknown-agent-hook", pointer, message }];
    }
    return stationRunners.flatMap(({ runnerName, runner }): NameProblem[] => {
      const reason = runner.agentHookProblem(hook);
      if (reason === undefined) return [];
      const message = `Runner "${runnerName}" cannot run agent hook "${hookName}" for station "${name}": ${reason}`;
      return [{ kind: "unsupported-agent-hook", pointer, message }];
    });
  });
}

function unknownMachine(file: string, name: string, available: readonly string[]): ConfigProblem {
  const list = available.length > 0 ? `. Available state machines: ${available.join(", ")}` : "";
  const message =
    name === ""
      ? `No state machine name was given${list}`
      : `The config defines no state machine named "${name}"${list}`;
  return { kind: "unknown-machine", file, pointer: machinePointer(name), message };
}

function unknownStation(pointer: string, name: string): NameProblem {
  return { kind: "unknown-station", pointer, message: `No station named "${name}" in the state machine` };
}

function machinePointer(name: string): string {
  return `/stateMachines/${escapePointer(name)}`;
}

function stationPointer(name: string): string {
  return `/stations/${escapePointer(name)}`;
}

/** The value under a key, or `undefined` when the record has no such key of its own. */
function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

// ---------------------------------------------------------------------------
// Building what the loader returns
// ---------------------------------------------------------------------------

function buildMachine(
  name: string,
  source: MachineSource,
  { stations, agentHooks, onValidatorFail, stationRules }: GlobalConfig,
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
