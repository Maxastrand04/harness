import type { AgentHook, Outcome } from "../engine/machine.ts";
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
  /**
   * Each distinct call the session was refused that no allow or deny rule
   * covers, in the order first asked.
   */
  readonly denied: readonly DeniedCall[];
}

/** A tool call a session asked for and was refused, for the user to allow or deny by rule. */
export interface DeniedCall {
  /** The tool's name, in the runner's own spelling, such as `Bash`. */
  readonly tool: string;
  /** What the call was pointed at, such as a command, path or URL. `undefined` when the call names none. */
  readonly target: string | undefined;
}

/**
 * Drop every repeat of a denied call, so that one rule to add is listed once.
 * Call it wherever calls from more than one request or visit come together.
 *
 * @param calls The calls, in the order asked.
 * @returns Each distinct call, in the order first asked.
 */
export function distinctCalls(calls: readonly DeniedCall[]): DeniedCall[] {
  return [...new Map(calls.map((call) => [JSON.stringify([call.tool, call.target]), call])).values()];
}

/**
 * The JSON Schema of the final message a session's model writes, for a runner
 * whose CLI enforces one. It is the part of `StationReport` only the model
 * knows. The runner fills in `sessionId` and `denied` from what its CLI
 * recorded, never from what the model says.
 */
export const REPORT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["result", "reason", "question"],
  properties: {
    result: {
      type: "string",
      enum: ["pass", "fail", "halt"],
      description: "pass when the work is done, fail when it did not succeed, halt when the user has to answer something first.",
    },
    reason: { type: "string", description: "Why the station ended this way." },
    question: {
      type: ["string", "null"],
      description: "What the user has to answer when result is halt, otherwise null.",
    },
  },
} as const;

/** What a runner needs to start a station in a new session. */
export interface StationRequest {
  /** The full prompt: the skill call with its option lines, the run's inputs, and any carried reason. */
  readonly prompt: string;
  /** The model name, in the runner's own spelling. */
  readonly model: string;
  /** Allow-list entries to add to the runner's own list for this session (ADR-0002). */
  readonly allow: readonly string[];
  /** Shell commands the session must be able to run. The runner turns them into its own rules (ADR-0009). */
  readonly commands: readonly string[];
  /** The agent hooks the session runs with, beside any the user has set in the CLI itself. */
  readonly agentHooks: readonly AgentHook[];
  /**
   * Tell the engine which session the station runs in. The runner calls it once,
   * as soon as its CLI has given the session's id and while the session still
   * works, so that a host that dies later can find the session again (ADR-0008).
   *
   * @param sessionId The session's id, as the report will give it.
   * @returns Nothing. The runner does not wait for the engine to save it.
   */
  readonly onSession: (sessionId: string) => void;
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
  /** Shell commands the session must be able to run. The runner turns them into its own rules (ADR-0009). */
  readonly commands: readonly string[];
  /** The agent hooks the session runs with, beside any the user has set in the CLI itself. */
  readonly agentHooks: readonly AgentHook[];
  /**
   * Tell the engine which session the station runs in. The runner calls it once,
   * as soon as its CLI has given the session's id and while the session still
   * works, so that a host that dies later can find the session again (ADR-0008).
   *
   * @param sessionId The session's id, as the report will give it.
   * @returns Nothing. The runner does not wait for the engine to save it.
   */
  readonly onSession: (sessionId: string) => void;
}

/**
 * One agent CLI, behind the interface the engine runs every station through.
 * Its code lives in `runner/<name>/` (ADR-0003).
 */
export interface Runner {
  /**
   * Run a station in a new session and wait for it to end.
   *
   * @param request The prompt, model, allow-list additions and agent hooks.
   * @returns The station's report.
   * @throws {SessionFailedError} No session could start, such as on a rejected model.
   * @throws {SessionDiedError} The session ended before it gave a readable report, and can be resumed.
   */
  run(request: StationRequest): Promise<StationReport>;

  /**
   * Continue an earlier session with a new message and wait for it to end.
   *
   * @param request The session id, the new message, the model, allow-list additions and agent hooks.
   * @returns The station's report, whose `sessionId` is the one requested.
   * @throws {SessionFailedError} The session cannot be continued, such as an unknown or pruned id.
   * @throws {SessionDiedError} The session went on but ended before it gave a readable report, and can be resumed again.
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

  /**
   * Say why this runner cannot run an agent hook, such as an event its CLI does
   * not have. The config loader calls it for every agent hook a station on this
   * runner names, before the run starts.
   *
   * @param hook The agent hook, as the global config defines it.
   * @returns What is wrong, in words for the user, or `undefined` when the runner can run it.
   */
  agentHookProblem(hook: AgentHook): string | undefined;

  /**
   * Spell the call that starts a skill in a new session, as this runner's CLI
   * reads it at the start of a prompt. The engine puts the station's option
   * lines and the rest of the prompt on the lines below it.
   *
   * @param skill The skill's name, as the global config gives it.
   * @returns The first line of the station's prompt.
   */
  skillCall(skill: string): string;
}

/** Builds a runner on the host the engine runs in, so the runner can start its CLI. */
export type RunnerFactory = (host: Host) => Runner;

/** Every runner a run may use, keyed by the name stations give in `runner`. */
export type RunnerTable = Readonly<Record<string, RunnerFactory>>;
