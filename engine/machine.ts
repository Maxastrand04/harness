/** How a station ended. Picks the next transition (ADR-0005). */
export type Outcome = "pass" | "fail" | "halt";

/**
 * What a station does when its validators fail (ADR-0005): `fail` follows its
 * fail transition, `halt` asks the user first, and `yolo` runs no validators.
 */
export type ValidatorFailAction = "fail" | "halt" | "yolo";

/** The fail transition that continues the same session instead of naming a station (ADR-0020). */
export const RESUME = "resume";

/**
 * One station in a state machine: the skill it runs, the runner and model it
 * runs on, where each outcome goes next, and how often a run may enter it.
 */
export interface StationDefinition {
  /** The skill the station's prompt calls, by the name the runner knows it under. */
  readonly skill: string;
  /** Option lines given to the skill, one argument line each, in this order. None when missing. */
  readonly options?: readonly string[];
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
  /** The agent hooks this station's sessions run with. Each is a key in the machine's `agentHooks`. */
  readonly agentHooks?: readonly string[];
  /**
   * The harness hooks the engine runs at this station, each a key in the
   * machine's `harnessHooks`. Hooks for the same moment run one at a time, in
   * this order. None when missing.
   */
  readonly harnessHooks?: readonly HarnessHookEntry[];
  /** The validators that judge this station, in the order they run. Each is a key in the machine's `validators`. */
  readonly validators?: readonly string[];
  /** What happens when a validator fails. Defaults to `fail`. */
  readonly onValidatorFail?: ValidatorFailAction;
  /**
   * The station each outcome moves to. `fail` may be `RESUME`, which sends the
   * failure into the same session, and so does a validator failure with no
   * `fail` entry (ADR-0020). Any other outcome with no entry ends the run.
   */
  readonly next: { readonly pass?: string; readonly fail?: string };
  /** The most times one run may enter this station. Defaults to the machine's `defaultVisitLimit`. */
  readonly visitLimit?: number;
}

/**
 * A named check run after a station: a shell command that passes on exit 0,
 * or the CI checks read by the version control module `ci` names, a key in the
 * version control table (ADR-0009, ADR-0023).
 */
export type ValidatorDefinition = { readonly command: string } | { readonly ci: string };

/**
 * A shell command the runner's CLI runs by itself when something happens in a
 * station's session, such as before a tool call.
 */
export interface AgentHook {
  /** When the hook runs, in the runner's own spelling, such as `PreToolUse` or `Stop`. */
  readonly event: string;
  /** What the event has to be about, in the runner's own syntax, such as `Edit|Write`. Defaults to everything. */
  readonly matcher?: string;
  /** The shell command, exactly as the config file spells it. */
  readonly command: string;
}

/**
 * When the engine runs a harness hook: `enter` is before the station's session
 * starts or continues, `report` is after the session reports and before the
 * validators run, and `exit` is once the station's outcome is final.
 */
export type HookMoment = "enter" | "report" | "exit";

/**
 * What a harness hook that does not exit 0 does: `halt` pauses the run on a
 * problem for the main agent (ADR-0036), and `ignore` lets the run carry on.
 */
export type HookFailAction = "halt" | "ignore";

/** The settings of a harness hook that a station may override (ADR-0037). */
export interface HarnessHookSettings {
  /**
   * The outcomes a `report` or `exit` hook runs on, any one or more of the
   * three. A `report` hook goes by what the session reported, and an `exit`
   * hook by the final outcome. Defaults to `pass` alone. An `enter` hook may not set it.
   */
  readonly outcomes?: readonly Outcome[];
  /** What the hook's failure does. Defaults to `halt`. */
  readonly onFail?: HookFailAction;
  /**
   * Whether an `enter` hook also runs when the visit continues an earlier
   * session. Defaults to `true`. A `report` or `exit` hook may not set it.
   */
  readonly onResume?: boolean;
}

/** A shell command the engine runs in the project root at one moment of a station's visit. */
export interface HarnessHook extends HarnessHookSettings {
  /** When the hook runs. */
  readonly on: HookMoment;
  /**
   * The shell command, exactly as the config file spells it. It reads the run's
   * inputs from their variables (ADR-0025), the station's name from
   * `HARNESS_STATION`, and the outcome so far from `HARNESS_OUTCOME`, which is
   * unset for an `enter` hook.
   */
  readonly command: string;
}

/** A harness hook in a station's list, with the settings that station overrides. */
export interface HarnessHookOverride extends HarnessHookSettings {
  /** The hook's name, a key in the machine's `harnessHooks`. */
  readonly name: string;
}

/** One entry of a station's list: a harness hook's name alone, or its name with overrides. */
export type HarnessHookEntry = string | HarnessHookOverride;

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
  /** The user's own rules for every station, from the global config, in order (ADR-0021). Defaults to none. */
  readonly stationRules?: readonly string[];
  /**
   * Every input a run of this machine takes, keyed by its name (ADR-0012). A
   * name holds only letters, digits, dashes and underscores. The input
   * `acceptance-command` is the environment variable
   * `HARNESS_INPUT_ACCEPTANCE_COMMAND` (ADR-0025).
   */
  readonly inputs: Readonly<Record<string, InputDeclaration>>;
  /**
   * Every validator a station of this machine may name, keyed by its name: the
   * machine's own, with the repo config's winning on a name clash (ADR-0010).
   */
  readonly validators: Readonly<Record<string, ValidatorDefinition>>;
  /** Every agent hook a station of this machine may name, keyed by its name. Defaults to none. */
  readonly agentHooks?: Readonly<Record<string, AgentHook>>;
  /** Every harness hook a station of this machine may name, keyed by its name. Defaults to none. */
  readonly harnessHooks?: Readonly<Record<string, HarnessHook>>;
}

/**
 * Look up a station a machine is known to define, such as a run's current one.
 *
 * @param machine The machine that defines the station.
 * @param name The station's name, a key in the machine's `stations`.
 * @returns The station's definition.
 * @throws {Error} The machine defines no station with this name.
 */
export function stationNamed(machine: StateMachine, name: string): StationDefinition {
  const station = machine.stations[name];
  if (station === undefined) throw new Error(`State machine "${machine.name}" has no station "${name}"`);
  return station;
}
