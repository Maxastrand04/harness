import { describe, expect, test } from "claude-code/testing";
import type { EngineInterface } from "claude-code";
import type { RunSnapshot } from "../../../engine/snapshot.ts";
import { currentRun, showRun } from "../state.ts";

function fakeState(initial: unknown = undefined): EngineInterface {
  let held = initial;
  let version = initial === undefined ? 0 : 1;
  return {
    state: {
      get: async () => ({ value: held, version }),
      set: async (_target: unknown, value: unknown) => {
        held = value;
        version += 1;
        return { isSet: true, version };
      },
    },
  } as unknown as EngineInterface;
}

describe("reading and showing the current run", () => {
  test("gives the run in session state", async () => {
    expect(await currentRun(fakeState({ id: "run-1", status: "halted" }))).toEqual({ id: "run-1", status: "halted" });
  });

  test("gives nothing for a folder without a run", async () => {
    expect(await currentRun(fakeState(undefined))).toBeUndefined();
  });

  test("stores a run so currentRun reads it back", async () => {
    const $ = fakeState();
    const run = { id: "run-2", status: "running" } as unknown as RunSnapshot;
    await showRun($, run);
    expect(await currentRun($)).toEqual(run);
  });
});
