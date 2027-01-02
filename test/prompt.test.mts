import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import { failureBlock, stationPrompt } from "../engine/prompt.ts";
import type { CarriedFailure, RunSnapshot } from "../engine/snapshot.ts";
import type { ValidatorBrief } from "../engine/validator.ts";

/** A machine of these stations, with no validators. */
function machine(stations: Record<string, Partial<StationDefinition>>): StateMachine {
  const names = Object.keys(stations);
  return {
    name: "test-machine",
    start: names[0] ?? "",
    defaultVisitLimit: 5,
    inputs: {},
    validators: {},
    stations: Object.fromEntries(
      names.map((name) => [name, { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...stations[name] }]),
    ),
  };
}

/** The snapshot of a run that has just entered a station. */
function entered(m: StateMachine, station: string, changes: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    id: "run-1",
    machine: m,
    inputs: {},
    status: "running",
    current: station,
    enteredAt: undefined,
    stations: {},
    visits: { [station]: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: undefined,
    outcome: undefined,
    session: undefined,
    folder: { path: "/work/shop", worktree: undefined },
    owner: { processId: 4200, startedAt: "Fri Jan  1 10:00:00 2027" },
    entry: { rerun: false, message: undefined },
    result: undefined,
    hookFailures: {},
    parts: {},
    denied: {},
    ...changes,
  };
}

/** The failure of a station that reported fail itself. */
function reported(changes: Partial<CarriedFailure> = {}): CarriedFailure {
  return { station: "review", reason: "missing null check", validators: [], answer: undefined, ...changes };
}

/** The line about a failed validator with these commands. */
function failureLine(...commands: string[]): string | undefined {
  const failure = { validator: "pipeline", reason: "checks never ended", commands };
  const block = failureBlock({ station: "build", reason: undefined, validators: [failure], answer: undefined });
  return block.split("\n").at(-1);
}

const BRIEF: ValidatorBrief = {
  validator: "pipeline",
  requirement: "Every hub pipeline must be green, so upload your work.",
  commands: [],
};

describe("the station prompt", () => {
  test("gives each validator's requirement under its name", () => {
    const prompt = stationPrompt(entered(machine({ build: {} }), "build"), [BRIEF], "/build-skill");
    assert.ok(prompt.split("\n").includes(`- pipeline: ${BRIEF.requirement}`), prompt);
  });

  test("has no validation block when nothing judges the station", () => {
    const prompt = stationPrompt(entered(machine({ build: {} }), "build"), [], "/build-skill");
    assert.doesNotMatch(prompt, /Validation:|After you report pass/);
  });

  test("holds the failure block when a failure led to the station", () => {
    const carried = reported();
    const run = entered(machine({ fix: {} }), "fix", { carried });
    assert.ok(stationPrompt(run, [], "/fix-skill").includes(failureBlock(carried)));
  });

  test("includes earlier questions and answers for the current station in order", () => {
    const run = entered(machine({ plan: {} }), "plan", {
      answers: {
        plan: [
          { question: "Which db?", answer: "postgres" },
          { question: "Which version?", answer: "17" },
        ],
      },
    });
    const prompt = stationPrompt(run, [], "/plan-skill");
    assert.match(prompt, /Answers:[\s\S]*Which db\?[\s\S]*postgres[\s\S]*Which version\?[\s\S]*17/);
  });

  test("has no answers block when only another station has answers", () => {
    const run = entered(machine({ plan: {}, build: {} }), "build", {
      answers: { plan: [{ question: "Which db?", answer: "postgres" }] },
    });
    assert.doesNotMatch(stationPrompt(run, [], "/build-skill"), /Answers:/);
  });
});

describe("the failure block", () => {
  test("holds the station's own reason when it reported the fail itself", () => {
    assert.match(failureBlock(reported()), /missing null check/);
  });

  test("names the station that failed", () => {
    assert.match(failureBlock(reported()), /review/);
  });

  test("gives a failed validator's name and reason, and no command when it has none", () => {
    assert.equal(failureLine(), "- pipeline: checks never ended.");
  });

  test("gives every command that looks into a failure after its reason", () => {
    assert.match(failureLine("hub logs 41", "hub logs 42") ?? "", /checks never ended\..*`hub logs 41`.*`hub logs 42`/);
  });
});
