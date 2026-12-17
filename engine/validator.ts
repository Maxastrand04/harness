import type { Host, HostProcess } from "../host/host.ts";
import { UnknownValidatorError } from "./errors/unknown-validator.ts";
import type { StateMachine, ValidatorDefinition } from "./machine.ts";
import type { VersionControlTable } from "../vc/vc.ts";

/** One minute, in milliseconds. */
const MINUTE = 60_000;

/** How long the CI validator waits for a commit's first check to appear, in milliseconds. */
export const CHECKS_APPEAR_LIMIT = MINUTE;

/** How long the CI validator waits for a commit's checks to finish once they have appeared, in milliseconds. */
export const CHECKS_FINISH_LIMIT = 30 * MINUTE;

/** A shell command that did not exit 0. */
export interface CommandFailure {
  readonly kind: "command";
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** The exact command that ran. */
  readonly command: string;
  /** What the command exited with. */
  readonly exitCode: number;
  /** The branch's head commit when it ran. */
  readonly commit: string;
}

/** Work the station left uncommitted, so its command validators did not judge the head commit alone. */
export interface UncommittedFailure {
  readonly kind: "uncommitted";
  /** What to call the failure beside the validators' own names. */
  readonly validator: string;
  /** The branch's head commit, which lacks the changes. */
  readonly commit: string;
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
export type ValidatorFailure = CommandFailure | UncommittedFailure | CiFailure;

/** What `runValidators` needs to judge a station. */
export interface RunValidatorsOptions {
  /** The state machine that defines the station and its validators. */
  readonly machine: StateMachine;
  /** The station that reported pass, a key in the machine's `stations`. */
  readonly station: string;
  /** The branch whose head commit is judged. */
  readonly branch: string;
  /** The host that runs the commands, and that each version control module is built on. */
  readonly host: Host;
  /** Every version control module a CI validator may name. */
  readonly versionControls: VersionControlTable;
}

/** How long the CI validator waits between two looks at the checks, in milliseconds. */
const CHECKS_POLL_INTERVAL = 10_000;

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
 * Write the command that reads a failed GitHub run's log, for a session to run
 * in place of being sent the log (ADR-0009).
 *
 * @param runId The GitHub Actions run's id.
 * @returns The shell command.
 */
export function logCommand(runId: string): string {
  return `gh run view ${runId} --log-failed`;
}

/**
 * Judge a station that reported pass by running every validator it names, in
 * order. Call it before following the station's pass transition. Runs the
 * validators' commands in the project root, and has each CI validator's version
 * control module judge the checks. Uncommitted changes fail a station that has
 * command validators.
 *
 * @param options The machine, the station, the branch, the host and the version control table.
 * @returns Every failure, uncommitted changes first and then the validators in the order they ran. Empty when the station's pass stands.
 * @throws {UnknownValidatorError} The station names a validator the machine does not define.
 * @throws {UnknownVersionControlError} A CI validator of the station names a module the table lacks.
 * @throws {NoBranchError} The project folder has no current branch whose checks can be judged.
 */
export async function runValidators(options: RunValidatorsOptions): Promise<readonly ValidatorFailure[]> {
  const { machine, station, branch, host } = options;
  const validators = validatorsOf(machine, station);
  if (validators.length === 0) return [];
  const commit = await host.headCommit(branch);
  const failures: ValidatorFailure[] = [];
  if (validators.some(({ definition }) => "command" in definition) && (await hasUncommittedChanges(host))) {
    failures.push({ kind: "uncommitted", validator: "uncommitted changes", commit });
  }
  for (const { name, definition } of validators) {
    if ("command" in definition) {
      const { command } = definition;
      const { exitCode } = await finish(host.startProcess("sh", ["-c", command]));
      if (exitCode !== 0) failures.push({ kind: "command", validator: name, command, exitCode, commit });
    } else {
      const verdict = await judgeChecks(host, branch, commit);
      if (verdict !== undefined) failures.push({ kind: "ci", validator: name, commit, ...verdict });
    }
  }
  return failures;
}

/** Whether the project has changed or untracked files that are not ignored. */
async function hasUncommittedChanges(host: Host): Promise<boolean> {
  const { text, exitCode } = await finish(host.startProcess("git", ["status", "--porcelain"]));
  if (exitCode !== 0) throw new Error(`git status exited ${exitCode}: ${text}`);
  return text !== "";
}

/** Read a process to its end. */
async function finish(process: HostProcess): Promise<{ readonly text: string; readonly exitCode: number }> {
  const lines: string[] = [];
  for await (const line of process.output) lines.push(line);
  return { text: lines.join("\n"), exitCode: await process.exited };
}

interface Check {
  readonly name: string;
  readonly state: "pass" | "fail" | "pending";
  /** The GitHub Actions run the check belongs to. A check from another service has none. */
  readonly runId: string | undefined;
}

/** One entry of `statusCheckRollup`, either a check run or a status another service set. */
interface RollupEntry {
  readonly name?: string;
  readonly context?: string;
  readonly status?: string;
  readonly conclusion?: string;
  readonly state?: string;
  readonly detailsUrl?: string;
  readonly targetUrl?: string;
}

/** What `gh pr view` prints for the fields `readChecks` asks for. */
interface PullRequest {
  readonly headRefOid: string;
  readonly statusCheckRollup: readonly RollupEntry[] | null;
}

/** Why the CI validator failed. */
type CiVerdict = Pick<CiFailure, "runIds" | "reason">;

function checkFrom(entry: RollupEntry): Check {
  return {
    name: entry.name ?? entry.context ?? "unnamed check",
    state: stateOf(entry),
    runId: /\/actions\/runs\/(\d+)/.exec(entry.detailsUrl ?? entry.targetUrl ?? "")?.[1],
  };
}

function stateOf(entry: RollupEntry): Check["state"] {
  if (entry.status !== undefined && entry.status !== "COMPLETED") return "pending";
  const result = entry.status === undefined ? entry.state : entry.conclusion;
  if (result === "PENDING" || result === "EXPECTED") return "pending";
  return result === "SUCCESS" || result === "SKIPPED" || result === "NEUTRAL" ? "pass" : "fail";
}

/** Read the one line of JSON `gh` printed, which can have stderr lines around it. */
function pullRequestIn(text: string): PullRequest | undefined {
  const json = text.split("\n").find((line) => line.startsWith("{"));
  return json === undefined ? undefined : (JSON.parse(json) as PullRequest);
}

/** The PR's checks on this commit, or why there are none to read yet. */
async function readChecks(host: Host, branch: string, commit: string): Promise<readonly Check[] | string> {
  const process = host.startProcess("gh", ["pr", "view", branch, "--json", "headRefOid,statusCheckRollup"]);
  const { text, exitCode } = await finish(process);
  if (exitCode !== 0) return `gh found no PR for branch "${branch}", or could not read it (exit code ${exitCode})`;
  const pr = pullRequestIn(text);
  if (pr === undefined) return `gh printed no JSON for branch "${branch}"`;
  if (pr.headRefOid !== commit) {
    return `The PR's head is ${pr.headRefOid}, not ${commit}, so there are no checks for it. The commit may not be pushed`;
  }
  const checks = (pr.statusCheckRollup ?? []).map(checkFrom);
  return checks.length > 0 ? checks : "There are no CI checks on the head commit";
}

/** Wait for the commit's checks to appear and finish. `undefined` means they all passed. */
async function judgeChecks(host: Host, branch: string, commit: string): Promise<CiVerdict | undefined> {
  let appearing = 0;
  let finishing = 0;
  for (;;) {
    const checks = await readChecks(host, branch, commit);
    if (typeof checks === "string") {
      if (appearing >= CHECKS_APPEAR_LIMIT) return { runIds: [], reason: checks };
      appearing += CHECKS_POLL_INTERVAL;
    } else {
      appearing = 0;
      const running = checks.filter((check) => check.state === "pending");
      if (running.length === 0 || finishing >= CHECKS_FINISH_LIMIT) return verdictOn(checks);
      finishing += CHECKS_POLL_INTERVAL;
    }
    await host.wait(CHECKS_POLL_INTERVAL);
  }
}

function verdictOn(checks: readonly Check[]): CiVerdict | undefined {
  const named = (state: Check["state"]): string =>
    checks.filter((check) => check.state === state).map((check) => check.name).join(", ");
  const failed = named("fail");
  const running = named("pending");
  const reasons: string[] = [];
  if (failed !== "") reasons.push(`Failed checks: ${failed}`);
  if (running !== "") reasons.push(`Checks still running after ${CHECKS_FINISH_LIMIT / MINUTE} minutes: ${running}`);
  if (reasons.length === 0) return undefined;
  const runIds = checks.flatMap((check) => (check.state === "fail" && check.runId !== undefined ? [check.runId] : []));
  return { runIds: [...new Set(runIds)], reason: reasons.join(". ") };
}
