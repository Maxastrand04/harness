import { MissingFileError } from "../host/host.ts";
import type { Host } from "../host/host.ts";
import type { RunnerTable } from "../runner/runner.ts";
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
  | "invalid-json"
  | "schema"
  | "unknown-machine"
  | "unknown-station"
  | "unknown-runner"
  | "runner-not-installed"
  | "unknown-validator";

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
}

/**
 * Read the global config and the repo config, check both against the config
 * schema and each other, and build the requested state machine. Call it
 * before `startRun`, and start no run when it reports problems.
 *
 * @param options The machine's name, where to find both files, the host and the runner table.
 * @returns The machine and the host's sections, or every problem found in both files.
 */
export async function loadConfig(options: LoadConfigOptions): Promise<LoadResult> {
  const { machine: machineName, repoRoot, host, runners } = options;
  const problems: ConfigProblem[] = [];

  const override = await host.environmentVariable("HARNESS_CONFIG");
  const globalPath =
    override !== undefined && override !== ""
      ? override
      : `${(await host.homeFolder()).replace(/\/+$/, "")}/.config/harness/config.json`;
  const repoPath = `${repoRoot.replace(/\/+$/, "")}/.harness/config.json`;

  const global = await readJson(host, globalPath, true, problems);
  const repo = await readJson(host, repoPath, false, problems);

  const globalFound = global.present ? checkGlobal(global.value, "") : [];
  const repoFound = repo.present ? checkRepo(repo.value, "") : [];
  for (const found of globalFound) problems.push({ kind: "schema", file: globalPath, ...found });
  for (const found of repoFound) problems.push({ kind: "schema", file: repoPath, ...found });
  if (problems.length > 0) return { ok: false, problems };

  // Both files passed the schema checks, so these casts only name what was checked.
  const config = global.value as GlobalConfig;
  const repoConfig = (repo.present ? repo.value : {}) as RepoConfig;

  const machine = Object.hasOwn(config.stateMachines, machineName) ? config.stateMachines[machineName] : undefined;
  if (machine === undefined) {
    problems.push({
      kind: "unknown-machine",
      file: globalPath,
      pointer: `/stateMachines/${escapePointer(machineName)}`,
      message: `The config defines no state machine named "${machineName}"`,
    });
    return { ok: false, problems };
  }

  const validators: Record<string, ValidatorDefinition> = Object.fromEntries([
    ...Object.entries(machine.validators ?? {}),
    ...Object.entries(repoConfig.validators ?? {}),
  ]);
  const at = `/stateMachines/${escapePointer(machineName)}`;

  if (!Object.hasOwn(machine.stations, machine.start)) {
    problems.push(unknownStation(globalPath, `${at}/start`, machine.start));
  }
  const stations: Record<string, StationDefinition> = {};
  const checkedRunners = new Set<string>();
  for (const [name, transitions] of Object.entries(machine.stations)) {
    const stationAt = `/stations/${escapePointer(name)}`;
    for (const outcome of ["pass", "fail"] as const) {
      const target = transitions.next?.[outcome];
      if (target !== undefined && !Object.hasOwn(machine.stations, target)) {
        problems.push(unknownStation(globalPath, `${at}/stations/${escapePointer(name)}/next/${outcome}`, target));
      }
    }
    const station = Object.hasOwn(config.stations, name) ? config.stations[name] : undefined;
    if (station === undefined) {
      problems.push(unknownStation(globalPath, `${at}/stations/${escapePointer(name)}`, name));
      continue;
    }

    for (const key of ["runner", "rerunRunner"] as const) {
      const runnerName = station[key];
      if (runnerName === undefined) continue;
      if (!Object.hasOwn(config.runners, runnerName)) {
        problems.push({
          kind: "unknown-runner",
          file: globalPath,
          pointer: `${stationAt}/${key}`,
          message: `Station "${name}" names the runner "${runnerName}", which the runners section does not define`,
        });
      } else if (!checkedRunners.has(runnerName)) {
        checkedRunners.add(runnerName);
        const factory = Object.hasOwn(runners, runnerName) ? runners[runnerName] : undefined;
        if (factory === undefined || !(await factory(host).installed())) {
          problems.push({
            kind: "runner-not-installed",
            file: globalPath,
            pointer: `${stationAt}/${key}`,
            message: `The runner "${runnerName}", which station "${name}" uses, is not installed`,
          });
        }
      }
    }

    (station.validators ?? []).forEach((validator, index) => {
      if (!Object.hasOwn(validators, validator)) {
        problems.push({
          kind: "unknown-validator",
          file: globalPath,
          pointer: `${stationAt}/validators/${index}`,
          message: `Station "${name}" names the validator "${validator}", which neither the state machine nor the repo config defines`,
        });
      }
    });

    stations[name] = {
      skill: station.skill,
      runner: station.runner,
      model: station.model,
      ...(station.rerunRunner !== undefined ? { rerunRunner: station.rerunRunner } : {}),
      ...(station.rerunModel !== undefined ? { rerunModel: station.rerunModel } : {}),
      ...(station.allow !== undefined ? { allow: station.allow } : {}),
      ...(station.validators !== undefined ? { validators: station.validators } : {}),
      next: { ...(transitions.next ?? {}) },
      ...(transitions.visitLimit !== undefined ? { visitLimit: transitions.visitLimit } : {}),
    };
  }
  if (problems.length > 0) return { ok: false, problems };

  return {
    ok: true,
    config: {
      machine: {
        name: machineName,
        start: machine.start,
        defaultVisitLimit: machine.defaultVisitLimit,
        stations,
        inputs: { ...(machine.inputs ?? {}) },
        validators,
      },
      runners: Object.fromEntries(
        Object.entries(config.runners).map(([name, settings]): [string, RunnerSettings] => [
          name,
          {
            allow: settings.allow ?? [],
            deny: settings.deny ?? [],
            extraFolders: settings.extraFolders ?? [],
            budget: settings.budget,
          },
        ]),
      ),
      keybindings: { ...(config.keybindings ?? {}) },
      hosts: { ...(config.hosts ?? {}) },
    },
  };
}

