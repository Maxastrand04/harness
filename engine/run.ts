import { UnidentifiedSessionError } from "../host/errors/unidentified-session.ts";
import type { Host } from "../host/host.ts";
import { SessionDiedError } from "../runner/errors/session-died.ts";
import { SessionFailedError } from "../runner/errors/session-failed.ts";
import { distinctCalls } from "../runner/runner.ts";
import type { DeniedCall, Runner, RunnerTable, StationReport } from "../runner/runner.ts";
import type { VersionControlTable } from "../vc/vc.ts";
import { InputNameClashError } from "./errors/input-name-clash.ts";
import { InvalidInputNameError } from "./errors/invalid-input-name.ts";
import { MissingInputError } from "./errors/missing-input.ts";
import { NoHaltedRunError } from "./errors/no-halted-run.ts";
import { NoPausedRunError } from "./errors/no-paused-run.ts";
import { NoUnfinishedRunError } from "./errors/no-unfinished-run.ts";
import { OwnerGoneError } from "./errors/owner-gone.ts";
import { RunFolderMissingError } from "./errors/run-folder-missing.ts";
import { RunInProgressError } from "./errors/run-in-progress.ts";
import { RunOwnedElsewhereError } from "./errors/run-owned-elsewhere.ts";
import { UnknownAgentHookError } from "./errors/unknown-agent-hook.ts";
import { UnknownInputError } from "./errors/unknown-input.ts";
import { UnknownRunnerError } from "./errors/unknown-runner.ts";
import { UnknownStationError } from "./errors/unknown-station.ts";
import { UnknownValidatorError } from "./errors/unknown-validator.ts";
import { dueHooks, overrideOf, requireHarnessHooks, runHook } from "./harness-hooks.ts";
import type { HookOccasion } from "./harness-hooks.ts";
import { INPUT_NAME_PATTERN, findInputClashes, inputEnvironment } from "./inputs.ts";
import { LiveRun } from "./live.ts";
import { messageOf } from "./message.ts";
import { RESUME, stationNamed } from "./machine.ts";
import type { AgentHook, HookMoment, Outcome, StateMachine, StationDefinition } from "./machine.ts";
import { sameOwner } from "./owner.ts";
import { failureBlock, stationPrompt } from "./prompt.ts";
import type {
  AnsweredQuestion,
  BrokenHook,
  CarriedFailure,
  IgnoredHookFailure,
  Ownership,
  PartState,
  RunFolder,
  RunOutcome,
  RunOwner,
  RunProblem,
  RunSnapshot,
  SessionRef,
  StationPart,
  StationResult,
  StationState,
} from "./snapshot.ts";
import { requireVersionControls, runValidators, validatorBriefs } from "./validator.ts";
import type { ValidatorBrief, ValidatorFailure } from "./validator.ts";

/** Where a run stopped moving, as the engine reports it. */
export interface RunEnd {
  /**
   * How the run stopped. `halt` means it waits for an answer, or hit a visit
   * limit. `paused` means it waits for a retry.
   */
  readonly outcome: RunOutcome | "paused";
  /** The station the run stopped in. */
  readonly station: string;
  /** The question for the user, when `outcome` is `halt`. */
  readonly question: string | undefined;
}

/** What `Engine.start` needs to start a run. */
export interface StartRequest {
  /** The state machine to run. The snapshot keeps a copy of it. */
  readonly machine: StateMachine;
  /**
   * Named values for the run, such as the ticket number. They go into every
   * station's prompt, and into the environment of every process the run starts (ADR-0025).
   */
  readonly inputs: Readonly<Record<string, string>>;
  /** The folder the run works in, which the snapshot keeps. */
  readonly folder: RunFolder;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
}

/**
 * Build the runner table for a run from the config as it is now (ADR-0027). The
 * engine calls it before a run carries on.
 *
 * @param machine The name of the run's state machine.
 * @param folder The absolute path of the folder the run works in, which holds its repo config.
 * @returns Every runner a station may name.
 */
export type LoadRunners = (machine: string, folder: string) => Promise<RunnerTable>;

/** What `Engine.answer` needs to continue a halted run. */
export interface AnswerRequest {
  /** The id of the halted run. */
  readonly id: string;
  /** The user's answer to the halted station's question. */
  readonly answer: string;
  /** Called once the run is known to take this. A rejection refuses it. */
  readonly loadRunners: LoadRunners;
}

/** What `Engine.retry` needs to continue a paused run. */
export interface RetryRequest {
  /** The id of the paused run. */
  readonly id: string;
  /**
   * `false` repeats the step that broke. `true` runs the station again from its
   * first enter hook in a new session, which may redo work, so pass it only once
   * the user has agreed (ADR-0008).
   */
  readonly startOver: boolean;
  /** Called once the run is known to take this. A rejection refuses it. */
  readonly loadRunners: LoadRunners;
}

/** What `Engine.recover` needs to carry on a run whose host died. */
export interface RecoverRequest {
  /** Called only when there is a part to carry on from. A rejection pauses the run on a problem that holds the error's message. */
  readonly loadRunners: LoadRunners;
}

/** What `Engine.takeOver` needs to take over a run whose owner is gone. */
export interface TakeOverRequest extends RecoverRequest {
  /** The id of the run to take over. */
  readonly id: string;
}

/** A run this session has just become the owner of. */
export interface TakenOverRun {
  /** The run as stored once it was taken over. */
  readonly run: RunSnapshot;
  /** The recovery that carries the run on, or `undefined` when it was halted or paused and waits as before. */
  readonly recovering: ActiveRun | undefined;
}

/** The project folder's run that has not ended, and who owns it. */
export interface FolderRun {
  /** The run as last stored, by whichever session owns it. */
  readonly run: RunSnapshot;
  /** Who owns it, as this session sees it. */
  readonly ownership: Ownership;
}

/** A run on its way, as the engine hands it over while its stations still work. */
export interface ActiveRun {
  /** The run's id, which names it wherever it is stored, answered, ended or reported. */
  readonly id: string;
  /** Resolves once the run ends, halts, pauses or is stopped. Rejects when the host could not save a transition. */
  readonly finished: Promise<RunEnd>;
}

/**
 * Drives every run of one host, and knows which of them has a station working
 * right now (ADR-0024). A host creates one when it loads and keeps it.
 */
export class Engine {
  private readonly host: Host;
  private readonly versionControls: VersionControlTable;
  private readonly working = new Map<string, WorkingRun>();
  /** Settles once the latest `start`, `answer`, `retry`, `recover`, `takeOver` or `end` is done. */
  private lastTurn: Promise<unknown> = Promise.resolve();

  /**
   * Build the engine for a host. Call it once, when the host loads.
   *
   * @param host The host every run saves, reports progress and starts processes through.
   * @param versionControls Every version control module a CI validator may name.
   */
  constructor(host: Host, versionControls: VersionControlTable) {
    this.host = host;
    this.versionControls = versionControls;
  }

