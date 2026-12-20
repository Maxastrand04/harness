import type { EngineInterface, RenderElement, RenderInput } from "claude-code";
import type { ConfigProblem, ListResult, MachineSummary } from "../../engine/config.ts";
import { messageOf } from "../../engine/message.ts";
import type { RunSnapshot } from "../../engine/snapshot.ts";
import { PROBLEM_COLOUR, STATION_LOOKS } from "../../ui/look.ts";
import { runSection } from "../../ui/run-section.ts";
import type { Row } from "../../ui/section.ts";
import { PANE_LABELS, formFields, haltView, machineChoices } from "../../ui/start-section.ts";
import type { Action, ResolvedKeybindings } from "../keybindings.ts";
import type { Runs } from "./runs.ts";
import { currentRun } from "./state.ts";

/** The pane's id, which Claude Code opens it under and asks for its drawing by. */
export const PANE_ID = "harness";

/** What the pane is opened with. */
const PANE = { id: PANE_ID, title: "Harness", placement: "widget" } as const;

/**
 * Open the pane beside the chat. Call it when a run starts and when the user
 * types `/harness`. An open pane stays as it is.
 *
 * @param $ The session's mod interface.
 * @returns Resolves once Claude Code has taken the request, whether or not the pane fits on screen.
 */
export async function openPane($: EngineInterface): Promise<void> {
  try {
    await $.ui.open(PANE);
  } catch {}
}

/**
 * Open the pane when the user can't see it, and close it when they can. Call it
 * when the user presses the toggle chord.
 *
 * @param $ The key hook's mod interface.
 * @returns Resolves once Claude Code has taken the request.
 */
export async function togglePane($: EngineInterface): Promise<void> {
  const pane = await harnessPane($);
  if (pane?.isPlaced) await $.ui.close({ id: PANE_ID });
  else await openPane($);
}

/**
 * Give the pane the keyboard, opening it first when it is closed. Call it when
 * the user presses the focus chord. A half-written prompt leaves the prompt box
 * for a moment and is then put back. Tells the user when Claude Code keeps the
 * keyboard where it was.
 *
 * @param $ The key hook's mod interface.
 * @returns Resolves once the pane has the keyboard, or the user knows it does not.
 */
export async function focusPane($: EngineInterface): Promise<void> {
  const { text } = await $.prompt.read();
  if (text !== "") await $.prompt.fill({ text: "", mode: "replace" });
  try {
    await $.ui.open({ ...PANE, focus: true });
  } catch {}
  if (text !== "") await $.prompt.fill({ text, mode: "replace" });
  const pane = await harnessPane($);
  if (!pane?.isFocused) $.ui.toast("Could not focus the Harness pane");
}

