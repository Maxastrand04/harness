import type { EngineInterface, RenderElement, RenderInput } from "claude-code";
import type { ConfigProblem, ListResult, MachineSummary } from "../../engine/config.ts";
import { messageOf } from "../../engine/message.ts";
import type { Ownership, RunSnapshot } from "../../engine/snapshot.ts";
import { PROBLEM_COLOUR, STATION_LOOKS } from "../../ui/look.ts";
import { runSection } from "../../ui/run-section.ts";
import type { Row } from "../../ui/section.ts";
import { PANE_LABELS, formFields, haltView, machineChoices, problemView } from "../../ui/start-section.ts";
import type { FormField } from "../../ui/start-section.ts";
import type { Action, ResolvedKeybindings } from "../keybindings.ts";
import type { Runs } from "../runs.ts";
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
 * the user presses the focus chord. Removes a half-written prompt, since Claude
 * Code keeps the keyboard while the prompt holds text. Tells the user, and puts
 * the text back, when the pane does not get the keyboard.
 *
 * @param $ The key hook's mod interface.
 * @returns Resolves once Claude Code has taken the request. A refusal is told a moment later.
 */
export async function focusPane($: EngineInterface): Promise<void> {
  const { text } = await $.prompt.read();
  if (text !== "") await $.prompt.fill({ text: "", mode: "replace" });
  try {
    await $.ui.open({ ...PANE, focus: true });
  } catch {}
  void finishFocus($, text).catch(() => {});
}

/** How often, and how many times, to look whether the pane has the keyboard yet. */
const FOCUS_CHECK = { milliseconds: 20, times: 25 };

/**
 * Wait for the pane to get the keyboard, and tell the user and put the prompt's
 * text back when it doesn't. Claude Code hands the keyboard over only after the
 * key hook has answered. Text written into the prompt takes the keyboard back,
 * so a pane that has it leaves the prompt empty.
 */
async function finishFocus($: EngineInterface, text: string): Promise<void> {
  let isFocused = false;
  for (let i = 0; i < FOCUS_CHECK.times && !isFocused; i += 1) {
    await $.clock.sleep(FOCUS_CHECK.milliseconds);
    isFocused = (await harnessPane($))?.isFocused ?? false;
  }
  if (isFocused) return;
  $.ui.toast("Could not focus the Harness pane");
  if (text === "") return;
  const typedSince = (await $.prompt.read()).text;
  await $.prompt.fill({ text: text + typedSince, mode: "replace" });
}

/** The harness pane as Claude Code has it now, or `undefined` while it is closed. */
async function harnessPane($: EngineInterface) {
  const panes = await $.ui.panes();
  return panes.find(({ id }) => id === PANE_ID);
}

/**
 * Have the pane drawn again every second while a station runs, so its timer
 * counts up, and while the pane shows a run this session does not own, whose
 * changes nobody reports. Call it once, when the session starts.
 *
 * @param $ The session's mod interface.
 * @param control What the pane remembers between drawings.
 * @returns Nothing. The ticking lasts as long as the session.
 */
export function keepTimerTicking($: EngineInterface, control: PaneControl): void {
  $.clock.every(1_000, async () => {
    if (control.needsTick) $.ui.invalidate("ui.render");
  });
}

/** What the user is doing in the pane when no run is working, halted or paused. */
type Screen = { readonly kind: "idle" } | { readonly kind: "list" } | { readonly kind: "form"; readonly machine: string };

/**
 * What the pane remembers between drawings: which screen the user is on, what
 * they typed and why the last start was refused. One per session.
 */
export class PaneControl {
  /** The session's way into the engine, set once the session starts. */
  runs: Runs | undefined;
  /** The screen shown while no run is working, halted or paused. */
  screen: Screen = { kind: "idle" };
  /** What the user typed in the start form, keyed by input name. */
  values: Record<string, string> = {};
  /** What the user typed as the start form's branch, kept apart since an input may be called `branch`. */
  branch = "";
  /** What the user typed as an answer. */
  answer = "";
  /** Why the last start, answer, retry, end or takeover was refused, or `undefined`. */
  refusal: string | undefined;
  /** The chord of every action that is on. Empty until the session starts. */
  chords: ResolvedKeybindings["chords"] = {};
  /** The key of the pane control that has focus, or `undefined` when none does. */
  focused: string | undefined;
  /** The screen drawn last, so a new one can be told from a redraw. */
  private drawn: string | undefined;
  /** Every warning already shown about a chord Claude Code binds, so none is shown twice. */
  readonly shownWarnings = new Set<string>();
  /** Whether a start, answer, retry, end or takeover request from the pane is currently in flight. */
  busy = false;
  /** Whether the last drawn screen needs a 1-second redraw, for a running timer or another session's run. */
  needsTick = false;

