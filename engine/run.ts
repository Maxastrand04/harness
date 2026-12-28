import type { Host, ProcessEnvironment } from "../host/host.ts";
import { finish } from "../host/process.ts";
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
import { RunInProgressError } from "./errors/run-in-progress.ts";
import { UnknownAgentHookError } from "./errors/unknown-agent-hook.ts";
import { UnknownHarnessHookError } from "./errors/unknown-harness-hook.ts";
import { UnknownInputError } from "./errors/unknown-input.ts";
import { UnknownRunnerError } from "./errors/unknown-runner.ts";
import { UnknownStationError } from "./errors/unknown-station.ts";
import { UnknownValidatorError } from "./errors/unknown-validator.ts";
import { INPUT_NAME_PATTERN, findInputClashes, inputEnvironment } from "./inputs.ts";
import { LiveRun } from "./live.ts";
import { messageOf } from "./message.ts";
import { RESUME, stationNamed } from "./machine.ts";
import type { AgentHook, HarnessHook, HookMoment, Outcome, StateMachine } from "./machine.ts";
import { failureBlock, stationPrompt } from "./prompt.ts";
import type {
  AnsweredQuestion,
  BrokenHook,
  CarriedFailure,
  IgnoredHookFailure,
  ProblemStep,
  RunOutcome,
  RunProblem,
  RunSnapshot,
  SessionRef,
  StationResult,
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
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
}

/** What `Engine.answer` needs to continue a halted run. */
export interface AnswerRequest {
  /** The id of the halted run. */
  readonly id: string;
  /** The user's answer to the halted station's question. */
  readonly answer: string;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
}

