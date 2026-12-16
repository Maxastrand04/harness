import type { Host } from "../host/host.ts";
import { CommandFailedError } from "./errors/command-failed.ts";

/** Marks a commit subject apart from any warning printed beside it. */
const SUBJECT_MARK = "subject:";

/** What a finished command printed, stdout and stderr together, and how it exited. */
interface Finished {
  readonly lines: readonly string[];
  readonly exitCode: number;
}

/**
 * Run a `git` or `gh` command that has to succeed.
 *
 * @param host The host that runs it.
 * @param command The program.
 * @param args Its arguments.
 * @returns The lines it printed, stdout and stderr together.
 * @throws {CommandFailedError} It did not exit 0.
 */
export async function output(host: Host, command: "git" | "gh", args: readonly string[]): Promise<readonly string[]> {
  const finished = await run(host, command, args);
  if (finished.exitCode !== 0) throw failed(command, args, finished);
  return finished.lines;
}

/**
 * Run a `gh` command that prints JSON.
 *
 * @param host The host that runs it.
 * @param args Its arguments, including `--json`.
 * @returns The parsed JSON, in the shape the caller asked `gh` for.
 * @throws {CommandFailedError} It did not exit 0, or printed no JSON.
 */
export async function ghJson<Shape>(host: Host, args: readonly string[]): Promise<Shape> {
  const lines = await output(host, "gh", args);
  const json = lines.find((line) => line.startsWith("{") || line.startsWith("["));
  if (json === undefined) throw failed("gh", args, { lines, exitCode: 0 });
  return JSON.parse(json) as Shape;
}

/**
 * Check whether origin has a branch, as of the last fetch.
 *
 * @param host The host that runs git.
 * @param branch The branch's name.
 * @returns `true` when `origin/<branch>` exists.
 * @throws {CommandFailedError} git could not tell.
 */
export async function remoteBranchExists(host: Host, branch: string): Promise<boolean> {
  const args = ["rev-parse", "--verify", "-q", `origin/${branch}`];
  const finished = await run(host, "git", args);
  if (finished.exitCode === 0) return true;
  if (finished.exitCode === 1 && finished.lines.length === 0) return false;
  throw failed("git", args, finished);
}

/**
 * Read the commit subjects of a revision or range.
 *
 * @param host The host that runs git.
 * @param range A revision such as `origin/main`, or a range `from..to`.
 * @returns The subjects, newest first.
 * @throws {CommandFailedError} git could not read the range.
 */
export async function commitSubjects(host: Host, range: string): Promise<string[]> {
  const lines = await output(host, "git", ["log", `--format=${SUBJECT_MARK}%s`, range]);
  return lines.filter((line) => line.startsWith(SUBJECT_MARK)).map((line) => line.slice(SUBJECT_MARK.length));
}

/**
 * Write the subject of a ticket branch's empty first commit.
 *
 * @param issue The ticket's issue number.
 * @returns The subject.
 */
export function startSubject(issue: number): string {
  return `chore: #${issue} start`;
}

/** Run a command to its end, whatever it exits with. */
async function run(host: Host, command: string, args: readonly string[]): Promise<Finished> {
  const process = host.startProcess(command, args);
  const lines: string[] = [];
  for await (const line of process.output) lines.push(line);
  return { lines, exitCode: await process.exited };
}

/** `gh` is named with its subcommand's two words, `git` with one. */
function failed(command: "git" | "gh", args: readonly string[], finished: Finished): CommandFailedError {
  const name = [command, ...args.slice(0, command === "gh" ? 2 : 1)].join(" ");
  return new CommandFailedError(name, finished.lines.find((line) => line.trim() !== "") ?? "");
}