  /**
   * Start a run of a state machine in the folder it is given. Call it for
   * every new run. Saves the run's first snapshot, then drives the run on in
   * the background, saving and sending progress at every transition.
   *
   * @param request The machine, its inputs, the folder and the runner table.
   * @returns The run's id and a promise of where the run stops, while its first station still works.
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {RunInProgressError} This session owns a run in the project folder that has not ended. It holds that run's id.
   * @throws {RunOwnedElsewhereError} Another session owns a run in the project folder that has not ended.
   * @throws {OwnerGoneError} The project folder's run has not ended and its owner is gone.
   * @throws {UnidentifiedSessionError} The host cannot tell which process this session runs in.
   * @throws {MissingInputError} A required input the machine declares has no value.
   * @throws {UnknownInputError} An input has a value but the machine does not declare it.
   * @throws {InvalidInputNameError} The machine declares an input whose name cannot be an environment variable.
   * @throws {InputNameClashError} The machine declares two inputs that give the same environment variable.
   * @throws {UnknownStationError} The machine's `start` or a station's `next` names a station it does not define.
   * @throws {UnknownValidatorError} A station names a validator the machine does not define.
   * @throws {UnknownAgentHookError} A station names an agent hook the machine does not define.
   * @throws {UnknownHarnessHookError} A station names a harness hook the machine does not define.
   * @throws {UnknownVersionControlError} A CI validator of the machine names a module the engine was not given.
   */
  async start(request: StartRequest): Promise<ActiveRun> {
    requireStartable(request, this.versionControls);
    return this.inTurn(async () => {
      const me = await this.host.thisOwner();
      const unfinished = await this.host.loadUnfinished();
      if (unfinished !== undefined) {
        await this.requireOwnership(unfinished);
        throw new RunInProgressError(unfinished.id);
      }
      return this.launch(firstVisit(crypto.randomUUID(), request, me), request.runners, recordNew);
    });
  }

  /**
   * Give a halted run the user's answer. Call it once the user has answered the
   * question the run halted with. Drives the run on in the background, saving
   * and sending progress at every transition.
   *
   * @param request The run's id, the answer and the runner table.
   * @returns The run's id and a promise of where the run stops next, while its station works again.
   * @throws {NoHaltedRunError} No run has this id, or it is not waiting for an answer.
   * @throws {RunOwnedElsewhereError} Another session owns the run.
   * @throws {OwnerGoneError} The run's owner is gone, and it has to be taken over first.
   * @throws {UnidentifiedSessionError} The host cannot tell which process this session runs in.
   * @throws {RunFolderMissingError} The folder the run works in no longer exists.
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {UnknownVersionControlError} A CI validator of the machine names a module the engine was not given.
   */
  async answer(request: AnswerRequest): Promise<ActiveRun> {
    return this.inTurn(async () => {
      if (this.working.has(request.id)) throw new NoHaltedRunError(request.id);
      const run = await this.host.loadSnapshot(request.id);
      if (run?.status !== "halted" || run.session === undefined) throw new NoHaltedRunError(request.id);
      await this.requireOwnership(run);
      await this.requireFolder(run);
      const runners = await request.loadRunners(run.machine.name, run.folder.path);
      requireRunners(run.machine, runners);
      requireVersionControls(run.machine, this.versionControls);

      if (run.haltedOn.length === 0) {
        const visit: Visit = {
          run: withAnswer(run, request.answer),
          station: run.current,
          resume: { session: run.session, message: request.answer },
        };
        return this.launch(visit, runners);
      }

      const wiring = this.wiringFor(run, runners, undefined);
      const answered = withFailedValidatorsAnswered(run, run.session, request.answer);
      await record(answered, wiring.host);
      return this.track(run.id, runFromExit(answered, 0, wiring), wiring.live);
    });
  }

  /**
   * Repeat the step a paused run broke on. Call it once the problem is fixed.
   * Drives the run on in the background, saving and sending progress at every
   * transition.
   *
   * @param request The run's id, whether to start the station over, and the runner table.
   * @returns The run's id and a promise of where the run stops next, while the step runs again.
   * @throws {NoPausedRunError} No run has this id, or it is not paused.
   * @throws {RunOwnedElsewhereError} Another session owns the run.
   * @throws {OwnerGoneError} The run's owner is gone, and it has to be taken over first.
   * @throws {UnidentifiedSessionError} The host cannot tell which process this session runs in.
   * @throws {RunFolderMissingError} The folder the run works in no longer exists.
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {UnknownVersionControlError} A CI validator of the machine names a module the engine was not given.
   */
  async retry(request: RetryRequest): Promise<ActiveRun> {
    return this.inTurn(async () => {
      if (this.working.has(request.id)) throw new NoPausedRunError(request.id);
      const run = await this.host.loadSnapshot(request.id);
      if (run?.status !== "paused" || run.problem === undefined) throw new NoPausedRunError(request.id);
      await this.requireOwnership(run);
      await this.requireFolder(run);
      const runners = await request.loadRunners(run.machine.name, run.folder.path);
      requireRunners(run.machine, runners);
      requireVersionControls(run.machine, this.versionControls);

      const wiring = this.wiringFor(run, runners, run.problem);
      const retried = retriedSnapshot(run, run.problem, request.startOver);
      await record(retried, wiring.host);
      const ending = request.startOver ? runFromEnter(retried, 0, wiring) : repeatStep(retried, run.problem, wiring);
      return this.track(run.id, ending, wiring.live);
    });
  }

  /**
   * Take over the folder's run when its owner is gone, and carry it on when it
   * was cut off in the middle of a station. Pauses it when its folder no longer
   * exists. Call it once, when the host starts.
   * Saves and sends progress at every transition (ADR-0008, ADR-0038).
   *
   * @param request How to build the runner table.
   * @returns The run's id and a promise of where the run stops next, or `undefined` when there is nothing to carry on.
   * @throws {UnidentifiedSessionError} The host cannot tell which process this session runs in, and the folder has a run without an owner.
   */
  async recover(request: RecoverRequest): Promise<ActiveRun | undefined> {
    return this.inTurn(async () => {
      const stored = await this.host.loadUnfinished();
      if (stored === undefined || this.working.has(stored.id)) return undefined;

      const ownership = await this.ownershipOf(stored, await this.identity());
      if (ownership === "another-session") return undefined;
      const run = ownership === "gone" ? await this.withThisOwner(stored) : stored;
      return run?.status === "running" ? this.carryOn(run, request) : undefined;
    });
  }

