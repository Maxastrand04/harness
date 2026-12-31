import type { Host } from "../host/host.ts";
import type { Runner, RunnerTable } from "../runner/runner.ts";
import type { VersionControlTable } from "../vc/vc.ts";
import { escapePointer } from "./config-checks.ts";
import type { GlobalConfig, MachineSource, StationSource, TransitionsSource } from "./config-checks.ts";
import type { ConfigProblem } from "./config.ts";
import { InputNameClashError } from "./errors/input-name-clash.ts";
import { UnknownVersionControlError } from "./errors/unknown-version-control.ts";
import { overrideOf } from "./harness-hooks.ts";
import { findInputClashes } from "./inputs.ts";
import { RESUME } from "./machine.ts";
import type { HarnessHook, HarnessHookSettings, HookMoment, InputDeclaration, ValidatorDefinition } from "./machine.ts";
import { messageOf } from "./message.ts";

/** Check that no two inputs in one `inputs` section map to the same environment variable. */
export function inputClashProblems(
  file: string,
  at: string,
  inputs: Readonly<Record<string, InputDeclaration>> | undefined,
): ConfigProblem[] {
  return findInputClashes(Object.keys(inputs ?? {})).map(({ inputs: clashing, variable }) => ({
    kind: "input-name-clash",
    file,
    pointer: at,
    message: new InputNameClashError(clashing, variable).message,
  }));
}

/** Check that every CI validator in one `validators` section names a module the harness has. */
export function versionControlProblems(
  file: string,
  at: string,
  validators: Readonly<Record<string, ValidatorDefinition>> | undefined,
  versionControls: VersionControlTable,
): ConfigProblem[] {
  return Object.entries(validators ?? {}).flatMap(([name, definition]): ConfigProblem[] => {
    if (!("ci" in definition) || ownValue(versionControls, definition.ci) !== undefined) return [];
    const pointer = `${at}/${escapePointer(name)}/ci`;
    const { message } = new UnknownVersionControlError(definition.ci, Object.keys(versionControls));
    return [{ kind: "unknown-version-control", file, pointer, message }];
  });
}

export type NameProblem = Omit<ConfigProblem, "file">;

/** The requested machine, and everything its names are looked up in. */
export interface NameLookup {
  readonly machineName: string;
  readonly machine: MachineSource;
  readonly config: GlobalConfig;
  readonly validators: Readonly<Record<string, ValidatorDefinition>>;
  readonly host: Host;
  readonly runners: RunnerTable;
}

export async function nameProblems(lookup: NameLookup): Promise<NameProblem[]> {
  const { machine, config, validators } = lookup;
  const machineAt = machinePointer(lookup.machineName);
  const problems: NameProblem[] = [];
  if (!Object.hasOwn(machine.stations, machine.start)) {
    problems.push(unknownStation(`${machineAt}/start`, machine.start));
  }
  const askedRunners = new Set<string>();
  for (const [name, transitions] of Object.entries(machine.stations)) {
    const entryAt = `${machineAt}/stations/${escapePointer(name)}`;
    if (name === RESUME) {
      const message = `No station may be named "${RESUME}", since a fail transition uses it to continue the same session`;
      problems.push({ kind: "reserved-station-name", pointer: entryAt, message });
    }
    problems.push(...transitionProblems(transitions, machine, entryAt));
    const station = ownValue(config.stations, name);
    if (station === undefined) {
      const message = `State machine "${lookup.machineName}" names the station "${name}", which the stations section does not define`;
      problems.push({ kind: "unknown-station", pointer: entryAt, message });
      continue;
    }
    problems.push(...(await runnerProblems(name, station, lookup, askedRunners)));
    problems.push(...validatorProblems(name, station, validators));
    problems.push(...agentHookProblems(name, station, lookup));
    problems.push(...harnessHookProblems(name, station, lookup));
  }
  return problems;
}

