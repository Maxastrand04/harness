import type { DeniedCall } from "../runner/runner.ts";
import type { HookMoment, Outcome, StateMachine } from "./machine.ts";
import type { ValidatorFailure } from "./validator.ts";

/**
 * How far one station got in this run. `pending` means not yet entered,
 * `stopped` means the user ended the run while the station was running or
 * paused, and `paused` means a problem stopped it.
 */
export type StationState = "pending" | "running" | "paused" | "stopped" | Outcome;

/**
 * How far one part of a station's visit got. The states mean what they mean for
 * a station, and `skipped` means the part does not apply to this visit.
 */
export type PartState = StationState | "skipped";

/** A harness hook as one part of a station's visit. */
export interface HookPart {
  readonly kind: "hook";
  /** The hook's name, a key in the machine's `harnessHooks`. */
  readonly name: string;
  /** The moment it runs at. */
  readonly moment: HookMoment;
  /** Its place in the station's `harnessHooks` list, counted from 0. */
  readonly position: number;
  readonly state: PartState;
}

/** The agent session as one part of a station's visit. */
export interface SessionPart {
  readonly kind: "session";
  /** Its state, which is what the session reported once it has. */
  readonly state: PartState;
}

/** A validator as one part of a station's visit. */
export interface ValidatorPart {
  readonly kind: "validator";
  /** The validator's name, a key in the machine's `validators`. */
  readonly name: string;
  readonly state: PartState;
}

/** One piece of a station's visit with a state of its own, for the pane to show and a recovery to carry on from (ADR-0008). */
export type StationPart = HookPart | SessionPart | ValidatorPart;

/**
 * Whether the run is moving, waiting for an answer, waiting for a retry, or
 * over. A run ended by a visit limit is `ended`, not `halted`, since no answer
 * can continue it.
 */
export type RunStatus = "running" | "halted" | "paused" | "ended";

/** How a run ended. `stopped` means the user ended it, so no station's outcome did. */
export type RunOutcome = Outcome | "stopped";

/**
 * The part of a station's visit that broke. `start` is starting a new session,
 * `resume` is continuing an earlier one, `session` is a session that ended
 * before it reported, `validators` is running the station's validators, and
 * `hook` is running one of its harness hooks.
 */
export type ProblemStep = "start" | "resume" | "session" | "validators" | "hook";

/** The harness hook a run paused on, so a retry can run it again and then the ones after it. */
export interface BrokenHook {
  /** The hook's name, a key in the machine's `harnessHooks`. */
  readonly name: string;
  /** The moment it ran at. */
  readonly moment: HookMoment;
  /** Its place in the station's `harnessHooks` list, counted from 0. */
  readonly position: number;
}

/** What stopped a paused run, for whoever fixes it (ADR-0036). */
export interface RunProblem {
  /** The station the run was in. */
  readonly station: string;
  /** The step that broke, which a retry repeats. */
  readonly step: ProblemStep;
  /** What was printed as the step broke, or the error's message when nothing was. */
  readonly printed: string;
  /** How many times in a row this step has broken, counting this one. */
  readonly timesInARow: number;
  /** The harness hook that failed, when `step` is `hook`. Missing otherwise. */
  readonly hook?: BrokenHook;
}

/** A harness hook that failed while its failure is set to `ignore`, for the pane to show. */
export interface IgnoredHookFailure {
  /** The hook's name, a key in the machine's `harnessHooks`. */
  readonly hook: string;
  /** What the hook printed, or its exit code in words when it printed nothing. */
  readonly printed: string;
}

/** How the current station stands after its session reported, so a retried harness hook can lead on from it. */
export interface StationResult {
  /** What the session reported, or the final outcome once there is one. */
  readonly outcome: Outcome;
  /** The session's own words. */
  readonly reason: string;
  /** What the session asked, when it reported a halt. */
  readonly question: string | undefined;
  /** Every validator that failed, in the order they ran. Empty before they run and when none failed. */
  readonly validators: readonly ValidatorFailure[];
  /** What the user answered, when the station asked about its failed validators first. */
  readonly answer: string | undefined;
}

