import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import { failureBlock, stationPrompt } from "../engine/prompt.ts";
import type { CarriedFailure, RunSnapshot } from "../engine/snapshot.ts";

/** A machine of these stations, with a command validator, a second one and a CI validator defined. */
function machine(stations: Record<string, Partial<StationDefinition>>): StateMachine {
  const names = Object.keys(stations);
  return {
    name: "test-machine",
    start: names[0] ?? "",
    defaultVisitLimit: 5,
    inputs: {},
    validators: { "unit-checks": { command: "npm test" }, style: { command: "npm run lint" }, pipeline: { ci: true } },
    stations: Object.fromEntries(
      names.map((name) => [name, { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...stations[name] }]),
    ),
  };
}

/** The snapshot of a run that has just entered a station. */
function entered(m: StateMachine, station: string, changes: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    branch: "feature",
    machine: m,
    inputs: {},
    status: "running",
    current: station,
    stations: {},
    visits: { [station]: 1 },
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    outcome: undefined,
    head: "abc123",
    session: undefined,
    ...changes,
  };
}

/** The failure of a station that reported fail itself. */
function reported(changes: Partial<CarriedFailure> = {}): CarriedFailure {
  return { station: "review", reason: "missing null check", validators: [], answer: undefined, ...changes };
}

/** The block for a CI validator that gave no verdict. */
function noVerdict(): string {
  const failure = { kind: "ci", validator: "pipeline", commit: "abc123", runIds: [], reason: "checks never ended" } as const;
  return failureBlock({ station: "build", reason: undefined, validators: [failure], answer: undefined });
}

describe("the station prompt", () => {
  test("says that the PR's CI checks judge a station with a CI validator", () => {
    assert.match(stationPrompt(entered(machine({ build: { validators: ["pipeline"] } }), "build")), /\bCI\b/);
  });

  test("does not list another station's validators", () => {
    const m = machine({ build: { validators: ["unit-checks"] }, review: { validators: ["style"] } });
    assert.doesNotMatch(stationPrompt(entered(m, "build")), /npm run lint/);
  });

  test("lists no validators for a yolo station", () => {
    const m = machine({ build: { validators: ["unit-checks"], onValidatorFail: "yolo" } });
    assert.doesNotMatch(stationPrompt(entered(m, "build")), /npm test/);
  });

  test("holds the failure block when a failure led to the station", () => {
    const carried = reported();
    const run = entered(machine({ fix: {} }), "fix", { carried });
    assert.ok(stationPrompt(run).includes(failureBlock(carried)));
  });
});

describe("the failure block", () => {
  test("holds the station's own reason when it reported the fail itself", () => {
    assert.match(failureBlock(reported()), /missing null check/);
  });

  test("names the station that failed", () => {
    assert.match(failureBlock(reported()), /review/);
  });

  test("with no verdict tells the fixer why", () => {
    assert.match(noVerdict(), /checks never ended/);
  });

  test("names no log command when CI gave no run id", () => {
    assert.doesNotMatch(noVerdict(), /gh run view|failed logs/);
  });
});
