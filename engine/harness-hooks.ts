import type { Host } from "../host/host.ts";
import { runShell } from "../host/process.ts";
import { UnknownHarnessHookError } from "./errors/unknown-harness-hook.ts";
import { stationNamed } from "./machine.ts";
import type {
  HarnessHook,
  HarnessHookEntry,
  HarnessHookOverride,
  HarnessHookSettings,
  HookMoment,
  Outcome,
  StateMachine,
} from "./machine.ts";

/** What a harness hook does where neither the station nor the hook's definition says otherwise. */
const DEFAULT_SETTINGS: Required<HarnessHookSettings> = { outcomes: ["pass"], onFail: "halt", onResume: true };

/** The point in a station's visit that harness hooks are picked for. */
export interface HookOccasion {
  /** The station the run is in, a key in the machine's `stations`. */
  readonly station: string;
  readonly moment: HookMoment;
  /** The station's outcome so far, or `undefined` as the station is entered. */
  readonly outcome: Outcome | undefined;
  /** Whether the visit continues an earlier session. */
  readonly resumes: boolean;
}

/** A harness hook due to run, with its settings as they are at its station (ADR-0037). */
export interface DueHook extends Required<HarnessHookSettings> {
  /** The hook's name, a key in the machine's `harnessHooks`. */
  readonly name: string;
  readonly command: string;
  /** Its place in the station's `harnessHooks` list, counted from 0. */
  readonly position: number;
}

/**
 * Read an entry of a station's harness hook list the same way in both of its
 * forms. Call it wherever a listed hook's name or overrides are needed.
 *
 * @param entry The entry, a name alone or a name with overrides.
 * @returns The hook's name with the settings the station overrides, none for a name alone.
 */
export function overrideOf(entry: HarnessHookEntry): HarnessHookOverride {
  return typeof entry === "string" ? { name: entry } : entry;
}

/**
 * Refuse a machine with a station that lists a harness hook the machine does
 * not define. Call it before a run starts.
 *
 * @param machine The machine whose stations to check.
 * @returns Nothing.
 * @throws {UnknownHarnessHookError} A station names a harness hook the machine does not define.
 */
export function requireHarnessHooks(machine: StateMachine): void {
  for (const station of Object.values(machine.stations)) {
    for (const entry of station.harnessHooks ?? []) harnessHookNamed(machine, overrideOf(entry).name);
  }
}

/**
 * Pick the harness hooks that run at one point of a station's visit. Call it
 * at each moment, then run them one at a time.
 *
 * @param machine The machine that defines the station and its hooks.
 * @param occasion The station, the moment, and where the visit stands.
 * @returns The hooks to run, in the order the station lists them.
 * @throws {UnknownHarnessHookError} The station names a harness hook the machine does not define.
 */
export function dueHooks(machine: StateMachine, { station, moment, outcome, resumes }: HookOccasion): DueHook[] {
  const entries = stationNamed(machine, station).harnessHooks ?? [];
  return entries.flatMap((entry, position): DueHook[] => {
    const { name, ...overrides } = overrideOf(entry);
    const { on, ...defined } = harnessHookNamed(machine, name);
    const hook: DueHook = { ...DEFAULT_SETTINGS, ...defined, ...overrides, name, position };
    const applies = outcome === undefined ? hook.onResume || !resumes : hook.outcomes.includes(outcome);
    return on === moment && applies ? [hook] : [];
  });
}

/**
 * Run a harness hook's command in the project root and wait for it to exit.
 *
 * @param hook The hook to run.
 * @param occasion The point in the visit it runs at, which its command reads from the environment.
 * @param host The host that runs the command.
 * @returns What the hook printed when it failed, or its exit code in words when it printed nothing. `undefined` when it exited 0.
 */
export async function runHook(
  { command }: DueHook,
  { station, outcome }: HookOccasion,
  host: Host,
): Promise<string | undefined> {
  const { text, exitCode } = await runShell(command, host, { HARNESS_STATION: station, HARNESS_OUTCOME: outcome });
  if (exitCode === 0) return undefined;
  return text === "" ? `Exited with code ${exitCode}.` : text;
}

/** The machine's harness hook with this name. Throws `UnknownHarnessHookError` when it defines none. */
function harnessHookNamed({ harnessHooks = {} }: StateMachine, name: string): HarnessHook {
  const hook = Object.hasOwn(harnessHooks, name) ? harnessHooks[name] : undefined;
  if (hook === undefined) throw new UnknownHarnessHookError(name);
  return hook;
}
