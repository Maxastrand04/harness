import type { RunnerSettings } from "../engine/config.ts";
import { claudeRunner } from "./claude/claude.ts";
import type { RunnerTable } from "./runner.ts";

const EMPTY_SETTINGS: RunnerSettings = { allow: [], deny: [], extraFolders: [], budget: undefined };

/**
 * Build the table of every runner the harness has. A host calls it with no
 * settings to load the config, and again with the settings the config gave
 * before it starts or answers a run.
 *
 * @param settings Each runner's settings, keyed by runner name. A runner with no entry gets empty settings.
 * @returns The table, keyed by the name a station gives in `runner`.
 */
export function runnerTable(settings: Readonly<Record<string, RunnerSettings>>): RunnerTable {
  const claude = Object.hasOwn(settings, "claude") ? settings["claude"]! : EMPTY_SETTINGS;
  return { claude: claudeRunner(claude) };
}
