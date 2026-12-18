import type { Host } from "../host/host.ts";
import type { Runner, RunnerTable, StationReport } from "../runner/runner.ts";
import type { VersionControlTable } from "../vc/vc.ts";
import { MissingInputError } from "./errors/missing-input.ts";
import { NoHaltedRunError } from "./errors/no-halted-run.ts";
import { NoUnfinishedRunError } from "./errors/no-unfinished-run.ts";
import { RunInProgressError } from "./errors/run-in-progress.ts";
import { UnknownInputError } from "./errors/unknown-input.ts";
import { UnknownRunnerError } from "./errors/unknown-runner.ts";
import { UnknownStationError } from "./errors/unknown-station.ts";
import { UnknownValidatorError } from "./errors/unknown-validator.ts";
import { LiveRun } from "./live.ts";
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
  private readonly host: Host;
  private readonly working = new Map<string, WorkingRun>();
  private readonly answeringIds = new Set<string>();
  private startingId: string | undefined = undefined;

  /**
   * Build the engine for a host. Call it once, when the host loads.
   *
   * @param host The host every run saves, reports progress and starts processes through.
   */
  constructor(host: Host) {
    this.host = host;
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
    requireStartable(request);
    const unfinished = this.startingId ?? this.working.keys().next().value;
    if (unfinished !== undefined) throw new RunInProgressError(unfinished);

    const id = crypto.randomUUID();
    this.startingId = id;
    try {
      const earlier = await this.host.loadUnfinished();
      if (earlier !== undefined) throw new RunInProgressError(earlier.id);
      return await this.launch(firstVisit(id, request), request);
    } finally {
      this.startingId = undefined;
    }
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
    const { id, answer } = request;
    if (this.answeringIds.has(id) || this.working.has(id)) throw new NoHaltedRunError(id);

    this.answeringIds.add(id);
    try {
      return await this.launch(await visitAfterAnswer(id, answer, this.host, request), request);
    } finally {
      this.answeringIds.delete(id);
    }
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
    const working = this.working.get(id);
    if (working === undefined) {
      const run = await this.host.loadSnapshot(id);
      if (run === undefined || run.status === "ended") throw new NoUnfinishedRunError(id);
      await record(stoppedSnapshot(run), this.host);
      return;
    }

    const { live, finish } = working;
    if (live.stopped) throw new NoUnfinishedRunError(id);
    await live.stop();
    const stopped = stoppedSnapshot(live.current);
    await record(stopped, this.host);
    this.working.delete(id);
    finish(stoppedEnd(stopped));
  }

  /** Save the visit's first snapshot, then leave its station working in the background. */
  private async launch(visit: Visit, { runners, versionControls }: Tables): Promise<ActiveRun> {
    const { id } = visit.run;
    if (atVisitLimit(visit)) {
      const wiring: Wiring = { host: this.host, runners, versionControls, live: undefined };
      return { id, finished: Promise.resolve(await endAtVisitLimit(visit, wiring)) };
    }
    const entered = enter(visit);
    const live = new LiveRun(entered);
    const finished = new Promise<RunEnd>((finish) => {
      this.working.set(id, { live, finish });
    });
    const wiring: Wiring = { host: live.viewOf(this.host), runners, versionControls, live };
    await moveTo(entered, wiring);
    void this.finishAfter(work(entered, visit, wiring), id);
    return { id, finished };
  }

  /** Report where a working run stopped by itself. `end` reports a run the user stopped. */
  private async finishAfter(stopping: Promise<RunEnd>, id: string): Promise<void> {
    const working = this.working.get(id);
    const result = await stopping;
    if (working === undefined || working.live.stopped) return;
    this.working.delete(id);
    working.finish(result);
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
  /** The host the run saves and reports progress through. */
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

/** A run with a station working, and what tells whoever started it where it stopped. */
interface WorkingRun {
  readonly live: LiveRun;
  readonly finish: (end: RunEnd) => void;
}

/** The runners and version control modules a run may use. */
type Tables = Pick<StartRequest, "runners" | "versionControls">;

/** What a run is driven through. `live` is `undefined` when no engine tracks the run. */
interface Wiring extends Tables {
  readonly host: Host;
  readonly live: LiveRun | undefined;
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
  const { branch, host, runners, versionControls } = options;
  requireStartable(options);
  const earlier = await host.loadSnapshot(branch);
  if (earlier !== undefined && earlier.status !== "ended") throw new RunInProgressError(branch);
  return visitStation(firstVisit(branch, options), { host, runners, versionControls, live: undefined });
}

/**
 * Give a halted run the user's answer and drive it on until it ends or halts
 * again. Saves a snapshot and sends a progress update at every transition.
 *
 * @deprecated `Engine.answer` replaces it (ADR-0024). Remove it once its tests call the engine.
 * @param options The branch, the answer, the host, runner table and version control table.
 * @returns Where the run stopped, and the question if it halted.
 * @throws {NoHaltedRunError} The branch has no run, or its run is not waiting for an answer.
 * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
 * @throws {UnknownVersionControlError} A CI validator of the machine names a module the version control table lacks.
 */
export async function answerRun(options: AnswerRunOptions): Promise<RunEnd> {
  const { branch, answer, host, runners, versionControls } = options;
  const visit = await visitAfterAnswer(branch, answer, host, options);
  return visitStation(visit, { host, runners, versionControls, live: undefined });
}

/** The visit that starts a new run: its machine's start station, with every station still pending. */
function firstVisit(id: string, { machine, inputs }: Pick<StartRequest, "machine" | "inputs">): Visit {
  const run: RunSnapshot = {
    id,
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
    session: undefined,
  };
  return { run, station: machine.start, resume: undefined };
}

/**
 * Where the user's answer takes a halted run. A station's own question resumes
 * its session (ADR-0013), and a validator halt follows its fail transition (ADR-0020).
 */
async function visitAfterAnswer(id: string, answer: string, host: Host, tables: Tables): Promise<Visit> {
  const run = await host.loadSnapshot(id);
  if (run?.status !== "halted" || run.session === undefined) throw new NoHaltedRunError(id);
  requireRunners(run.machine, tables.runners);
  requireVersionControls(run.machine, tables.versionControls);

  const { session, haltedOn } = run;
  const answered = withAnswer(run, answer);
  if (haltedOn.length === 0) return { run: answered, station: run.current, resume: { session, message: answer } };
  return visitAfterFailure({ ...answered, haltedOn: [] }, { reason: undefined, validators: haltedOn, answer }, session);
}

/** Where the current station's fail transition takes the run. A missing one means the same session (ADR-0020). */
function visitAfterFailure(run: RunSnapshot, failure: StationFailure, session: SessionRef): Visit {
  const carried: CarriedFailure = { station: run.current, ...failure };
  const failed = withFailure(run, carried);
  const next = stationNamed(run.machine, run.current).next.fail ?? RESUME;
  if (next !== RESUME) return { run: failed, station: next, resume: undefined };
  return { run: failed, station: run.current, resume: { session, message: failureBlock(carried) } };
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

/** The snapshot with its current station failed, and what went wrong carried on. */
function withFailure(run: RunSnapshot, carried: CarriedFailure): RunSnapshot {
  return { ...run, carried, stations: { ...run.stations, [run.current]: "fail" } };
}

/** The snapshot ended by the user. A station that was still working counts as stopped too. */
function stoppedSnapshot(run: RunSnapshot): RunSnapshot {
  const cutOff = run.stations[run.current] === "running";
  return {
    ...run,
    status: "ended",
    stations: cutOff ? { ...run.stations, [run.current]: "stopped" } : run.stations,
    outcome: "stopped",
    question: undefined,
  };
}

function stoppedEnd(run: RunSnapshot): RunEnd {
  return { outcome: "stopped", station: run.current, question: undefined };
}

/** Enter a station, and drive the run on from there until it ends, halts or is stopped. */
async function visitStation(visit: Visit, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live?.stopped) return stoppedEnd(visit.run);
  if (atVisitLimit(visit)) return endAtVisitLimit(visit, wiring);
  const entered = enter(visit);
  await moveTo(entered, wiring);
  return work(entered, visit, wiring);
}

/** Let the station the run has entered do its work, and drive the run on from there. */
async function work(entered: RunSnapshot, { run, station, resume }: Visit, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live?.stopped) return stoppedEnd(entered);
  if (resume !== undefined) return continueSession(entered, resume, wiring);
  return startSession(entered, run.stations[station] === "fail", wiring);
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
    });
  } catch (error) {
    const question = `Station "${name}" could not resume session "${session.id}": ${messageOf(error)}`;
    return end(run, "halt", question, wiring);
  }
  if (report.sessionId !== session.id) {
    const question = `Station "${name}" asked to resume session "${session.id}" but the runner reported "${report.sessionId}"`;
    return end(run, "halt", question, wiring);
  }
  return follow(run, report, session, wiring);
}

