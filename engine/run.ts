import { randomUUID } from "node:crypto";
import type { Host, HostProcess } from "../host/host.ts";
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
  private readonly liveRuns = new Map<string, LiveRun>();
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
    const { machine, inputs, runners, versionControls } = request;
    requireRunners(machine, runners);
    requireStations(machine);
    requireValidators(machine);
    requireVersionControls(machine, versionControls);
    requireInputs(machine, inputs);

    if (this.startingId !== undefined) throw new RunInProgressError(this.startingId);
    const active = this.liveRuns.keys().next().value;
    if (active !== undefined) throw new RunInProgressError(active);

    const id = randomUUID();
    this.startingId = id;
    try {
      const earlier = await this.host.loadUnfinished();
      if (earlier !== undefined) throw new RunInProgressError(earlier.id);

      const initial: RunSnapshot = {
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
      return await this.launchStation(initial, machine.start, runners, versionControls);
    } finally {
      if (this.startingId === id) this.startingId = undefined;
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
    const { id, answer, runners, versionControls } = request;
    if (this.answeringIds.has(id) || this.liveRuns.has(id)) throw new NoHaltedRunError(id);

    this.answeringIds.add(id);
    try {
      const run = await this.host.loadSnapshot(id);
      if (run?.status !== "halted" || run.session === undefined) throw new NoHaltedRunError(id);
      requireRunners(run.machine, runners);
      requireVersionControls(run.machine, versionControls);

      const answered = withAnswer(run, answer);
      if (run.haltedOn.length === 0) {
        return await this.launchResume(answered, run.session, answer, runners, versionControls);
      }
      const failure: StationFailure = { reason: undefined, validators: run.haltedOn, answer };
      const cleared: RunSnapshot = { ...answered, haltedOn: [] };
      const carried: CarriedFailure = { station: cleared.current, ...failure };
      const failed: RunSnapshot = { ...cleared, carried, stations: { ...cleared.stations, [cleared.current]: "fail" } };
      const next = stationNamed(cleared.machine, cleared.current).next.fail;
      if (next === RESUME || (next === undefined && carried.validators.length > 0)) {
        return await this.launchResume(failed, run.session, failureBlock(carried), runners, versionControls);
      }
      if (next === undefined) {
        const result = await end(failed, "fail", undefined, this.host);
        return { id, finished: Promise.resolve(result) };
      }
      return await this.launchStation(failed, next, runners, versionControls);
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
    const live = this.liveRuns.get(id);
    if (live !== undefined) {
      if (live.stopped) throw new NoUnfinishedRunError(id);
      live.stopped = true;
      for (const wake of [...live.stopWaiters]) wake();
      const running = [...live.processes];
      for (const proc of running) proc.stop();
      await Promise.allSettled(running.map((proc) => proc.exited));
      const stopped = stoppedSnapshot(live.current);
      await record(stopped, this.host);
      this.liveRuns.delete(id);
      live.resolveFinished({ outcome: "stopped", station: stopped.current, question: undefined });
      return;
    }

    const snapshot = await this.host.loadSnapshot(id);
    if (snapshot === undefined || snapshot.status === "ended") throw new NoUnfinishedRunError(id);
    await record(stoppedSnapshot(snapshot), this.host);
  }

  private async launchStation(
    run: RunSnapshot,
    name: string,
    runners: RunnerTable,
    versionControls: VersionControlTable,
  ): Promise<ActiveRun> {
    if (atVisitLimit(run, name)) {
      const result = await endAtVisitLimit(run, name, this.host);
      return { id: run.id, finished: Promise.resolve(result) };
    }
    const rerun = run.stations[name] === "fail";
    const entered = enter(run, name, undefined);
    const { live, finished } = this.createLiveRun(entered);
    await record(entered, this.host);
    if (!live.stopped) {
      const wiring = this.wiringFor(live, runners, versionControls);
      void this.drive(live, () => executeStation(entered, rerun, wiring));
    }
    return { id: run.id, finished };
  }

  private async launchResume(
    run: RunSnapshot,
    session: SessionRef,
    message: string,
    runners: RunnerTable,
    versionControls: VersionControlTable,
  ): Promise<ActiveRun> {
    const name = run.current;
    if (atVisitLimit(run, name)) {
      const result = await endAtVisitLimit(run, name, this.host);
      return { id: run.id, finished: Promise.resolve(result) };
    }
    const resumed = enter(run, name, session);
    const { live, finished } = this.createLiveRun(resumed);
    await record(resumed, this.host);
    if (!live.stopped) {
      const wiring = this.wiringFor(live, runners, versionControls);
      void this.drive(live, () => executeResume(resumed, session, message, wiring));
    }
    return { id: run.id, finished };
  }

  private createLiveRun(initial: RunSnapshot): { live: LiveRun; finished: Promise<RunEnd> } {
    let resolveFinished = (_end: RunEnd): void => {};
    const finished = new Promise<RunEnd>((resolve) => {
      resolveFinished = resolve;
    });
    const live: LiveRun = {
      id: initial.id,
      current: initial,
      stopped: false,
      processes: new Set(),
      stopWaiters: new Set(),
      resolveFinished,
    };
    this.liveRuns.set(initial.id, live);
    return { live, finished };
  }

  private wiringFor(live: LiveRun, runners: RunnerTable, versionControls: VersionControlTable): Wiring {
    return {
      host: scopedHost(this.host, live),
      rawHost: this.host,
      runners,
      versionControls,
      live,
    };
  }

  private async drive(live: LiveRun, step: () => Promise<RunEnd | undefined>): Promise<void> {
    const result = await step();
    if (live.stopped || result === undefined) return;
    this.liveRuns.delete(live.id);
    live.resolveFinished(result);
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

/** Live state of a run while one of its stations or validators is working. */
interface LiveRun {
  readonly id: string;
  current: RunSnapshot;
  stopped: boolean;
  readonly processes: Set<HostProcess>;
  readonly stopWaiters: Set<() => void>;
  readonly resolveFinished: (end: RunEnd) => void;
}

/** The host, runner table and version control table a run is driven through. */
interface Wiring {
  readonly host: Host;
  readonly rawHost: Host;
  readonly runners: RunnerTable;
  readonly versionControls: VersionControlTable;
  readonly live: LiveRun | undefined;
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
    id: branch,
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
  const result = await runStation(run, machine.start, {
    host,
    rawHost: host,
    runners,
    versionControls,
    live: undefined,
  });
  return result!;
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
  const wiring: Wiring = { host, rawHost: host, runners, versionControls, live: undefined };
  const run = await host.loadSnapshot(branch);
  if (run?.status !== "halted" || run.session === undefined) throw new NoHaltedRunError(branch);
  requireRunners(run.machine, runners);
  requireVersionControls(run.machine, versionControls);
  const answered = withAnswer(run, answer);
  if (run.haltedOn.length === 0) return (await resumeStation(answered, run.session, answer, wiring))!;
  const failure: StationFailure = { reason: undefined, validators: run.haltedOn, answer };
  return (await sendBack({ ...answered, haltedOn: [] }, failure, run.session, wiring))!;
}

/** A host view that tracks one run's processes and stops spawning once the run is stopped. */
function scopedHost(host: Host, live: LiveRun): Host {
  return {
    saveSnapshot: (snapshot) => host.saveSnapshot(snapshot),
    loadSnapshot: (id) => host.loadSnapshot(id),
    loadUnfinished: () => host.loadUnfinished(),
    sendProgress: (snapshot) => host.sendProgress(snapshot),
    readTextFile: (path) => host.readTextFile(path),
    environmentVariable: (name) => host.environmentVariable(name),
    homeFolder: () => host.homeFolder(),
    startProcess(command, args) {
      if (live.stopped) {
        return {
          output: (async function* () {})(),
          exited: Promise.resolve(143),
          stop() {},
        };
      }
      const proc = host.startProcess(command, args);
      live.processes.add(proc);
      void proc.exited.finally(() => {
        live.processes.delete(proc);
      });
      return proc;
    },
    wait(milliseconds) {
      if (live.stopped) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const onStop = (): void => {
          live.stopWaiters.delete(onStop);
          resolve();
        };
        live.stopWaiters.add(onStop);
        host.wait(milliseconds).then(
          () => {
            live.stopWaiters.delete(onStop);
            resolve();
          },
          (error) => {
            live.stopWaiters.delete(onStop);
            reject(error);
          },
        );
      });
    },
  };
}

/** The snapshot marked as stopped by the user, preserving a station that had already halted. */
function stoppedSnapshot(snapshot: RunSnapshot): RunSnapshot {
  const stations =
    snapshot.stations[snapshot.current] === "running"
      ? { ...snapshot.stations, [snapshot.current]: "stopped" as const }
      : snapshot.stations;
  return {
    ...snapshot,
    status: "ended",
    stations,
    outcome: "stopped",
    question: undefined,
  };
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
async function resumeStation(
  run: RunSnapshot,
  session: SessionRef,
  message: string,
  wiring: Wiring,
): Promise<RunEnd | undefined> {
  if (wiring.live?.stopped) return undefined;
  const name = run.current;
  if (atVisitLimit(run, name)) return endAtVisitLimit(run, name, wiring.rawHost, wiring.live);

  const resumed = enter(run, name, session);
  if (!(await recordLive(resumed, wiring))) return undefined;
  return executeResume(resumed, session, message, wiring);
}

/** Run the already-recorded resumed station session, and drive the run on from there. */
async function executeResume(
  resumed: RunSnapshot,
  session: SessionRef,
  message: string,
  wiring: Wiring,
): Promise<RunEnd | undefined> {
  const name = resumed.current;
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
    if (wiring.live?.stopped) return undefined;
    const question = `Station "${name}" could not resume session "${session.id}": ${messageOf(error)}`;
    return end(resumed, "halt", question, wiring.rawHost, wiring.live);
  }
  if (wiring.live?.stopped) return undefined;
  if (report.sessionId !== session.id) {
    const question = `Station "${name}" asked to resume session "${session.id}" but the runner reported "${report.sessionId}"`;
    return end(resumed, "halt", question, wiring.rawHost, wiring.live);
  }
  return follow(resumed, report, session, wiring);
}

/** Enter a station in a new runner session, and drive the run on from there. */
async function runStation(run: RunSnapshot, name: string, wiring: Wiring): Promise<RunEnd | undefined> {
  if (wiring.live?.stopped) return undefined;
  if (atVisitLimit(run, name)) return endAtVisitLimit(run, name, wiring.rawHost, wiring.live);

  const rerun = run.stations[name] === "fail";
  const entered = enter(run, name, undefined);
  if (!(await recordLive(entered, wiring))) return undefined;
  return executeStation(entered, rerun, wiring);
}

/** Run the already-recorded station in a new runner session, and drive the run on from there. */
async function executeStation(entered: RunSnapshot, rerun: boolean, wiring: Wiring): Promise<RunEnd | undefined> {
  const name = entered.current;
  const station = stationNamed(entered.machine, name);
  const runner = (rerun ? station.rerunRunner : undefined) ?? station.runner;
  const model = (rerun ? station.rerunModel : undefined) ?? station.model;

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
    if (wiring.live?.stopped) return undefined;
    const question = `Station "${name}" could not start on runner "${runner}": ${messageOf(error)}`;
    return end(entered, "halt", question, wiring.rawHost, wiring.live);
  }
  if (wiring.live?.stopped) return undefined;
  return follow(entered, report, { id: report.sessionId, runner, model }, wiring);
}

