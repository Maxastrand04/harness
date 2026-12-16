import type { Host } from "../host/host.ts";
import { CommandFailedError } from "./errors/command-failed.ts";
import { commitSubjects, ghJson, output, remoteBranchExists, startSubject } from "./github.ts";

/** The ticket PR's draft body, up to its `Closes` line. */
const DRAFT_NOTE =
  "> *Draft. Development history for this ticket collects in the comments below. " +
  "The description is rewritten when the branch is ready.*";

/** The first line of the ticket PR's decisions comment. */
const DECISIONS_HEADING = "## Decisions";

/**
 * Put a ticket's remote branch, start commit, draft ticket PR, issue link and
 * decisions comment in place on GitHub before any station runs. It reuses what
 * already exists, so a retry after a failure creates nothing twice. The local
 * checkout stays as it is.
 *
 * @param host The host that runs `gh` and `git` in the project root.
 * @param issue The ticket's issue number, from the gate.
 * @param branch The ticket branch, from the gate.
 * @returns `undefined` when every piece is in place, else one line naming the
 *   command that failed and the first line of its error.
 */
export async function setUpTicket(host: Host, issue: number, branch: string): Promise<string | undefined> {
  try {
    const repo = await ghJson<{ readonly defaultBranchRef: { readonly name: string } }>(host, [
      "repo", "view", "--json", "defaultBranchRef",
    ]);
    const base = repo.defaultBranchRef.name;
    await pushStartCommit(host, issue, branch, base);
    const ticket = await ghJson<{ readonly title: string; readonly comments: readonly Comment[] }>(host, [
      "issue", "view", String(issue), "--json", "title,comments",
    ]);
    const url = await openTicketPr(host, issue, branch, base, ticket.title);
    await linkTicketPr(host, issue, ticket.comments, url);
    await addDecisionsComment(host, url);
    return undefined;
  } catch (error) {
    if (error instanceof CommandFailedError) return error.message;
    throw error;
  }
}

/** A comment on an issue or PR, as `gh` prints it. */
interface Comment {
  readonly body: string;
}

/**
 * Give the remote branch its empty start commit, unless it holds one. The fetch
 * prunes, so a branch deleted on origin starts again from the default branch.
 */
async function pushStartCommit(host: Host, issue: number, branch: string, base: string): Promise<void> {
  await output(host, "git", ["fetch", "-q", "--prune", "origin"]);
  const parent = (await remoteBranchExists(host, branch)) ? `origin/${branch}` : `origin/${base}`;
  const subject = startSubject(issue);
  if ((await commitSubjects(host, `origin/${base}..${parent}`)).includes(subject)) return;
  const written = await output(host, "git", [
    "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", subject, "-m", `Issue: #${issue}`,
  ]);
  const commit = written.find((line) => /^[0-9a-f]{40,}$/.test(line));
  if (commit === undefined) throw new CommandFailedError("git commit-tree", written[0] ?? "");
  await output(host, "git", ["push", "-q", "origin", `${commit}:refs/heads/${branch}`]);
}

/** The URL of the branch's open PR, opening the draft ticket PR when there is none. */
async function openTicketPr(host: Host, issue: number, branch: string, base: string, title: string): Promise<string> {
  const [open] = await ghJson<readonly { readonly url: string }[]>(host, [
    "pr", "list", "--head", branch, "--state", "open", "--json", "number,url",
  ]);
  if (open !== undefined) return open.url;
  const printed = await output(host, "gh", [
    "pr", "create", "--draft", "--head", branch, "--base", base, "--title", title,
    "--body", `${DRAFT_NOTE}\n\nCloses #${issue}\n`,
  ]);
  const url = printed.findLast((line) => line.startsWith("https://"));
  if (url === undefined) throw new CommandFailedError("gh pr create", printed[0] ?? "");
  return url;
}

/** Comment the ticket PR's URL on the issue, unless a comment already does. */
async function linkTicketPr(host: Host, issue: number, comments: readonly Comment[], url: string): Promise<void> {
  const link = `Ticket PR: ${url}`;
  if (comments.some(({ body }) => body.trim() === link)) return;
  await output(host, "gh", ["issue", "comment", String(issue), "--body", link]);
}

/** Add the empty decisions comment to the ticket PR, unless it has one. */
async function addDecisionsComment(host: Host, url: string): Promise<void> {
  const { comments } = await ghJson<{ readonly comments: readonly Comment[] }>(host, [
    "pr", "view", url, "--json", "comments",
  ]);
  if (comments.some(({ body }) => body.split(/\r?\n/, 1)[0] === DECISIONS_HEADING)) return;
  await output(host, "gh", ["pr", "comment", url, "--body", DECISIONS_HEADING]);
}
