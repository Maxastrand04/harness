import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { UnknownValidatorError } from "../engine/errors/unknown-validator.ts";
import { UnknownVersionControlError } from "../engine/errors/unknown-version-control.ts";
import type { StateMachine } from "../engine/machine.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import { runValidators } from "../engine/validator.ts";
import type { ValidatorFailure } from "../engine/validator.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { NoBranchError } from "../vc/errors/no-branch.ts";
import type { CiRejection, CiVerdict, VersionControlFactory, VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

/** A host that starts no process, so engine code that reads CI itself fails. */
class FakeHost implements Host {
  async headCommit(): Promise<string> {
    return "abc123";
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    throw new Error(`the fake host starts no process, not "${command} ${args.join(" ")}"`);
  }

  async wait(): Promise<void> {}

  async saveSnapshot(): Promise<void> {}

  async loadSnapshot(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }
}

/** A made-up version control module that gives this verdict, or fails with this error. */
function moduleGiving(verdict: CiVerdict | Error): VersionControlFactory {
  return () => ({
    async judgeChecks(): Promise<CiVerdict> {
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
  });
}

const REJECTED: CiRejection = {
  passed: false,
  reason: "Failed checks: integration-suite",
  logCommands: ["hub logs 41", "hub logs 42"],
};

/** Judge a station whose only validator is this one, in a machine that defines these. */
function judge(
  validator: string,
  validators: StateMachine["validators"],
  versionControls: VersionControlTable,
): Promise<readonly ValidatorFailure[]> {
  const machine: StateMachine = {
    name: "test-machine",
    start: "build",
    defaultVisitLimit: 5,
    inputs: {},
    validators,
    stations: { build: { skill: "build-skill", runner: "fake", model: "m1", next: {}, validators: [validator] } },
  };
  return runValidators({ machine, station: "build", branch: "feature", host: new FakeHost(), versionControls });
}

/** Judge a station whose only validator, `pipeline`, names the version control module `hub`. */
function judgeCi(versionControls: VersionControlTable): Promise<readonly ValidatorFailure[]> {
  return judge("pipeline", { pipeline: { ci: "hub" } }, versionControls);
}

describe("a CI validator", () => {
  test("asks the module the validator names", async () => {
    const forge = moduleGiving({ ...REJECTED, reason: "wrong module" });
    const failures = await judgeCi({ forge, hub: moduleGiving(REJECTED) });
    assert.deepEqual(failures.map((failure) => failure.kind === "ci" && failure.reason), [REJECTED.reason]);
  });

  test("returns the module's reason and log commands under the validator's name", async () => {
    assert.deepEqual(await judgeCi({ hub: moduleGiving(REJECTED) }), [
      { kind: "ci", validator: "pipeline", reason: REJECTED.reason, logCommands: REJECTED.logCommands },
    ]);
  });

  test("passes on the module's error when there is no branch", async () => {
    await assert.rejects(judgeCi({ hub: moduleGiving(new NoBranchError("made-up cause")) }), NoBranchError);
  });

  test("refuses to judge with a module the table lacks", async () => {
    await assert.rejects(judgeCi({}), UnknownVersionControlError);
  });

  test("refuses to judge with a module named like an inherited object property", async () => {
    await assert.rejects(judge("pipeline", { pipeline: { ci: "toString" } }, {}), UnknownVersionControlError);
  });
});

describe("a validator the machine does not define", () => {
  test("throws UnknownValidatorError when a station names an undefined validator", async () => {
    await assert.rejects(judge("missing", {}, {}), UnknownValidatorError);
  });
});
