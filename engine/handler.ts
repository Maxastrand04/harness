/**
 * One validator, ready to judge a station's work, behind the interface every
 * kind of check is run through. Only the handler knows how its kind works.
 */
export interface ValidatorHandler {
  /** What the station's session is told before it works, as one full sentence, such as that a command must exit 0. */
  readonly requirement: string;
  /** The shell commands the session may run before it is judged. Empty when there is none worth running. */
  readonly commands: readonly string[];
  /**
   * Judge the work in the project folder as it is now. Call it after the
   * station reports pass. Can start processes and take many minutes.
   *
   * @returns A pass, or the reason there is none with the commands that help look into it.
   * @throws {Error} The check cannot run at all, so no station can repair it and the user has to be asked.
   */
  judge(): Promise<Verdict>;
}

/** What a handler found when it judged a station's work. */
export type Verdict = { readonly passed: true } | Rejection;

/** Why a station's work does not count as passed. */
export interface Rejection {
  readonly passed: false;
  /** What went wrong in words, with no closing period and never the check's output (ADR-0009). */
  readonly reason: string;
  /** The shell commands that help a session look into the failure, each once. Empty when there is none. */
  readonly commands: readonly string[];
}