// ---------------------------------------------------------------------------
// The shapes the schema checks guarantee (see `config.schema.json`).
// ---------------------------------------------------------------------------

interface GlobalConfig {
  readonly runners: Record<string, Partial<Omit<RunnerSettings, "budget">> & { budget?: number }>;
  readonly stations: Record<string, StationDefinitionSource>;
  readonly stateMachines: Record<string, MachineSource>;
  readonly keybindings?: Record<string, string>;
  readonly hosts?: Record<string, unknown>;
}

type StationDefinitionSource = Omit<StationDefinition, "next" | "visitLimit">;

interface MachineSource {
  readonly start: string;
  readonly defaultVisitLimit: number;
  readonly inputs?: Record<string, InputDeclaration>;
  readonly validators?: Record<string, ValidatorDefinition>;
  readonly stations: Record<string, { readonly next?: { readonly pass?: string; readonly fail?: string }; readonly visitLimit?: number }>;
}

interface RepoConfig {
  readonly validators?: Record<string, ValidatorDefinition>;
}

function unknownStation(file: string, pointer: string, name: string): ConfigProblem {
  return { kind: "unknown-station", file, pointer, message: `No station named "${name}" in the state machine` };
}

// ---------------------------------------------------------------------------
// Reading files
// ---------------------------------------------------------------------------

type Read = { readonly present: true; readonly value: unknown } | { readonly present: false; readonly value: undefined };

/** Read and parse one config file, adding a problem when it is missing (if required) or not JSON. */
async function readJson(host: Host, path: string, required: boolean, problems: ConfigProblem[]): Promise<Read> {
  let text: string;
  try {
    text = await host.readTextFile(path);
  } catch (error) {
    if (!(error instanceof MissingFileError)) throw error;
    if (required) {
      problems.push({ kind: "missing-file", file: path, pointer: "", message: `No config file at ${path}` });
    }
    return { present: false, value: undefined };
  }
  try {
    return { present: true, value: JSON.parse(text) };
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    problems.push({ kind: "invalid-json", file: path, pointer: "", message: `${path} is not valid JSON: ${cause}` });
    return { present: false, value: undefined };
  }
}

// ---------------------------------------------------------------------------
// Schema checks, written by hand beside the schema files (ADR-0017).
// ---------------------------------------------------------------------------

interface Found {
  readonly pointer: string;
  readonly message: string;
}

/** Checks one value found at a JSON Pointer and lists what is wrong with it. */
type Check = (value: unknown, at: string) => Found[];

