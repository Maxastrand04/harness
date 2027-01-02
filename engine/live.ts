import type { Host, HostProcess, ProcessEnvironment } from "../host/host.ts";
import { STOPPED } from "../host/process.ts";

/** A run with a station or its validators working, and every process it has going (ADR-0024). */
export class LiveRun {
  private stopRequested = false;
  private readonly processes = new Set<HostProcess>();
  private readonly stopSignal: Promise<void>;
  private sendStopSignal = (): void => {};

  /**
   * Track a run from here on. Call it right before the run's station starts working.
   */
  constructor() {
    this.stopSignal = new Promise((resolve) => {
      this.sendStopSignal = resolve;
    });
  }

  /**
   * Whether the user ended the run. Once true, nothing more of it may be saved or started.
   *
   * @returns `true` from the moment `stop` is called.
   */
  get stopped(): boolean {
    return this.stopRequested;
  }

  /**
   * Stop everything the run has going. Call it when the user ends the run.
   * Stops its processes and cuts its waits short.
   *
   * @returns Resolves once every process has exited.
   */
  async stop(): Promise<void> {
    this.stopRequested = true;
    this.sendStopSignal();
    const running = [...this.processes];
    for (const process of running) process.stop();
    await Promise.allSettled(running.map(({ exited }) => exited));
  }

  /**
   * Give the run its own view of the host. Build the run's runners and
   * validators on it, so that `stop` reaches every process and wait of theirs,
   * and every process gets the run's environment.
   *
   * @param host The host the run belongs to.
   * @param runEnvironment The variables every process of the run starts with, such as its inputs (ADR-0025).
   * @param runFolder The folder every process of the run starts in, unless it names its own (ADR-0039).
   * @returns A host that starts no process and waits for nothing once the run is stopped.
   */
  viewOf(host: Host, runEnvironment: ProcessEnvironment, runFolder: string): Host {
    return {
      saveSnapshot: (snapshot) => host.saveSnapshot(snapshot),
      loadSnapshot: (id) => host.loadSnapshot(id),
      loadUnfinished: () => host.loadUnfinished(),
      thisOwner: () => host.thisOwner(),
      ownerPresence: (owner) => host.ownerPresence(owner),
      becomeOwner: (snapshot, seen) => host.becomeOwner(snapshot, seen),
      sendProgress: (snapshot) => host.sendProgress(snapshot),
      readTextFile: (path) => host.readTextFile(path),
      environmentVariable: (name) => host.environmentVariable(name),
      homeFolder: () => host.homeFolder(),
      folderExists: (path) => host.folderExists(path),
      startProcess: (command, args, environment, folder = runFolder) =>
        this.stopRequested
          ? refusedProcess()
          : this.track(host.startProcess(command, args, { ...runEnvironment, ...environment }, folder)),
      wait: (milliseconds) =>
        this.stopRequested ? Promise.resolve() : Promise.race([host.wait(milliseconds), this.stopSignal]),
      now: () => host.now(),
    };
  }

  private track(process: HostProcess): HostProcess {
    this.processes.add(process);
    void process.exited.finally(() => this.processes.delete(process));
    return process;
  }
}

/** What a stopped run gets instead of a new process: one that has already exited. */
function refusedProcess(): HostProcess {
  return {
    output: (async function* () {})(),
    exited: Promise.resolve(STOPPED),
    stop() {},
  };
}
