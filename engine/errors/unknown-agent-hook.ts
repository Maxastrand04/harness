/** A station names an agent hook the state machine does not define. */
export class UnknownAgentHookError extends Error {
  /** The agent hook name the machine lacks. */
  readonly agentHook: string;

  /**
   * Build the error for a missing agent hook.
   *
   * @param agentHook The agent hook name the machine lacks.
   */
  constructor(agentHook: string) {
    super(`No agent hook named "${agentHook}" in the state machine`);
    this.name = "UnknownAgentHookError";
    this.agentHook = agentHook;
  }
}