  /**
   * Note which screen is drawn. Claude Code gives a new screen's first control
   * focus without telling the mod, so it counts as focused from here on.
   *
   * @param screen A name for the screen, the same at every redraw of it.
   * @param first The key of its first control, or `undefined` when it has none.
   * @returns Nothing.
   */
  showing(screen: string, first: string | undefined): void {
    if (this.drawn === screen) return;
    this.drawn = screen;
    this.focused = first;
  }

  /**
   * Forget the screen, everything typed, the last refusal and the focused
   * control. Call it when a run starts, is answered, is retried, is taken over
   * or ends, whether from the pane or the chat.
   *
   * @returns Nothing.
   */
  reset(): void {
    this.move({ kind: "idle" });
    this.answer = "";
    this.focused = undefined;
  }

  /**
   * Go to another screen with an empty start form and no refusal. Call it when
   * the user opens a state machine's form or leaves it.
   *
   * @param screen The screen to go to.
   * @returns Nothing.
   */
  move(screen: Screen): void {
    this.screen = screen;
    this.values = {};
    this.branch = "";
    this.refusal = undefined;
  }

  /**
   * Give what the user has typed in a start form field. Call it at every drawing.
   *
   * @param field The field.
   * @returns The text, empty when nothing is typed.
   */
  typedIn({ kind, name }: FormField): string {
    return kind === "branch" ? this.branch : (this.values[name] ?? "");
  }

  /**
   * Remember what the user typed in a start form field. Call it at every change.
   *
   * @param field The field.
   * @param text Everything in the field now.
   * @returns Nothing.
   */
  type({ kind, name }: FormField, text: string): void {
    if (kind === "branch") this.branch = text;
    else this.values[name] = text;
  }
}

/**
 * Draw the pane. A working run shows its stations, a halted one its question
 * with a field to answer in, and a paused one its problem with buttons. A run
 * another session owns has none, and one whose owner is gone a button to take it
 * over. Otherwise it lists the state machines. Claude Code calls it at every drawing.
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
  const folder = await control.runs?.folderRun();
  const last = await currentRun($);
  const run = folder?.run ?? (control.runs === undefined || last?.status === "ended" ? last : undefined);
  const ownership = folder?.ownership ?? "this-session";
  control.needsTick = ownership !== "this-session" || hasRunningStation(run);
  const part: PartProps = { elements, control, redraw: () => void $.ui.invalidate("ui.render") };
  const progress = <Progress elements={elements} run={run} now={await $.clock.now()} ownership={ownership} />;

  if (run !== undefined && ownership === "another-session") {
    control.refusal = undefined;
    control.showing("other-session", undefined);
    return progress;
  }
  if (run !== undefined && ownership === "gone") {
    control.showing("owner-gone", "take-over");
    return (
      <Box flexDirection="column">
        {progress}
        <TakeOverForm {...part} run={run} />
      </Box>
    );
  }
  if (run?.status === "running") {
    control.showing("running", undefined);
    return progress;
  }
  if (run?.status === "halted") {
    control.showing("halted", "answer");
    return (
      <Box flexDirection="column">
        {progress}
        <HaltForm {...part} run={run} />
      </Box>
    );
  }
  if (run?.status === "paused") {
    control.showing("paused", "retry");
    return (
      <Box flexDirection="column">
        {progress}
        <ProblemForm {...part} run={run} />
      </Box>
    );
  }
  if (run !== undefined && control.screen.kind === "idle") {
    control.showing("ended", "new-run");
    return (
      <Box flexDirection="column">
        {progress}
        {control.runs === undefined ? null : <NewRun {...part} />}
      </Box>
    );
  }

  const listed = await control.runs?.machines();
  const picked = pickedMachine(listed, control.screen);
  const worktrees = picked !== undefined && (await asksForBranch(control.runs));
  if (picked !== undefined) control.showing(`form:${picked.name}`, firstOfForm(picked, worktrees));
  else control.showing("list", firstOfList(listed));
  return (
    <Box flexDirection="column">
      {run === undefined ? progress : null}
      {listed === undefined ? null : <Picking {...part} listed={listed} worktrees={worktrees} />}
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
  /** Whether a start has to name a branch. */
  readonly worktrees: boolean;
}

/** Act on a run and draw the pane again, remembering why when it is refused. */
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

interface ProgressProps {
  readonly elements: Elements;
  readonly run: RunSnapshot | undefined;
  readonly now: number;
  readonly ownership: Ownership;
}

