import type { IgnoredHookFailure, Ownership, PartState, RunSnapshot, StationPart } from "../engine/snapshot.ts";
import { INTERRUPTED_LOOK, PART_LOOKS, PROBLEM_COLOUR, SESSION_LABEL } from "./look.ts";
import type { StationLook } from "./look.ts";
import type { Row, Section } from "./section.ts";

/**
 * Say what the pane shows about a run: a row per station, with indented rows
 * for the parts of its visit. An active station shows every part, any other
 * only the failing ones. Call it at every drawing, since a running row changes
 * every second. A run another session owns shows only that, and one whose owner
 * is gone shows its cut-off station as interrupted.
 *
 * @param run The folder's latest run, or `undefined` when it has had none.
 * @param now The time now, in milliseconds since the epoch.
 * @param ownership Who owns the run, as this session sees it. Defaults to this session.
 * @returns The section to draw. Without a run, its one row says there is none.
 */
export function runSection(
  run: RunSnapshot | undefined,
  now: number,
  ownership: Ownership = "this-session",
): Section {
  if (run === undefined) return messageSection("No run in this folder");
  if (ownership === "another-session") {
    return messageSection("Another session owns this run. Act on it in that session.");
  }

  const names = Object.keys(run.machine.stations);
  const done = names.filter((name) => run.stations[name] === "pass").length;
  const moment: Moment = { now, ownerGone: ownership === "gone" };

  return {
    title: run.machine.name,
    note: `${done} of ${names.length} done`,
    rows: names.flatMap((name) => [stationRow(run, name, moment), ...childRows(run, name, moment)]),
  };
}

/** What a row's look depends on beside its state. */
interface Moment {
  /** The time now, in milliseconds since the epoch. */
  readonly now: number;
  /** Whether the run's owner is gone, so nothing in the run is working. */
  readonly ownerGone: boolean;
}

/** A section with one line of text and no run. */
function messageSection(text: string): Section {
  return { title: "Harness", note: undefined, rows: [{ symbol: undefined, colour: undefined, text, note: undefined }] };
}

function childRows(run: RunSnapshot, station: string, moment: Moment): Row[] {
  const parts = run.parts?.[station];
  if (parts === undefined) return (run.hookFailures?.[station] ?? []).map(hookFailureRow);
  const expanded = run.current === station && (run.status !== "ended" || run.outcome === "stopped");
  const visible = expanded ? parts : parts.filter((part) => part.state === "fail");
  return visible.map((part) => partRow(part, moment));
}

function partRow(part: StationPart, moment: Moment): Row {
  const label = part.kind === "session" ? SESSION_LABEL : part.name;
  const look = lookOf(part.state, moment);
  return { symbol: symbolAt(look, moment.now), colour: look.colour, text: `  ${label}`, note: look.word };
}

function hookFailureRow({ hook }: IgnoredHookFailure): Row {
  return { symbol: "✗", colour: PROBLEM_COLOUR, text: `  ${hook}`, note: "hook failed" };
}

function stationRow({ stations, enteredAt }: RunSnapshot, name: string, moment: Moment): Row {
  const look = lookOf(stations[name] ?? "pending", moment);
  const isTimed = look === PART_LOOKS.running && enteredAt !== undefined;
  const note = isTimed ? `${look.word} ${formatElapsed(moment.now - enteredAt)}` : look.word;
  return { symbol: symbolAt(look, moment.now), colour: look.colour, text: name, note };
}

/** How a station or part in this state looks. Nothing works on a run whose owner is gone, so there a running one was cut off. */
function lookOf(state: PartState, { ownerGone }: Moment): StationLook {
  return ownerGone && state === "running" ? INTERRUPTED_LOOK : PART_LOOKS[state];
}

function symbolAt({ symbols }: StationLook, now: number): string | undefined {
  return symbols[wholeSeconds(now) % symbols.length];
}

/** A time as a station's timer shows it, such as `1m 05s` or `1h 02m`. A negative one counts as zero. */
function formatElapsed(milliseconds: number): string {
  const seconds = wholeSeconds(Math.max(0, milliseconds));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${twoDigits(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${twoDigits(minutes % 60)}m`;
}

function wholeSeconds(milliseconds: number): number {
  return Math.floor(milliseconds / 1_000);
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}
