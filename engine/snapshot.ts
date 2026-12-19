import type { DeniedCall } from "../runner/runner.ts";
import type { Outcome, StateMachine } from "./machine.ts";
import type { ValidatorFailure } from "./validator.ts";

/**
 * How far one station got in this run. `pending` means not yet entered, and
 * `stopped` means the user ended the run while the station was working.
 */
export type StationState = "pending" | "running" | "stopped" | Outcome;

/**
 * Whether the run is moving, waiting for an answer, or over. A run ended by a
 * visit limit is `ended`, not `halted`, since no answer can continue it.
 */
export type RunStatus = "running" | "halted" | "ended";

/** How a run ended. `stopped` means the user ended it, so no station's outcome did. */
export type RunOutcome = Outcome | "stopped";

/** Why the run came back, as the station that gets the failure is told it. */
export interface CarriedFailure {
  /** The station that failed. */
  readonly station: string;
  /** The station's own words, when it reported the fail itself. */
  readonly reason: string | undefined;
  /** Every validator that failed, in the order they ran. Empty when the station reported the fail itself. */
  readonly validators: readonly ValidatorFailure[];
  /** What the user answered, when the station asked first. */
  readonly answer: string | undefined;
}

/**
 * Everything the engine needs to know where a run stands: a copy of the
 * machine it started with, and its position in that machine. The engine saves
 * one through the host at every transition (ADR-0007).
 */
export interface RunSnapshot {
  /** The run's id, made when it started, and the key its snapshot is stored under. */
  readonly id: string;
  /** The machine as it was when the run started. Later config edits do not reach it. */
  readonly machine: StateMachine;
  /** The inputs the run started with, put into every station's prompt. */
  readonly inputs: Readonly<Record<string, string>>;
  /** Whether the run is moving, waiting for an answer, or over. */
  readonly status: RunStatus;
  /** The station the run is in, or ended in. */
  readonly current: string;
  /**
   * When the run entered its current station, in milliseconds since the epoch
   * (ADR-0029). `undefined` before the first station, and in a snapshot stored
   * by a version that did not record it.
   */
  readonly enteredAt: number | undefined;
  /** How far each station got, keyed by station name. */
  readonly stations: Readonly<Record<string, StationState>>;
  /** How many times the run has entered each station, keyed by station name. */
  readonly visits: Readonly<Record<string, number>>;
  /** The failure that led to the current station, if one did. */
  readonly carried: CarriedFailure | undefined;
  /** The failed validators the user is being asked about. Empty when no validator halt is waiting. */
  readonly haltedOn: readonly ValidatorFailure[];
  /** Every answer the user gave, keyed by the station that asked, oldest first. */
  readonly answers: Readonly<Record<string, readonly string[]>>;
  /** The question waiting for an answer, while `status` is `halted` or the run ended in a halt. */
  readonly question: string | undefined;
  /** How the run ended, once `status` is `ended`. */
  readonly outcome: RunOutcome | undefined;
  /** The runner session of the current station, once the runner has reported one. */
  readonly session: SessionRef | undefined;
  /**
   * Each distinct call a station's sessions were refused that no allow or deny
   * rule covers, over all its visits, keyed by station name. A station that was
   * refused none has no entry.
   */
  readonly denied: Readonly<Record<string, readonly DeniedCall[]>>;
}

/** A runner session and what it runs on, so a resume goes to the runner that owns it. */
export interface SessionRef {
  /** The session id the runner reported. */
  readonly id: string;
  /** The runner's name, a key in the runner table. */
  readonly runner: string;
  /** The model the session runs on. */
  readonly model: string;
}
