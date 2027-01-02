import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { ProblemStep, RunSnapshot } from "../engine/snapshot.ts";
import { formFields, problemView } from "../ui/start-section.ts";

const PRINTED = "You are not logged in";

/** A run paused on this step, or without a problem record when `step` is omitted. */
function pausedOn(step?: ProblemStep): RunSnapshot {
  return {
    id: "run-1",
    machine: {
      name: "full",
      start: "plan",
      defaultVisitLimit: 3,
      stations: { plan: { skill: "plan-skill", runner: "claude", model: "opus", next: {} } },
      inputs: {},
      validators: {},
    },
    inputs: {},
    status: "paused",
    current: "plan",
    enteredAt: 0,
    stations: { plan: "paused" },
    visits: { plan: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: step === undefined ? undefined : { station: "plan", step, printed: PRINTED, timesInARow: 1 },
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

describe("the pane's view of a paused run", () => {
  test("names the station", () => {
    /** The user sees where the run stands. */
    assert.equal(problemView(pausedOn("start")).station, "plan");
  });

  test("shows what was printed", () => {
    /** The user sees the problem itself. */
    assert.equal(problemView(pausedOn("start")).printed, PRINTED);
  });

  test("says what broke in different words for each step", () => {
    /** The five steps read as five different problems. */
    const steps: ProblemStep[] = ["start", "resume", "session", "validators", "hook"];
    assert.equal(new Set(steps.map((step) => problemView(pausedOn(step)).summary)).size, 5);
  });

  test("offers starting over when the session cannot be resumed", () => {
    /** With the session gone, a new one may be the only way on. */
    assert.equal(problemView(pausedOn("resume")).offersStartOver, true);
  });

  for (const step of ["start", "session", "validators", "hook"] as const) {
    test(`does not offer starting over on the ${step} step`, () => {
      /** Repeating the step loses no work, so there is nothing to agree to. */
      assert.equal(problemView(pausedOn(step)).offersStartOver, false);
    });
  }

  test("falls back to the current station when the problem record is missing", () => {
    /** A paused snapshot without a problem record still renders safely. */
    assert.deepEqual(problemView(pausedOn()), {
      station: "plan",
      summary: "A problem paused the run.",
      printed: "",
      offersStartOver: false,
    });
  });
});

describe("the start form with worktrees on", () => {
  const ticketed = { name: "ticketed", stations: ["build"], inputs: { ticket: { required: true } } };

  test("asks for the branch first", () => {
    /** The branch decides where the run works, so it comes before the inputs. */
    assert.deepEqual(
      formFields(ticketed, true).map(({ kind, name }) => [kind, name]),
      [["branch", "branch"], ["input", "ticket"]],
    );
  });

  test("marks the branch as required", () => {
    /** The user knows before pressing Start. */
    assert.match(formFields(ticketed, true).find(({ kind }) => kind === "branch")?.label ?? "", /required/);
  });

  test("keeps the branch apart from an input called branch", () => {
    /** Both fields show, and can be told apart. */
    const machine = { ...ticketed, inputs: { branch: { required: false } } };
    assert.deepEqual(formFields(machine, true).map(({ kind }) => kind), ["branch", "input"]);
  });
});

describe("the start form with worktrees off", () => {
  test("asks for the state machine's inputs alone", () => {
    /** A start takes no branch then. */
    const machine = { name: "ticketed", stations: ["build"], inputs: { ticket: { required: true } } };
    assert.deepEqual(formFields(machine, false).map(({ kind, name }) => [kind, name]), [["input", "ticket"]]);
  });
});
