import { INPUT_NAME_PATTERN } from "./inputs.ts";
import type { AgentHook, HarnessHook, InputDeclaration, StationDefinition, ValidatorDefinition, ValidatorFailAction } from "./machine.ts";

/** One runner's entry in the global config, before its missing lists are filled in. */
export interface RunnerSource {
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
  readonly extraFolders?: readonly string[];
  readonly budget?: number;
}

/** One station's entry in the global config, which holds no transitions. */
export type StationSource = Omit<StationDefinition, "next" | "visitLimit">;

/** What a state machine's entry says about one of its stations. */
export type TransitionsSource = Partial<Pick<StationDefinition, "next" | "visitLimit">>;

/** One state machine's entry in the global config. */
export interface MachineSource {
  readonly start: string;
  readonly defaultVisitLimit: number;
  readonly inputs?: Readonly<Record<string, InputDeclaration>>;
  readonly validators?: Readonly<Record<string, ValidatorDefinition>>;
  readonly stations: Readonly<Record<string, TransitionsSource>>;
}

/** The shape of a global config that `checkGlobal` finds nothing wrong with. */
export interface GlobalConfig {
  readonly runners: Readonly<Record<string, RunnerSource>>;
  readonly stations: Readonly<Record<string, StationSource>>;
  readonly stateMachines: Readonly<Record<string, MachineSource>>;
  readonly keybindings?: Readonly<Record<string, string>>;
  readonly agentHooks?: Readonly<Record<string, AgentHook>>;
  readonly harnessHooks?: Readonly<Record<string, HarnessHook>>;
  readonly onValidatorFail?: ValidatorFailAction;
  readonly stationRules?: readonly string[];
  readonly hosts?: Readonly<Record<string, unknown>>;
}

/** The shape of a repo config that `checkRepo` finds nothing wrong with. */
export interface RepoConfig {
  readonly validators?: Readonly<Record<string, ValidatorDefinition>>;
  /** Whether every run in the project works in a worktree of its own (ADR-0039). Off when missing. */
  readonly worktrees?: boolean;
}

/** One thing wrong with a value, and the JSON Pointer to it. */
export interface Finding {
  readonly pointer: string;
  readonly message: string;
}

/** Checks the value found at a JSON Pointer and lists what is wrong with it. */
export type Check = (value: unknown, at: string) => Finding[];

/**
 * Write a key the way a JSON Pointer spells it, for building the pointer to a value under that key.
 *
 * @param key The object key to write.
 * @returns The key with `~` and `/` escaped.
 */
