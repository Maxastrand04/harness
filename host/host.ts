import type { RunSnapshot } from "../engine/snapshot.ts";

/** A process the host started for a runner, with its output as it arrives. */
export interface HostProcess {
  /** The process's stdout and stderr, one line per item, in the order written. */
  readonly output: AsyncIterable<string>;
  /** Resolves to the exit code once the process has exited. */
  readonly exited: Promise<number>;
  /**
   * Stop the process. Call it when the run is cancelled or the host unloads.
   *
   * @returns Nothing.
   */
  stop(): void;
}

/**
 * The program the engine runs inside (ADR-0006). The engine reaches storage,
 * git, progress display and processes only through this.
 */
export interface Host {
  /**
   * Store a run's snapshot under its branch, replacing any earlier one. The
   * engine calls it at every transition.
   *
   * @param snapshot The run's full snapshot.
   * @returns Resolves once the snapshot is stored.
   */
  saveSnapshot(snapshot: RunSnapshot): Promise<void>;

  /**
   * Read back the snapshot last stored for a branch.
   *
   * @param branch The branch the run works on.
   * @returns The snapshot, or `undefined` when the branch has none.
   */
  loadSnapshot(branch: string): Promise<RunSnapshot | undefined>;

  /**
   * Read a branch's newest commit. The engine compares it with the snapshot's
   * `head` before continuing a run.
   *
   * @param branch The branch to read.
   * @returns The head commit's hash.
   */
  headCommit(branch: string): Promise<string>;

  /**
   * Show the user where a run stands, such as in the mod's pane.
   *
   * @param snapshot The run's snapshot right after a transition.
   * @returns Resolves once the update is shown. A rejection does not stop the run.
   */
  sendProgress(snapshot: RunSnapshot): Promise<void>;

  /**
   * Start a process, for a runner to run its CLI in.
   *
   * @param command The program to run.
   * @param args Its arguments, passed as given with no shell.
   * @returns The running process.
   */
  startProcess(command: string, args: readonly string[]): HostProcess;
}
