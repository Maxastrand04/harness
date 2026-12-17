import type { Host, HostProcess } from "../../host/host.ts";
import { NoBranchError } from "../errors/no-branch.ts";
import type { CiVerdict, VersionControl } from "../vc.ts";

/** One minute, in milliseconds. */
const MINUTE = 60_000;

/** How long the module waits for a commit's first check to appear, in milliseconds. */
export const CHECKS_APPEAR_LIMIT = MINUTE;

/** How long the module waits for a commit's checks to finish once they have appeared, in milliseconds. */
export const CHECKS_FINISH_LIMIT = 30 * MINUTE;

/** How long the module waits between two looks at the checks, in milliseconds. */
const CHECKS_POLL_INTERVAL = 10_000;

/**
 * Make the module that judges GitHub's checks on the current branch's pull
 * request. Put it in the version control table under the name CI validators
 * give it. Its module runs `git` and `gh` in the project root.
 *
 * @param host The host that runs the commands and lets time pass.
 * @returns The GitHub module.
 */
export function githubVersionControl(host: Host): VersionControl {
  return {
    async judgeChecks(): Promise<CiVerdict> {
      const branch = await gitAnswer(host, ["symbolic-ref", "--short", "HEAD"]);
      const commit = await gitAnswer(host, ["rev-parse", "HEAD"]);
      return waitForVerdict(host, branch, commit);
    },
  };
}

/** Ask git one thing about the current branch. Any failure means there is no branch to judge. */
async function gitAnswer(host: Host, args: readonly string[]): Promise<string> {
  const { text, exitCode } = await finish(host.startProcess("git", args));
  // git's warnings share the output with its answer.
  const answer = text.split("\n").findLast((line) => line !== "" && !line.startsWith("warning:"));
  if (exitCode !== 0 || answer === undefined) {
    throw new NoBranchError(`git ${args.join(" ")} exited ${exitCode}: ${text}`);
  }
  return answer;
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
    return `The PR's head is ${pr.headRefOid}, so there are no checks for this commit. It may not be pushed`;
  }
  const checks = (pr.statusCheckRollup ?? []).map(checkFrom);
  return checks.length > 0 ? checks : "There are no CI checks on the head commit";
}

/** Wait for the commit's checks to appear and finish, then judge them. */
async function waitForVerdict(host: Host, branch: string, commit: string): Promise<CiVerdict> {
  let appearing = 0;
  let finishing = 0;
  for (;;) {
    const checks = await readChecks(host, branch, commit);
    if (typeof checks === "string") {
      if (appearing >= CHECKS_APPEAR_LIMIT) return rejection(commit, checks, []);
      appearing += CHECKS_POLL_INTERVAL;
    } else {
      appearing = 0;
      const running = checks.filter((check) => check.state === "pending");
      if (running.length === 0 || finishing >= CHECKS_FINISH_LIMIT) return verdictOn(commit, checks);
      finishing += CHECKS_POLL_INTERVAL;
    }
    await host.wait(CHECKS_POLL_INTERVAL);
  }
}

function verdictOn(commit: string, checks: readonly Check[]): CiVerdict {
  const named = (state: Check["state"]): string =>
    checks.filter((check) => check.state === state).map((check) => check.name).join(", ");
  const failed = named("fail");
  const running = named("pending");
  const reasons: string[] = [];
  if (failed !== "") reasons.push(`Failed checks: ${failed}`);
  if (running !== "") reasons.push(`Checks still running after ${CHECKS_FINISH_LIMIT / MINUTE} minutes: ${running}`);
  if (reasons.length === 0) return { passed: true };
  const runIds = checks.flatMap((check) => (check.state === "fail" && check.runId !== undefined ? [check.runId] : []));
  const logCommands = [...new Set(runIds)].map((runId) => `gh run view ${runId} --log-failed`);
  return rejection(commit, reasons.join(". "), logCommands);
}

/** A verdict that the checks on this commit did not pass. */
function rejection(commit: string, why: string, logCommands: readonly string[]): CiVerdict {
  return { passed: false, reason: `On commit ${commit}: ${why}`, logCommands };
}
