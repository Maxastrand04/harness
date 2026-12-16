import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { setUpTicket } from "../engine/setup.ts";
import { FakeGitHub } from "./fake-github.ts";

const BRANCH = "9-gate-port";
const DRAFT_BODY =
  "> *Draft. Development history for this ticket collects in the comments below. " +
  "The description is rewritten when the branch is ready.*\n\nCloses #9\n";

/** Assert that every piece exists exactly once. */
function assertSetUp(github: FakeGitHub): void {
  assert.deepEqual(github.ownSubjects(BRANCH), ["chore: #9 start"]);
  const [pr, ...others] = github.prs;
  assert.ok(pr !== undefined);
  assert.deepEqual(others, []);
  assert.deepEqual(github.issue.comments, [`Ticket PR: ${github.url(pr)}`]);
  assert.deepEqual(pr.comments, ["## Decisions"]);
}

describe("setUpTicket", () => {
  test("puts an empty start commit on the remote branch on top of the default branch", async () => {
    const github = new FakeGitHub();
    github.warnings = ["warning: something on stderr"];
    const main = github.branches.get("main");

    assert.equal(await setUpTicket(github, 9, BRANCH), undefined);

    const start = github.commitAt(`origin/${BRANCH}`);
    assert.equal(start.subject, "chore: #9 start");
    assert.equal(start.body, "Issue: #9");
    assert.equal(start.parent, main);
    assert.equal(start.tree, github.commitAt("origin/main").tree);
    assert.equal(github.branches.get("main"), main);
  });

  test("opens a draft ticket PR with the draft body", async () => {
    const github = new FakeGitHub();

    await setUpTicket(github, 9, BRANCH);

    assert.deepEqual(
      github.prs.map(({ head, base, state, draft, title, body }) => ({ head, base, state, draft, title, body })),
      [{ head: BRANCH, base: "main", state: "OPEN", draft: true, title: github.issue.title, body: DRAFT_BODY }],
    );
  });

  test("comments the PR's URL on the issue and adds the empty decisions comment on the PR", async () => {
    const github = new FakeGitHub();
    github.warnings = ["warning: something on stderr"];

    await setUpTicket(github, 9, BRANCH);

    assertSetUp(github);
  });

  test("creates nothing twice when run twice", async () => {
    const github = new FakeGitHub();
    await setUpTicket(github, 9, BRANCH);
    const head = github.branches.get(BRANCH);

    assert.equal(await setUpTicket(github, 9, BRANCH), undefined);

    assertSetUp(github);
    assert.equal(github.branches.get(BRANCH), head);
  });

  test("puts the start commit on top of a remote branch that lacks it", async () => {
    const github = new FakeGitHub();
    github.addBranch(BRANCH, ["docs: a note"], "main");
    const earlier = github.branches.get(BRANCH);

    await setUpTicket(github, 9, BRANCH);

    assert.equal(github.commitAt(`origin/${BRANCH}`).parent, earlier);
  });

  test("keeps the decisions comment and issue link that already exist", async () => {
    const github = new FakeGitHub();
    github.addBranch(BRANCH, ["chore: #9 start"], "main");
    const pr = github.addPr(BRANCH, "OPEN");
    pr.comments = ["## Decisions\n\n- Kept it."];
    github.issue.comments = [`Ticket PR: ${github.url(pr)}\n`];

    assert.equal(await setUpTicket(github, 9, BRANCH), undefined);

    assert.deepEqual(pr.comments, ["## Decisions\n\n- Kept it."]);
    assert.equal(github.issue.comments.length, 1);
    assert.equal(github.prs.length, 1);
  });

  test("never checks out, creates or moves a local branch, and never touches the working tree", async () => {
    const github = new FakeGitHub();

    await setUpTicket(github, 9, BRANCH);

    const gitCommands = new Set(github.calls.filter((call) => call.startsWith("git ")).map((call) => call.split(" ")[1]));
    assert.deepEqual([...gitCommands].sort(), ["commit-tree", "fetch", "log", "push", "rev-parse"]);
  });

  const commands = [
    "gh repo view",
    "git fetch",
    "git rev-parse",
    "git log",
    "git commit-tree",
    "git push",
    "gh issue view",
    "gh pr list",
    "gh pr create",
    "gh issue comment",
    "gh pr view",
    "gh pr comment",
  ];
  for (const command of commands) {
    test(`returns one line naming ${command} when it fails`, async () => {
      const github = new FakeGitHub();
      github.failure = { prefix: command, lines: ["fatal: broken", "second line"] };

      assert.equal(await setUpTicket(github, 9, BRANCH), `${command} failed: fatal: broken`);
    });
  }

  test("stops at its first failure and leaves earlier pieces for the retry", async () => {
    const github = new FakeGitHub();
    github.failure = { prefix: "gh issue comment", lines: ["HTTP 502"] };

    await setUpTicket(github, 9, BRANCH);

    assert.ok(github.calls.at(-1)?.startsWith("gh issue comment"));
    assert.deepEqual(github.ownSubjects(BRANCH), ["chore: #9 start"]);
    assert.equal(github.prs.length, 1);
    assert.deepEqual(github.prs[0]?.comments, []);

    github.failure = undefined;
    assert.equal(await setUpTicket(github, 9, BRANCH), undefined);
    assertSetUp(github);
  });
});
