import type { RunOwner, RunSnapshot } from "../engine/snapshot.ts";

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

/** Whether an owner's process still exists. `unknown` means the host could not find out. */
export type OwnerPresence = "exists" | "gone" | "unknown";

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
   * answers, retries or ends one.
   *
   * @param id The run's id.
   * @returns The snapshot, or `undefined` when no run has this id.
   */
  loadSnapshot(id: string): Promise<RunSnapshot | undefined>;

  /**
   * Find the project folder's run that has not ended, whether it is running,
   * halted or paused. The engine calls it before it starts a new one.
   *
   * @returns That run's latest snapshot, or `undefined` when the folder has none.
   */
  loadUnfinished(): Promise<RunSnapshot | undefined>;

  /**
   * Name the session this host belongs to, as the owner of a run. Every host in
   * the same process gives the same answer, also after a reload. The engine
   * calls it before it starts, takes over or acts on a run (ADR-0038).
   *
   * @returns The process the host runs in.
   * @throws {UnidentifiedSessionError} The host could not find out which process it runs in.
   */
  thisOwner(): Promise<RunOwner>;

  /**
   * Find out whether the process of a run's owner still exists. The engine
   * calls it when a run belongs to another session (ADR-0038).
   *
   * @param owner The owner stored with the run.
   * @returns Whether that process exists. Another process with the same id does not count as the owner.
   */
  ownerPresence(owner: RunOwner): Promise<OwnerPresence>;

  /**
   * Store the snapshot that makes this session a run's owner, unless another
   * session got there first. The engine calls it instead of `saveSnapshot` when
   * it starts a run or takes one over.
   *
   * @param snapshot The run's full snapshot, which names this session as its owner.
   * @param seen The folder's unfinished run as the engine last read it, or `undefined` when it had none.
   * @returns `true` once the snapshot is stored, or `false` with nothing stored when the folder's unfinished run or its owner is no longer the one seen.
   */
  becomeOwner(snapshot: RunSnapshot, seen: RunSnapshot | undefined): Promise<boolean>;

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
   * Check whether a folder exists. Called before a run carries on in its own
   * folder and before a worktree is used again, since the user may have deleted it.
   *
   * @param path The folder's absolute path.
   * @returns `true` when a folder is there, and `false` when nothing or a file is.
   */
  folderExists(path: string): Promise<boolean>;

  /**
   * Start a process, for a runner's CLI, a validator's command or a version control tool.
   *
   * @param command The program to run.
   * @param args Its arguments, passed as given with no shell.
   * @param environment Environment variables laid over the host's own for this process, keyed by name. One set to `undefined` is left unset. Defaults to none.
   * @param folder The absolute path of the folder it runs in. Defaults to the project folder.
   * @returns The running process.
   */
  startProcess(
    command: string,
    args: readonly string[],
    environment?: ProcessEnvironment,
    folder?: string,
  ): HostProcess;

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
