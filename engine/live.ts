import type { Host, HostProcess } from "../host/host.ts";
import type { RunSnapshot } from "./snapshot.ts";

/** The exit code of a process ended by SIGTERM, which one refused after the stop reports too. */
const STOPPED_EXIT_CODE = 143;

/** A run with a station or its validators working, and every process it has going (ADR-0024). */
export class LiveRun {
  private latest: RunSnapshot;
  private stopRequested = false;
  private readonly processes = new Set<HostProcess>();
  private readonly stopSignal: Promise<void>;
  private sendStopSignal = (): void => {};

  /**
   * Track a run from here on. Call it right before the run's station starts working.
   *
   * @param entered The run's snapshot, with the station that is about to work as `current`.
   */
  constructor(entered: RunSnapshot) {
    this.latest = entered;
    this.stopSignal = new Promise((resolve) => {
      this.sendStopSignal = resolve;
    });
  }

  /**
   * The run's newest snapshot, which is where a stop cuts it off.
   *
   * @returns The snapshot last given to `moveTo`, or the one the run was tracked from.
   */
  get current(): RunSnapshot {
    return this.latest;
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
   * Note the run's newest snapshot. Call it at every transition, before saving.
   *
   * @param run The snapshot the run moves to.
   * @returns Nothing.
   */
  moveTo(run: RunSnapshot): void {
    this.latest = run;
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
   * validators on it, so that `stop` reaches every process and wait of theirs.
   *
   * @param host The host the run belongs to.
   * @returns A host that starts no process and waits for nothing once the run is stopped.
   */
  viewOf(host: Host): Host {
    return {
      saveSnapshot: (snapshot) => host.saveSnapshot(snapshot),
      loadSnapshot: (id) => host.loadSnapshot(id),
      loadUnfinished: () => host.loadUnfinished(),
      sendProgress: (snapshot) => host.sendProgress(snapshot),
      readTextFile: (path) => host.readTextFile(path),
      environmentVariable: (name) => host.environmentVariable(name),
      homeFolder: () => host.homeFolder(),
      startProcess: (command, args) =>
        this.stopRequested ? refusedProcess() : this.track(host.startProcess(command, args)),
      wait: (milliseconds) =>
        this.stopRequested ? Promise.resolve() : Promise.race([host.wait(milliseconds), this.stopSignal]),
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
    exited: Promise.resolve(STOPPED_EXIT_CODE),
    stop() {},
  };
}
