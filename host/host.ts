import type { RunSnapshot } from "../engine/snapshot.ts";

/** A file the host was asked to read does not exist. */
export class MissingFileError extends Error {
  /** The path no file exists at. */
  readonly path: string;

  /**
   * Build the error for a missing file.
   *
   * @param path The path no file exists at.
   */
  constructor(path: string) {
    super(`No file at "${path}"`);
    this.name = "MissingFileError";
    this.path = path;
  }
}

/** A process the host started for a runner, with its output as it arrives. */
export interface HostProcess {
  /** The process's stdout and stderr, one line per item, in the order the lines were finished. A line never mixes the two. */
  readonly output: AsyncIterable<string>;
  /**
   * Resolves to the exit code once the process has exited. A process that never
   * ran gets one of the codes in `host/process.ts`, and the reason is in
   * `output` when that code is `COULD_NOT_START`.
   */
  readonly exited: Promise<number>;
  /**
   * Stop the process. Call it when the run is cancelled or the host unloads.
   *
   * @returns Nothing.
   */
  stop(): void;
}

/** Changes to the environment a process starts with, keyed by variable name. `undefined` removes the variable. */
export type ProcessEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * The program the engine runs inside, for one project folder (ADR-0006). The
 * engine reaches storage, progress display and processes only through this.
 */
export interface Host {
  /**
   * Store a run's snapshot under its id, replacing that run's earlier one. The
   * engine calls it at every transition.
   *
   * @param snapshot The run's full snapshot.
   * @returns Resolves once the snapshot is stored.
   */
  saveSnapshot(snapshot: RunSnapshot): Promise<void>;

  /**
   * Read back the snapshot last stored for a run. The engine calls it before it
   * answers or ends one.
   *
   * @param id The run's id.
   * @returns The snapshot, or `undefined` when no run has this id.
   */
  loadSnapshot(id: string): Promise<RunSnapshot | undefined>;

  /**
   * Find the project folder's run that has not ended, whether it is running or
   * halted. The engine calls it before it starts a new one.
   *
   * @returns That run's latest snapshot, or `undefined` when the folder has none.
   */
  loadUnfinished(): Promise<RunSnapshot | undefined>;

  /**
   * Show the user where a run stands, such as in the mod's pane.
   *
   * @param snapshot The run's snapshot right after a transition.
   * @returns Resolves once the update is shown. A rejection does not stop the run.
   */
  sendProgress(snapshot: RunSnapshot): Promise<void>;

  /**
   * Read a text file, such as the global config or the repo config. The engine
   * reads files only through this (ADR-0006).
   *
   * @param path The file's absolute path.
   * @returns The file's text.
   * @throws {MissingFileError} No file exists at the path.
   */
  readTextFile(path: string): Promise<string>;

  /**
   * Read one environment variable of the process the host runs in, such as
   * `HARNESS_CONFIG`. The engine reads the environment only through this (ADR-0006).
   *
   * @param name The variable's name.
   * @returns The variable's value, or `undefined` when it is not set.
   */
  environmentVariable(name: string): Promise<string | undefined>;

  /**
   * Find the user's home folder, which holds the default global config path (ADR-0014).
   *
   * @returns The home folder's absolute path, such as `/Users/max`.
   */
  homeFolder(): Promise<string>;

  /**
   * Start a process in the project root, for a runner's CLI or a validator's command.
   *
   * @param command The program to run.
   * @param args Its arguments, passed as given with no shell.
   * @param environment Environment variables laid over the host's own for this process, keyed by name. One set to `undefined` is left unset. Defaults to none.
   * @returns The running process.
   */
  startProcess(command: string, args: readonly string[], environment?: ProcessEnvironment): HostProcess;

  /**
   * Let time pass, such as between two looks at the PR's CI checks (ADR-0006).
   *
   * @param milliseconds How long to wait.
   * @returns Resolves once that time has passed.
   */
  wait(milliseconds: number): Promise<void>;

  /**
   * Tell the time. The engine calls it as a run enters a station, and saves the
   * answer with the run (ADR-0029).
   *
   * @returns The time now, in milliseconds since the epoch.
   */
  now(): Promise<number>;
}