function transitionProblems(transitions: TransitionsSource, machine: MachineSource, entryAt: string): NameProblem[] {
  const problems: NameProblem[] = [];
  for (const outcome of ["pass", "fail"] as const) {
    const target = transitions.next?.[outcome];
    const resumes = outcome === "fail" && target === RESUME;
    if (target !== undefined && !resumes && !Object.hasOwn(machine.stations, target)) {
      problems.push(unknownStation(`${entryAt}/next/${outcome}`, target));
    }
  }
  return problems;
}

/** Check a station's runners, adding each one it asks to `askedRunners` so that no runner is asked or reported twice. */
async function runnerProblems(
  name: string,
  station: StationSource,
  lookup: NameLookup,
  askedRunners: Set<string>,
): Promise<NameProblem[]> {
  const problems: NameProblem[] = [];
  for (const key of ["runner", "rerunRunner"] as const) {
    const runner = station[key];
    if (runner === undefined) continue;
    const pointer = `${stationPointer(name)}/${key}`;
    if (!Object.hasOwn(lookup.config.runners, runner)) {
      const message = `Station "${name}" names the runner "${runner}", which the runners section does not define`;
      problems.push({ kind: "unknown-runner", pointer, message });
    } else if (!askedRunners.has(runner)) {
      askedRunners.add(runner);
      const problem = await installedProblem(runner, name, pointer, lookup);
      if (problem !== undefined) problems.push(problem);
    }
  }
  return problems;
}

async function installedProblem(
  runner: string,
  station: string,
  pointer: string,
  { runners, host }: NameLookup,
): Promise<NameProblem | undefined> {
  const factory = ownValue(runners, runner);
  if (factory !== undefined) {
    try {
      if (await factory(host).installed()) return undefined;
    } catch (error) {
      const message = `Could not check whether runner "${runner}", which station "${station}" uses, is installed: ${messageOf(error)}`;
      return { kind: "runner-not-installed", pointer, message };
    }
  }
  const message = `The runner "${runner}", which station "${station}" uses, is not installed`;
  return { kind: "runner-not-installed", pointer, message };
}

function validatorProblems(
  name: string,
  station: StationSource,
  validators: Readonly<Record<string, ValidatorDefinition>>,
): NameProblem[] {
  return (station.validators ?? []).flatMap((validator, index): NameProblem[] => {
    if (Object.hasOwn(validators, validator)) return [];
    const pointer = `${stationPointer(name)}/validators/${index}`;
    const message = `Station "${name}" names the validator "${validator}", which neither the state machine nor the repo config defines`;
    return [{ kind: "unknown-validator", pointer, message }];
  });
}

/** A runner of the runner table, with the name stations give it. */
interface NamedRunner {
  readonly runnerName: string;
  readonly runner: Runner;
}

/** The station's runner and rerun runner, each once, without any the runner table lacks. */
function runnersOf({ runner, rerunRunner = runner }: StationSource, { runners, host }: NameLookup): NamedRunner[] {
  return [...new Set([runner, rerunRunner])].flatMap((runnerName) => {
    const factory = ownValue(runners, runnerName);
    return factory === undefined ? [] : [{ runnerName, runner: factory(host) }];
  });
}

/** Check that every agent hook a station lists is defined, and that each of its runners can run it (ADR-0034). */
function agentHookProblems(name: string, station: StationSource, lookup: NameLookup): NameProblem[] {
  const defined = lookup.config.agentHooks ?? {};
  const stationRunners = runnersOf(station, lookup);
  return (station.agentHooks ?? []).flatMap((hookName, index): NameProblem[] => {
    const pointer = `${stationPointer(name)}/agentHooks/${index}`;
    const hook = ownValue(defined, hookName);
    if (hook === undefined) {
      const message = `Station "${name}" names the agent hook "${hookName}", which the agentHooks section does not define`;
      return [{ kind: "unknown-agent-hook", pointer, message }];
    }
    return stationRunners.flatMap(({ runnerName, runner }): NameProblem[] => {
      const reason = runner.agentHookProblem(hook);
      if (reason === undefined) return [];
      const message = `Runner "${runnerName}" cannot run agent hook "${hookName}" for station "${name}": ${reason}`;
      return [{ kind: "unsupported-agent-hook", pointer, message }];
    });
  });
}

