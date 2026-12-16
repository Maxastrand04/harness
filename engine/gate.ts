import type { Host } from "../host/host.ts";
import { CommandFailedError } from "./errors/command-failed.ts";
import { commitSubjects, ghJson, output, remoteBranchExists, startSubject } from "./github.ts";

/** How much of the user a ticket needs, from its `effort:` label. A trivial ticket never passes the gate. */
export type TicketLevel = "minor" | "medium" | "major";

/** What the gate found: the ticket to run, or the one line saying why the run cannot start. */
export type GateResult =
  | {
      readonly stop: undefined;
      readonly issue: number;
      readonly level: TicketLevel;
      readonly branch: string;
    }
  | { readonly stop: string };

/** What `gh issue view` prints for the fields the gate asks for. */
interface Issue {
  readonly title: string;
  readonly body: string;
  readonly labels: readonly { readonly name: string }[];
}

/** One PR as `gh pr list` prints it. */
interface PullRequest {
  readonly number: number;
  readonly state: "OPEN" | "MERGED" | "CLOSED";
}

/** What a label starts with when it names a ticket's level. */
const EFFORT_PREFIX = "effort:";

/** Each leg word a ticket branch's commit can end in, to how the gate names it. */
const LEG_NAMES: ReadonlyMap<string, string> = new Map([
  ["architect red", "red, by `architect-ticket`"],
  ["implement green", "green, by `implement-ticket`"],
  ["refactor", "refactor, by `refactor-ticket`"],
  ["regression", "regression, by `refactor-ticket`"],
  ["spec gap", "spec gap, by `refactor-ticket`"],
  ["module halt", "module halt, by `refactor-ticket`"],
  ["code break", "code break, by `refactor-ticket`"],
  ["tidy and fold", "tidy and fold, by `unit-test-ticket`"],
  ["red", "red, by `execute-ticket`"],
  ["green", "green, by `execute-ticket`"],
  ["work before review", "work before review, by `review-diff`"],
  ["smells and records", "smells and records, by `review-diff`"],
  ["spec drift", "spec drift, by `review-diff`"],
]);

/**
 * Check a ticket from GitHub and git before any model runs, so a ticket that
 * can't go ahead stops at no cost. Fetches origin and changes nothing else.
 *
 * @param host The host that runs `gh` and `git` in the project root.
 * @param ticket `42`, `#42` or a GitHub issue URL.
 * @param branch The branch the user named. Left out, it comes from the ticket's
 *   `## Branch` section, else from a slug of its title.
 * @returns The issue number, level and branch, or `stop` holding the line to
 *   show when the run cannot start.
 */
export async function gate(host: Host, ticket: string, branch?: string): Promise<GateResult> {
  const reference = /^(?:#?(\d+)|https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/(\d+)\/?)$/.exec(ticket);
  if (reference === null) return { stop: `not an issue reference: ${JSON.stringify(ticket)}` };
  try {
    return await check(host, Number(reference[1] ?? reference[2]), branch);
  } catch (error) {
    if (error instanceof CommandFailedError) return { stop: error.message };
    throw error;
  }
}

/** Run the gate's checks in order, the ones that need only the issue first. */
async function check(host: Host, issue: number, named: string | undefined): Promise<GateResult> {
  const found = await ghJson<Issue>(host, ["issue", "view", String(issue), "--json", "number,title,body,labels"]);
  const efforts = found.labels.flatMap(({ name }) =>
    name.startsWith(EFFORT_PREFIX) ? [name.slice(EFFORT_PREFIX.length)] : [],
  );
  if (efforts.includes("trivial")) {
    return { stop: "This ticket is labelled trivial because no test covers it. Run a supervised session instead." };
  }
  const level = efforts.find((effort) => effort === "minor" || effort === "medium" || effort === "major");
  if (level === undefined) {
    return { stop: `#${issue} has no effort label. Label it per ticket-shapes.md and start again.` };
  }
  if (/^## Question\b/m.test(found.body) && !/^## Spec\b/m.test(found.body)) {
    return { stop: `#${issue} is a question ticket. Nothing to implement.` };
  }

  const branch = named ?? branchFromTicket(found, issue);
  const stop = (await endedPr(host, branch)) ?? (await startedRun(host, issue, branch));
  return stop === undefined ? { stop, issue, level, branch } : { stop };
}

/** The branch the ticket's `## Branch` section names, else a slug of its title. */
function branchFromTicket({ title, body }: Issue, issue: number): string {
  const section = body.split(/^## /m).find((part) => /^Branch[ \t\r]*\n/.test(part));
  const code = section === undefined ? undefined : /`([^`]+)`/.exec(section)?.[1];
  if (code !== undefined) return code.replace(/<[^>]*>/, String(issue));
  const slug = title
    .replace(/^\w+:\s*/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${issue}-${slug}`;
}

/** Why the branch's PRs rule out a run, when none is open and one has merged or closed. */
async function endedPr(host: Host, branch: string): Promise<string | undefined> {
  const prs = await ghJson<readonly PullRequest[]>(host, [
    "pr", "list", "--head", branch, "--state", "all", "--json", "number,state,url",
  ]);
  if (prs.some((pr) => pr.state === "OPEN")) return undefined;
  const merged = prs.find((pr) => pr.state === "MERGED");
  if (merged !== undefined) {
    return `The PR for ${branch} merged as #${merged.number}. More work needs a new ticket and branch.`;
  }
  const closed = prs.find((pr) => pr.state === "CLOSED");
  if (closed === undefined) return undefined;
  return `The PR for ${branch} was closed as #${closed.number}. Reopen it or start a new ticket branch.`;
}

/** Why the remote branch rules out a run, when it has commits past its start commit. */
async function startedRun(host: Host, issue: number, branch: string): Promise<string | undefined> {
  await output(host, "git", ["fetch", "-q", "origin"]);
  if (!(await remoteBranchExists(host, branch))) return undefined;
  const subjects = await commitSubjects(host, `origin/${branch}`);
  if (subjects.indexOf(startSubject(issue)) <= 0) return undefined;
  const leg = new RegExp(`^\\w+: #${issue} (.+)$`).exec(subjects[0] ?? "")?.[1];
  const reached = LEG_NAMES.get(leg ?? "") ?? "an unknown leg";
  return `#${issue}'s branch already reached ${reached}. tdd-ticket doesn't resume an interrupted run.`;
}