function escapePointer(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wrong(at: string, message: string): Found[] {
  return [{ pointer: at, message }];
}

const text: Check = (value, at) =>
  typeof value === "string" && value.length > 0 ? [] : wrong(at, "must be a non-empty string");

const anyText: Check = (value, at) => (typeof value === "string" ? [] : wrong(at, "must be a string"));

const positiveNumber: Check = (value, at) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? [] : wrong(at, "must be a number above 0");

const visitLimit: Check = (value, at) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 ? [] : wrong(at, "must be a whole number of at least 1");

const flag: Check = (value, at) => (typeof value === "boolean" ? [] : wrong(at, "must be true or false"));

const anything: Check = () => [];

const names: Check = (value, at) => {
  if (!Array.isArray(value)) return wrong(at, "must be a list of non-empty strings");
  return value.flatMap((item, index) => text(item, `${at}/${index}`));
};

interface ObjectShape {
  /** Keys that must be present. */
  readonly required?: readonly string[];
  /** The check for each known key. */
  readonly props?: Readonly<Record<string, Check>>;
  /** The check for every other key, or `false` when no other key is allowed. */
  readonly extra: Check | false;
  /** The fewest keys the object must hold. */
  readonly minKeys?: number;
}

function object(shape: ObjectShape): Check {
  return (value, at) => {
    if (!isObject(value)) return wrong(at, "must be an object");
    const found: Found[] = [];
    for (const key of shape.required ?? []) {
      if (!Object.hasOwn(value, key)) found.push(...wrong(at, `is missing the required key "${key}"`));
    }
    if (shape.minKeys !== undefined && Object.keys(value).length < shape.minKeys) {
      found.push(...wrong(at, `must hold at least ${shape.minKeys} key`));
    }
    for (const [key, item] of Object.entries(value)) {
      const itemAt = `${at}/${escapePointer(key)}`;
      const known = shape.props !== undefined && Object.hasOwn(shape.props, key) ? shape.props[key] : undefined;
      if (known !== undefined) found.push(...known(item, itemAt));
      else if (shape.extra === false) found.push(...wrong(itemAt, `is not a key this file accepts`));
      else found.push(...shape.extra(item, itemAt));
    }
    return found;
  };
}

/** A validator is a shell command, or the PR's CI checks. */
const validator: Check = (value, at) => {
  if (isObject(value) && Object.hasOwn(value, "command")) {
    return object({ props: { command: text }, extra: false })(value, at);
  }
  if (isObject(value) && Object.hasOwn(value, "ci")) {
    const isTrue: Check = (item, itemAt) => (item === true ? [] : wrong(itemAt, "must be true"));
    return object({ props: { ci: isTrue }, extra: false })(value, at);
  }
  return wrong(at, 'must be an object with either a "command" or "ci": true');
};

const runnerCheck = object({
  props: { allow: names, deny: names, extraFolders: names, budget: positiveNumber },
  extra: false,
});

const stationCheck = object({
  required: ["skill", "runner", "model"],
  props: { skill: text, runner: text, model: text, rerunRunner: text, rerunModel: text, allow: names, validators: names },
  extra: false,
});

const transitionsCheck = object({
  props: { next: object({ props: { pass: text, fail: text }, extra: false }), visitLimit },
  extra: false,
});

const stateMachineCheck = object({
  required: ["start", "defaultVisitLimit", "stations"],
  props: {
    start: text,
    defaultVisitLimit: visitLimit,
    inputs: object({ extra: object({ required: ["required"], props: { required: flag }, extra: false }) }),
    validators: object({ extra: validator }),
    stations: object({ minKeys: 1, extra: transitionsCheck }),
  },
  extra: false,
});

/** Check a value against `config.schema.json`. */
const checkGlobal: Check = object({
  required: ["runners", "stations", "stateMachines"],
  props: {
    $schema: anyText,
    runners: object({ extra: runnerCheck }),
    stations: object({ extra: stationCheck }),
    stateMachines: object({ extra: stateMachineCheck }),
    keybindings: object({ extra: anyText }),
    hosts: object({ extra: anything }),
  },
  extra: false,
});

/** Check a value against `repo-config.schema.json`. */
const checkRepo: Check = object({
  props: { $schema: anyText, validators: object({ extra: validator }) },
  extra: false,
});