  /**
   * End a run the user no longer wants, whether it is running, halted or paused. Stops
   * every process the run has going, and saves the run as stopped, so a new one
   * can start in the project folder.
   *
   * @param id The id of the run to end.
   * @returns Resolves once the run's processes have exited and the run is saved as stopped.
   * @throws {NoUnfinishedRunError} No run has this id, or it has already ended.
   * @throws {RunOwnedElsewhereError} Another session owns the run.
   * @throws {OwnerGoneError} The run's owner is gone, and it has to be taken over first.
   * @throws {UnidentifiedSessionError} The host cannot tell which process this session runs in.
   */
  async end(id: string): Promise<void> {
    return this.inTurn(async () => {
      const working = this.working.get(id);
      await working?.stop();
      const run = await this.host.loadSnapshot(id);
      if (run === undefined || run.status === "ended") throw new NoUnfinishedRunError(id);
      if (working === undefined) await this.requireOwnership(run);
      await record(stoppedSnapshot(run), this.host);
    });
  }

  /**
   * Become the owner of a run whose owner is gone. Call it when the user or the
   * main agent asks to take the run over. Carries a run that was cut off on, as
   * `recover` does, and leaves a halted or paused one waiting.
   *
   * @param request The run's id, and how to build the runner table.
   * @returns The run as stored, and its recovery when it had one.
   * @throws {NoUnfinishedRunError} No run has this id, or it has already ended.
   * @throws {RunOwnedElsewhereError} Another session owns the run, or took it over first.
   * @throws {UnidentifiedSessionError} The host cannot tell which process this session runs in.
   */
  async takeOver(request: TakeOverRequest): Promise<TakenOverRun> {
    return this.inTurn(async () => {
      const stored = await this.host.loadSnapshot(request.id);
      if (stored === undefined || stored.status === "ended") throw new NoUnfinishedRunError(request.id);
      const ownership = await this.ownershipOf(stored, await this.host.thisOwner());
      if (ownership === "another-session") throw new RunOwnedElsewhereError(stored.id);
      const run = ownership === "gone" ? await this.withThisOwner(stored) : stored;
      if (run === undefined) throw new RunOwnedElsewhereError(stored.id);
      const wasCutOff = run.status === "running" && !this.working.has(run.id);
      return { run, recovering: wasCutOff ? await this.carryOn(run, request) : undefined };
    });
  }

  /**
   * Look up the folder's unfinished run and who owns it, without changing it.
   * Call it on a timer while another session may own the run, since no progress
   * update arrives from there.
   *
   * @returns The run and its ownership, or `undefined` when the folder has no unfinished run.
   */
  async folderRun(): Promise<FolderRun | undefined> {
    const run = await this.host.loadUnfinished();
    if (run === undefined) return undefined;
    return { run, ownership: await this.ownershipOf(run, await this.identity()) };
  }

  /** This session as an owner, or `undefined` when the host cannot identify it. */
  private async identity(): Promise<RunOwner | undefined> {
    try {
      return await this.host.thisOwner();
    } catch (error) {
      if (error instanceof UnidentifiedSessionError) return undefined;
      throw error;
    }
  }

  /** Store this session as the run's owner. Gives the run as stored, or `undefined` when another session got there first. */
  private async withThisOwner(run: RunSnapshot): Promise<RunSnapshot | undefined> {
    const owned: RunSnapshot = { ...run, owner: await this.host.thisOwner() };
    return (await this.host.becomeOwner(owned, run)) ? owned : undefined;
  }

  /** Check that this session owns `run`, or throw the error that says why it cannot act. */
  private async requireOwnership(run: RunSnapshot): Promise<void> {
    const ownership = await this.ownershipOf(run, await this.host.thisOwner());
    if (ownership === "another-session") throw new RunOwnedElsewhereError(run.id);
    if (ownership === "gone") throw new OwnerGoneError(run.id);
  }

  /** Check that the folder `run` works in is still there, or throw the error that names it. */
  private async requireFolder({ id, folder }: RunSnapshot): Promise<void> {
    if (!(await this.host.folderExists(folder.path))) throw new RunFolderMissingError(id, folder.path);
  }

  /** Who owns `run` as this session sees it. */
  private async ownershipOf(run: RunSnapshot, me: RunOwner | undefined): Promise<Ownership> {
    if (me !== undefined && sameOwner(run.owner, me)) return "this-session";
    return (await this.host.ownerPresence(run.owner)) === "gone" ? "gone" : "another-session";
  }

  /** Carry on a running run that this session owns. */
  private async carryOn(stored: RunSnapshot, request: RecoverRequest): Promise<ActiveRun> {
    const { run, unfinished, step, sessionLost } = recoveryOf(stored);
    if (sessionLost) return this.pauseRecovery(run, { step: "resume", printed: NO_SESSION_PROBLEM });

    let runners: RunnerTable;
    try {
      await this.requireFolder(run);
      runners = await request.loadRunners(run.machine.name, run.folder.path);
      requireRunners(run.machine, runners);
      requireVersionControls(run.machine, this.versionControls);
    } catch (error) {
      const paused = withPartState(run, (part) => part === unfinished, "paused");
      return this.pauseRecovery(paused, { ...step, printed: messageOf(error) });
    }

    const wiring = this.wiringFor(run, runners, undefined);
    return this.track(run.id, repeatStep(run, step, wiring), wiring.live);
  }

  /** Pause a run that cannot be recovered after the host died. */
  private async pauseRecovery(run: RunSnapshot, breakage: Breakage): Promise<ActiveRun> {
    const stopped = await pause(run, breakage, this.wiringFor(run, {}, undefined));
    return { id: run.id, finished: Promise.resolve(stopped) };
  }

  /** Let one `start`, `answer`, `retry`, `recover`, `takeOver` or `end` through at a time, so each one sees the runs as the one before it left them. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.lastTurn.then(work);
    this.lastTurn = turn.catch(() => {});
    return turn;
  }

  /** Save the visit's first snapshot with `save`, then leave its station working in the background. */
  private async launch(visit: Visit, runners: RunnerTable, save = record): Promise<ActiveRun> {
    const { id } = visit.run;
    const wiring = this.wiringFor(visit.run, runners, undefined);
    if (atVisitLimit(visit)) return { id, finished: Promise.resolve(await endAtVisitLimit(visit, wiring)) };

    const entered = await enter(visit, wiring, save);
    if (entered === undefined) return { id, finished: Promise.resolve(stoppedEnd(visit.run)) };
    return this.track(id, runFromEnter(entered, 0, wiring), wiring.live);
  }

  /** What the run is driven through from here on, with a live run of its own. */
  private wiringFor({ machine, inputs, folder }: RunSnapshot, runners: RunnerTable, prior: RunProblem | undefined): Wiring {
    const live = new LiveRun();
    const host = live.viewOf(this.host, inputEnvironment(machine, inputs), folder.path);
    return { host, runners, versionControls: this.versionControls, live, prior };
  }

