import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { ConfigProblemsError } from "../host/errors/config-problems.ts";
import { MissingBranchError } from "../host/errors/missing-branch.ts";
import { MissingFileError } from "../host/errors/missing-file.ts";
import { WorktreesOffError } from "../host/errors/worktrees-off.ts";
import type { Host } from "../host/host.ts";
import { Runs } from "../host/runs.ts";

const PROJECT = "/work/shop";

/** The way into the engine for a project with this repo config. Its host can do nothing but read that file. */
function runsWith(repoConfig?: string): Runs {
  const host = {
    readTextFile: async (path: string) => {
      if (path === `${PROJECT}/.harness/config.json` && repoConfig !== undefined) return repoConfig;
      throw new MissingFileError(path);
    },
  } as unknown as Host;
  return new Runs(host, PROJECT, async () => {});
}

const onBranch = (runs: Runs, branch: string | undefined): Promise<string> =>
  runs.start({ machine: "quick", branch, inputs: {} });

describe("naming a branch for a start", () => {
  for (const [when, repoConfig] of [
    ["there is no repo config", undefined],
    ["the repo config turns worktrees off", '{ "worktrees": false }'],
  ] as const) {
    test(`is refused when ${when}`, async () => {
      /** A branch is not silently ignored. */
      await assert.rejects(onBranch(runsWith(repoConfig), "login"), WorktreesOffError);
    });
  }

  test("names the setting when it is refused", async () => {
    /** The user learns what to change. */
    await assert.rejects(onBranch(runsWith(), "login"), /"worktrees".*\.harness\/config\.json/);
  });

  for (const [when, branch] of [
    ["none is named", undefined],
    ["the name is empty", ""],
  ] as const) {
    test(`is required with worktrees on, so a start is refused when ${when}`, async () => {
      /** No run works in the project folder once worktrees are on. */
      await assert.rejects(onBranch(runsWith('{ "worktrees": true }'), branch), MissingBranchError);
    });
  }

  test("is not reached when the project's repo config can't be read", async () => {
    /** Whether worktrees are on is unknown, so the user is told what is wrong with the file. */
    await assert.rejects(onBranch(runsWith("{"), "login"), ConfigProblemsError);
  });
});

describe("looking up the worktrees setting", () => {
  for (const worktrees of [true, false]) {
    test(`tells a form that worktrees are ${worktrees ? "on" : "off"}`, async () => {
      /** A form learns whether to show the branch field. */
      assert.deepEqual(await runsWith(JSON.stringify({ worktrees })).worktrees(), { ok: true, worktrees });
    });
  }
});
