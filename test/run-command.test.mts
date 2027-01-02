import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { RunCommandError } from "../host/errors/run-command.ts";
import { parseRunCommand } from "../host/run-command.ts";

describe("the branch in the run command", () => {
  for (const [place, typed] of [
    ["before the inputs", "tdd --branch login ticket=65 note=x"],
    ["between the inputs", "tdd ticket=65 --branch login note=x"],
    ["after the inputs", "tdd ticket=65 note=x --branch login"],
  ] as const) {
    test(`is read ${place}`, () => {
      /** The user need not remember an order. */
      assert.deepEqual(parseRunCommand(typed), {
        machine: "tdd",
        branch: "login",
        inputs: { ticket: "65", note: "x" },
      });
    });
  }

  test("is read without its quotes", () => {
    /** Quotes work for the branch as they do for an input. */
    assert.equal(parseRunCommand('tdd --branch "feature/login"').branch, "feature/login");
  });

  test("is kept apart from an input called branch", () => {
    /** A state machine may declare an input with that name. */
    const { branch, inputs } = parseRunCommand("tdd --branch login branch=main");
    assert.deepEqual([branch, inputs], ["login", { branch: "main" }]);
  });

  for (const [problem, typed] of [
    ["has no name after it", "tdd --branch"],
    ["has an empty name", 'tdd --branch ""'],
    ["is given twice", "tdd --branch login --branch main"],
  ] as const) {
    test(`is refused when it ${problem}`, () => {
      /** The refusal is about the branch, not about a malformed input. */
      assert.throws(
        () => parseRunCommand(typed),
        (error) => error instanceof RunCommandError && /branch/i.test(error.message) && !/input/i.test(error.message),
      );
    });
  }
});