  /** Hold on to a run for as long as it works, so `end` can stop it. */
  private track(id: string, ending: Promise<RunEnd>, live: LiveRun): ActiveRun {
    const finished = ending.finally(() => this.working.delete(id));
    allowUnheard(finished);
    this.working.set(id, {
      async stop() {
        await Promise.allSettled([live.stop(), finished]);
      },
    });
    return { id, finished };
  }
}

/** A run with a station working. */
interface WorkingRun {
  /** Stop the run where it is. Resolves once its processes have exited and it saves nothing more. */
  stop(): Promise<void>;
}

/** Keep a rejection nobody waits for from ending the host's process. Whoever does wait still gets the error. */
function allowUnheard(promise: Promise<unknown>): void {
  promise.catch(() => {});
}

/** What a run is driven through. */
interface Wiring {
  readonly host: Host;
  readonly runners: RunnerTable;
  readonly versionControls: VersionControlTable;
  readonly live: LiveRun;
  /** The problem this retry is repeating, cleared once the step succeeds. */
  prior: RunProblem | undefined;
}

/** A station the run is about to enter. */
interface Visit {
  /** The run as it was before the visit. */
  readonly run: RunSnapshot;
  readonly station: string;
  /** The session the visit continues, or `undefined` when it starts a new one. */
  readonly resume: Resume | undefined;
}

/** An earlier runner session, and the message that continues it. */
interface Resume {
  readonly session: SessionRef;
  readonly message: string;
}

/** What went wrong in the current station, before it is carried on under the station's name. */
type StationFailure = Omit<CarriedFailure, "station">;

/** A run whose current station's session has reported. */
type ReportedRun = RunSnapshot & { readonly session: SessionRef; readonly result: StationResult };

function isReported(run: RunSnapshot): run is ReportedRun {
  return run.session !== undefined && run.result !== undefined;
}

/** The visit that starts a new run: its machine's start station, with every station still pending. */
function firstVisit(
  id: string,
  { machine, inputs, folder }: Pick<StartRequest, "machine" | "inputs" | "folder">,
  owner: RunOwner,
): Visit {
  const run: RunSnapshot = {
    id,
    owner,
    machine: structuredClone(machine),
    inputs: { ...inputs },
    folder,
    status: "running",
    current: machine.start,
    enteredAt: undefined,
    entry: { rerun: false, message: undefined },
    stations: Object.fromEntries(Object.keys(machine.stations).map((name) => [name, "pending"])),
    visits: {},
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: undefined,
    result: undefined,
    hookFailures: {},
    parts: {},
    outcome: undefined,
    session: undefined,
    denied: {},
  };
  return { run, station: machine.start, resume: undefined };
}

/** Where the current station's fail transition takes the run. A missing one means the same session (ADR-0020). */
function visitAfterFailure(run: ReportedRun, failure: StationFailure): Visit {
  const carried: CarriedFailure = { station: run.current, ...failure };
  const failed = withFailure(run, carried);
  const next = stationNamed(run.machine, run.current).next.fail ?? RESUME;
  if (next !== RESUME) return { run: failed, station: next, resume: undefined };
  return { run: failed, station: run.current, resume: { session: run.session, message: failureBlock(carried) } };
}

/** The halted snapshot with the question and answer stored under the station that asked, and its question cleared. */
function withAnswer(run: RunSnapshot, answer: string): RunSnapshot {
  const name = run.current;
  const answered: AnsweredQuestion = { question: run.question ?? "", answer };
  return {
    ...run,
    answers: { ...run.answers, [name]: [...(run.answers[name] ?? []), answered] },
    question: undefined,
  };
}

/** The halted snapshot running again, with the user's answer about its failed validators making the station's outcome a fail. */
function withFailedValidatorsAnswered(run: RunSnapshot, session: SessionRef, answer: string): ReportedRun {
  return {
    ...withPartState(withStationState(run, "running"), isExitHook, "pending"),
    status: "running",
    session,
    question: undefined,
    haltedOn: [],
    result: { outcome: "fail", reason: "", question: undefined, validators: run.haltedOn, answer },
  };
}

/** The snapshot with the message its session still has to get, or none once the session has it. */
function withMessage(run: RunSnapshot, message: string | undefined): RunSnapshot {
  return { ...run, entry: { rerun: run.entry.rerun, message } };
}

function withStationState<R extends RunSnapshot>(run: R, state: StationState): R {
  return { ...run, stations: { ...run.stations, [run.current]: state } };
}

/** The snapshot with its current station failed, and what went wrong carried on. */
function withFailure(run: RunSnapshot, carried: CarriedFailure): RunSnapshot {
  return { ...withStationState(run, "fail"), carried };
}

/** The snapshot ended by the user. A station that was running or paused counts as stopped too. */
function stoppedSnapshot(run: RunSnapshot): RunSnapshot {
  const state = run.stations[run.current];
  const cutOff = isCutOff({ state });
  return {
    ...(cutOff ? withPartState(withStationState(run, "stopped"), isCutOff, "stopped") : run),
    status: "ended",
    outcome: "stopped",
    question: undefined,
    problem: undefined,
  };
}

function stoppedEnd(run: RunSnapshot): RunEnd {
  return { outcome: "stopped", station: run.current, question: undefined };
}

/** Enter a station, and drive the run on from there until it ends, halts, pauses or is stopped. */
async function visitStation(visit: Visit, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live.stopped) return stoppedEnd(visit.run);
  if (atVisitLimit(visit)) return endAtVisitLimit(visit, wiring);
  const entered = await enter(visit, wiring);
  if (entered === undefined) return stoppedEnd(visit.run);
  return runFromEnter(entered, 0, wiring);
}

/** Run the station's enter hooks from `startPosition`, then let its session work. */
async function runFromEnter(run: RunSnapshot, startPosition: number, wiring: Wiring): Promise<RunEnd> {
  const hooked = await runHooks(run, { moment: "enter", outcome: undefined, startPosition }, wiring);
  return hooked.stoppedAt ?? work(hooked.run, wiring);
}

/** Let the station the run has entered do its work, and drive the run on from there. */
async function work(run: RunSnapshot, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live.stopped) return stoppedEnd(run);
  const running = withPartState(run, isSession, "running");
  await record(running, wiring.host);
  if (wiring.live.stopped) return stoppedEnd(running);
  const { session, entry } = running;
  if (session === undefined || entry.message === undefined) return startSession(running, wiring);
  return continueSession(running, { session, message: entry.message }, wiring);
}

/** What a session that died is told when it is resumed. */
const GO_ON = "Continue where you left off and finish reporting your outcome.";

/** Why a recovered station with no recorded session cannot be resumed by a plain retry. */
const NO_SESSION_PROBLEM =
  "The station stopped before its session was recorded, so there is no session to resume. Starting over will run it in a new session.";

