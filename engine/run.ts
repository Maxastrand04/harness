import type { Host } from "../host/host.ts";
import type { Runner, RunnerTable, StationReport } from "../runner/runner.ts";
import type { VersionControlTable } from "../vc/vc.ts";
import { HeadMovedError } from "./errors/head-moved.ts";
import { MissingInputError } from "./errors/missing-input.ts";
import { NoHaltedRunError } from "./errors/no-halted-run.ts";
import { RunInProgressError } from "./errors/run-in-progress.ts";
import { UnknownInputError } from "./errors/unknown-input.ts";
import { UnknownRunnerError } from "./errors/unknown-runner.ts";
import { UnknownStationError } from "./errors/unknown-station.ts";
import { UnknownValidatorError } from "./errors/unknown-validator.ts";
import { messageOf } from "./message.ts";
import { RESUME, stationNamed } from "./machine.ts";
import type { Outcome, StateMachine } from "./machine.ts";
import { failureBlock, stationPrompt } from "./prompt.ts";
import type { CarriedFailure, RunOutcome, RunSnapshot, SessionRef } from "./snapshot.ts";
import { requireVersionControls, runValidators, validatorBriefs } from "./validator.ts";
import type { ValidatorBrief, ValidatorFailure } from "./validator.ts";

/** Where a run stopped moving, as the engine reports it. */
export interface RunEnd {
  /** How the run stopped. `halt` means it waits for an answer, or hit a visit limit. */
  readonly outcome: RunOutcome;
  /** The station the run stopped in. */
  readonly station: string;
  /** The question for the user, when `outcome` is `halt`. */
  readonly question: string | undefined;
}

/** What `Engine.start` needs to start a run. */
export interface StartRequest {
  /** The state machine to run. The snapshot keeps a copy of it. */
  readonly machine: StateMachine;
  /** Named values put into every station's prompt, such as the ticket number. */
  readonly inputs: Readonly<Record<string, string>>;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
  /** Every version control module a CI validator may name. */
  readonly versionControls: VersionControlTable;
}

/** What `Engine.answer` needs to continue a halted run. */
export interface AnswerRequest {
  /** The id of the halted run. */
  readonly id: string;
  /** The user's answer to the halted station's question. */
  readonly answer: string;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
  /** Every version control module a CI validator may name. */
  readonly versionControls: VersionControlTable;
}

/** A run on its way, as the engine hands it over while its stations still work. */
export interface ActiveRun {
  /** The run's id, which names it wherever it is stored, answered, ended or reported. */
  readonly id: string;
  /** Resolves once the run ends, halts or is stopped. */
  readonly finished: Promise<RunEnd>;
}

/**
 * Drives every run of one host, and knows which of them has a station working
 * right now (ADR-0024). A host creates one when it loads and keeps it.
 */
export class Engine {
  /**
   * Build the engine for a host. Call it once, when the host loads.
   *
   * @param host The host every run saves, reports progress and starts processes through.
   */
  constructor(host: Host) {
    throw new Error("not implemented");
  }

  /**
   * Start a run of a state machine in the host's project folder. Call it for
   * every new run. Saves the run's first snapshot, then drives the run on in
   * the background, saving and sending progress at every transition.
   *
   * @param request The machine, its inputs, the runner table and the version control table.
   * @returns The run's id and a promise of where the run stops, while its first station still works.
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {RunInProgressError} The project folder has a run that has not ended. It holds that run's id.
   * @throws {MissingInputError} A required input the machine declares has no value.
   * @throws {UnknownInputError} An input has a value but the machine does not declare it.
   * @throws {UnknownStationError} The machine's `start` or a station's `next` names a station it does not define.
   * @throws {UnknownValidatorError} A station names a validator the machine does not define.
   * @throws {UnknownVersionControlError} A CI validator of the machine names a module the version control table lacks.
   */
  async start(request: StartRequest): Promise<ActiveRun> {
    throw new Error("not implemented");
  }

