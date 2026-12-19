import type { ConfigProblem } from "../../engine/config.ts";

/** A run can't start or continue because the config has problems. */
export class ConfigProblemsError extends Error {
  /** Every problem the loader found. */
  readonly problems: readonly ConfigProblem[];

  /**
   * Build the error for a config the loader refused. Its message names each
   * problem's file and place and what is wrong, for whoever asked for the run.
   *
   * @param problems Every problem the loader found, at least one.
   */
  constructor(problems: readonly ConfigProblem[]) {
    super(problems.map(formatProblem).join("\n"));
    this.name = "ConfigProblemsError";
    this.problems = problems;
  }
}

function formatProblem({ file, pointer, message }: ConfigProblem): string {
  const place = pointer === "" ? file : `${file} (${pointer})`;
  return `${place}: ${message}`;
}