/** What `Engine.retry` needs to continue a paused run. */
export interface RetryRequest {
  /** The id of the paused run. */
  readonly id: string;
  /**
   * `false` repeats the step that broke. `true` runs the station again in a new
   * session, which may redo work, so pass it only once the user has agreed (ADR-0008).
   */
  readonly startOver: boolean;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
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
  /** Settles once the latest `start`, `answer`, `retry` or `end` is done. */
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
   * Start a run of a state machine in the host's project folder. Call it for
   * every new run. Saves the run's first snapshot, then drives the run on in
   * the background, saving and sending progress at every transition.
   *
   * @param request The machine, its inputs and the runner table.
   * @returns The run's id and a promise of where the run stops, while its first station still works.
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {RunInProgressError} The project folder has a run that has not ended. It holds that run's id.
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
      const unfinished = await this.host.loadUnfinished();
      if (unfinished !== undefined) throw new RunInProgressError(unfinished.id);
      return this.launch(firstVisit(crypto.randomUUID(), request), request.runners);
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
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {UnknownVersionControlError} A CI validator of the machine names a module the engine was not given.
   */
  async answer(request: AnswerRequest): Promise<ActiveRun> {
    return this.inTurn(async () => {
      if (this.working.has(request.id)) throw new NoHaltedRunError(request.id);
      const run = await this.host.loadSnapshot(request.id);
      if (run?.status !== "halted" || run.session === undefined) throw new NoHaltedRunError(request.id);
      requireRunners(run.machine, request.runners);
      requireVersionControls(run.machine, this.versionControls);

      if (run.haltedOn.length === 0) {
        const visit: Visit = {
          run: withAnswer(run, request.answer),
          station: run.current,
          resume: { session: run.session, message: request.answer },
        };
        return this.launch(visit, request.runners);
      }

      const wiring = this.wiringFor(run, request.runners, undefined);
      const result: StationResult = {
        outcome: "fail",
        reason: "",
        question: undefined,
        validators: run.haltedOn,
        answer: request.answer,
      };
      const answered: RunSnapshot = {
        ...run,
        status: "running",
        stations: { ...run.stations, [run.current]: "running" },
        question: undefined,
        haltedOn: [],
        result,
      };
      await record(answered, wiring.host);
      return this.track(run.id, runFromExit(answered, result, run.session, 0, wiring), wiring.live);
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
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {UnknownVersionControlError} A CI validator of the machine names a module the engine was not given.
   */
  async retry(request: RetryRequest): Promise<ActiveRun> {
    return this.inTurn(async () => {
      if (this.working.has(request.id)) throw new NoPausedRunError(request.id);
      const run = await this.host.loadSnapshot(request.id);
      if (run?.status !== "paused" || run.problem === undefined) throw new NoPausedRunError(request.id);
      requireRunners(run.machine, request.runners);
      requireVersionControls(run.machine, this.versionControls);

      const wiring = this.wiringFor(run, request.runners, run.problem);
      const retried = retriedSnapshot(run, run.problem, request.startOver);
      await record(retried, wiring.host);
      return this.track(run.id, repeatStep(retried, run.problem, request.startOver, wiring), wiring.live);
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
   */
  async end(id: string): Promise<void> {
    return this.inTurn(async () => {
      await this.working.get(id)?.stop();
      const run = await this.host.loadSnapshot(id);
      if (run === undefined || run.status === "ended") throw new NoUnfinishedRunError(id);
      await record(stoppedSnapshot(run), this.host);
    });
  }

  /** Let one `start`, `answer`, `retry` or `end` through at a time, so each one sees the runs as the one before it left them. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.lastTurn.then(work);
    this.lastTurn = turn.catch(() => {});
    return turn;
  }

  /** Save the visit's first snapshot, then leave its station working in the background. */
  private async launch(visit: Visit, runners: RunnerTable): Promise<ActiveRun> {
    const { id } = visit.run;
    const wiring = this.wiringFor(visit.run, runners, undefined);
    if (atVisitLimit(visit)) return { id, finished: Promise.resolve(await endAtVisitLimit(visit, wiring)) };

    const entered = await enter(visit, wiring);
    if (entered === undefined) return { id, finished: Promise.resolve(stoppedEnd(visit.run)) };
    return this.track(id, runFromEnter(entered, 0, wiring), wiring.live);
  }

  /** What the run is driven through from here on, with a live run of its own. */
  private wiringFor({ machine, inputs }: RunSnapshot, runners: RunnerTable, prior: RunProblem | undefined): Wiring {
    const live = new LiveRun();
    const host = live.viewOf(this.host, inputEnvironment(machine, inputs));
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

/** The visit that starts a new run: its machine's start station, with every station still pending. */
function firstVisit(id: string, { machine, inputs }: Pick<StartRequest, "machine" | "inputs">): Visit {
  const run: RunSnapshot = {
    id,
    machine: structuredClone(machine),
    inputs: { ...inputs },
    status: "running",
    current: machine.start,
    enteredAt: undefined,
    stations: Object.fromEntries(Object.keys(machine.stations).map((name) => [name, "pending"])),
    visits: {},
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: undefined,
    outcome: undefined,
    session: undefined,
    denied: {},
  };
  return { run, station: machine.start, resume: undefined };
}

/** Where the current station's fail transition takes the run. A missing one means the same session (ADR-0020). */
function visitAfterFailure(run: RunSnapshot, failure: StationFailure, session: SessionRef): Visit {
  const carried: CarriedFailure = { station: run.current, ...failure };
  const failed = withFailure(run, carried);
  const next = stationNamed(run.machine, run.current).next.fail ?? RESUME;
  if (next !== RESUME) return { run: failed, station: next, resume: undefined };
  return { run: failed, station: run.current, resume: { session, message: failureBlock(carried) } };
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

/** The snapshot with its current station failed, and what went wrong carried on. */
function withFailure(run: RunSnapshot, carried: CarriedFailure): RunSnapshot {
  return { ...run, carried, stations: { ...run.stations, [run.current]: "fail" } };
}

/** The snapshot ended by the user. A station that was running or paused counts as stopped too. */
function stoppedSnapshot(run: RunSnapshot): RunSnapshot {
  const state = run.stations[run.current];
  const cutOff = state === "running" || state === "paused";
  return {
    ...run,
    status: "ended",
    stations: cutOff ? { ...run.stations, [run.current]: "stopped" } : run.stations,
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
  const hooked = await runHooks(run, "enter", undefined, startPosition, wiring);
  if (hooked.kind !== "ok") return hooked.end;
  return work(hooked.run, wiring);
}

/** Let the station the run has entered do its work, and drive the run on from there. */
async function work(run: RunSnapshot, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live.stopped) return stoppedEnd(run);
  const { session, entry } = run;
  if (session === undefined || entry?.message === undefined) return startSession(run, wiring);
  return continueSession(run, { session, message: entry.message }, wiring);
}

/** What a session that died is told when it is resumed. */
const GO_ON = "Continue where you left off and finish reporting your outcome.";

/** The paused snapshot running again, set to repeat the step that broke or to start the station over in a new session. */
function retriedSnapshot(run: RunSnapshot, { step }: RunProblem, startOver: boolean): RunSnapshot {
  const rerun = run.entry?.rerun ?? false;
  const stations = { ...run.stations, [run.current]: "running" as const };
  const retried: RunSnapshot = { ...run, status: "running", stations, problem: undefined };
  if (startOver) return { ...retried, session: undefined, entry: { rerun, message: undefined }, result: undefined };
  if (step === "session") return { ...retried, entry: { rerun, message: GO_ON } };
  return retried;
}

/** Repeat the step a retried run broke on, and drive the run on from there. */
async function repeatStep(run: RunSnapshot, problem: RunProblem, startOver: boolean, wiring: Wiring): Promise<RunEnd> {
  if (startOver) {
    if (problem.step === "hook" && problem.hook?.moment === "enter") {
      return runFromEnter(run, problem.hook.position, wiring);
    }
    return work(run, wiring);
  }
  if (problem.step === "hook" && problem.hook !== undefined) {
    const { moment, position } = problem.hook;
    if (moment === "enter") return runFromEnter(run, position, wiring);
    if (moment === "report" && run.session !== undefined && run.result !== undefined) {
      return runFromReport(run, run.result, run.session, position, wiring);
    }
    if (moment === "exit" && run.session !== undefined && run.result !== undefined) {
      return runFromExit(run, run.result, run.session, position, wiring);
    }
  }
  if (problem.step === "validators" && run.session !== undefined) return validate(run, run.session, wiring);
  return work(run, wiring);
}

/** Send a message into an earlier session of the current station, and act on its report. */
async function continueSession(run: RunSnapshot, { session, message }: Resume, wiring: Wiring): Promise<RunEnd> {
  const name = run.current;
  let report: StationReport;
  try {
    report = await runnerNamed(session.runner, wiring).resume({
      sessionId: session.id,
      prompt: message,
      model: session.model,
      allow: stationNamed(run.machine, name).allow ?? [],
      commands: commandsFor(run, briefsFor(run, wiring)),
      agentHooks: agentHooksFor(run),
    });
  } catch (error) {
    return pauseOnError({ run, step: "resume", error, runsOn: session }, wiring);
  }
  if (report.sessionId !== session.id) {
    const message = `Station "${name}" asked to resume session "${session.id}" but the runner reported "${report.sessionId}"`;
    return pause(run, "resume", message, wiring);
  }
  wiring.prior = undefined;
  return follow(run, report, session, wiring);
}

/** Run the current station in a new session, on its rerun settings when it failed before, and act on its report. */
async function startSession(run: RunSnapshot, wiring: Wiring): Promise<RunEnd> {
  const station = stationNamed(run.machine, run.current);
  const rerun = run.entry?.rerun ?? false;
  const runner = (rerun ? station.rerunRunner : undefined) ?? station.runner;
  const model = (rerun ? station.rerunModel : undefined) ?? station.model;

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
    });
  } catch (error) {
    return pauseOnError({ run, step: "start", error, runsOn: { runner, model } }, wiring);
  }
  wiring.prior = undefined;
  return follow(run, report, { id: report.sessionId, runner, model }, wiring);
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
  const reported: RunSnapshot = {
    ...run,
    session,
    stations: { ...run.stations, [run.current]: report.result },
    denied: deniedAfter(run, report.denied),
    result,
  };
  return runFromReport(reported, result, session, 0, wiring);
}

/** Run the station's report hooks from `startPosition`, then validators or exit hooks. */
async function runFromReport(
  run: RunSnapshot,
  result: StationResult,
  session: SessionRef,
  startPosition: number,
  wiring: Wiring,
): Promise<RunEnd> {
  const hooked = await runHooks(run, "report", result.outcome, startPosition, wiring);
  if (hooked.kind !== "ok") return hooked.end;
  if (result.outcome === "pass") return validate(hooked.run, session, wiring);
  return runFromExit(hooked.run, result, session, 0, wiring);
}

/** The run's denied calls, with those of the current station's latest visit added under its name. */
function deniedAfter(run: RunSnapshot, added: readonly DeniedCall[]): RunSnapshot["denied"] {
  if (added.length === 0) return run.denied;
  return { ...run.denied, [run.current]: distinctCalls([...(run.denied[run.current] ?? []), ...added]) };
}

/** Judge the current station's pass, and take the run where its validators send it. */
async function validate(run: RunSnapshot, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  const { host, versionControls } = wiring;
  let failures: readonly ValidatorFailure[];
  try {
    failures = await runValidators({ machine: run.machine, station: run.current, host, versionControls });
  } catch (error) {
    return pause(run, "validators", messageOf(error), wiring);
  }
  wiring.prior = undefined;
  const station = stationNamed(run.machine, run.current);
  if (failures.length === 0) {
    const result: StationResult = { outcome: "pass", reason: run.result?.reason ?? "", question: undefined, validators: [], answer: undefined };
    const passed: RunSnapshot = { ...run, stations: { ...run.stations, [run.current]: "pass" }, result };
    return runFromExit(passed, result, session, 0, wiring);
  }
  if (station.onValidatorFail === "halt") {
    const question = validatorQuestion(run.current, failures);
    const result: StationResult = { outcome: "halt", reason: run.result?.reason ?? "", question, validators: failures, answer: undefined };
    const stations = { ...run.stations, [run.current]: "halt" as const };
    return runFromExit({ ...run, stations, haltedOn: failures, result }, result, session, 0, wiring);
  }
  const result: StationResult = { outcome: "fail", reason: "", question: undefined, validators: failures, answer: undefined };
  return runFromExit({ ...run, result }, result, session, 0, wiring);
}

/** Run the station's exit hooks from `startPosition`, then follow the final outcome. */
async function runFromExit(
  run: RunSnapshot,
  result: StationResult,
  session: SessionRef,
  startPosition: number,
  wiring: Wiring,
): Promise<RunEnd> {
  const hooked = await runHooks(run, "exit", result.outcome, startPosition, wiring);
  if (hooked.kind !== "ok") return hooked.end;
  const after = hooked.run;
  if (result.outcome === "halt") {
    const stations = { ...after.stations, [after.current]: "halt" as const };
    return halt({ ...after, stations, haltedOn: result.validators }, result.question ?? result.reason, wiring);
  }
  if (result.outcome === "pass") {
    const passed: RunSnapshot = { ...after, stations: { ...after.stations, [after.current]: "pass" } };
    const next = stationNamed(passed.machine, passed.current).next.pass;
    if (next === undefined) return end(passed, "pass", undefined, wiring);
    return visitStation({ run: { ...passed, carried: undefined, result: undefined }, station: next, resume: undefined }, wiring);
  }
  const fromValidators = result.validators.length > 0;
  const failure: StationFailure = {
    reason: fromValidators ? undefined : result.reason,
    validators: result.validators,
    answer: result.answer,
  };
  if (!fromValidators && stationNamed(after.machine, after.current).next.fail === undefined) {
    return end(withFailure(after, { station: after.current, ...failure }), "fail", undefined, wiring);
  }
  return visitStation(visitAfterFailure(after, failure, session), wiring);
}

type HookRunOutcome =
  | { readonly kind: "ok"; readonly run: RunSnapshot }
  | { readonly kind: "paused"; readonly end: RunEnd }
  | { readonly kind: "stopped"; readonly end: RunEnd };

/** Run every harness hook of the current station for `moment`, starting at `startPosition`. */
async function runHooks(
  run: RunSnapshot,
  moment: HookMoment,
  outcome: Outcome | undefined,
  startPosition: number,
  wiring: Wiring,
): Promise<HookRunOutcome> {
  const entries = stationNamed(run.machine, run.current).harnessHooks ?? [];
  const isResume = run.session !== undefined && run.entry?.message !== undefined;
  let current = run;
  for (let position = startPosition; position < entries.length; position += 1) {
    if (wiring.live.stopped) return { kind: "stopped", end: stoppedEnd(current) };
    const entry = entries[position]!;
    const name = typeof entry === "string" ? entry : entry.name;
    const hook = harnessHookNamed(current.machine, name);
    if (hook.on !== moment) continue;
    const onResume = (typeof entry === "object" ? entry.onResume : undefined) ?? hook.onResume ?? true;
    const outcomes = (typeof entry === "object" ? entry.outcomes : undefined) ?? hook.outcomes ?? ["pass"];
    const onFail = (typeof entry === "object" ? entry.onFail : undefined) ?? hook.onFail ?? "halt";
    if (moment === "enter" && isResume && !onResume) continue;
    if (moment !== "enter" && (outcome === undefined || !outcomes.includes(outcome))) continue;

    const environment: ProcessEnvironment = {
      HARNESS_STATION: current.current,
      HARNESS_OUTCOME: moment === "enter" ? undefined : outcome,
    };
    const { text, exitCode } = await finish(wiring.host.startProcess("sh", ["-c", hook.command], environment));
    if (wiring.live.stopped) return { kind: "stopped", end: stoppedEnd(current) };
    if (exitCode === 0) {
      wiring.prior = undefined;
      continue;
    }
    const printed = text !== "" ? text : `Exited with code ${exitCode}.`;
    if (onFail === "ignore") {
      wiring.prior = undefined;
      current = withIgnoredHookFailure(current, { hook: name, printed });
      await record(current, wiring.host);
      continue;
    }
    const broken: BrokenHook = { name, moment, position };
    return { kind: "paused", end: await pause(current, "hook", printed, wiring, broken) };
  }
  return { kind: "ok", run: current };
}

function withIgnoredHookFailure(run: RunSnapshot, failure: IgnoredHookFailure): RunSnapshot {
  const existing = run.hookFailures?.[run.current] ?? [];
  return { ...run, hookFailures: { ...run.hookFailures, [run.current]: [...existing, failure] } };
}

function withoutStationHookFailures(
  hookFailures: RunSnapshot["hookFailures"],
  station: string,
): RunSnapshot["hookFailures"] {
  if (hookFailures === undefined || !Object.hasOwn(hookFailures, station)) return hookFailures;
  const rest = Object.fromEntries(Object.entries(hookFailures).filter(([name]) => name !== station));
  return Object.keys(rest).length === 0 ? undefined : rest;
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
  if (!(error instanceof SessionDiedError)) return pause(run, step, printedOf(error), wiring);
  const session: SessionRef = { id: error.sessionId, runner: runsOn.runner, model: runsOn.model };
  return pause({ ...run, session, denied: deniedAfter(run, error.denied) }, "session", printedOf(error), wiring);
}

/** Pause in the current station until the problem is fixed and retried. */
function pause(
  run: RunSnapshot,
  step: ProblemStep,
  printed: string,
  wiring: Wiring,
  hook?: BrokenHook,
): Promise<RunEnd> {
  const { prior } = wiring;
  const sameHook =
    step !== "hook" ||
    (prior?.hook !== undefined &&
      hook !== undefined &&
      prior.hook.moment === hook.moment &&
      prior.hook.position === hook.position &&
      prior.hook.name === hook.name);
  const same = prior !== undefined && prior.station === run.current && prior.step === step && sameHook;
  const problem: RunProblem = {
    station: run.current,
    step,
    printed,
    timesInARow: same ? prior.timesInARow + 1 : 1,
    ...(hook === undefined ? {} : { hook }),
  };
  const stations = { ...run.stations, [run.current]: "paused" as const };
  return stopMoving({ ...run, status: "paused", stations, problem, question: undefined }, "paused", wiring);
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

/** The machine's harness hook with this name. Throws `UnknownHarnessHookError` when it defines none. */
function harnessHookNamed({ harnessHooks = {} }: StateMachine, name: string): HarnessHook {
  const hook = Object.hasOwn(harnessHooks, name) ? harnessHooks[name] : undefined;
  if (hook === undefined) throw new UnknownHarnessHookError(name);
  return hook;
}

/** Enter the visit's station, and save and show the run there, unless the run was stopped meanwhile. */
async function enter(visit: Visit, { host, live }: Pick<Wiring, "host" | "live">): Promise<RunSnapshot | undefined> {
  const now = await host.now();
  if (live.stopped) return undefined;
  const entered = enteredSnapshot(visit, now);
  await record(entered, host);
  return entered;
}

/** The snapshot with the visit's station current, running and counted as one more visit. */
function enteredSnapshot({ run, station, resume }: Visit, enteredAt: number): RunSnapshot {
  const rerun = run.stations[station] === "fail" || (resume !== undefined && run.entry?.rerun === true);
  const hookFailures = withoutStationHookFailures(run.hookFailures, station);
  return {
    ...run,
    status: "running",
    current: station,
    enteredAt,
    entry: { rerun, message: resume?.message },
    result: undefined,
    ...(hookFailures === undefined ? { hookFailures: undefined } : { hookFailures }),
    stations: { ...run.stations, [station]: "running" },
    visits: { ...run.visits, [station]: (run.visits[station] ?? 0) + 1 },
    session: resume?.session,
  };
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
  const stations = { ...run.stations, [run.current]: outcome };
  return stopMoving({ ...run, status: "ended", stations, outcome, question }, outcome, wiring);
}

/** Save and report where the run came to a stop, unless the user stopped it before it got there. */
async function stopMoving(run: RunSnapshot, outcome: RunEnd["outcome"], { host, live }: Wiring): Promise<RunEnd> {
  if (live.stopped) return stoppedEnd(run);
  await record(run, host);
  return { outcome, station: run.current, question: run.question };
}

/**
 * Save a transition and show it. A progress update that fails does not stop
 * the run, since the saved snapshot is the record and the update only a view of it.
 */
async function record(run: RunSnapshot, host: Host): Promise<void> {
  await host.saveSnapshot(run);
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

function requireHarnessHooks(machine: StateMachine): void {
  for (const station of Object.values(machine.stations)) {
    for (const entry of station.harnessHooks ?? []) {
      harnessHookNamed(machine, typeof entry === "string" ? entry : entry.name);
    }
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
