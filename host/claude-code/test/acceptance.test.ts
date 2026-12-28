import { describe, expect, test } from "claude-code/testing";
import type { RunSnapshot } from "../../../engine/snapshot.ts";
import { runMessage } from "../message.ts";

/** A run paused because the harness hook `push-work` failed. */
const PAUSED: RunSnapshot = {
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
  problem: {
    station: "build",
    step: "hook",
    printed: "not logged in",
    timesInARow: 1,
    hook: { name: "push-work", moment: "report", position: 0 },
  },
  outcome: undefined,
  session: undefined,
  denied: {},
};

describe("the message about a run paused on a harness hook", () => {
  test("names the hook that failed", () => {
    /** The main agent has to know which script to fix. */
    expect(runMessage(PAUSED)).toContain("push-work");
  });
});