function Progress({ elements, run, now, ownership }: ProgressProps): RenderElement {
  const { Box, Text } = elements;
  const section = runSection(run, now, ownership);
  return (
    <Box flexDirection="column">
      {section.above !== undefined ? <Text dimColor>{section.above}</Text> : null}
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

/** The button that takes over a run whose owner is gone. */
function TakeOverForm({ run, ...part }: PartProps & { run: RunSnapshot }): RenderElement {
  const { elements, control } = part;
  const { Box, Button } = elements;
  return (
    <Box flexDirection="column">
      <Refusal elements={elements} control={control} />
      <Button
        key="take-over"
        label={PANE_LABELS.takeOver}
        autoFocus
        onPress={() => void attempt(part, () => control.runs?.takeOver(run.id))}
      />
    </Box>
  );
}

/** The button that leads from an ended run to the list of state machines. */
function NewRun({ elements, control, redraw }: PartProps): RenderElement {
  return (
    <elements.Button
      key="new-run"
      label={PANE_LABELS.newRun}
      hotkey={hotkeyOf(control, "pane.newRun")}
      autoFocus
      onPress={() => {
        control.screen = { kind: "list" };
        redraw();
      }}
    />
  );
}

/** The state machine whose start form is open, or `undefined` when none is. */
function pickedMachine(listed: ListResult | undefined, screen: Screen): MachineSummary | undefined {
  if (listed?.ok !== true || screen.kind !== "form") return undefined;
  return listed.machines.find(({ name }) => name === screen.machine);
}

/** Whether the start form has a branch field. It has none when the repo config can't be read, which the start then reports. */
async function asksForBranch(runs: Runs | undefined): Promise<boolean> {
  const setting = await runs?.worktrees();
  return setting?.ok === true && setting.worktrees;
}

/** The key of a start form's first control. */
function firstOfForm(machine: MachineSummary, worktrees: boolean): string {
  const [field] = formFields(machine, worktrees);
  return field === undefined ? "start" : keyOf(field);
}

/** The key of a start form field's control. */
function keyOf({ kind, name }: FormField): string {
  return kind === "branch" ? "branch" : `input:${name}`;
}

/** The key of the first state machine's button, or `undefined` when the list has none. */
function firstOfList(listed: ListResult | undefined): string | undefined {
  const first = listed?.ok === true ? listed.machines[0] : undefined;
  return first && `machine:${first.name}`;
}

/** The config's problems, the start form of the machine picked, or the list to pick from. */
function Picking({ listed, worktrees, ...part }: ListedProps): RenderElement {
  if (!listed.ok) return <Problems elements={part.elements} problems={listed.problems} />;
  const picked = pickedMachine(listed, part.control.screen);
  return picked === undefined ? (
    <MachineList {...part} machines={listed.machines} />
  ) : (
    <StartForm {...part} machine={picked} worktrees={worktrees} />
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

/** Why the last start, answer, retry, end or takeover was refused, or nothing. */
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
          onPress={() => {
            control.move({ kind: "form", machine: choice.name });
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

/** The branch's field when a start needs one, one field per input of the picked state machine, and the start button. */
function StartForm({
  machine,
  worktrees,
  ...part
}: PartProps & { machine: MachineSummary; worktrees: boolean }): RenderElement {
  const { elements, control, redraw } = part;
  const { Box, Text, Button, Input } = elements;
  const fields = formFields(machine, worktrees);
  const start = (): Promise<void> =>
    attempt(part, () =>
      control.runs?.start({ machine: machine.name, branch: control.branch, inputs: filled(control.values) }),
    );
  return (
    <Box flexDirection="column">
      <Text bold>{machine.name}</Text>
      {fields.map((field, index) => (
        <Input
          key={keyOf(field)}
          label={field.label}
          autoFocus={index === 0 ? true : undefined}
          value={control.typedIn(field)}
          onInput={(value) => {
            control.type(field, value);
          }}
          onSubmit={(value) => {
            control.type(field, value);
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
          onPress={() => void start()}
        />
        <Button
          key="back"
          label={PANE_LABELS.back}
          hotkey={hotkeyOf(control, "pane.back")}
          onPress={() => {
            control.move({ kind: "list" });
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
        onPress={() => void send()}
      />
    </Box>
  );
}

/** The paused station's problem, and the buttons to retry, start over or end the run. */
function ProblemForm({ run, ...part }: PartProps & { run: RunSnapshot }): RenderElement {
  const { elements, control } = part;
  const { Box, Text, Button } = elements;
  const view = problemView(run);
  const retry = (startOver: boolean): Promise<void> => attempt(part, () => control.runs?.retry(run.id, startOver));
  const end = (): Promise<void> => attempt(part, () => control.runs?.end(run.id));
  return (
    <Box flexDirection="column">
      <Text bold>{`${view.station} ${STATION_LOOKS.paused.word}`}</Text>
      <Text>{view.summary}</Text>
      {view.printed === "" ? null : <Text>{view.printed}</Text>}
      <Refusal elements={elements} control={control} />
      <Box gap={1}>
        <Button key="retry" label={PANE_LABELS.retry} autoFocus onPress={() => void retry(false)} />
        {view.offersStartOver ? (
          <Button key="start-over" label={PANE_LABELS.startOver} onPress={() => void retry(true)} />
        ) : null}
        <Button key="end-run" label={PANE_LABELS.end} onPress={() => void end()} />
      </Box>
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