/** The paused snapshot running again, set to repeat the step that broke or to start the station over in a new session. */
function retriedSnapshot(run: RunSnapshot, { step }: RunProblem, startOver: boolean): RunSnapshot {
  const retried: RunSnapshot = { ...withStationState(run, "running"), status: "running", problem: undefined };
  if (startOver) {
    return {
      ...withMessage(retried, undefined),
      parts: partsOnEntry(run, run.current),
      session: undefined,
      result: undefined,
      hookFailures: withoutStationHookFailures(run.hookFailures, run.current),
    };
  }
  if (step === "validators") return withPartState(retried, isValidator, "pending");
  if (step === "start") return withPartState(retried, isSession, "pending");
  return step === "session" ? withMessage(retried, GO_ON) : retried;
}

/** The step of a station's visit to repeat, and its harness hook when it is one. */
type VisitStep = Pick<RunProblem, "step" | "hook">;

/** Repeat the step a run broke on or was killed in, and drive the run on from there. */
async function repeatStep(run: RunSnapshot, { step, hook }: VisitStep, wiring: Wiring): Promise<RunEnd> {
  if (step === "resume" && run.session === undefined) {
    return pause(run, { step: "resume", printed: NO_SESSION_PROBLEM }, wiring);
  }
  if (hook?.moment === "enter") return runFromEnter(run, hook.position, wiring);
  if (hook?.moment === "report" && isReported(run)) return runFromReport(run, hook.position, wiring);
  if (hook?.moment === "exit" && isReported(run)) return runFromExit(run, hook.position, wiring);
  if (step === "validators" && run.session !== undefined) return validate(run, run.session, wiring);
  if (isReported(run) && visitFinished(run)) return followOutcome(run, wiring);
  return work(run, wiring);
}

/** Where a killed station carries on from (ADR-0008). */
interface Recovery {
  /** The stored run, ready to carry on. */
  readonly run: RunSnapshot;
  /** The first part that still has to run. `undefined` when every part has. */
  readonly unfinished: StationPart | undefined;
  /** The step that runs the unfinished part. */
  readonly step: VisitStep;
  /** Whether a session may have worked whose id was never recorded, so that only starting over can run the station. */
  readonly sessionLost: boolean;
}

function recoveryOf(stored: RunSnapshot): Recovery {
  const run = withValidatorsSettled(stored);
  const parts = currentParts(run);
  const unfinished = parts.find(isUnfinished);
  const inSession = unfinished?.kind === "session";
  const interrupted = inSession && run.session !== undefined && run.entry.message === undefined;
  return {
    run: interrupted ? withMessage(run, GO_ON) : run,
    unfinished,
    step: stepOf(run, unfinished),
    sessionLost: inSession && run.session === undefined && unfinished?.state !== "pending",
  };
}

function stepOf(run: RunSnapshot, unfinished: StationPart | undefined): VisitStep {
  if (unfinished?.kind === "hook") {
    const { name, moment, position } = unfinished;
    return { step: "hook", hook: { name, moment, position } };
  }
  if (unfinished?.kind === "validator") return { step: "validators" };
  return { step: run.session === undefined ? "start" : "resume" };
}

/** Saves a station's run once, as soon as its runner tells which session it works in (ADR-0008). */
interface SessionNotice {
  /** Takes the session's id from the runner. */
  readonly onSession: (sessionId: string) => void;
  /** Resolves to the run as last saved, once no save is under way. Rejects when the save failed, unless the run was stopped. */
  saved(): Promise<RunSnapshot>;
}

/** Listen for the station's session. `started` gives the run to save for an id, or `undefined` when the id is not the station's. */
function sessionNotice(
  run: RunSnapshot,
  started: (sessionId: string) => RunSnapshot | undefined,
  { host, live }: Wiring,
): SessionNotice {
  let recorded: RunSnapshot | undefined;
  let saving: Promise<void> = Promise.resolve();
  return {
    onSession(sessionId) {
      if (recorded !== undefined || live.stopped) return;
      recorded = started(sessionId);
      if (recorded === undefined) return;
      saving = record(recorded, host);
      allowUnheard(saving);
    },
    async saved() {
      try {
        await saving;
      } catch (error) {
        if (!live.stopped) throw error;
      }
      return recorded ?? run;
    },
  };
}

/** Send a message into an earlier session of the current station, and act on its report. */
async function continueSession(run: RunSnapshot, { session, message }: Resume, wiring: Wiring): Promise<RunEnd> {
  const name = run.current;
  const notice = sessionNotice(run, (id) => (id === session.id ? withMessage(run, undefined) : undefined), wiring);
  let report: StationReport;
  try {
    report = await runnerNamed(session.runner, wiring).resume({
      sessionId: session.id,
      prompt: message,
      model: session.model,
      allow: stationNamed(run.machine, name).allow ?? [],
      commands: commandsFor(run, briefsFor(run, wiring)),
      agentHooks: agentHooksFor(run),
      onSession: notice.onSession,
    });
  } catch (error) {
    await Promise.allSettled([notice.saved()]);
    return pauseOnError({ run, step: "resume", error, runsOn: session }, wiring);
  }
  const recorded = await notice.saved();
  if (report.sessionId !== session.id) {
    const printed = `Station "${name}" asked to resume session "${session.id}" but the runner reported "${report.sessionId}"`;
    return pause(run, { step: "resume", printed }, wiring);
  }
  wiring.prior = undefined;
  return follow(recorded, report, session, wiring);
}

/** Run the current station in a new session, on its rerun settings when it failed before, and act on its report. */
async function startSession(run: RunSnapshot, wiring: Wiring): Promise<RunEnd> {
  const station = stationNamed(run.machine, run.current);
  const { rerun } = run.entry;
  const runner = (rerun ? station.rerunRunner : undefined) ?? station.runner;
  const model = (rerun ? station.rerunModel : undefined) ?? station.model;

  const notice = sessionNotice(run, (id) => ({ ...run, session: { id, runner, model } }), wiring);
  let report: StationReport;
  try {
    const briefs = briefsFor(run, wiring);
    const sessionRunner = runnerNamed(runner, wiring);
    report = await sessionRunner.run({
      prompt: stationPrompt(run, briefs, sessionRunner.skillCall(station.skill)),
      model,
      allow: station.allow ?? [],
      commands: commandsFor(run, briefs),
      agentHooks: agentHooksFor(run),
      onSession: notice.onSession,
    });
  } catch (error) {
    await Promise.allSettled([notice.saved()]);
    return pauseOnError({ run, step: "start", error, runsOn: { runner, model } }, wiring);
  }
  const recorded = await notice.saved();
  wiring.prior = undefined;
  return follow(recorded, report, { id: report.sessionId, runner, model }, wiring);
}

/** Take the current station's report to its report hooks, validators, exit hooks and next step. */
async function follow(run: RunSnapshot, report: StationReport, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live.stopped) return stoppedEnd(run);
  const result: StationResult = {
    outcome: report.result,
    reason: report.reason,
    question: report.question,
    validators: [],
    answer: undefined,
  };
  const denied = deniedAfter(run, report.denied);
  const reported: ReportedRun = { ...withPartState(run, isSession, report.result), session, denied, result };
  await record(reported, wiring.host);
  return runFromReport(reported, 0, wiring);
}

