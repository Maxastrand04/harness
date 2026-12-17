import type { Host } from "../host/host.ts";

/** What a version control module found when it judged the CI checks on the current work. */
export type CiVerdict = { readonly passed: true } | CiRejection;

/** Why the CI checks on the current work do not count as passed. */
export interface CiRejection {
  readonly passed: false;
  /** What went wrong in words, naming the commit judged, such as the failed checks' names or that the commit is not pushed. */
  readonly reason: string;
  /** The shell commands that read the failed logs, each once. Empty when there is no log to read. */
  readonly logCommands: readonly string[];
}

/**
 * One version control service, behind the interface a CI validator judges work
 * through. Its code lives in `vc/<name>/` (ADR-0023).
 */
export interface VersionControl {
  /**
   * Judge the CI checks on the project folder's current branch and head
   * commit. Call it after a station with a CI validator reports pass. Waits
   * for the checks to appear and finish, which can take many minutes.
   *
   * @returns A pass, or the reason there is none with the commands that read the failed logs.
   * @throws {NoBranchError} The project folder has no current branch to judge.
   */
  judgeChecks(): Promise<CiVerdict>;
}

/** Builds a version control module on the host the engine runs in, so the module can run its service's tools. */
export type VersionControlFactory = (host: Host) => VersionControl;

/** Every version control module a CI validator may name, keyed by the name it gives in `ci`. */
export type VersionControlTable = Readonly<Record<string, VersionControlFactory>>;