/** Take the current station's report to the next station, a halt, or the end of the run. */
async function follow(
  run: RunSnapshot,
  report: StationReport,
  session: SessionRef,
  wiring: Wiring,
): Promise<RunEnd | undefined> {
  if (wiring.live?.stopped) return undefined;
  const reported: RunSnapshot = {
    ...run,
    session,
    stations: { ...run.stations, [run.current]: report.result },
  };
  if (report.result === "halt") return halt(reported, report.question ?? report.reason, wiring.rawHost, wiring.live);
  if (report.result === "fail") {
    return sendBack(reported, { reason: report.reason, validators: [], answer: undefined }, session, wiring);
  }
  return validate(reported, session, wiring);
}

/** Judge the current station's pass, and take the run where its validators send it. */
async function validate(run: RunSnapshot, session: SessionRef, wiring: Wiring): Promise<RunEnd | undefined> {
  if (wiring.live?.stopped) return undefined;
  const { host, rawHost, versionControls, live } = wiring;
  let failures: readonly ValidatorFailure[];
  try {
    failures = await runValidators({ machine: run.machine, station: run.current, host, versionControls });
  } catch (error) {
    if (live?.stopped) return undefined;
    const question = `Station "${run.current}" passed, but its validators could not run: ${messageOf(error)}`;
    return end(run, "halt", question, rawHost, live);
  }
  if (live?.stopped) return undefined;
  const station = stationNamed(run.machine, run.current);
  if (failures.length === 0) {
    const next = station.next.pass;
    if (next === undefined) return end(run, "pass", undefined, rawHost, live);
    return runStation({ ...run, carried: undefined }, next, wiring);
  }
  if (station.onValidatorFail === "halt") {
    const stations = { ...run.stations, [run.current]: "halt" as const };
    return halt({ ...run, stations, haltedOn: failures }, validatorQuestion(run.current, failures), rawHost, live);
  }
  return sendBack(run, { reason: undefined, validators: failures, answer: undefined }, session, wiring);
}

