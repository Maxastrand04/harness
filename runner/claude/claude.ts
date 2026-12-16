import type { RunnerSettings } from "../../engine/config.ts";
import type { RunnerFactory } from "../runner.ts";

/**
 * Make the runner that runs stations in headless Claude Code sessions. Call it
 * when building the runner table, with the settings `loadConfig` returned for
 * this runner. Before the config is loaded, pass empty settings, since
 * `installed` reads none.
 *
 * @param settings The user's allow and deny rules, extra folders and budget, laid over `BASE_PERMISSIONS`.
 * @returns The factory the runner table holds, which builds the runner on a host.
 */
export function claudeRunner(settings: RunnerSettings): RunnerFactory {
  throw new Error("not implemented");
}