/** Run the current station in a new session, on its rerun settings when it failed before, and act on its report. */
async function startSession(run: RunSnapshot, rerun: boolean, wiring: Wiring): Promise<RunEnd> {
  const name = run.current;
  const station = stationNamed(run.machine, name);
  const runner = (rerun ? station.rerunRunner : undefined) ?? station.runner;
  const model = (rerun ? station.rerunModel : undefined) ?? station.model;

  let report: StationReport;
  try {
    const briefs = briefsFor(run, wiring);
    report = await runnerNamed(runner, wiring).run({
      prompt: stationPrompt(run, briefs),
      model,
      allow: station.allow ?? [],
      commands: commandsFor(run, briefs),
    });
  } catch (error) {
    const question = `Station "${name}" could not start on runner "${runner}": ${messageOf(error)}`;
    return end(run, "halt", question, wiring);
  }
  return follow(run, report, { id: report.sessionId, runner, model }, wiring);
}

/** Take the current station's report to the next station, a halt, or the end of the run. */
async function follow(run: RunSnapshot, report: StationReport, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  if (wiring.live?.stopped) return stoppedEnd(run);
  const reported: RunSnapshot = {
    ...run,
    session,
    stations: { ...run.stations, [run.current]: report.result },
  };
  if (report.result === "halt") return halt(reported, report.question ?? report.reason, wiring);
  if (report.result === "fail") return followFail(reported, report.reason, session, wiring);
  return validate(reported, session, wiring);
}

