import type { DeniedCall } from "../runner.ts";

/** A runner's session ended before it gave a report the engine can read. Its id is known, so it can be resumed. */
export class SessionDiedError extends Error {
  /** The session that died. */
  readonly sessionId: string;
  /** What the runner's CLI printed, empty when it printed nothing. */
  readonly printed: string;
  /** Each distinct call the session was refused that no allow or deny rule covers, in the order first asked. */
  readonly denied: readonly DeniedCall[];

  /**
   * Build the error for a session that died.
   *
   * @param problem How the session ended, such as its exit code.
   * @param sessionId The session that died.
   * @param printed What the runner's CLI printed, empty when it printed nothing.
   * @param denied The calls the session was refused that no rule covers.
   */
  constructor(problem: string, sessionId: string, printed: string, denied: readonly DeniedCall[]) {
    super(printed === "" ? problem : `${problem}: ${printed}`);
    this.name = "SessionDiedError";
    this.sessionId = sessionId;
    this.printed = printed;
    this.denied = denied;
  }
}
