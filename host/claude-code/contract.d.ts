/** The project folder's latest run, a `RunSnapshot`. Claude Code allows no import here, so read it through `currentRun`, which gives it its type. */
export type HarnessRun = object;

declare module "claude-code" {
  interface PluginState {
    harness: { run: HarnessRun };
  }
}
