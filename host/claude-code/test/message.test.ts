import { describe, expect, test } from "claude-code/testing";
import type { RunProblem, RunSnapshot } from "../../../engine/snapshot.ts";
import { runMessage } from "../message.ts";

/** A run paused on the given problem. */
function pausedWith(problem: RunProblem): RunSnapshot {
  return {
    id: "run-1",
    machine: {
      name: "full",
      start: "build",
      defaultVisitLimit: 3,
      stations: { build: { skill: "build-it", runner: "claude", model: "opus", harnessHooks: ["push-work"], next: {} } },
      inputs: {},
      validators: {},
      harnessHooks: { "push-work": { on: "report", command: "~/scripts/upload.sh" } },
    },
    inputs: {},
    status: "paused",
    current: "build",
    enteredAt: 0,
    stations: { build: "paused" },
    visits: { build: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem,
    outcome: undefined,
    session: undefined,
    folder: { path: "/work/shop", worktree: undefined },
    owner: { processId: 4200, startedAt: "Fri Jan  1 10:00:00 2027" },
    entry: { rerun: false, message: undefined },
    result: undefined,
    hookFailures: {},
    parts: {},
    denied: {},
  };
}

describe("the message about a run paused on a harness hook", () => {
  test("names the hook that failed", () => {
    /** The main agent has to know which script to fix. */
    const run = pausedWith({
      station: "build",
      step: "hook",
      printed: "not logged in",
      timesInARow: 1,
      hook: { name: "push-work", moment: "report", position: 0 },
    });
    expect(runMessage(run)).toContain("push-work");
  });

  test("falls back to naming a harness hook when the hook details are missing", () => {
    /** A paused hook problem without hook metadata still names the step. */
    const run = pausedWith({
      station: "build",
      step: "hook",
      printed: "not logged in",
      timesInARow: 1,
    });
    expect(runMessage(run)).toContain("running a harness hook");
  });

  test("falls back when nothing was printed", () => {
    /** An empty printed string gets the same fallback as missing output. */
    const run = pausedWith({
      station: "build",
      step: "hook",
      printed: "",
      timesInARow: 1,
      hook: { name: "push-work", moment: "report", position: 0 },
    });
    expect(runMessage(run)).toContain("No output was captured.");
  });
});