/** Stop in the current station until the user answers. */
async function halt(
  run: RunSnapshot,
  question: string,
  host: Host,
  live: LiveRun | undefined,
): Promise<RunEnd | undefined> {
  if (live?.stopped) return undefined;
  const halted: RunSnapshot = { ...run, status: "halted", question };
  if (live !== undefined) live.current = halted;
  await record(halted, host);
  return { outcome: "halt", station: run.current, question };
}

/**
 * Follow the current station's fail transition with what failed (ADR-0020).
 * Failed validators with no transition go back into the same session. A station
 * that reported fail itself with no transition ends the run.
 */
function sendBack(
  run: RunSnapshot,
  failure: StationFailure,
  session: SessionRef,
  wiring: Wiring,
): Promise<RunEnd | undefined> {
  if (wiring.live?.stopped) return Promise.resolve(undefined);
  const carried: CarriedFailure = { station: run.current, ...failure };
  const failed: RunSnapshot = { ...run, carried, stations: { ...run.stations, [run.current]: "fail" } };
  const next = stationNamed(run.machine, run.current).next.fail;
  if (next === RESUME || (next === undefined && carried.validators.length > 0)) {
    return resumeStation(failed, session, failureBlock(carried), wiring);
  }
  if (next === undefined) return end(failed, "fail", undefined, wiring.rawHost, wiring.live);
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

function endAtVisitLimit(
  run: RunSnapshot,
  name: string,
  host: Host,
  live: LiveRun | undefined = undefined,
): Promise<RunEnd> {
  const stopped: RunSnapshot = { ...run, current: name, session: undefined };
  const question = `Station "${name}" reached its visit limit of ${visitLimit(run.machine, name)}`;
  return end(stopped, "halt", question, host, live);
}

/** End the run in its current station. It takes no further answer. */
async function end(
  run: RunSnapshot,
  outcome: Outcome,
  question: string | undefined,
  host: Host,
  live: LiveRun | undefined = undefined,
): Promise<RunEnd> {
  const stations = { ...run.stations, [run.current]: outcome };
  const ended: RunSnapshot = { ...run, status: "ended", stations, outcome, question };
  if (live?.stopped) return { outcome: "stopped", station: run.current, question: undefined };
  if (live !== undefined) live.current = ended;
  await record(ended, host);
  return { outcome, station: run.current, question };
}

/** Record a transition for a live run, unless the user already stopped it. */
async function recordLive(run: RunSnapshot, wiring: Wiring): Promise<boolean> {
  if (wiring.live?.stopped) return false;
  if (wiring.live !== undefined) wiring.live.current = run;
  await record(run, wiring.rawHost);
  return !wiring.live?.stopped;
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