export function escapePointer(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wrong(at: string, message: string): Finding[] {
  return [{ pointer: at, message }];
}

const anything: Check = () => [];

const anyText: Check = (value, at) => (typeof value === "string" ? [] : wrong(at, "must be a string"));

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

const nonEmptyText: Check = (value, at) => (isNonEmptyText(value) ? [] : wrong(at, "must be a non-empty string"));

const positiveNumber: Check = (value, at) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? [] : wrong(at, "must be a number above 0");

const visitLimit: Check = (value, at) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 ? [] : wrong(at, "must be a whole number of at least 1");

const trueOrFalse: Check = (value, at) => (typeof value === "boolean" ? [] : wrong(at, "must be true or false"));

/** One word out of a fixed set, which a wrong value's message lists. */
function oneOf(...words: readonly [string, string, ...string[]]): Check {
  const quoted = words.map((word) => `"${word}"`);
  const message = `must be ${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}`;
  return (value, at) => (words.some((word) => word === value) ? [] : wrong(at, message));
}

/** A list whose every item passes `item`. `items` names them for the user. */
function list(items: string, item: Check): Check {
  return (value, at) => {
    if (!Array.isArray(value)) return wrong(at, `must be a list of ${items}`);
    return value.flatMap((entry, index) => item(entry, `${at}/${index}`));
  };
}

const names = list("non-empty strings", nonEmptyText);

interface ObjectShape {
  /** Keys that must be present. */
  readonly required?: readonly string[];
  /** The check for each known key. */
  readonly props?: Readonly<Record<string, Check>>;
  /** The check for every other key, or `false` when no other key is allowed. */
  readonly extra: Check | false;
  /** An optional check on every key name. */
  readonly key?: (key: string, at: string) => Finding[];
  /** The fewest keys the object must hold. */
  readonly minKeys?: number;
}

function object(shape: ObjectShape): Check {
  return (value, at) => {
    if (!isObject(value)) return wrong(at, "must be an object");
    const findings: Finding[] = [];
    for (const key of shape.required ?? []) {
      if (!Object.hasOwn(value, key)) findings.push(...wrong(at, `is missing the required key "${key}"`));
    }
    if (shape.minKeys !== undefined && Object.keys(value).length < shape.minKeys) {
      findings.push(...wrong(at, `must hold at least ${shape.minKeys} key`));
    }
    for (const [key, item] of Object.entries(value)) {
      const itemAt = `${at}/${escapePointer(key)}`;
      if (shape.key !== undefined) findings.push(...shape.key(key, itemAt));
      const known = shape.props !== undefined && Object.hasOwn(shape.props, key) ? shape.props[key] : undefined;
      if (known !== undefined) findings.push(...known(item, itemAt));
      else if (shape.extra === false) findings.push(...wrong(itemAt, "is not a key this file accepts"));
      else findings.push(...shape.extra(item, itemAt));
    }
    return findings;
  };
}

const commandValidator = object({ props: { command: nonEmptyText }, extra: false });

const ciValidator = object({ props: { ci: nonEmptyText }, extra: false });

const validator: Check = (value, at) => {
  if (isObject(value) && Object.hasOwn(value, "command")) return commandValidator(value, at);
  if (isObject(value) && Object.hasOwn(value, "ci")) return ciValidator(value, at);
  return wrong(at, 'must be an object with either a "command" or a "ci" key');
};

const validatorFailAction = oneOf("fail", "halt", "yolo");

const runner = object({
  props: { allow: names, deny: names, extraFolders: names, budget: positiveNumber },
  extra: false,
});

const agentHook = object({
  required: ["event", "command"],
  props: { event: nonEmptyText, matcher: anyText, command: nonEmptyText },
  extra: false,
});

const anyOutcomes = list("outcomes", oneOf("pass", "fail", "halt"));

const outcomes: Check = (value, at) =>
  Array.isArray(value) && value.length === 0 ? wrong(at, "must list at least one outcome") : anyOutcomes(value, at);

/** The settings a harness hook's definition and a station's override both accept (ADR-0037). */
const hookSettings = { outcomes, onFail: oneOf("halt", "ignore"), onResume: trueOrFalse };

const harnessHook = object({
  required: ["on", "command"],
  props: { on: oneOf("enter", "report", "exit"), command: nonEmptyText, ...hookSettings },
  extra: false,
});

const harnessHookOverride = object({
  required: ["name"],
  props: { name: nonEmptyText, ...hookSettings },
  extra: false,
});

const harnessHookEntry: Check = (value, at) => {
  if (typeof value === "string") return nonEmptyText(value, at);
  if (isObject(value)) return harnessHookOverride(value, at);
  return wrong(at, "must be a hook name or an object with a name");
};

const oneLine: Check = (value, at) =>
  isNonEmptyText(value) && !/[\r\n]/.test(value) ? [] : wrong(at, "must be a non-empty string on one line");

const optionLines = list("non-empty one-line strings", oneLine);

const station = object({
  required: ["skill", "runner", "model"],
  props: {
    skill: nonEmptyText,
    options: optionLines,
    runner: nonEmptyText,
    model: nonEmptyText,
    rerunRunner: nonEmptyText,
    rerunModel: nonEmptyText,
    allow: names,
    agentHooks: names,
    harnessHooks: list("harness hook names or overrides", harnessHookEntry),
    validators: names,
    onValidatorFail: validatorFailAction,
  },
  extra: false,
});

const transitions = object({
  props: { next: object({ props: { pass: nonEmptyText, fail: nonEmptyText }, extra: false }), visitLimit },
  extra: false,
});

const input = object({ required: ["required"], props: { required: trueOrFalse }, extra: false });

const inputName = (key: string, at: string): Finding[] =>
  INPUT_NAME_PATTERN.test(key) ? [] : wrong(at, "must use only letters, digits, dashes and underscores");

const stateMachine = object({
  required: ["start", "defaultVisitLimit", "stations"],
  props: {
    start: nonEmptyText,
    defaultVisitLimit: visitLimit,
    inputs: object({ key: inputName, extra: input }),
    validators: object({ extra: validator }),
    stations: object({ minKeys: 1, extra: transitions }),
  },
  extra: false,
});

/** Checks a value against `config.schema.json`, by hand (ADR-0017). */
export const checkGlobal: Check = object({
  required: ["runners", "stations", "stateMachines"],
  props: {
    $schema: anyText,
    runners: object({ extra: runner }),
    stations: object({ extra: station }),
    stateMachines: object({ extra: stateMachine }),
    agentHooks: object({ extra: agentHook }),
    harnessHooks: object({ extra: harnessHook }),
    keybindings: object({ extra: anyText }),
    stationRules: names,
    onValidatorFail: validatorFailAction,
    hosts: object({ extra: anything }),
  },
  extra: false,
});

/** Checks a value against `repo-config.schema.json`, by hand (ADR-0017). */
export const checkRepo: Check = object({
  props: { $schema: anyText, validators: object({ extra: validator }), worktrees: trueOrFalse },
  extra: false,
});