  /**
   * Give a halted run the user's answer. Call it once the user has answered the
   * question the run halted with. Drives the run on in the background, saving
   * and sending progress at every transition.
   *
   * @param request The run's id, the answer, the runner table and the version control table.
   * @returns The run's id and a promise of where the run stops next, while its station works again.
   * @throws {NoHaltedRunError} No run has this id, or it is not waiting for an answer.
   * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
   * @throws {UnknownVersionControlError} A CI validator of the machine names a module the version control table lacks.
   */
  async answer(request: AnswerRequest): Promise<ActiveRun> {
    throw new Error("not implemented");
  }

  /**
   * End a run the user no longer wants, whether it is running or halted. Stops
   * every process the run has going, and saves the run as stopped, so a new one
   * can start in the project folder.
   *
   * @param id The id of the run to end.
   * @returns Resolves once the run's processes have exited and the run is saved as stopped.
   * @throws {NoUnfinishedRunError} No run has this id, or it has already ended.
   */
  async end(id: string): Promise<void> {
    throw new Error("not implemented");
  }
}

/** What `startRun` needs to start a run. */
export interface StartRunOptions {
  /** The state machine to run. The snapshot keeps a copy of it. */
  readonly machine: StateMachine;
  /** The branch the run works on. Its snapshot is stored under this name. */
  readonly branch: string;
  /** Named values put into every station's prompt, such as the ticket number. */
  readonly inputs: Readonly<Record<string, string>>;
  /** The host the run saves, reads the head commit and reports progress through. */
  readonly host: Host;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
  /** Every version control module a CI validator may name. */
  readonly versionControls: VersionControlTable;
}

/** What `answerRun` needs to continue a halted run. */
export interface AnswerRunOptions {
  /** The branch whose halted run to continue. */
  readonly branch: string;
  /** The user's answer to the halted station's question. */
  readonly answer: string;
  /** The host the run was saved through. */
  readonly host: Host;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
  /** Every version control module a CI validator may name. */
  readonly versionControls: VersionControlTable;
}

/** The host, runner table and version control table a run is driven through. */
interface Wiring {
  readonly host: Host;
  readonly runners: RunnerTable;
  readonly versionControls: VersionControlTable;
}

/** What went wrong in the current station, before it is carried on under the station's name. */
type StationFailure = Omit<CarriedFailure, "station">;

/**
 * Start a run of a state machine on a branch, and drive it station by station
 * until it ends or halts. Saves a snapshot and sends a progress update at
 * every transition.
 *
 * @deprecated `Engine.start` replaces it (ADR-0024). Remove it once its tests call the engine.
 * @param options The machine, branch, inputs, host, runner table and version control table.
 * @returns Where the run stopped, and the question if it halted.
 * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
 * @throws {RunInProgressError} The branch already has a run that has not ended.
 * @throws {MissingInputError} A required input the machine declares has no value.
 * @throws {UnknownInputError} An input has a value but the machine does not declare it.
 * @throws {UnknownStationError} The machine's `start` or a station's `next` names a station it does not define.
 * @throws {UnknownValidatorError} A station names a validator the machine does not define.
 * @throws {UnknownVersionControlError} A CI validator of the machine names a module the version control table lacks.
 */
export async function startRun(options: StartRunOptions): Promise<RunEnd> {
  const { machine, branch, inputs, host, runners, versionControls } = options;
  requireRunners(machine, runners);
  requireStations(machine);
  requireValidators(machine);
  requireVersionControls(machine, versionControls);
  requireInputs(machine, inputs);
  const earlier = await host.loadSnapshot(branch);
  if (earlier !== undefined && earlier.status !== "ended") throw new RunInProgressError(branch);

  const run: RunSnapshot = {
    branch,
    machine: structuredClone(machine),
    inputs: { ...inputs },
    status: "running",
    current: machine.start,
    stations: Object.fromEntries(Object.keys(machine.stations).map((name) => [name, "pending"])),
    visits: {},
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    outcome: undefined,
    head: await host.headCommit(branch),
    session: undefined,
  };
  return runStation(run, machine.start, { host, runners, versionControls });
}

