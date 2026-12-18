import type { Host } from "../host/host.ts";
import { finish } from "../host/process.ts";
import type { ValidatorHandler, Verdict } from "./handler.ts";

/**
 * Make the handler for a validator that is a shell command, which passes when
 * the command exits 0. Judging runs the command in the project root. Making
 * the handler runs nothing.
 *
 * @param command The shell command, exactly as the config file spells it.
 * @param host The host that runs the command.
 * @returns The command's handler.
 */
export function commandHandler(command: string, host: Host): ValidatorHandler {
  return {
    requirement: `The command \`${command}\` must exit 0.`,
    commands: [command],
    async judge(): Promise<Verdict> {
      const { exitCode } = await finish(host.startProcess("sh", ["-c", command]));
      if (exitCode === 0) return { passed: true };
      return { passed: false, reason: `The command \`${command}\` exited ${exitCode}`, commands: [command] };
    },
  };
}
