import type { Outcome } from "../engine/machine.ts";
import type { Host } from "../host/host.ts";

/** The fixed report every runner returns when a station's session ends (ADR-0005). */
export interface StationReport {
  /** How the station ended. */
  readonly result: Outcome;
  /** Why it ended that way, in the station's words. Carried to the next station on a fail. */
  readonly reason: string;
  /** What the station asks the user. Set when `result` is `halt`. */
  readonly question: string | undefined;
  /** The runner session the station ran in, for resuming it later. */
  readonly sessionId: string;
}

/** What a runner needs to start a station in a new session. */
export interface StationRequest {
  /** The full prompt: the skill, the run's inputs, and any carried reason. */
  readonly prompt: string;
  /** The model name, in the runner's own spelling. */
  readonly model: string;
  /** Allow-list entries to add to the runner's own list for this session (ADR-0002). */
  readonly allow: readonly string[];
}

/** What a runner needs to continue a station's earlier session with a new message. */
export interface ResumeRequest {
  /** The session to continue, as an earlier report gave it. */
  readonly sessionId: string;
  /** The new message, such as the user's answer to a halt. */
  readonly prompt: string;
  /** The model name, in the runner's own spelling. */
  readonly model: string;
  /** Allow-list entries to add to the runner's own list for this session. */
  readonly allow: readonly string[];
}

/**
 * One agent CLI, behind the interface the engine runs every station through.
 * Its code lives in `runner/<name>/` (ADR-0003).
 */
export interface Runner {
  /**
   * Run a station in a new session and wait for it to end.
   *
   * @param request The prompt, model and allow-list additions.
   * @returns The station's report.
   */
  run(request: StationRequest): Promise<StationReport>;

  /**
   * Continue an earlier session with a new message and wait for it to end.
   *
   * @param request The session id, the new message, the model and allow-list additions.
   * @returns The station's report, whose `sessionId` is the one requested.
   * @throws {Error} The session cannot be continued, such as an unknown or pruned id.
   */
  resume(request: ResumeRequest): Promise<StationReport>;

  /**
   * Check whether this runner's CLI is on this machine, such as by looking for
   * its command. The config loader calls it for every runner a state machine
   * names, before the run starts (ADR-0016).
   *
   * @returns `true` when a station on this runner can start.
   */
  installed(): Promise<boolean>;
}

/** Builds a runner on the host the engine runs in, so the runner can start its CLI. */
export type RunnerFactory = (host: Host) => Runner;

/** Every runner a run may use, keyed by the name stations give in `runner`. */
export type RunnerTable = Readonly<Record<string, RunnerFactory>>;
