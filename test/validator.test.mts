import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { commandHandler } from "../engine/command.ts";
import { UnknownValidatorError } from "../engine/errors/unknown-validator.ts";
import { UnknownVersionControlError } from "../engine/errors/unknown-version-control.ts";
import type { Rejection, Verdict } from "../engine/handler.ts";
import type { StateMachine, StationDefinition } from "../engine/machine.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import { requireVersionControls, runValidators, validatorBriefs } from "../engine/validator.ts";
import type { ValidatorOptions, ValidatorProgress, ValidatorsResult } from "../engine/validator.ts";
import type { Host, HostProcess } from "../host/host.ts";
import { NoBranchError } from "../vc/errors/no-branch.ts";
import type { VersionControlFactory, VersionControlTable } from "../vc/vc.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

/** A host that runs only the shell commands it is given exit codes for, so engine code that reads CI itself fails. */
class FakeHost implements Host {
  readonly exits: Readonly<Record<string, number>>;
  readonly commands: string[] = [];

  constructor(exits: Readonly<Record<string, number>> = {}) {
    this.exits = exits;
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    const script = args[1] ?? "";
    const exit = command === "sh" && args[0] === "-c" ? this.exits[script] : undefined;
    if (exit === undefined) throw new Error(`the fake host cannot run "${command} ${args.join(" ")}"`);
    this.commands.push(script);
    return { output: (async function* () {})(), exited: Promise.resolve(exit), stop() {} };
  }

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
  }

  async saveSnapshot(): Promise<void> {}

  async loadSnapshot(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async thisOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async ownerPresence(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async becomeOwner(): Promise<never> {
    throw new Error("the fake host owns no run");
  }

  async loadUnfinished(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(): Promise<string> {
    throw new Error("the fake host holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async folderExists(): Promise<boolean> {
    return true;
  }

  async homeFolder(): Promise<string> {
    return "/home/user";
  }
}

const HUB_REQUIREMENT = "Every hub pipeline must be green, so upload your work.";
const REJECTED: Rejection = {
  passed: false,
  reason: "Failed checks: integration-suite",
  commands: ["hub logs 41", "hub logs 42"],
};

/** A made-up version control module that gives this verdict, or fails with this error. */
function moduleGiving(verdict: Verdict | Error): VersionControlFactory {
  return () => ({
    requirement: HUB_REQUIREMENT,
    commands: ["hub status"],
    async judge(): Promise<Verdict> {
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
  });
}

/** A machine of these stations, with two command validators and a CI validator for them to name. */
function machine(stations: Record<string, Partial<StationDefinition>>): StateMachine {
  const full = Object.entries(stations).map(([name, station]) => [
    name,
    { skill: `${name}-skill`, runner: "fake", model: "m1", next: {}, ...station },
  ]);
  return {
    name: "test-machine",
    start: "build",
    defaultVisitLimit: 5,
    inputs: {},
    validators: { "unit-checks": { command: "npm test" }, style: { command: "npm run lint" }, pipeline: { ci: "hub" } },
    stations: Object.fromEntries(full),
  };
}

/** What finding `build`'s validators takes, on a host where `npm test` exits 17 and with a `hub` that rejects. */
function options(build: Partial<StationDefinition>, others: Record<string, Partial<StationDefinition>> = {}): ValidatorOptions {
  return {
    machine: machine({ build, ...others }),
    station: "build",
    host: new FakeHost({ "npm test": 17 }),
    versionControls: { hub: moduleGiving(REJECTED) },
  };
}

/** Judge a station whose only validator is this one, in a machine that defines these. */
function judge(
  validator: string,
  validators: StateMachine["validators"],
  versionControls: VersionControlTable,
): Promise<ValidatorsResult> {
  const judged = { ...machine({ build: { validators: [validator] } }), validators };
  return runValidators({ machine: judged, station: "build", host: new FakeHost(), versionControls });
}

/** Judge a station whose only validator, `pipeline`, names the version control module `hub`. */
function judgeCi(versionControls: VersionControlTable): Promise<ValidatorsResult> {
  return judge("pipeline", { pipeline: { ci: "hub" } }, versionControls);
}

describe("a CI validator", () => {
  test("asks the module the validator names", async () => {
    const forge = moduleGiving({ ...REJECTED, reason: "wrong module" });
    const { failures } = await judgeCi({ forge, hub: moduleGiving(REJECTED) });
    assert.deepEqual(failures.map((failure) => failure.reason), [REJECTED.reason]);
  });

  test("returns the module's reason and commands under the validator's name", async () => {
    const { failures } = await judgeCi({ hub: moduleGiving(REJECTED) });
    assert.deepEqual(failures, [
      { validator: "pipeline", reason: REJECTED.reason, commands: REJECTED.commands },
    ]);
  });

  test("gives the module's error as the problem when there is no branch", async () => {
    const error = new NoBranchError("made-up cause");
    assert.deepEqual(await judgeCi({ hub: moduleGiving(error) }), { failures: [], problem: error.message });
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

describe("running a station's validators", () => {
  test("gives a command failure and a CI failure the same shape", async () => {
    const { failures } = await runValidators(options({ validators: ["unit-checks", "pipeline"] }));
    const shape = ["commands", "reason", "validator"];
    assert.deepEqual(failures.map((failure) => Object.keys(failure).sort()), [shape, shape]);
  });

  test("returns both kinds of failure in the order the station names them", async () => {
    const { failures } = await runValidators(options({ validators: ["pipeline", "unit-checks"] }));
    assert.deepEqual(
      failures.map(({ validator, commands }) => [validator, commands]),
      [
        ["pipeline", REJECTED.commands],
        ["unit-checks", ["npm test"]],
      ],
    );
  });
});

describe("describing a station's validators", () => {
  test("gives each validator's name, requirement and commands in order", () => {
    assert.deepEqual(validatorBriefs(options({ validators: ["pipeline", "unit-checks"] })), [
      { validator: "pipeline", requirement: HUB_REQUIREMENT, commands: ["hub status"] },
      {
        validator: "unit-checks",
        requirement: commandHandler("npm test", new FakeHost()).requirement,
        commands: ["npm test"],
      },
    ]);
  });

  test("gives none of another station's validators", () => {
    const briefs = validatorBriefs(options({ validators: ["unit-checks"] }, { review: { validators: ["style"] } }));
    assert.deepEqual(briefs.map(({ validator }) => validator), ["unit-checks"]);
  });

  test("gives none for a station set to yolo", () => {
    assert.deepEqual(validatorBriefs(options({ validators: ["unit-checks"], onValidatorFail: "yolo" })), []);
  });

  test("throws UnknownValidatorError for a validator the machine does not define", () => {
    assert.throws(() => validatorBriefs(options({ validators: ["missing"] })), UnknownValidatorError);
  });

  test("throws UnknownVersionControlError for a module the table lacks", () => {
    const lacking = { ...options({ validators: ["pipeline"] }), versionControls: {} };
    assert.throws(() => validatorBriefs(lacking), UnknownVersionControlError);
  });
});

describe("refusing unknown version control modules", () => {
  test("refuses a machine even when no station names the CI validator", () => {
    assert.throws(() => requireVersionControls(machine({ build: {} }), {}), UnknownVersionControlError);
  });
});

describe("following validators as they run", () => {
  /** Run `unit-checks`, which fails, and `style`, which passes, and hand each progress report to `listen`. */
  async function follow(listen: (progress: ValidatorProgress, host: FakeHost) => Promise<void>): Promise<void> {
    const host = new FakeHost({ "npm test": 1, "npm run lint": 0 });
    await runValidators({
      machine: machine({ build: { validators: ["unit-checks", "style"] } }),
      station: "build",
      host,
      versionControls: {},
      onProgress: (progress) => listen(progress, host),
    });
  }

  test("tells of every start and verdict in order", async () => {
    /** The caller can show each validator's state as it changes. */
    const told: ValidatorProgress[] = [];
    await follow(async (progress) => void told.push(progress));
    assert.deepEqual(told, [
      { validator: "unit-checks", position: 0, state: "running" },
      { validator: "unit-checks", position: 0, state: "fail" },
      { validator: "style", position: 1, state: "running" },
      { validator: "style", position: 1, state: "pass" },
    ]);
  });

  test("waits for the listener before a validator runs", async () => {
    /** The state is saved before the work it describes begins. */
    const ranBefore: string[][] = [];
    await follow(async (_progress, host) => {
      await turn();
      ranBefore.push([...host.commands]);
    });
    assert.deepEqual(ranBefore, [[], ["npm test"], ["npm test"], ["npm test", "npm run lint"]]);
  });
});
