import type { Host } from "../host/host.ts";
import type { Runner, RunnerTable, StationReport } from "../runner/runner.ts";
import { HeadMovedError } from "./errors/head-moved.ts";
import { MissingInputError } from "./errors/missing-input.ts";
import { NoHaltedRunError } from "./errors/no-halted-run.ts";
import { RunInProgressError } from "./errors/run-in-progress.ts";
import { UnknownInputError } from "./errors/unknown-input.ts";
import { UnknownRunnerError } from "./errors/unknown-runner.ts";
import { UnknownStationError } from "./errors/unknown-station.ts";
import { messageOf } from "./message.ts";
import type { Outcome, StateMachine, StationDefinition } from "./machine.ts";
import type { RunSnapshot, SessionRef } from "./snapshot.ts";

/** Where a run stopped moving, as `startRun` and `answerRun` report it. */
export interface RunEnd {
  /** How the run stopped. `halt` means it waits for an answer, or hit a visit limit. */
  readonly outcome: Outcome;
  /** The station the run stopped in. */
  readonly station: string;
  /** The question for the user, when `outcome` is `halt`. */
  readonly question: string | undefined;
}

/** What `startRun` needs to start a run. */
export interface StartRunOptions {
  /** The state machine to run. The snapshot keeps a copy of it. */
  readonly machine: StateMachine;
  /** The branch the run works on. Its snapshot is stored under this name. */
  readonly branch: string;
  /** Named values put into every station's prompt, such as the ticket number. */
  readonly inputs: Readonly<Record<string, string>>;
  /** The host the run saves, reads git and reports progress through. */
  readonly host: Host;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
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
}

/** The host and runner table a run is driven through. */
interface Wiring {
  readonly host: Host;
  readonly runners: RunnerTable;
}

/**
 * Start a run of a state machine on a branch, and drive it station by station
 * until it ends or halts. Saves a snapshot and sends a progress update at
 * every transition.
 *
 * @param options The machine, branch, inputs, host and runner table.
 * @returns Where the run stopped, and the question if it halted.
 * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
 * @throws {RunInProgressError} The branch already has a run that has not ended.
 * @throws {MissingInputError} A required input the machine declares has no value.
 * @throws {UnknownInputError} An input has a value but the machine does not declare it.
 * @throws {UnknownStationError} The machine's `start` or a station's `next` names a station it does not define.
 * @throws {UnknownValidatorError} A station names a validator the machine does not define.
 */
export async function startRun(options: StartRunOptions): Promise<RunEnd> {
  const { machine, branch, inputs, host, runners } = options;
  requireRunners(machine, runners);
  requireStations(machine);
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
  return runStation(run, machine.start, { host, runners });
}

/**
 * Give a halted run the user's answer, resume the halted station's runner
 * session with it (ADR-0013), and drive the run on until it ends or halts
 * again. Saves a snapshot and sends a progress update at every transition.
 *
 * @param options The branch, the answer, the host and runner table.
 * @returns Where the run stopped, and the question if it halted.
 * @throws {NoHaltedRunError} The branch has no run, or its run is not waiting for an answer.
 * @throws {HeadMovedError} The branch's head commit differs from the snapshot's.
 * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
 */
export async function answerRun(options: AnswerRunOptions): Promise<RunEnd> {
  const { branch, answer, host, runners } = options;
  const run = await host.loadSnapshot(branch);
  if (run?.status !== "halted" || run.session === undefined) throw new NoHaltedRunError(branch);
  const head = await host.headCommit(branch);
  if (head !== run.head) throw new HeadMovedError(branch, run.head, head);
  requireRunners(run.machine, runners);
  return resumeStation(withAnswer(run, answer), run.session, answer, { host, runners });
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

/** Re-enter the current station in its halted runner session with the answer, and drive the run on from there. */
async function resumeStation(run: RunSnapshot, session: SessionRef, answer: string, wiring: Wiring): Promise<RunEnd> {
  const name = run.current;
  if (atVisitLimit(run, name)) return endAtVisitLimit(run, name, wiring.host);

  const resumed = enter(run, name, session);
  await record(resumed, wiring.host);
  let report: StationReport;
  try {
    report = await runnerNamed(session.runner, wiring).resume({
      sessionId: session.id,
      prompt: answer,
      model: session.model,
      allow: stationNamed(resumed.machine, name).allow ?? [],
      commands: [],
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
    report = await runnerNamed(runner, wiring).run({
      prompt: promptFor(station, entered),
      model,
      allow: station.allow ?? [],
      commands: [],
    });
  } catch (error) {
    const question = `Station "${name}" could not start on runner "${runner}": ${messageOf(error)}`;
    return end(entered, "halt", question, wiring.host);
  }
  return follow(entered, report, { id: report.sessionId, runner, model }, wiring);
}

/** Take the current station's report to the next station, a halt, or the end of the run. */
async function follow(run: RunSnapshot, report: StationReport, session: SessionRef, wiring: Wiring): Promise<RunEnd> {
  const { host } = wiring;
  const reported: RunSnapshot = {
    ...run,
    session,
    head: await host.headCommit(run.branch),
    stations: { ...run.stations, [run.current]: report.result },
  };
  if (report.result === "halt") {
    const question = report.question ?? report.reason;
    await record({ ...reported, status: "halted", question }, host);
    return { outcome: "halt", station: run.current, question };
  }

  const next = stationNamed(run.machine, run.current).next[report.result];
  if (next === undefined) return end(reported, report.result, undefined, host);
  const carried =
    report.result === "fail"
      ? { station: run.current, reason: report.reason, validators: [], answer: undefined }
      : undefined;
  return runStation({ ...reported, carried }, next, wiring);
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

function promptFor(station: StationDefinition, run: RunSnapshot): string {
  const parts = [`Run the ${station.skill} skill.`];
  const inputs = Object.entries(run.inputs).map(([key, value]) => `- ${key}: ${value}`);
  if (inputs.length > 0) parts.push(["Inputs:", ...inputs].join("\n"));
  if (run.carried !== undefined) parts.push(`The previous station failed:\n${run.carried.reason}`);
  return parts.join("\n\n");
}

function stationNamed(machine: StateMachine, name: string): StationDefinition {
  const station = machine.stations[name];
  if (station === undefined) throw new Error(`State machine "${machine.name}" has no station "${name}"`);
  return station;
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
    named.push(...[station.next.pass, station.next.fail].filter((name) => name !== undefined));
  }
  for (const name of named) {
    if (!Object.hasOwn(machine.stations, name)) throw new UnknownStationError(name);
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