/** The harness pane as Claude Code has it now, or `undefined` while it is closed. */
async function harnessPane($: EngineInterface) {
  const panes = await $.ui.panes();
  return panes.find(({ id }) => id === PANE_ID);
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
  /** The chord of every action that is on. Empty until the session starts. */
  chords: ResolvedKeybindings["chords"] = {};
  /** The key of the pane control that has focus, or `undefined` when none does. */
  focused: string | undefined;
  /** Every warning already shown about a chord Claude Code binds, so none is shown twice. */
  readonly shownWarnings = new Set<string>();
  /** Whether a start or answer request from the pane is currently in flight. */
  busy = false;

  /**
   * Forget the screen, everything typed and the last refusal. Call it when a
   * run starts, is answered or ends, whether from the pane or the chat.
   *
   * @returns Nothing.
   */
  reset(): void {
    this.screen = { kind: "idle" };
    this.values = {};
    this.answer = "";
    this.refusal = undefined;
  }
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
  const part: PartProps = { elements, control, redraw: () => void $.ui.invalidate("ui.render") };
  const progress = <Progress elements={elements} run={run} now={await $.clock.now()} />;

  if (run?.status === "running") return progress;
  if (run?.status === "halted") {
    return (
      <Box flexDirection="column">
        {progress}
        <HaltForm {...part} run={run} />
      </Box>
    );
  }
  if (run !== undefined && control.screen.kind === "idle") {
    return (
      <Box flexDirection="column">
        {progress}
        {control.runs === undefined ? null : <NewRun {...part} />}
      </Box>
    );
  }

  const listed = await control.runs?.machines();
  return (
    <Box flexDirection="column">
      {run === undefined ? progress : null}
      {listed === undefined ? null : <Picking {...part} listed={listed} />}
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

/** Start or answer a run and draw the pane again, remembering why when it is refused. */
async function attempt({ control, redraw }: PartProps, work: () => Promise<unknown> | undefined): Promise<void> {
  if (control.busy) return;
  control.busy = true;
  try {
    await work();
    control.reset();
  } catch (error) {
    control.refusal = messageOf(error);
  } finally {
    control.busy = false;
  }
  redraw();
}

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

/** The key that presses an in-pane action's button, or `undefined` while the action is off. */
function hotkeyOf(control: PaneControl, action: Action): string | undefined {
  const chord = control.chords[action];
  return chord?.length === 1 ? chord[0].key : undefined;
}

/** What a control does when it gets focus: the pane remembers its key. */
function rememberFocus(control: PaneControl, key: string): () => void {
  return () => {
    control.focused = key;
  };
}

/** The button that leads from an ended run to the list of state machines. */
function NewRun({ elements, control, redraw }: PartProps): RenderElement {
  return (
    <elements.Button
      key="new-run"
      label={PANE_LABELS.newRun}
      hotkey={hotkeyOf(control, "pane.newRun")}
      autoFocus
      onFocus={rememberFocus(control, "new-run")}
      onPress={() => {
        control.screen = { kind: "list" };
        redraw();
      }}
    />
  );
}

/** The config's problems, the start form of the machine picked, or the list to pick from. */
function Picking({ listed, ...part }: ListedProps): RenderElement {
  const { screen } = part.control;
  if (!listed.ok) return <Problems elements={part.elements} problems={listed.problems} />;
  const picked = screen.kind === "form" ? listed.machines.find(({ name }) => name === screen.machine) : undefined;
  return picked === undefined ? (
    <MachineList {...part} machines={listed.machines} />
  ) : (
    <StartForm {...part} machine={picked} />
  );
}

/** What is wrong with the config, one line per problem. */
function Problems({ elements, problems }: { elements: Elements; problems: readonly ConfigProblem[] }): RenderElement {
  const { Box, Text } = elements;
  return (
    <Box flexDirection="column">
      {problems.map((problem, index) => (
        <Text key={`${index}-${problem.message}`} color={PROBLEM_COLOUR}>
          {problem.message}
        </Text>
      ))}
    </Box>
  );
}

/** Why the last start or answer was refused, or nothing. */
function Refusal({ elements, control }: Pick<PartProps, "elements" | "control">): RenderElement | null {
  return control.refusal === undefined ? null : <elements.Text color={PROBLEM_COLOUR}>{control.refusal}</elements.Text>;
}

/** The state machines to pick from, under why the last start was refused. */
function MachineList({
  elements,
  control,
  redraw,
  machines,
}: PartProps & { machines: readonly MachineSummary[] }): RenderElement {
  const { Box, Text, Button } = elements;
  return (
    <Box flexDirection="column">
      <Refusal elements={elements} control={control} />
      {machineChoices(machines).map((choice, index) => (
        <Button
          key={`machine:${choice.name}`}
          autoFocus={index === 0 ? true : undefined}
          onFocus={rememberFocus(control, `machine:${choice.name}`)}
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
function StartForm({ machine, ...part }: PartProps & { machine: MachineSummary }): RenderElement {
  const { elements, control, redraw } = part;
  const { Box, Text, Button, Input } = elements;
  const fields = formFields(machine);
  const start = (): Promise<void> => attempt(part, () => control.runs?.start(machine.name, filled(control.values)));
  return (
    <Box flexDirection="column">
      <Text bold>{machine.name}</Text>
      {fields.map((field, index) => (
        <Input
          key={`input:${field.name}`}
          label={field.label}
          autoFocus={index === 0 ? true : undefined}
          value={control.values[field.name] ?? ""}
          onFocus={rememberFocus(control, `input:${field.name}`)}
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
      <Box gap={1}>
        <Button
          key="start"
          label={PANE_LABELS.start}
          hotkey={hotkeyOf(control, "pane.start")}
          autoFocus={fields.length === 0 ? true : undefined}
          onFocus={rememberFocus(control, "start")}
          onPress={() => void start()}
        />
        <Button
          key="back"
          label={PANE_LABELS.back}
          hotkey={hotkeyOf(control, "pane.back")}
          onFocus={rememberFocus(control, "back")}
          onPress={() => {
            control.screen = { kind: "list" };
            control.values = {};
            control.refusal = undefined;
            redraw();
          }}
        />
      </Box>
    </Box>
  );
}

/** The halted station's question, a field for the answer and the send button. */
function HaltForm({ run, ...part }: PartProps & { run: RunSnapshot }): RenderElement {
  const { elements, control } = part;
  const { Box, Text, Button, Input } = elements;
  const view = haltView(run);
  const send = (): Promise<void> => attempt(part, () => control.runs?.answer(run.id, control.answer));
  return (
    <Box flexDirection="column">
      <Text bold>{`${view.station} ${STATION_LOOKS.halt.word}`}</Text>
      <Text>{view.question}</Text>
      <Input
        key="answer"
        label={PANE_LABELS.answer}
        autoFocus
        value={control.answer}
        onFocus={rememberFocus(control, "answer")}
        onInput={(value) => {
          control.answer = value;
        }}
        onSubmit={(value) => {
          control.answer = value;
          void send();
        }}
      />
      <Refusal elements={elements} control={control} />
      <Button
        key="send-answer"
        label={PANE_LABELS.sendAnswer}
        hotkey={hotkeyOf(control, "pane.sendAnswer")}
        onFocus={rememberFocus(control, "send-answer")}
        onPress={() => void send()}
      />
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
