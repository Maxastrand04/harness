import type { EngineInterface, RenderElement, RenderInput } from "claude-code";
import type { RunSnapshot } from "../../engine/snapshot.ts";
import { runSection } from "../../ui/run-section.ts";
import type { Row } from "../../ui/section.ts";
import { currentRun } from "./state.ts";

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
  try {
    await $.ui.open({ id: PANE_ID, title: "Harness", placement: "widget" });
  } catch {}
}

/**
 * Have the pane drawn again every second while a station runs, so its timer
 * counts up. Call it once, when the session starts.
 *
 * @param $ The session's mod interface.
 * @returns Nothing. The ticking lasts as long as the session.
 */
export function keepTimerTicking($: EngineInterface): void {
  $.clock.every(1_000, async () => {
    if (hasRunningStation(await currentRun($))) $.ui.invalidate("ui.render");
  });
}

/**
 * Draw the pane's sections, the folder's latest run being the only one so far.
 * Claude Code calls it whenever the pane needs drawing.
 *
 * @param $ The drawing hook's mod interface.
 * @param e What Claude Code asks to have drawn, and on which surface.
 * @returns The pane's content.
 */
export async function drawPane($: EngineInterface, e: RenderInput<"Pane">): Promise<RenderElement> {
  const { Box, Text } = await $.ui.resolve(e);
  const run = await currentRun($);
  const section = runSection(run, await $.clock.now());
  return (
    <Box flexDirection="column">
      <Box gap={1}>
        <Text bold>{section.title}</Text>
        {section.note !== undefined ? <Text dimColor>{section.note}</Text> : null}
      </Box>
      {section.rows.map((row, index) => (
        <RowLine key={`${index}-${row.text}`} Box={Box} Text={Text} row={row} />
      ))}
    </Box>
  );
}

function hasRunningStation(run: RunSnapshot | undefined): boolean {
  return run !== undefined && Object.values(run.stations).includes("running");
}

/** The elements Claude Code gives a drawing hook to build with. */
type Elements = Awaited<ReturnType<EngineInterface["ui"]["resolve"]>>;

interface RowLineProps {
  readonly Box: Elements["Box"];
  readonly Text: Elements["Text"];
  readonly row: Row;
}

function RowLine({ Box, Text, row }: RowLineProps): RenderElement {
  const colorProps = row.colour !== undefined ? { color: row.colour } : { dimColor: true };
  return (
    <Box gap={1}>
      {row.symbol !== undefined ? <Text {...colorProps}>{row.symbol}</Text> : null}
      <Text {...colorProps}>{row.text}</Text>
      {row.note !== undefined ? <Text dimColor>{row.note}</Text> : null}
    </Box>
  );
}
