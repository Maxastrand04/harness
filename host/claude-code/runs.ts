import type { Host } from "../host.ts";

/**
 * The one way into the engine for everything in the mod that starts, answers or
 * ends a run, such as the slash command, the agent tools and the pane. Holds
 * the session's one engine (ADR-0024).
 */
export class Runs {
  /**
   * Build the way in for a session. Call it once, when the session starts.
   *
   * @param host The session's host, which the engine runs every run through.
   * @param projectFolder The absolute path of the folder the session started in.
   * @param tell Sends the main agent a message, once the chat is idle.
   */
  constructor(host: Host, projectFolder: string, tell: (text: string) => Promise<void>) {
    throw new Error("not implemented");
  }

  /**
   * Start a run in the project folder. Loads the config, then leaves the run's
   * stations working in the background. If the run later breaks because its
   * snapshot can't be saved, the main agent gets a message saying so.
   *
   * @param machine The state machine's name in the config.
   * @param inputs The run's inputs, keyed by name.
   * @returns The new run's id, while its first station works.
   * @throws {ConfigProblemsError} The config has problems, or defines no state machine with this name.
   * @throws {RunInProgressError} The project folder has a run that has not ended.
   * @throws {MissingInputError} A required input has no value.
   * @throws {UnknownInputError} The state machine does not declare one of the inputs.
   */
  async start(machine: string, inputs: Readonly<Record<string, string>>): Promise<string> {
    throw new Error("not implemented");
  }

  /**
   * Give a halted run the user's answer. Reads the runner settings from the
   * config again (ADR-0027), then leaves the run working in the background.
   *
   * @param id The halted run's id.
   * @param answer The user's answer.
   * @returns Resolves once the run is working again.
   * @throws {NoHaltedRunError} No run has this id, or it is not waiting for an answer.
   * @throws {ConfigProblemsError} The config has problems, or no longer defines the run's state machine.
   */
  async answer(id: string, answer: string): Promise<void> {
    throw new Error("not implemented");
  }

  /**
   * End a run the user no longer wants, whether it is working or halted.
   *
   * @param id The run's id.
   * @returns Resolves once the run's processes have exited and it is saved as stopped.
   * @throws {NoUnfinishedRunError} No run has this id, or it has already ended.
   */
  async end(id: string): Promise<void> {
    throw new Error("not implemented");
  }
}
