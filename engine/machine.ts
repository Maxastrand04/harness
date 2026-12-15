/** How a station ended. Picks the next transition (ADR-0005). */
export type Outcome = "pass" | "fail" | "halt";

/**
 * One station in a state machine: the skill it runs, the runner and model it
 * runs on, where each outcome goes next, and how often a run may enter it.
 */
export interface StationDefinition {
  /** The skill the station's prompt tells the runner to run. */
  readonly skill: string;
  /** The runner's name, a key in the runner table the run is given. */
  readonly runner: string;
  /** The model name, in the runner's own spelling. */
  readonly model: string;
  /** The runner to use when the station is entered again after it failed. Defaults to `runner`. */
  readonly rerunRunner?: string;
  /** The model to use when the station is entered again after it failed. Defaults to `model`. */
  readonly rerunModel?: string;
  /** Allow-list entries this station adds to its runner's own list (ADR-0002). */
  readonly allow?: readonly string[];
  /** The validators that judge this station, in the order they run. Each is a key in the machine's `validators`. */
  readonly validators?: readonly string[];
  /**
   * The station each outcome moves to. An outcome with no entry ends the run
   * with that outcome. A halt never moves: the run stops and waits for an answer.
   */
  readonly next: { readonly pass?: string; readonly fail?: string };
  /** The most times one run may enter this station. Defaults to the machine's `defaultVisitLimit`. */
  readonly visitLimit?: number;
}

/**
 * A named check run after a station: a shell command that passes on exit 0,
 * or the PR's CI checks (ADR-0009).
 */
export type ValidatorDefinition = { readonly command: string } | { readonly ci: true };

/** One input a state machine declares (ADR-0012). */
export interface InputDeclaration {
  /** Whether a run must be started with a value for this input. */
  readonly required: boolean;
}

/** A named set of stations and the transitions between them, picked to start a run. */
export interface StateMachine {
  /** The machine's name, shown in progress updates. */
  readonly name: string;
  /** The station a run enters first. A key in `stations`. */
  readonly start: string;
  /** The visit limit for every station that sets none of its own. */
  readonly defaultVisitLimit: number;
  /** Every station, keyed by its name. */
  readonly stations: Readonly<Record<string, StationDefinition>>;
  /** Every input a run of this machine takes, keyed by its name (ADR-0012). */
  readonly inputs: Readonly<Record<string, InputDeclaration>>;
  /**
   * Every validator a station of this machine may name, keyed by its name: the
   * machine's own, with the repo config's winning on a name clash (ADR-0010).
   */
  readonly validators: Readonly<Record<string, ValidatorDefinition>>;
}