/**
 * Give a halted run the user's answer and drive it on until it ends or halts
 * again. A station's own question resumes its session (ADR-0013), and a
 * validator halt follows its fail transition (ADR-0020). Saves a snapshot and
 * sends a progress update at every transition.
 *
 * @deprecated `Engine.answer` replaces it (ADR-0024). Remove it once its tests call the engine.
 * @param options The branch, the answer, the host, runner table and version control table.
 * @returns Where the run stopped, and the question if it halted.
 * @throws {NoHaltedRunError} The branch has no run, or its run is not waiting for an answer.
 * @throws {HeadMovedError} The branch's head commit differs from the snapshot's.
 * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
 * @throws {UnknownVersionControlError} A CI validator of the machine names a module the version control table lacks.
 */
export async function answerRun(options: AnswerRunOptions): Promise<RunEnd> {
  const { branch, answer, host, runners, versionControls } = options;
  const wiring: Wiring = { host, runners, versionControls };
  const run = await host.loadSnapshot(branch);
  if (run?.status !== "halted" || run.session === undefined) throw new NoHaltedRunError(branch);
  const head = await host.headCommit(branch);
  if (head !== run.head) throw new HeadMovedError(branch, run.head, head);
  requireRunners(run.machine, runners);
  requireVersionControls(run.machine, versionControls);
  const answered = withAnswer(run, answer);
  if (run.haltedOn.length === 0) return resumeStation(answered, run.session, answer, wiring);
  const failure: StationFailure = { reason: undefined, validators: run.haltedOn, answer };
  return sendBack({ ...answered, haltedOn: [] }, failure, run.session, wiring);
}

/** The halted snapshot with the answer stored under the station that asked, and its question cleared. */
function withAnswer(run: RunSnapshot, answer: string): RunSnapshot {
  const name = run.current;
  return {
    ...run,
    answers: { ...run.answers, [name]: [...(run.answers[name] ?? []), answer] },
    question: undefined,
  };
}

/** Re-enter the current station in its runner session with a message, and drive the run on from there. */
async function resumeStation(run: RunSnapshot, session: SessionRef, message: string, wiring: Wiring): Promise<RunEnd> {
  const name = run.current;
  if (atVisitLimit(run, name)) return endAtVisitLimit(run, name, wiring.host);

  const resumed = enter(run, name, session);
  await record(resumed, wiring.host);
  let report: StationReport;
  try {
    report = await runnerNamed(session.runner, wiring).resume({
      sessionId: session.id,
      prompt: message,
      model: session.model,
      allow: stationNamed(resumed.machine, name).allow ?? [],
      commands: commandsFor(resumed, briefsFor(resumed, wiring)),
    });
  } catch (error) {
    const question = `Station "${name}" could not resume session "${session.id}": ${messageOf(error)}`;
    return end(resumed, "halt", question, wiring.host);
  }
  if (report.sessionId !== session.id) {
    const question = `Station "${name}" asked to resume session "${session.id}" but the runner reported "${report.sessionId}"`;
    return end(resumed, "halt", question, wiring.host);
  }
  return follow(resumed, report, session, wiring);
}

/** Enter a station in a new runner session, and drive the run on from there. */
async function runStation(run: RunSnapshot, name: string, wiring: Wiring): Promise<RunEnd> {
  if (atVisitLimit(run, name)) return endAtVisitLimit(run, name, wiring.host);

  const station = stationNamed(run.machine, name);
  const rerun = run.stations[name] === "fail";
  const runner = (rerun ? station.rerunRunner : undefined) ?? station.runner;
  const model = (rerun ? station.rerunModel : undefined) ?? station.model;

  const entered = enter(run, name, undefined);
  await record(entered, wiring.host);
  let report: StationReport;
  try {
    const briefs = briefsFor(entered, wiring);
    report = await runnerNamed(runner, wiring).run({
      prompt: stationPrompt(entered, briefs),
      model,
      allow: station.allow ?? [],
      commands: commandsFor(entered, briefs),
    });
  } catch (error) {
    const question = `Station "${name}" could not start on runner "${runner}": ${messageOf(error)}`;
    return end(entered, "halt", question, wiring.host);
  }
  return follow(entered, report, { id: report.sessionId, runner, model }, wiring);
}