/** How the current station's session was set going, so a retry can do the same again (ADR-0013). */
export interface StationEntry {
  /** Whether the station runs on its rerun settings, because it failed earlier in the run. */
  readonly rerun: boolean;
  /** The message still waiting for a resumed session, or `undefined` once the session has started or for a new one. */
  readonly message: string | undefined;
}

/** A question a station asked the user and the answer they gave. */
export interface AnsweredQuestion {
  /** What the station asked. */
  readonly question: string;
  /** What the user answered. */
  readonly answer: string;
}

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
  /**
   * The session that started the run or took it over last. Missing in a
   * snapshot stored by a version that did not record it.
   */
  readonly owner?: RunOwner;
  /** The machine as it was when the run started. Later config edits do not reach it. */
  readonly machine: StateMachine;
  /** The inputs the run started with, put into every station's prompt. */
  readonly inputs: Readonly<Record<string, string>>;
  /** Whether the run is moving, waiting for an answer or a retry, or over. */
  readonly status: RunStatus;
  /** The station the run is in, or ended in. */
  readonly current: string;
  /**
   * When the run entered its current station, in milliseconds since the epoch
   * (ADR-0029). `undefined` before the first station, and in a snapshot stored
   * by a version that did not record it.
   */
  readonly enteredAt: number | undefined;
  /**
   * How the current station's session was set going. Missing before the first
   * station, and in a snapshot stored by a version that did not record it.
   */
  readonly entry?: StationEntry;
  /** How far each station got, keyed by station name. */
  readonly stations: Readonly<Record<string, StationState>>;
  /** How many times the run has entered each station, keyed by station name. */
  readonly visits: Readonly<Record<string, number>>;
  /** The failure that led to the current station, if one did. */
  readonly carried: CarriedFailure | undefined;
  /** The failed validators the user is being asked about. Empty when no validator halt is waiting. */
  readonly haltedOn: readonly ValidatorFailure[];
  /** Every question the user answered, keyed by the station that asked, oldest first. */
  readonly answers: Readonly<Record<string, readonly AnsweredQuestion[]>>;
  /** The question waiting for an answer, while `status` is `halted` or the run ended in a halt. */
  readonly question: string | undefined;
  /**
   * What the run waits on while `status` is `paused`. `undefined` otherwise, and
   * in a snapshot stored by a version that did not record it.
   */
  readonly problem: RunProblem | undefined;
  /**
   * How the current station stands after its session reported. Missing before
   * that, and in a snapshot stored by a version that did not record it.
   */
  readonly result?: StationResult;
  /**
   * The ignored harness hook failures of each station's latest visit, in the
   * order they happened, keyed by station name. A station with none has no
   * entry. Missing in a snapshot stored by a version that did not record it.
   */
  readonly hookFailures?: Readonly<Record<string, readonly IgnoredHookFailure[]>>;
  /**
   * Every configured part of each station's latest visit, in the order they
   * run, keyed by station name. A station the run has not entered has no entry.
   * Missing in a snapshot stored by a version that did not record it.
   */
  readonly parts?: Readonly<Record<string, readonly StationPart[]>>;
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

/** The host session that owns a run, named by the process it runs in (ADR-0038). */
export interface RunOwner {
  /** The process's id, which the system may give to another process once this one is gone. */
  readonly processId: number;
  /** When the process started, in UTC as the system spells it, such as `Fri Jan  1 21:29:22 2027`. */
  readonly startedAt: string;
}

/**
 * Who owns a run, as one session sees it. `gone` means its owner's process no
 * longer exists, or that it was stored without an owner.
 */
export type Ownership = "this-session" | "another-session" | "gone";

/** A runner session and what it runs on, so a resume goes to the runner that owns it. */
export interface SessionRef {
  /** The session id the runner reported. */
  readonly id: string;
  /** The runner's name, a key in the runner table. */
  readonly runner: string;
  /** The model the session runs on. */
  readonly model: string;
}