/** Run the station's report hooks from `startPosition`, then validators or exit hooks. */
async function runFromReport(reported: ReportedRun, startPosition: number, wiring: Wiring): Promise<RunEnd> {
  const { outcome } = reported.result;
  const { run, stoppedAt } = await runHooks(reported, { moment: "report", outcome, startPosition }, wiring);
  if (stoppedAt !== undefined) return stoppedAt;
  if (outcome === "pass") return validate(run, run.session, wiring);
  return runFromExit(withPartState(run, isValidator, "skipped"), 0, wiring);
}

/** The run's denied calls, with those of the current station's latest visit added under its name. */
function deniedAfter(run: RunSnapshot, added: readonly DeniedCall[]): RunSnapshot["denied"] {
  if (added.length === 0) return run.denied;
  return { ...run.denied, [run.current]: distinctCalls([...(run.denied[run.current] ?? []), ...added]) };
}

/** Judge the current station's pass, and take the run where its validators send it. */
async function validate(run: RunSnapshot, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live.stopped) return stoppedEnd(run);
  const { host, versionControls } = wiring;
  const { onValidatorFail } = stationNamed(run.machine, run.current);
  let current = withPartState(run, isValidator, onValidatorFail === "yolo" ? "skipped" : "pending");
  const { failures, problem } = await runValidators({
    machine: run.machine,
    station: run.current,
    host,
    versionControls,
    onProgress: async ({ position, state }) => {
      if (wiring.live.stopped) return;
      current = withValidatorState(current, position, state);
      await record(current, host);
    },
  });
  if (problem !== undefined) return pause(current, { step: "validators", printed: problem }, wiring);
  if (wiring.live.stopped) return stoppedEnd(current);
  wiring.prior = undefined;
  const outcome = outcomeAfter(failures, onValidatorFail);
  const result: StationResult = {
    outcome,
    reason: run.result?.reason ?? "",
    question: outcome === "halt" ? validatorQuestion(run.current, failures) : undefined,
    validators: failures,
    answer: undefined,
  };
  return runFromExit({ ...current, session, result }, 0, wiring);
}

/** What a station's validators make of its pass. */
function outcomeAfter(
  failures: readonly ValidatorFailure[],
  onValidatorFail: StationDefinition["onValidatorFail"],
): Outcome {
  if (failures.length === 0) return "pass";
  return onValidatorFail === "halt" ? "halt" : "fail";
}

/** Run the station's exit hooks from `startPosition`, then follow the final outcome. */
async function runFromExit(reported: ReportedRun, startPosition: number, wiring: Wiring): Promise<RunEnd> {
  const { outcome } = reported.result;
  const { run, stoppedAt } = await runHooks(reported, { moment: "exit", outcome, startPosition }, wiring);
  return stoppedAt ?? followOutcome(run, wiring);
}

/** Take the run where the current station's final outcome sends it. */
async function followOutcome(run: ReportedRun, wiring: Wiring): Promise<RunEnd> {
  const { outcome, question, reason, validators } = run.result;
  if (outcome === "pass") return followPass(run, wiring);
  if (outcome === "fail") return followFail(run, wiring);
  return halt({ ...withStationState(run, "halt"), haltedOn: validators }, question ?? reason, wiring);
}

/** Take the current station's pass to the next station, or the end of the run when there is none. */
async function followPass(run: ReportedRun, wiring: Wiring): Promise<RunEnd> {
  const next = stationNamed(run.machine, run.current).next.pass;
  if (next === undefined) return end(run, "pass", undefined, wiring);
  const passed: RunSnapshot = { ...withStationState(run, "pass"), carried: undefined, result: undefined };
  return visitStation({ run: passed, station: next, resume: undefined }, wiring);
}

/** Follow the current station's fail transition. With none, a fail the session itself reported ends the run (ADR-0020). */
async function followFail(run: ReportedRun, wiring: Wiring): Promise<RunEnd> {
  const { reason, validators, answer } = run.result;
  const byValidators = validators.length > 0;
  const failure: StationFailure = { reason: byValidators ? undefined : reason, validators, answer };
  if (!byValidators && stationNamed(run.machine, run.current).next.fail === undefined) {
    return end(withFailure(run, { station: run.current, ...failure }), "fail", undefined, wiring);
  }
  return visitStation(visitAfterFailure(run, failure), wiring);
}

/** One moment of the current station's visit, and the place in the station's hook list to start from. */
interface HookStart {
  readonly moment: HookMoment;
  readonly outcome: Outcome | undefined;
  readonly startPosition: number;
}

/** The run after a moment's hooks, and where it stopped when a failed hook or the user stopped it there. */
interface HookedRun<R extends RunSnapshot> {
  readonly run: R;
  readonly stoppedAt: RunEnd | undefined;
}

/** Run the current station's harness hooks that are due, one at a time, until one of them stops the run. */
async function runHooks<R extends RunSnapshot>(
  run: R,
  { moment, outcome, startPosition }: HookStart,
  wiring: Wiring,
): Promise<HookedRun<R>> {
  const resumes = run.session !== undefined && run.entry.message !== undefined;
  const occasion: HookOccasion = { station: run.current, moment, outcome, resumes };
  const due = dueHooks(run.machine, occasion);
  let current = run;
  for (const listed of hooksAt(run.machine, run.current, moment)) {
    if (listed.position < startPosition) continue;
    const isListed = isHookAt(listed.position);
    const hook = due.find(({ position }) => position === listed.position);
    if (hook === undefined) {
      current = withPartState(current, isListed, "skipped");
      continue;
    }
    if (wiring.live.stopped) return { run: current, stoppedAt: stoppedEnd(current) };
    current = withPartState(current, isListed, "running");
    await record(current, wiring.host);
    const printed = await runHook(hook, occasion, wiring.host);
    if (wiring.live.stopped) return { run: current, stoppedAt: stoppedEnd(current) };
    if (printed !== undefined && hook.onFail === "halt") {
      const stoppedAt = await pause(current, { step: "hook", printed, hook: listed }, wiring);
      return { run: current, stoppedAt };
    }
    wiring.prior = undefined;
    current =
      printed === undefined
        ? withPartState(current, isListed, "pass")
        : withIgnoredHookFailure(withPartState(current, isListed, "fail"), { hook: listed.name, printed });
    await record(current, wiring.host);
  }
  return { run: current, stoppedAt: undefined };
}

function withIgnoredHookFailure<R extends RunSnapshot>(run: R, failure: IgnoredHookFailure): R {
  const existing = run.hookFailures[run.current] ?? [];
  return { ...run, hookFailures: { ...run.hookFailures, [run.current]: [...existing, failure] } };
}

