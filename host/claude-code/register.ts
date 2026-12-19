import type { Register } from "claude-code";

/**
 * Load the harness into a Claude Code session. Claude Code calls it when the
 * mod loads. Once the session starts, it puts the folder's stored run back into
 * session state, registers the `/run` command and the start, answer and end
 * tools, and answers them through one `Runs`.
 *
 * @param on Adds a hook to the session.
 * @returns Nothing.
 */
export const register: Register = (on) => {
  throw new Error("not implemented");
};
