import type { MachineSummary } from "../engine/config.ts";
import type { ProblemStep, RunSnapshot } from "../engine/snapshot.ts";

/** What the pane's buttons and its answer field are called. */
export const PANE_LABELS = {
  newRun: "Start a new run",
  back: "Back",
  start: "Start",
  answer: "Answer",
  sendAnswer: "Send answer",
  retry: "Retry",
  startOver: "Start over",
  end: "End run",
  takeOver: "Take over",
} as const;

/** One state machine the user can pick, as the pane lists it (ADR-0030). */
export interface MachineChoice {
  /** The machine's name, which picking it hands back. */
  readonly name: string;
  /** The stations in order, such as `build > review`. */
  readonly route: string;
  /** The inputs it declares, such as `inputs ticket, note`. Empty when it declares none. */
  readonly inputs: string;
}

/** One field of the start form. */
export interface FormField {
  /** What the field is for. A state machine may declare an input named `branch`, so the name alone can't tell. */
  readonly kind: "branch" | "input";
  /** The input's name, or `branch` for the branch. */
  readonly name: string;
  /** What the field is called, marking one that has to be filled in. */
  readonly label: string;
}

/** What the pane shows of a halted run. */
export interface HaltView {
  /** The station that halted. */
  readonly station: string;
  /** What it asks. */
  readonly question: string;
}

/** What the pane shows of a paused run. */
export interface ProblemView {
  /** The station the run paused in. */
  readonly station: string;
  /** What broke, in words for the user, such as that the session could not start. */
  readonly summary: string;
  /** What was printed as it broke. */
  readonly printed: string;
  /** Whether to offer starting the station over, beside retrying and ending the run. */
  readonly offersStartOver: boolean;
}

/**
 * Say how the pane lists the state machines to start. Call it at every drawing
 * of the list.
 *
 * @param machines The config's state machines.
 * @returns One choice per machine, in config order.
 */
export function machineChoices(machines: readonly MachineSummary[]): readonly MachineChoice[] {
  return machines.map(({ name, stations, inputs }) => {
    const declared = Object.keys(inputs);
    return {
      name,
      route: stations.join(" > "),
      inputs: declared.length === 0 ? "" : `inputs ${declared.join(", ")}`,
    };
  });
}

/**
 * Say which fields the start form shows for a state machine. Call it at every
 * drawing of the form.
 *
 * @param machine The state machine the user picked.
 * @param worktrees Whether the project's runs work in worktrees, so that a start has to name a branch.
 * @returns The branch's field first when worktrees are on, then one field per declared input, in declaration order.
 */
export function formFields(machine: MachineSummary, worktrees: boolean): readonly FormField[] {
  const branch: FormField = { kind: "branch", name: "branch", label: "branch (required)" };
  const inputs = Object.entries(machine.inputs).map(
    ([name, { required }]): FormField => ({ kind: "input", name, label: required ? `${name} (required)` : name }),
  );
  return worktrees ? [branch, ...inputs] : inputs;
}

/**
 * Say what the pane shows of a halted run.
 *
 * @param run A run whose status is `halted`.
 * @returns The halted station and its question.
 */
export function haltView(run: RunSnapshot): HaltView {
  return { station: run.current, question: run.question ?? "No question was provided." };
}

const PROBLEM_SUMMARIES: Readonly<Record<ProblemStep, string>> = {
  start: "The station's session could not start.",
  resume: "The station's session could not be resumed.",
  session: "The station's session ended before it reported.",
  validators: "The station's validators could not run.",
  hook: "One of the station's harness hooks failed.",
};

/**
 * Say what the pane shows of a paused run.
 *
 * @param run A run whose status is `paused`.
 * @returns The station, what broke, what was printed, and whether to offer starting over.
 */
export function problemView(run: RunSnapshot): ProblemView {
  const { problem } = run;
  return {
    station: problem?.station ?? run.current,
    summary: problem === undefined ? "A problem paused the run." : PROBLEM_SUMMARIES[problem.step],
    printed: problem?.printed ?? "",
    offersStartOver: problem?.step === "resume",
  };
}
