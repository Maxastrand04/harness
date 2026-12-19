import type { EngineInterface, RenderElement, RenderInput } from "claude-code";

/** The pane's id, which Claude Code opens it under and asks for its drawing by. */
export const PANE_ID = "harness";

/**
 * Open the pane beside the chat. Call it when a run starts and when the user
 * types `/harness`. An open pane stays as it is.
 *
 * @param $ The session's mod interface.
 * @returns Resolves once Claude Code has taken the request, whether or not the pane fits on screen.
 */
export async function openPane($: EngineInterface): Promise<void> {
  throw new Error("Not implemented");
}

/**
 * Draw the pane's sections, the folder's latest run being the only one so far.
 * Claude Code calls it whenever the pane needs drawing. While a station runs,
 * it has the pane drawn again every second.
 *
 * @param $ The drawing hook's mod interface.
 * @param e What Claude Code asks to have drawn, and on which surface.
 * @returns The pane's content.
 */
export async function drawPane($: EngineInterface, e: RenderInput<"Pane">): Promise<RenderElement> {
  throw new Error("Not implemented");
}
