import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { commandHandler } from "../engine/command.ts";
import type { Rejection, ValidatorHandler } from "../engine/handler.ts";
import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Host, HostProcess } from "../host/host.ts";

// ---------------------------------------------------------------------------
// Fakes (PCR-0003). State lives in values each test builds, never at module
// top level (PCR-0002).
// ---------------------------------------------------------------------------

/** What every shell command prints, which no verdict may hold. */
const PRINTED = "AssertionError: 41 is not 42";

/** A host that runs only the shell commands it is given exit codes for. */
class FakeHost implements Host {
  readonly exits: Readonly<Record<string, number>>;

  constructor(exits: Readonly<Record<string, number>> = {}) {
    this.exits = exits;
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    const exit = command === "sh" && args[0] === "-c" ? this.exits[args[1] ?? ""] : undefined;
    if (exit === undefined) throw new Error(`the fake host cannot run "${command} ${args.join(" ")}"`);
    return {
      output: (async function* () {
        yield PRINTED;
      })(),
      exited: Promise.resolve(exit),
      stop() {},
    };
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

  async wait(): Promise<void> {}

  async now(): Promise<number> {
    return 0;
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

async function rejectionOf(handler: ValidatorHandler): Promise<Rejection> {
  const verdict = await handler.judge();
  assert.ok(!verdict.passed, "expected the work not to pass");
  return verdict;
}

describe("the command handler", () => {
  const redTests = (): ValidatorHandler => commandHandler("npm test", new FakeHost({ "npm test": 17 }));

  test("passes when the command exits 0", async () => {
    assert.deepEqual(await commandHandler("npm test", new FakeHost({ "npm test": 0 })).judge(), { passed: true });
  });

  test("does not pass when the command exits with anything else", async () => {
    assert.equal((await redTests().judge()).passed, false);
  });

  test("names the exact command in the reason", async () => {
    assert.ok((await rejectionOf(redTests())).reason.includes("npm test"));
  });

  test("names the exit code in the reason", async () => {
    assert.match((await rejectionOf(redTests())).reason, /\b17\b/);
  });

  test("gives the command itself to look into the failure", async () => {
    assert.deepEqual((await rejectionOf(redTests())).commands, ["npm test"]);
  });

  test("never carries what the command printed", async () => {
    assert.ok(!JSON.stringify(await rejectionOf(redTests())).includes(PRINTED));
  });

  test("says up front that the command must exit 0", () => {
    assert.match(commandHandler("npm test", new FakeHost()).requirement, /npm test.*\b0\b/);
  });

  test("lets the session run the command up front", () => {
    assert.deepEqual(commandHandler("npm test", new FakeHost()).commands, ["npm test"]);
  });
});