function withoutStationHookFailures(
  hookFailures: RunSnapshot["hookFailures"],
  station: string,
): RunSnapshot["hookFailures"] {
  return Object.fromEntries(Object.entries(hookFailures).filter(([name]) => name !== station));
}

/** A session that gave no report, and the step to blame unless the session had already got going. */
interface BrokenSession {
  readonly run: RunSnapshot;
  readonly step: "start" | "resume";
  readonly error: unknown;
  readonly runsOn: Omit<SessionRef, "id">;
}

/** Pause because a session gave no report. One that died is kept in the snapshot, so a retry can resume it. */
function pauseOnError({ run, step, error, runsOn }: BrokenSession, wiring: Wiring): Promise<RunEnd> {
  const printed = printedOf(error);
  if (!(error instanceof SessionDiedError)) return pause(run, { step, printed }, wiring);
  const session: SessionRef = { id: error.sessionId, runner: runsOn.runner, model: runsOn.model };
  return pause({ ...run, session, denied: deniedAfter(run, error.denied) }, { step: "session", printed }, wiring);
}

/** What broke in the current station, before it is counted against the problem a retry is repeating. */
type Breakage = Omit<RunProblem, "station" | "timesInARow">;

/** Pause in the current station until the problem is fixed and retried. */
function pause(run: RunSnapshot, breakage: Breakage, wiring: Wiring): Promise<RunEnd> {
  const { prior } = wiring;
  const repeats =
    prior?.station === run.current &&
    prior.step === breakage.step &&
    prior.hook?.position === breakage.hook?.position;
  const problem: RunProblem = {
    station: run.current,
    ...breakage,
    timesInARow: repeats ? prior.timesInARow + 1 : 1,
  };
  const paused: RunSnapshot = {
    ...withPausedPart(withStationState(run, "paused"), breakage),
    status: "paused",
    problem,
    question: undefined,
  };
  return stopMoving(paused, "paused", wiring);
}

/** What a runner error printed, or its message when nothing was printed. */
function printedOf(error: unknown): string {
  if ((error instanceof SessionFailedError || error instanceof SessionDiedError) && error.printed !== "") {
    return error.printed;
  }
  return messageOf(error);
}

/** Stop in the current station until the user answers. */
function halt(run: RunSnapshot, question: string, wiring: Wiring): Promise<RunEnd> {
  return stopMoving({ ...run, status: "halted", question }, "halt", wiring);
}

function validatorQuestion(station: string, failures: readonly ValidatorFailure[]): string {
  const failed = failures.map((failure) => failure.validator).join(", ");
  return `Station "${station}" passed, but these validators failed: ${failed}. How should this be fixed?`;
}

/** What judges the current station, as its session is told before it works. */
function briefsFor(run: RunSnapshot, { host, versionControls }: Wiring): readonly ValidatorBrief[] {
  return validatorBriefs({ machine: run.machine, station: run.current, host, versionControls });
}

/** The shell commands the current station's session must be able to run (ADR-0009). */
function commandsFor(run: RunSnapshot, briefs: readonly ValidatorBrief[]): string[] {
  const carried = run.carried?.validators ?? [];
  return [...new Set([...briefs, ...carried].flatMap(({ commands }) => commands))];
}

/** The agent hooks the current station's session runs with, in the order the station lists them. */
function agentHooksFor(run: RunSnapshot): AgentHook[] {
  const listed = stationNamed(run.machine, run.current).agentHooks ?? [];
  return listed.map((name) => agentHookNamed(run.machine, name));
}

/** The machine's agent hook with this name. Throws `UnknownAgentHookError` when it defines none. */
function agentHookNamed({ agentHooks = {} }: StateMachine, name: string): AgentHook {
  const hook = Object.hasOwn(agentHooks, name) ? agentHooks[name] : undefined;
  if (hook === undefined) throw new UnknownAgentHookError(name);
  return hook;
}

/** Enter the visit's station, and save and show the run there, unless the run was stopped meanwhile. */
async function enter(
  visit: Visit,
  { host, live }: Pick<Wiring, "host" | "live">,
  save = record,
): Promise<RunSnapshot | undefined> {
  const now = await host.now();
  if (live.stopped) return undefined;
  const entered = enteredSnapshot(visit, now);
  await save(entered, host);
  return entered;
}

/** The snapshot with the visit's station current, running and counted as one more visit. */
function enteredSnapshot({ run, station, resume }: Visit, enteredAt: number): RunSnapshot {
  const rerun = run.stations[station] === "fail" || (resume !== undefined && run.entry.rerun);
  return {
    ...run,
    status: "running",
    current: station,
    enteredAt,
    entry: { rerun, message: resume?.message },
    result: undefined,
    hookFailures: withoutStationHookFailures(run.hookFailures, station),
    parts: partsOnEntry(run, station),
    stations: { ...run.stations, [station]: "running" },
    visits: { ...run.visits, [station]: (run.visits[station] ?? 0) + 1 },
    session: resume?.session,
  };
}

/** The run's parts as it enters a station, with every configured part of that visit pending, in the order they run. */
function partsOnEntry({ machine, parts }: RunSnapshot, station: string): RunSnapshot["parts"] {
  const hooks = (moment: HookMoment): StationPart[] =>
    hooksAt(machine, station, moment).map((hook) => ({ kind: "hook", ...hook, state: "pending" }));
  const validators = (stationNamed(machine, station).validators ?? []).map(
    (name): StationPart => ({ kind: "validator", name, state: "pending" }),
  );
  const session: StationPart = { kind: "session", state: "pending" };
  return { ...parts, [station]: [...hooks("enter"), session, ...hooks("report"), ...validators, ...hooks("exit")] };
}

/** Every harness hook a station lists for one moment, whether or not it is due. */
function hooksAt(machine: StateMachine, station: string, moment: HookMoment): BrokenHook[] {
  return (stationNamed(machine, station).harnessHooks ?? []).flatMap((entry, position) => {
    const { name } = overrideOf(entry);
    return machine.harnessHooks?.[name]?.on === moment ? [{ name, moment, position }] : [];
  });
}

/** The parts of the current station's visit. Empty before the run has entered it. */
function currentParts(run: RunSnapshot): readonly StationPart[] {
  return run.parts[run.current] ?? [];
}

/** The run with this state on every part of the current station's visit that `matches`. */
function withPartState<R extends RunSnapshot>(run: R, matches: (part: StationPart) => boolean, state: PartState): R {
  const updated = currentParts(run).map((part) => (matches(part) ? { ...part, state } : part));
  return { ...run, parts: { ...run.parts, [run.current]: updated } };
}

function withValidatorState(run: RunSnapshot, position: number, state: PartState): RunSnapshot {
  const validator = currentParts(run).filter(isValidator)[position];
  return withPartState(run, (part) => part === validator, state);
}

