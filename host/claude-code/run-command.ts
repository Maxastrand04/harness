/** What the user typed after `/run`, taken apart. */
export interface RunCommand {
  /** The state machine's name. Empty when the user typed nothing. */
  readonly machine: string;
  /** The inputs' values, keyed by input name. */
  readonly inputs: Readonly<Record<string, string>>;
}

/**
 * Take apart what the user typed after `/run`, which is a state machine's name
 * and then `input=value` pairs. Single or double quotes hold a value with
 * spaces together. Call it before starting the run.
 *
 * @param typed Everything after the command's name, as typed.
 * @returns The state machine's name and the inputs.
 * @throws {RunCommandError} A word after the name is no `input=value` pair, an input is given twice, or a quote is never closed.
 */
export function parseRunCommand(typed: string): RunCommand {
  throw new Error("not implemented");
}
