import { describe, expect, test } from "claude-code/testing";
import type { EngineInterface } from "claude-code";
import { finish } from "../../process.ts";
import { startProcess } from "../process.ts";

type Chunk = readonly [stream: "stdout" | "stderr", text: string];

/** A mod interface whose every process prints the chunks and exits with 0. */
function printing(...chunks: Chunk[]): EngineInterface {
  return spawning(async function* () {
    for (const [stream, text] of chunks) yield { stream, text };
    return { code: 0, signal: null };
  });
}

/** A mod interface that can start no process, for the given reason. */
function refusing(reason: string): EngineInterface {
  return spawning(async function* () {
    throw new Error(reason);
  });
}

function spawning(spawn: () => AsyncGenerator<unknown, unknown>): EngineInterface {
  return { process: { spawn } } as unknown as EngineInterface;
}

function run($: EngineInterface) {
  return finish(startProcess($, "/work/shop", "claude", []));
}

describe("reading a process's lines", () => {
  test("keeps a stdout line whole when stderr arrives in the middle of it", async () => {
    const $ = printing(["stdout", '{"result":'], ["stderr", "Warning: slow\n"], ["stdout", '"pass"}\n']);
    expect((await run($)).text).toBe('Warning: slow\n{"result":"pass"}');
  });

  test("keeps a stderr line whole when stdout arrives in the middle of it", async () => {
    const $ = printing(["stderr", "Warning: "], ["stdout", "done\n"], ["stderr", "slow\n"]);
    expect((await run($)).text).toBe("done\nWarning: slow");
  });

  test("gives the last line of each stream when neither ends in a newline", async () => {
    const $ = printing(["stdout", "done"], ["stderr", "Warning: slow"]);
    expect((await run($)).text).toBe("done\nWarning: slow");
  });
});

describe("starting a process that can't run", () => {
  test("prints the reason and exits with 126", async () => {
    const reason = "failed to start: EACCES: permission denied";
    expect(await run(refusing(reason))).toEqual({ text: reason, exitCode: 126 });
  });

  test("exits with 127 when the command does not exist", async () => {
    expect((await run(refusing("failed to start: ENOENT: Executable not found"))).exitCode).toBe(127);
  });

  test("exits with 143 and prints nothing when the process was stopped as it failed", async () => {
    const process = startProcess(
      spawning(async function* () {
        process.stop();
        throw new Error("aborted");
      }),
      "/work/shop",
      "claude",
      [],
    );
    expect(await finish(process)).toEqual({ text: "", exitCode: 143 });
  });
});
