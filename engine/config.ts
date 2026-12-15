import type { Host } from "../host/host.ts";
import type { RunnerTable } from "../runner/runner.ts";
import type { StateMachine } from "./machine.ts";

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
  throw new Error("not implemented");
}