/** Act on a fail the current station reported itself. With no fail transition, the run ends. */
async function followFail(run: RunSnapshot, reason: string, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  const failure: StationFailure = { reason, validators: [], answer: undefined };
  if (stationNamed(run.machine, run.current).next.fail === undefined) {
    return end(withFailure(run, { station: run.current, ...failure }), "fail", undefined, wiring);
  }
  return visitStation(visitAfterFailure(run, failure, session), wiring);
}

/** Judge the current station's pass, and take the run where its validators send it. */
async function validate(run: RunSnapshot, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  const { host, versionControls } = wiring;
  let failures: readonly ValidatorFailure[];
  try {
    failures = await runValidators({ machine: run.machine, station: run.current, host, versionControls });
  } catch (error) {
    const question = `Station "${run.current}" passed, but its validators could not run: ${messageOf(error)}`;
    return end(run, "halt", question, wiring);
  }
  const station = stationNamed(run.machine, run.current);
  if (failures.length === 0) {
    const next = station.next.pass;
    if (next === undefined) return end(run, "pass", undefined, wiring);
    return visitStation({ run: { ...run, carried: undefined }, station: next, resume: undefined }, wiring);
  }
  if (station.onValidatorFail === "halt") {
    const stations = { ...run.stations, [run.current]: "halt" as const };
    return halt({ ...run, stations, haltedOn: failures }, validatorQuestion(run.current, failures), wiring);
  }
  const failure: StationFailure = { reason: undefined, validators: failures, answer: undefined };
  return visitStation(visitAfterFailure(run, failure, session), wiring);
}

/** Stop in the current station until the user answers. */
async function halt(run: RunSnapshot, question: string, wiring: Wiring): Promise<RunEnd> {
  await moveTo({ ...run, status: "halted", question }, wiring);
  return { outcome: "halt", station: run.current, question };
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

/** The snapshot with the visit's station current, running and counted as one more visit. */
function enter({ run, station, resume }: Visit): RunSnapshot {
  return {
    ...run,
    status: "running",
    current: station,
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
async function end(run: RunSnapshot, outcome: Outcome, question: string | undefined, wiring: Wiring): Promise<RunEnd> {
  const stations = { ...run.stations, [run.current]: outcome };
  await moveTo({ ...run, status: "ended", stations, outcome, question }, wiring);
  return { outcome, station: run.current, question };
}

/** Record a transition the run makes itself. A run the user stopped makes none. */
async function moveTo(run: RunSnapshot, { host, live }: Wiring): Promise<void> {
  if (live?.stopped) return;
  live?.moveTo(run);
  await record(run, host);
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
function requireStartable({ machine, inputs, runners, versionControls }: StartRequest): void {
  requireRunners(machine, runners);
  requireStations(machine);
  requireValidators(machine);
  requireVersionControls(machine, versionControls);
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

function requireInputs(machine: StateMachine, inputs: Readonly<Record<string, string>>): void {
  for (const [name, declaration] of Object.entries(machine.inputs)) {
    if (declaration.required && !Object.hasOwn(inputs, name)) throw new MissingInputError(name);
  }
  for (const name of Object.keys(inputs)) {
    if (!Object.hasOwn(machine.inputs, name)) throw new UnknownInputError(name);
  }
}
