import type { Host } from "../host/host.ts";
import type { VersionControlTable } from "../vc/vc.ts";
import { commandHandler } from "./command.ts";
import { UnknownValidatorError } from "./errors/unknown-validator.ts";
import { UnknownVersionControlError } from "./errors/unknown-version-control.ts";
import type { ValidatorHandler, Verdict } from "./handler.ts";
import type { StateMachine, ValidatorDefinition } from "./machine.ts";
import { messageOf } from "./message.ts";

/** One validator that did not pass, holding what is needed to look into it but never its output (ADR-0009). */
export interface ValidatorFailure {
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** What went wrong, in its handler's words. */
  readonly reason: string;
  /** The shell commands that help a session look into the failure. Empty when there is none. */
  readonly commands: readonly string[];
}

/** What a station's session needs to know about one of its validators before it works. */
export interface ValidatorBrief {
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** What the work has to meet, as one full sentence in its handler's words. */
  readonly requirement: string;
  /** The shell commands the session may run before it is judged. Empty when there is none. */
  readonly commands: readonly string[];
}

/** What it takes to find a station's validators and the handler of each. */
export interface ValidatorOptions {
  /** The state machine that defines the station and its validators. */
  readonly machine: StateMachine;
  /** The station the validators judge, a key in the machine's `stations`. */
  readonly station: string;
  /** The host every handler is built on. */
  readonly host: Host;
  /** Every version control module a CI validator may name. */
  readonly versionControls: VersionControlTable;
}

/** One validator starting or finishing, as it happens. */
export interface ValidatorProgress {
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** Its place in the station's `validators` list, counted from 0. */
  readonly position: number;
  /** `running` as it starts, then `pass` or `fail` as its verdict is in. */
  readonly state: "running" | "pass" | "fail";
}

/** What it takes to run a station's validators and follow them as they go. */
export interface ValidatorRunOptions extends ValidatorOptions {
  /** Told of every start and verdict, and waited for before the validators go on. Nobody is told when missing. */
  readonly onProgress?: (progress: ValidatorProgress) => Promise<void>;
}

/** What came of running a station's validators. */
export interface ValidatorsResult {
  /** Every failure, in the order the validators ran. Empty when none rejected the work. */
  readonly failures: readonly ValidatorFailure[];
  /** Why a validator could not run at all, which keeps the ones after it from running. `undefined` when all of them ran. */
  readonly problem: string | undefined;
}

/**
 * Refuse a machine with a CI validator no version control module can judge.
 * Call it before a run starts or continues.
 *
 * @param machine The machine whose validators to check, whether or not a station names them.
 * @param versionControls The modules the harness has.
 * @returns Nothing.
 * @throws {UnknownVersionControlError} A CI validator names a module the table lacks.
 */
export function requireVersionControls(machine: StateMachine, versionControls: VersionControlTable): void {
  for (const definition of Object.values(machine.validators)) handlerFactory(definition, versionControls);
}

/**
 * Describe the validators that will judge a station, for its session's prompt
 * and the commands it may run. Call it when a station is entered or resumed.
 *
 * @param options The machine, the station, the host and the version control table.
 * @returns One brief per validator, in the order they run. Empty when nothing judges the station.
 * @throws {UnknownValidatorError} The station names a validator the machine does not define.
 * @throws {UnknownVersionControlError} A CI validator of the station names a module the table lacks.
 */
export function validatorBriefs(options: ValidatorOptions): readonly ValidatorBrief[] {
  return handlersOf(options).map(({ validator, handler }) => {
    const { requirement, commands } = handler;
    return { validator, requirement, commands };
  });
}

/**
 * Judge a station that reported pass by running every validator it names, in
 * order. Call it before following the station's pass transition. Can start
 * processes in the project root and take many minutes. Tells `onProgress` as
 * each validator starts and finishes.
 *
 * @param options The machine, the station, the host, the version control table and who to tell of progress.
 * @returns Every failure, and the problem when a validator could not run. The station's pass stands when there is neither.
 * @throws {UnknownValidatorError} The station names a validator the machine does not define.
 * @throws {UnknownVersionControlError} A CI validator of the station names a module the table lacks.
 * @throws {Error} `onProgress` rejected, with the error it rejected with.
 */
export async function runValidators(options: ValidatorRunOptions): Promise<ValidatorsResult> {
  const failures: ValidatorFailure[] = [];
  for (const [position, { validator, handler }] of handlersOf(options).entries()) {
    await options.onProgress?.({ validator, position, state: "running" });
    let verdict: Verdict;
    try {
      verdict = await handler.judge();
    } catch (error) {
      return { failures, problem: messageOf(error) };
    }
    await options.onProgress?.({ validator, position, state: verdict.passed ? "pass" : "fail" });
    if (!verdict.passed) failures.push({ validator, reason: verdict.reason, commands: verdict.commands });
  }
  return { failures, problem: undefined };
}

/** One validator a station is judged by, with the handler that runs it. */
interface NamedHandler {
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  readonly handler: ValidatorHandler;
}

/** The handler of each validator that judges a station, in order. A station set to `yolo` has none (ADR-0005). */
function handlersOf({ machine, station, host, versionControls }: ValidatorOptions): NamedHandler[] {
  const definition = machine.stations[station];
  if (definition === undefined || definition.onValidatorFail === "yolo") return [];
  return (definition.validators ?? []).map((validator) => {
    const found = machine.validators[validator];
    if (found === undefined) throw new UnknownValidatorError(validator);
    return { validator, handler: handlerFactory(found, versionControls)(host) };
  });
}

/** Pick what builds a validator's handler, the one place that tells a command from a CI check. */
function handlerFactory(
  definition: ValidatorDefinition,
  versionControls: VersionControlTable,
): (host: Host) => ValidatorHandler {
  if ("command" in definition) return (host) => commandHandler(definition.command, host);
  const factory = Object.hasOwn(versionControls, definition.ci) ? versionControls[definition.ci] : undefined;
  if (factory === undefined) throw new UnknownVersionControlError(definition.ci, Object.keys(versionControls));
  return factory;
}
