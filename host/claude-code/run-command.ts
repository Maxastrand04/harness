import { RunCommandError } from "../errors/run-command.ts";

/** What the user typed after `/run`, taken apart. */
export interface RunCommand {
  /** The state machine's name. Empty when the user typed nothing. */
  readonly machine: string;
  /** The inputs' values, keyed by input name. */
  readonly inputs: Readonly<Record<string, string>>;
}

interface Token {
  readonly raw: string;
  readonly value: string;
  readonly equalsIndex: number;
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
  const tokens = tokenize(typed);
  const first = tokens[0];
  if (first === undefined) return { machine: "", inputs: {} };
  const inputs: Record<string, string> = {};
  for (const token of tokens.slice(1)) {
    if (token.equalsIndex <= 0) throw new RunCommandError(token.raw, "Expected input=value");
    const name = token.value.slice(0, token.equalsIndex);
    const value = token.value.slice(token.equalsIndex + 1);
    if (Object.hasOwn(inputs, name)) throw new RunCommandError(name, "Duplicate input");
    inputs[name] = value;
  }
  return { machine: first.value, inputs };
}

function tokenize(typed: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < typed.length) {
    while (index < typed.length && /\s/.test(typed[index]!)) index += 1;
    if (index >= typed.length) break;
    const start = index;
    let value = "";
    let equalsIndex = -1;
    while (index < typed.length && !/\s/.test(typed[index]!)) {
      const char = typed[index]!;
      if (char === '"' || char === "'") {
        index += 1;
        let closed = false;
        while (index < typed.length) {
          if (typed[index] === char) {
            index += 1;
            closed = true;
            break;
          }
          value += typed[index]!;
          index += 1;
        }
        if (!closed) throw new RunCommandError(typed.slice(start), "Unclosed quote");
      } else {
        if (char === "=" && equalsIndex === -1) equalsIndex = value.length;
        value += char;
        index += 1;
      }
    }
    tokens.push({ raw: typed.slice(start, index), value, equalsIndex });
  }
  return tokens;
}