/** Take the current station's report to the next station, a halt, or the end of the run. */
async function follow(run: RunSnapshot, report: StationReport, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  const reported: RunSnapshot = {
    ...run,
    session,
    head: await wiring.host.headCommit(run.branch),
    stations: { ...run.stations, [run.current]: report.result },
  };
  if (report.result === "halt") return halt(reported, report.question ?? report.reason, wiring.host);
  if (report.result === "fail") {
    return sendBack(reported, { reason: report.reason, validators: [], answer: undefined }, session, wiring);
  }
  return validate(reported, session, wiring);
}

/** Judge the current station's pass, and take the run where its validators send it. */
async function validate(run: RunSnapshot, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  const { host, versionControls } = wiring;
  let failures: readonly ValidatorFailure[];
  try {
    failures = await runValidators({ machine: run.machine, station: run.current, host, versionControls });
  } catch (error) {
    const question = `Station "${run.current}" passed, but its validators could not run: ${messageOf(error)}`;
    return end(run, "halt", question, host);
  }
  const station = stationNamed(run.machine, run.current);
  if (failures.length === 0) {
    const next = station.next.pass;
    if (next === undefined) return end(run, "pass", undefined, host);
    return runStation({ ...run, carried: undefined }, next, wiring);
  }
  if (station.onValidatorFail === "halt") {
    const stations = { ...run.stations, [run.current]: "halt" as const };
    return halt({ ...run, stations, haltedOn: failures }, validatorQuestion(run.current, failures), host);
  }
  return sendBack(run, { reason: undefined, validators: failures, answer: undefined }, session, wiring);
}

/** Stop in the current station until the user answers. */
async function halt(run: RunSnapshot, question: string, host: Host): Promise<RunEnd> {
  await record({ ...run, status: "halted", question }, host);
  return { outcome: "halt", station: run.current, question };
}

/**
 * Follow the current station's fail transition with what failed (ADR-0020).
 * Failed validators with no transition go back into the same session. A station
 * that reported fail itself with no transition ends the run.
 */
function sendBack(run: RunSnapshot, failure: StationFailure, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  const carried: CarriedFailure = { station: run.current, ...failure };
  const failed: RunSnapshot = { ...run, carried, stations: { ...run.stations, [run.current]: "fail" } };
  const next = stationNamed(run.machine, run.current).next.fail;
  if (next === RESUME || (next === undefined && carried.validators.length > 0)) {
    return resumeStation(failed, session, failureBlock(carried), wiring);
  }
  if (next === undefined) return end(failed, "fail", undefined, wiring.host);
  return runStation(failed, next, wiring);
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

/** The snapshot with a station current, running and counted as one more visit. */
function enter(run: RunSnapshot, name: string, session: SessionRef | undefined): RunSnapshot {
  return {
    ...run,
    status: "running",
    current: name,
    stations: { ...run.stations, [name]: "running" },
    visits: { ...run.visits, [name]: (run.visits[name] ?? 0) + 1 },
    session,
  };
}

function visitLimit(machine: StateMachine, name: string): number {
  return stationNamed(machine, name).visitLimit ?? machine.defaultVisitLimit;
}

function atVisitLimit(run: RunSnapshot, name: string): boolean {
  return (run.visits[name] ?? 0) >= visitLimit(run.machine, name);
}

function endAtVisitLimit(run: RunSnapshot, name: string, host: Host): Promise<RunEnd> {
  const stopped: RunSnapshot = { ...run, current: name, session: undefined };
  const question = `Station "${name}" reached its visit limit of ${visitLimit(run.machine, name)}`;
  return end(stopped, "halt", question, host);
}

/** End the run in its current station. It takes no further answer. */
async function end(run: RunSnapshot, outcome: Outcome, question: string | undefined, host: Host): Promise<RunEnd> {
  const stations = { ...run.stations, [run.current]: outcome };
  await record({ ...run, status: "ended", stations, outcome, question }, host);
  return { outcome, station: run.current, question };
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

function requireInputs(machine: StateMachine, inputs: Readonly<Record<string, string>>): void {
  for (const [name, declaration] of Object.entries(machine.inputs)) {
    if (declaration.required && !Object.hasOwn(inputs, name)) throw new MissingInputError(name);
  }
  for (const name of Object.keys(inputs)) {
    if (!Object.hasOwn(machine.inputs, name)) throw new UnknownInputError(name);
  }
}
