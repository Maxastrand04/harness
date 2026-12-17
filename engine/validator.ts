import type { Host } from "../host/host.ts";
import { finish } from "../host/process.ts";
import type { VersionControlFactory, VersionControlTable } from "../vc/vc.ts";
import { UnknownValidatorError } from "./errors/unknown-validator.ts";
import { UnknownVersionControlError } from "./errors/unknown-version-control.ts";
import type { StateMachine, ValidatorDefinition } from "./machine.ts";

/** A shell command that did not exit 0. */
export interface CommandFailure {
  readonly kind: "command";
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** The exact command that ran. */
  readonly command: string;
  /** What the command exited with. */
  readonly exitCode: number;
}

/** CI checks that failed, or that gave no verdict. */
export interface CiFailure {
  readonly kind: "ci";
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** What went wrong, in the version control module's words. */
  readonly reason: string;
  /** The shell commands that read the failed logs, as the version control module gave them. Empty when there is no log to read. */
  readonly logCommands: readonly string[];
}

/** One validator that did not pass, holding what is needed to look into it but never its output (ADR-0009). */
export type ValidatorFailure = CommandFailure | CiFailure;

/** What `runValidators` needs to judge a station. */
export interface RunValidatorsOptions {
  /** The state machine that defines the station and its validators. */
  readonly machine: StateMachine;
  /** The station that reported pass, a key in the machine's `stations`. */
  readonly station: string;
  /** The host that runs the commands, and that each version control module is built on. */
  readonly host: Host;
  /** Every version control module a CI validator may name. */
  readonly versionControls: VersionControlTable;
}

/** One validator a station is judged by, under the name the station gives it. */
interface NamedValidator {
  readonly name: string;
  readonly definition: ValidatorDefinition;
}

/**
 * List the validators that judge a station, to run them or to tell its session
 * about them. A station set to `yolo` has none (ADR-0005).
 *
 * @param machine The machine that defines the station and its validators.
 * @param station The station's name, a key in the machine's `stations`.
 * @returns Each validator's name and definition, in the order they run.
 * @throws {UnknownValidatorError} The station names a validator the machine does not define.
 */
export function validatorsOf(machine: StateMachine, station: string): NamedValidator[] {
  const definition = machine.stations[station];
  if (definition === undefined || definition.onValidatorFail === "yolo") return [];
  return (definition.validators ?? []).map((name) => {
    const found = machine.validators[name];
    if (found === undefined) throw new UnknownValidatorError(name);
    return { name, definition: found };
  });
}

/**
 * Find the version control module a CI validator names.
 *
 * @param name The name the validator gives in `ci`.
 * @param versionControls The modules the harness has.
 * @returns The module's factory.
 * @throws {UnknownVersionControlError} The table has no module of that name.
 */
export function versionControlNamed(name: string, versionControls: VersionControlTable): VersionControlFactory {
  const factory = Object.hasOwn(versionControls, name) ? versionControls[name] : undefined;
  if (factory === undefined) throw new UnknownVersionControlError(name, Object.keys(versionControls));
  return factory;
}

/**
 * Judge a station that reported pass by running every validator it names, in
 * order. Call it before following the station's pass transition. Runs the
 * validators' commands in the project root, and has each CI validator's version
 * control module judge the checks.
 *
 * @param options The machine, the station, the host and the version control table.
 * @returns Every failure, in the order the validators ran. Empty when the station's pass stands.
 * @throws {UnknownValidatorError} The station names a validator the machine does not define.
 * @throws {UnknownVersionControlError} A CI validator of the station names a module the table lacks.
 * @throws {NoBranchError} The project folder has no current branch whose checks can be judged.
 */
export async function runValidators(options: RunValidatorsOptions): Promise<readonly ValidatorFailure[]> {
  const { machine, station, host, versionControls } = options;
  const failures: ValidatorFailure[] = [];
  for (const { name, definition } of validatorsOf(machine, station)) {
    if ("command" in definition) {
      const { command } = definition;
      const { exitCode } = await finish(host.startProcess("sh", ["-c", command]));
      if (exitCode !== 0) failures.push({ kind: "command", validator: name, command, exitCode });
    } else {
      const verdict = await versionControlNamed(definition.ci, versionControls)(host).judgeChecks();
      if (!verdict.passed) {
        const { reason, logCommands } = verdict;
        failures.push({ kind: "ci", validator: name, reason, logCommands });
      }
    }
  }
  return failures;
}
