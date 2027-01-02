import type { IgnoredHookFailure, Ownership, RunSnapshot, StationPart, StationState } from "../engine/snapshot.ts";
import { PART_LOOKS, PROBLEM_COLOUR, SESSION_LABEL, STATION_LOOKS } from "./look.ts";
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
  if (run === undefined) {
    return {
      title: "Harness",
      note: undefined,
      rows: [{ symbol: undefined, colour: undefined, text: "No run in this folder", note: undefined }],
    };
  }
  if (ownership === "another-session") {
    return {
      title: "Harness",
      note: undefined,
      rows: [
        {
          symbol: undefined,
          colour: undefined,
          text: "Another session owns this run. Act on it in that session.",
          note: undefined,
        },
      ],
    };
  }

  const names = Object.keys(run.machine.stations);
  const done = names.filter((name) => run.stations[name] === "pass").length;
  const gone = ownership === "gone";

  return {
    title: run.machine.name,
    note: `${done} of ${names.length} done`,
    rows: names.flatMap((name) => [
      stationRow(name, run.stations[name] ?? "pending", run.enteredAt, now, gone),
      ...childRows(run, name, now, gone),
    ]),
  };
}

function childRows(run: RunSnapshot, station: string, now: number, gone: boolean): Row[] {
  const parts = run.parts?.[station];
  if (parts === undefined) return (run.hookFailures?.[station] ?? []).map(hookFailureRow);
  const expanded = run.current === station && (run.status !== "ended" || run.outcome === "stopped");
  const visible = expanded ? parts : parts.filter((part) => part.state === "fail");
  return visible.map((part) => partRow(part, now, gone));
}

function partRow(part: StationPart, now: number, gone: boolean): Row {
  const label = part.kind === "session" ? SESSION_LABEL : part.name;
  if (gone && part.state === "running") {
    return { symbol: STATION_LOOKS.stopped.symbols[0], colour: STATION_LOOKS.stopped.colour, text: `  ${label}`, note: "interrupted" };
  }
  const look = PART_LOOKS[part.state];
  return { symbol: symbolAt(look, now), colour: look.colour, text: `  ${label}`, note: look.word };
}

function hookFailureRow({ hook }: IgnoredHookFailure): Row {
  return { symbol: "✗", colour: PROBLEM_COLOUR, text: `  ${hook}`, note: "hook failed" };
}

function stationRow(
  name: string,
  state: StationState,
  enteredAt: number | undefined,
  now: number,
  gone: boolean,
): Row {
  if (gone && state === "running") {
    return { symbol: STATION_LOOKS.stopped.symbols[0], colour: STATION_LOOKS.stopped.colour, text: name, note: "interrupted" };
  }
  const look = STATION_LOOKS[state];
  const note = state === "running" && enteredAt !== undefined ? `${look.word} ${formatElapsed(now - enteredAt)}` : look.word;
  return { symbol: symbolAt(look, now), colour: look.colour, text: name, note };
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
