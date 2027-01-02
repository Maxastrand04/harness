import { RunCommandError } from "./errors/run-command.ts";
import type { RunRequest } from "./runs.ts";

/** A word as typed, up to the next space outside quotes. An unclosed quote matches nothing. */
const WORD = /^(?:"[^"]*"|'[^']*'|[^\s"'])+(?=\s|$)/;
/** A word's parts on each side of its first equals sign outside quotes. */
const PAIR = /^((?:"[^"]*"|'[^']*'|[^"'=])*)=(.*)$/s;
const QUOTED = /"([^"]*)"|'([^']*)'/g;
/** The word whose next word names the run's branch. */
const BRANCH_FLAG = "--branch";

/**
 * Take apart what the user typed after `/run`, which is a state machine's name
 * and then `input=value` pairs, with `--branch <name>` before, between or after
 * the pairs. Single or double quotes hold a value with spaces together. Call it
 * before starting the run.
 *
 * @param typed Everything after the command's name, as typed.
 * @returns The run to start. Its state machine's name is empty when the user typed nothing.
 * @throws {RunCommandError} A word after the name is no `input=value` pair, an input or the branch is given twice, `--branch` has no name after it, or a quote is never closed.
 */
export function parseRunCommand(typed: string): RunRequest {
  const [machine = "", ...words] = wordsIn(typed);
  const inputs: Record<string, string> = {};
  let branch: string | undefined;
  const rest = words[Symbol.iterator]();
  for (const pair of rest) {
    if (pair === BRANCH_FLAG) {
      const name = withoutQuotes(rest.next().value ?? "");
      if (name === "") throw new RunCommandError(pair, "Expected a branch name");
      if (branch !== undefined) throw new RunCommandError(`${pair} ${name}`, "Duplicate branch");
      branch = name;
      continue;
    }
    const [, name = "", value = ""] = (PAIR.exec(pair) ?? []).map(withoutQuotes);
    if (name === "") throw new RunCommandError(pair, "Expected input=value");
    if (Object.hasOwn(inputs, name)) throw new RunCommandError(name, "Duplicate input");
    inputs[name] = value;
  }
  return { machine: withoutQuotes(machine), branch, inputs };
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
