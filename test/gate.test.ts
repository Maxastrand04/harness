import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { gate } from "../engine/gate.ts";
import { FakeGitHub, REPO_URL } from "./fake-github.ts";

const BRANCH = "9-gate-port";
const PASSED = { stop: undefined, issue: 9, level: "minor", branch: BRANCH };
/** The commands that only read, `git fetch` updating remote-tracking refs alone. */
const READS = /^(gh issue view|gh pr list|git fetch|git rev-parse|git log) /;

describe("gate", () => {
  for (const ticket of ["9", "#9", `${REPO_URL}/issues/9`]) {
    test(`accepts the ticket written as ${ticket}`, async () => {
      assert.deepEqual(await gate(new FakeGitHub(), ticket), PASSED);
    });
  }

  test("reads the issue, the ticket PR and the remote branch through the host and changes nothing", async () => {
    const github = new FakeGitHub();
    github.addBranch(BRANCH, ["chore: #9 start"], "main");
    github.addPr(BRANCH, "OPEN");
    const before = JSON.stringify([github.issue, github.prs, [...github.branches]]);

    await gate(github, "9");

    for (const prefix of ["gh issue view 9 ", `gh pr list --head ${BRANCH} `, "git fetch "]) {
      assert.ok(github.calls.some((call) => call.startsWith(prefix)), prefix);
    }
    assert.ok(github.calls.some((call) => call.includes(`origin/${BRANCH}`)));
    assert.deepEqual(github.calls.filter((call) => !READS.test(call)), []);
    assert.equal(JSON.stringify([github.issue, github.prs, [...github.branches]]), before);
  });

  test("takes the branch the caller named over the ticket's", async () => {
    assert.deepEqual(await gate(new FakeGitHub(), "9", "my-branch"), { ...PASSED, branch: "my-branch" });
  });

  test("takes the ticket's Branch section with the issue number prepended", async () => {
    const github = new FakeGitHub();
    github.issue.body = "## Spec\r\n\r\n- A `gate`\r\n\r\n## Branch\r\n\r\nUse `<number>-other-slug`.\r\n";

    assert.deepEqual(await gate(github, "9"), { ...PASSED, branch: "9-other-slug" });
  });

  test("slugs the title when the ticket has no Branch section", async () => {
    const github = new FakeGitHub();
    github.issue.title = "fix: Expire idle sessions!";
    github.issue.body = "## Spec\n\n- Expire `them`\n";

    assert.deepEqual(await gate(github, "9"), { ...PASSED, branch: "9-expire-idle-sessions" });
  });

  for (const level of ["minor", "medium", "major"]) {
    test(`returns the level ${level} from the effort label with the branch`, async () => {
      const github = new FakeGitHub();
      github.issue.labels = [`effort:${level}`];

      assert.deepEqual(await gate(github, "9"), { ...PASSED, level });
    });
  }

  test("passes a branch that holds only its start commit", async () => {
    const github = new FakeGitHub();
    github.addBranch(BRANCH, ["chore: #9 start"], "main");
    github.warnings = ["warning: something on stderr"];

    assert.deepEqual(await gate(github, "9"), PASSED);
  });

  test("passes a branch with an open PR beside a merged one", async () => {
    const github = new FakeGitHub();
    github.addPr(BRANCH, "MERGED");
    github.addPr(BRANCH, "OPEN");

    assert.deepEqual(await gate(github, "9"), PASSED);
  });

  test("stops on a trivial ticket", async () => {
    const github = new FakeGitHub();
    github.issue.labels = ["effort:trivial"];

    assert.deepEqual(await gate(github, "9"), {
      stop: "This ticket is labelled trivial because no test covers it. Run a supervised session instead.",
    });
  });

  test("stops on a ticket with no effort label", async () => {
    const github = new FakeGitHub();
    github.issue.labels = ["epic:task"];

    assert.deepEqual(await gate(github, "9"), {
      stop: "#9 has no effort label. Label it per ticket-shapes.md and start again.",
    });
  });

  test("stops on a question ticket", async () => {
    const github = new FakeGitHub();
    github.issue.body = "## Question\n\nWhich one?\n";

    assert.deepEqual(await gate(github, "9"), { stop: "#9 is a question ticket. Nothing to implement." });
  });

  test("stops on a branch whose PR already merged", async () => {
    const github = new FakeGitHub();
    github.addPr(BRANCH, "MERGED");

    assert.deepEqual(await gate(github, "9"), {
      stop: `The PR for ${BRANCH} merged as #20. More work needs a new ticket and branch.`,
    });
  });

  test("stops on a branch whose PR was closed unmerged", async () => {
    const github = new FakeGitHub();
    github.addPr(BRANCH, "CLOSED");

    assert.deepEqual(await gate(github, "9"), {
      stop: `The PR for ${BRANCH} was closed as #20. Reopen it or start a new ticket branch.`,
    });
  });

  const legs = [
    { subject: "test: #9 architect red", named: "red, by `architect-ticket`" },
    { subject: "feat: #9 implement green", named: "green, by `implement-ticket`" },
    { subject: "refactor: #9 refactor", named: "refactor, by `refactor-ticket`" },
    { subject: "test: #9 red", named: "red, by `execute-ticket`" },
    { subject: "fix: #9 spec drift", named: "spec drift, by `review-diff`" },
    { subject: "chore: tidy by hand", named: "an unknown leg" },
  ];
  for (const { subject, named } of legs) {
    test(`stops on a branch past its start commit, naming ${named}`, async () => {
      const github = new FakeGitHub();
      github.addBranch(BRANCH, ["chore: #9 start", "test: #9 tidy and fold", subject], "main");

      assert.deepEqual(await gate(github, "9"), {
        stop: `#9's branch already reached ${named}. tdd-ticket doesn't resume an interrupted run.`,
      });
    });
  }

  for (const ticket of ["nine", "#", "9a", "https://github.com/someone/project/pull/9"]) {
    test(`refuses the malformed reference ${ticket} before any GitHub call`, async () => {
      const github = new FakeGitHub();

      assert.deepEqual(await gate(github, ticket), { stop: `not an issue reference: "${ticket}"` });
      assert.deepEqual(github.calls, []);
    });
  }

  const commands = [
    { prefix: "gh issue view", named: "gh issue view" },
    { prefix: "gh pr list", named: "gh pr list" },
    { prefix: "git fetch", named: "git fetch" },
    { prefix: "git rev-parse", named: "git rev-parse" },
    { prefix: "git log", named: "git log" },
  ];
  for (const { prefix, named } of commands) {
    test(`stops when ${named} fails, naming it and the first line of its error`, async () => {
      const github = new FakeGitHub();
      github.addBranch(BRANCH, ["chore: #9 start"], "main");
      // rev-parse exits 1 for a missing branch, so its failure here is told apart by its output.
      github.failure = { prefix, lines: ["fatal: broken", "second line"] };

      assert.deepEqual(await gate(github, "9"), { stop: `${named} failed: fatal: broken` });
    });
  }
});
