import type { ProcessEnvironment } from "../host/host.ts";
import type { StateMachine } from "./machine.ts";

/** Every character an input name may hold so it maps to a shell variable (ADR-0025). */
export const INPUT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Two or more declared inputs that map to the same environment variable. */
export interface InputClash {
  /** The environment variable they share. */
  readonly variable: string;
  /** The clashing input names, in declaration order. */
  readonly inputs: readonly string[];
}

/**
 * The environment variable name for a declared input (ADR-0025).
 *
 * @param name The input's name, as declared in the machine.
 * @returns `HARNESS_INPUT_` followed by the name in capitals with dashes as underscores.
 */
export function inputVariable(name: string): string {
  return `HARNESS_INPUT_${name.toUpperCase().replaceAll("-", "_")}`;
}

/**
 * Find every group of input names that map to the same environment variable.
 *
 * @param names The declared input names, in declaration order.
 * @returns One entry per variable claimed by more than one name.
 */
export function findInputClashes(names: readonly string[]): InputClash[] {
  const byVariable = new Map<string, string[]>();
  for (const name of names) {
    const variable = inputVariable(name);
    const group = byVariable.get(variable);
    if (group === undefined) byVariable.set(variable, [name]);
    else group.push(name);
  }
  const clashes: InputClash[] = [];
  for (const [variable, inputs] of byVariable) {
    if (inputs.length > 1) clashes.push({ variable, inputs });
  }
  return clashes;
}

/**
 * Build the process environment overlay for a run's inputs. Given inputs get
 * their value; declared optional inputs that were not given get `undefined` so
 * any surrounding value is removed.
 *
 * @param machine The run's state machine.
 * @param inputs The input values the run was started with.
 * @returns Environment entries keyed by `HARNESS_INPUT_*` variable name.
 */
export function inputEnvironment(
  machine: StateMachine,
  inputs: Readonly<Record<string, string>>,
): ProcessEnvironment {
  const env: Record<string, string | undefined> = {};
  for (const name of Object.keys(machine.inputs)) {
    env[inputVariable(name)] = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
  }
  return env;
}