function isSession({ kind }: StationPart): boolean {
  return kind === "session";
}

function isValidator({ kind }: StationPart): boolean {
  return kind === "validator";
}

function isExitHook(part: StationPart): boolean {
  return part.kind === "hook" && part.moment === "exit";
}

/** Matches the harness hook at this place in the station's `harnessHooks` list. */
function isHookAt(position: number): (part: StationPart) => boolean {
  return (part) => part.kind === "hook" && part.position === position;
}

/** Whether ending the run cuts a station or part in this state off. */
function isCutOff({ state }: { readonly state: PartState | undefined }): boolean {
  return state === "running" || state === "paused";
}

/** Whether a part still has to run. A part is paused in a running run only until its retry gets to it. */
function isUnfinished({ state }: StationPart): boolean {
  return state === "pending" || state === "running" || state === "paused";
}

/** Whether every part of the current station's visit has run. */
function visitFinished(run: RunSnapshot): boolean {
  return !currentParts(run).some(isUnfinished);
}

/**
 * A killed run with its validators in line with what the session reported. They
 * are skipped unless it passed, and all pending again when one failed but the
 * host died before the station's result said so.
 */
function withValidatorsSettled(run: RunSnapshot): RunSnapshot {
  if (run.result === undefined) return run;
  const validators = currentParts(run).filter(isValidator);
  const unfinished = validators.some(isUnfinished);
  if (run.result.outcome !== "pass") return unfinished ? withPartState(run, isValidator, "skipped") : run;
  const failed = validators.some(({ state }) => state === "fail");
  return failed && !unfinished ? withPartState(run, isValidator, "pending") : run;
}

/** The run with the part that broke paused. Nothing is paused when every part has run. */
function withPausedPart(run: RunSnapshot, { step, hook }: VisitStep): RunSnapshot {
  if (visitFinished(run)) return run;
  if (hook !== undefined) return withPartState(run, isHookAt(hook.position), "paused");
  if (step === "validators") return withPartState(run, (part) => isValidator(part) && part.state === "running", "paused");
  return withPartState(run, isSession, "paused");
}

function visitLimit(machine: StateMachine, name: string): number {
  return stationNamed(machine, name).visitLimit ?? machine.defaultVisitLimit;
}

function atVisitLimit({ run, station }: Visit): boolean {
  return (run.visits[station] ?? 0) >= visitLimit(run.machine, station);
}

function endAtVisitLimit({ run, station }: Visit, wiring: Wiring): Promise<RunEnd> {
  const stopped: RunSnapshot = { ...run, current: station, session: undefined };
  const question = `Station "${station}" reached its visit limit of ${visitLimit(run.machine, station)}`;
  return end(stopped, "halt", question, wiring);
}

/** End the run in its current station. It takes no further answer. */
function end(run: RunSnapshot, outcome: Outcome, question: string | undefined, wiring: Wiring): Promise<RunEnd> {
  return stopMoving({ ...withStationState(run, outcome), status: "ended", outcome, question }, outcome, wiring);
}

/** Save and report where the run came to a stop, unless the user stopped it before it got there. */
async function stopMoving(run: RunSnapshot, outcome: RunEnd["outcome"], { host, live }: Wiring): Promise<RunEnd> {
  if (live.stopped) return stoppedEnd(run);
  await record(run, host);
  return { outcome, station: run.current, question: run.question };
}

/** Save a transition and show it. */
async function record(run: RunSnapshot, host: Host): Promise<void> {
  await host.saveSnapshot(run);
  await show(run, host);
}

/** Save and show a new run, or refuse it when another session's run got into the folder first. */
async function recordNew(run: RunSnapshot, host: Host): Promise<void> {
  if (!(await host.becomeOwner(run, undefined))) {
    const unfinished = await host.loadUnfinished();
    throw new RunOwnedElsewhereError(unfinished?.id ?? run.id);
  }
  await show(run, host);
}

/**
 * Show where a saved run stands. An update that fails does not stop the run,
 * since the saved snapshot is the record and the update only a view of it.
 */
async function show(run: RunSnapshot, host: Host): Promise<void> {
  try {
    await host.sendProgress(run);
  } catch {}
}

function runnerNamed(name: string, wiring: Wiring): Runner {
  const factory = wiring.runners[name];
  if (factory === undefined) throw new UnknownRunnerError(name);
  return factory(wiring.host);
}

/** Refuse a run whose machine, inputs and tables do not fit together. */
function requireStartable(
  { machine, inputs, runners }: StartRequest,
  versionControls: VersionControlTable,
): void {
  requireRunners(machine, runners);
  requireStations(machine);
  requireValidators(machine);
  requireAgentHooks(machine);
  requireHarnessHooks(machine);
  requireVersionControls(machine, versionControls);
  requireInputNames(machine);
  requireInputs(machine, inputs);
}

function requireRunners(machine: StateMachine, runners: RunnerTable): void {
  for (const station of Object.values(machine.stations)) {
    for (const name of [station.runner, station.rerunRunner]) {
      if (name !== undefined && !Object.hasOwn(runners, name)) throw new UnknownRunnerError(name);
    }
  }
}

function requireStations(machine: StateMachine): void {
  const named = [machine.start];
  for (const station of Object.values(machine.stations)) {
    const fail = station.next.fail === RESUME ? undefined : station.next.fail;
    named.push(...[station.next.pass, fail].filter((name) => name !== undefined));
  }
  for (const name of named) {
    if (!Object.hasOwn(machine.stations, name)) throw new UnknownStationError(name);
  }
}

function requireValidators(machine: StateMachine): void {
  for (const station of Object.values(machine.stations)) {
    for (const name of station.validators ?? []) {
      if (!Object.hasOwn(machine.validators, name)) throw new UnknownValidatorError(name);
    }
  }
}

function requireAgentHooks(machine: StateMachine): void {
  for (const station of Object.values(machine.stations)) {
    for (const name of station.agentHooks ?? []) agentHookNamed(machine, name);
  }
}

/** Refuse a machine whose input names do not each give an environment variable of their own (ADR-0025). */
function requireInputNames(machine: StateMachine): void {
  const declared = Object.keys(machine.inputs);
  for (const name of declared) {
    if (!INPUT_NAME_PATTERN.test(name)) throw new InvalidInputNameError(name);
  }
  const [clash] = findInputClashes(declared);
  if (clash !== undefined) throw new InputNameClashError(clash.inputs, clash.variable);
}

function requireInputs(machine: StateMachine, inputs: Readonly<Record<string, string>>): void {
  for (const [name, declaration] of Object.entries(machine.inputs)) {
    if (declaration.required && !Object.hasOwn(inputs, name)) throw new MissingInputError(name);
  }
  for (const name of Object.keys(inputs)) {
    if (!Object.hasOwn(machine.inputs, name)) throw new UnknownInputError(name);
  }
}
