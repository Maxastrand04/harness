import type { EngineInterface, RenderElement, RenderInput } from "claude-code";
import type { ListResult } from "../../engine/config.ts";
import { messageOf } from "../../engine/message.ts";
import type { RunSnapshot } from "../../engine/snapshot.ts";
import { runSection } from "../../ui/run-section.ts";
import type { Row } from "../../ui/section.ts";
import { formFields, haltView, machineChoices } from "../../ui/start-section.ts";
import type { Runs } from "./runs.ts";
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

/** What the user is doing in the pane when no run is working or halted. */
type Screen = { readonly kind: "idle" } | { readonly kind: "list" } | { readonly kind: "form"; readonly machine: string };

/**
 * What the pane remembers between drawings: which screen the user is on, what
 * they typed and why the last start was refused. One per session.
 */
export class PaneControl {
  /** The session's way into the engine, set once the session starts. */
  runs: Runs | undefined;
  /** The screen shown while no run is working or halted. */
  screen: Screen = { kind: "idle" };
  /** What the user typed in the start form, keyed by input name. */
  values: Record<string, string> = {};
  /** What the user typed as an answer. */
  answer = "";
  /** Why the last start or answer was refused, or `undefined`. */
  refusal: string | undefined;
}

/**
 * Draw the pane. A working run shows its stations, a halted one its question
 * with a field to answer in, and otherwise the pane lists the state machines
 * to start. Claude Code calls it whenever the pane needs drawing.
 *
 * @param $ The drawing hook's mod interface.
 * @param e What Claude Code asks to have drawn, and on which surface.
 * @param control What the pane remembers between drawings.
 * @returns The pane's content.
 */
export async function drawPane(
  $: EngineInterface,
  e: RenderInput<"Pane">,
  control: PaneControl,
): Promise<RenderElement> {
  const elements = await $.ui.resolve(e);
  const { Box } = elements;
  const run = await currentRun($);
  const redraw = (): void => void $.ui.invalidate("ui.render");
  const progress = <Progress elements={elements} run={run} now={await $.clock.now()} />;

  if (run?.status === "halted") {
    return (
      <Box flexDirection="column">
        {progress}
        <HaltForm elements={elements} run={run} control={control} redraw={redraw} />
      </Box>
    );
  }
  if (run?.status === "running") return progress;

  const choosing = control.screen.kind !== "idle" || run === undefined;
  const listed = choosing ? await control.runs?.machines() : undefined;
  const picking = listed === undefined ? null : <Picking elements={elements} control={control} redraw={redraw} listed={listed} />;
  const newRun =
    run !== undefined && control.screen.kind === "idle" && control.runs !== undefined ? (
      <elements.Button
        key="new-run"
        label="Start a new run"
        onPress={() => {
          control.screen = { kind: "list" };
          redraw();
        }}
      />
    ) : null;
  return (
    <Box flexDirection="column">
      {control.screen.kind === "idle" || run === undefined ? progress : null}
      {newRun}
      {picking}
    </Box>
  );
}

interface PartProps {
  readonly elements: Elements;
  readonly control: PaneControl;
  readonly redraw: () => void;
}

interface ListedProps extends PartProps {
  /** What reading the config's state machines gave. */
  readonly listed: ListResult;
}

const REFUSAL_COLOUR = "#ef4444";

function Progress({ elements, run, now }: { elements: Elements; run: RunSnapshot | undefined; now: number }): RenderElement {
  const { Box, Text } = elements;
  const section = runSection(run, now);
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

/** The start form of the machine picked, or the list to pick from. */
function Picking(props: ListedProps): RenderElement {
  const { screen } = props.control;
  return screen.kind === "form" ? <StartForm {...props} machine={screen.machine} /> : <MachineList {...props} />;
}

/** Why the last start or answer was refused, or nothing. */
function Refusal({ elements, control }: Pick<PartProps, "elements" | "control">): RenderElement | null {
  return control.refusal === undefined ? null : <elements.Text color={REFUSAL_COLOUR}>{control.refusal}</elements.Text>;
}

/** The state machines of the config, or the problems with reading it. */
function MachineList({ elements, control, redraw, listed }: ListedProps): RenderElement {
  const { Box, Text, Button } = elements;
  if (!listed.ok) {
    return (
      <Box flexDirection="column">
        {listed.problems.map((problem, index) => (
          <Text key={`${index}-${problem.message}`} color={REFUSAL_COLOUR}>
            {problem.message}
          </Text>
        ))}
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      {machineChoices(listed.machines).map((choice) => (
        <Button
          key={`machine:${choice.name}`}
          onPress={() => {
            control.screen = { kind: "form", machine: choice.name };
            control.values = {};
            control.refusal = undefined;
            redraw();
          }}
        >
          <Text>{choice.name}</Text> <Text dimColor>{choice.route}</Text>{" "}
          <Text dimColor>{choice.inputs}</Text>
        </Button>
      ))}
    </Box>
  );
}

/** One field per input of the picked state machine, and the start button. */
function StartForm({ elements, control, redraw, listed, machine }: ListedProps & { machine: string }): RenderElement {
  const { Box, Text, Button, Input } = elements;
  const summary = listed.ok ? listed.machines.find((candidate) => candidate.name === machine) : undefined;
  if (summary === undefined) return <Box />;
  const start = async (): Promise<void> => {
    try {
      await control.runs?.start(machine, filled(control.values));
      control.screen = { kind: "idle" };
      control.refusal = undefined;
    } catch (error) {
      control.refusal = messageOf(error);
    }
    redraw();
  };
  return (
    <Box flexDirection="column">
      <Text bold>{machine}</Text>
      {formFields(summary).map((field) => (
        <Input
          key={`input:${field.name}`}
          label={field.label}
          value={control.values[field.name] ?? ""}
          onInput={(value) => {
            control.values[field.name] = value;
          }}
          onSubmit={(value) => {
            control.values[field.name] = value;
            void start();
          }}
        />
      ))}
      <Refusal elements={elements} control={control} />
      <Button key="start" label="Start" onPress={() => void start()} />
    </Box>
  );
}

/** The halted station's question, a field for the answer and the send button. */
function HaltForm({ elements, run, control, redraw }: PartProps & { run: RunSnapshot }): RenderElement {
  const { Box, Text, Button, Input } = elements;
  const view = haltView(run);
  const send = async (): Promise<void> => {
    try {
      await control.runs?.answer(run.id, control.answer);
      control.answer = "";
      control.refusal = undefined;
    } catch (error) {
      control.refusal = messageOf(error);
    }
    redraw();
  };
  return (
    <Box flexDirection="column">
      <Text bold>{`${view.station} halted`}</Text>
      <Text>{view.question}</Text>
      <Input
        key="answer"
        label="Answer"
        value={control.answer}
        onInput={(value) => {
          control.answer = value;
        }}
        onSubmit={(value) => {
          control.answer = value;
          void send();
        }}
      />
      <Refusal elements={elements} control={control} />
      <Button key="send-answer" label="Send answer" onPress={() => void send()} />
    </Box>
  );
}

/** The values the user typed, without the inputs left empty. */
function filled(values: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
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