/**
 * Check that every harness hook's definition sets only what fits its moment.
 * Call it on the whole section, so a hook no station lists is checked too.
 *
 * @param file The global config's path, which each problem names.
 * @param harnessHooks The config's `harnessHooks` section, or `undefined` when it has none.
 * @returns One problem per misplaced setting. Empty when there is none.
 */
export function harnessHookDefinitionProblems(
  file: string,
  harnessHooks: Readonly<Record<string, HarnessHook>> | undefined,
): ConfigProblem[] {
  return Object.entries(harnessHooks ?? {}).flatMap(([name, hook]) =>
    misplacedHookSettingProblems(hook.on, hook, `/harnessHooks/${escapePointer(name)}`, `Harness hook "${name}"`).map(
      (problem) => ({ ...problem, file }),
    ),
  );
}

/** Check that every harness hook a station lists is defined, and its overrides fit the hook's moment. */
function harnessHookProblems(name: string, station: StationSource, lookup: NameLookup): NameProblem[] {
  const defined = lookup.config.harnessHooks ?? {};
  return (station.harnessHooks ?? []).flatMap((entry, index): NameProblem[] => {
    const entryAt = `${stationPointer(name)}/harnessHooks/${index}`;
    const { name: hookName, ...overrides } = overrideOf(entry);
    const hook = ownValue(defined, hookName);
    if (hook === undefined) {
      const pointer = typeof entry === "string" ? entryAt : `${entryAt}/name`;
      const message = `Station "${name}" names the harness hook "${hookName}", which the harnessHooks section does not define`;
      return [{ kind: "unknown-harness-hook", pointer, message }];
    }
    return misplacedHookSettingProblems(hook.on, overrides, entryAt, `Station "${name}" for harness hook "${hookName}"`);
  });
}

/** The harness hook settings that only mean something at some moments, and those moments. */
const MOMENTS_OF_SETTINGS: readonly { setting: keyof HarnessHookSettings; moments: readonly HookMoment[] }[] = [
  { setting: "outcomes", moments: ["report", "exit"] },
  { setting: "onResume", moments: ["enter"] },
];

/** The settings at `at` that do not fit the hook's moment. `subject` names their owner for the user. */
function misplacedHookSettingProblems(
  moment: HookMoment,
  settings: HarnessHookSettings,
  at: string,
  subject: string,
): NameProblem[] {
  return MOMENTS_OF_SETTINGS.filter(
    ({ setting, moments }) => settings[setting] !== undefined && !moments.includes(moment),
  ).map(({ setting, moments }) => ({
    kind: "misplaced-hook-setting",
    pointer: `${at}/${setting}`,
    message: `${subject} sets "${setting}", which is only allowed on ${moments.join(" and ")} hooks`,
  }));
}

export function unknownMachine(file: string, name: string, available: readonly string[]): ConfigProblem {
  const list = available.length > 0 ? `. Available state machines: ${available.join(", ")}` : "";
  const message =
    name === ""
      ? `No state machine name was given${list}`
      : `The config defines no state machine named "${name}"${list}`;
  return { kind: "unknown-machine", file, pointer: machinePointer(name), message };
}

function unknownStation(pointer: string, name: string): NameProblem {
  return { kind: "unknown-station", pointer, message: `No station named "${name}" in the state machine` };
}

export function machinePointer(name: string): string {
  return `/stateMachines/${escapePointer(name)}`;
}

function stationPointer(name: string): string {
  return `/stations/${escapePointer(name)}`;
}

/** The value under a key, or `undefined` when the record has no such key of its own. */
export function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
