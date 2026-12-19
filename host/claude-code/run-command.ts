import { RunCommandError } from "../errors/run-command.ts";

/** A word as typed, up to the next space outside quotes. An unclosed quote matches nothing. */
const WORD = /^(?:"[^"]*"|'[^']*'|[^\s"'])+(?=\s|$)/;
/** A word's parts on each side of its first equals sign outside quotes. */
const PAIR = /^((?:"[^"]*"|'[^']*'|[^"'=])*)=(.*)$/s;
const QUOTED = /"([^"]*)"|'([^']*)'/g;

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
  const [machine = "", ...pairs] = wordsIn(typed);
  const inputs: Record<string, string> = {};
  for (const pair of pairs) {
    const [, name = "", value = ""] = (PAIR.exec(pair) ?? []).map(withoutQuotes);
    if (name === "") throw new RunCommandError(pair, "Expected input=value");
    if (Object.hasOwn(inputs, name)) throw new RunCommandError(name, "Duplicate input");
    inputs[name] = value;
  }
  return { machine: withoutQuotes(machine), inputs };
}

/** The words as typed, with their quotes. */
function wordsIn(typed: string): string[] {
  const words: string[] = [];
  let rest = typed.trimStart();
  while (rest !== "") {
    const word = WORD.exec(rest)?.[0];
    if (word === undefined) throw new RunCommandError(rest, "Unclosed quote");
    words.push(word);
    rest = rest.slice(word.length).trimStart();
  }
  return words;
}

function withoutQuotes(text: string): string {
  return text.replace(QUOTED, (_, double?: string, single?: string) => double ?? single ?? "");
}
