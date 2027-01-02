import { describe, test } from "node:test";
import assert from "node:assert/strict";

import type { HookMoment } from "../engine/machine.ts";
import type { PartState, RunSnapshot, StationPart, StationState } from "../engine/snapshot.ts";
import { runSection } from "../ui/run-section.ts";
import type { Row } from "../ui/section.ts";

const ENTERED = 1_000_000;
const GREEN = "#22c55e";
const CYAN = "#06b6d4";
const RED = "#ef4444";
const YELLOW = "#eab308";

/** A run whose stations are in the given states. The current one is the last that is not pending. */
function runWith(stations: Record<string, StationState>, changes: Partial<RunSnapshot> = {}): RunSnapshot {
  const names = Object.keys(stations);
  const current = names.filter((name) => stations[name] !== "pending").at(-1) ?? names[0] ?? "";
  const station = { skill: "do-it", runner: "claude", model: "opus", next: {} };
  return {
    id: "run-1",
    machine: {
      name: "full",
      start: names[0] ?? "",
      defaultVisitLimit: 3,
      stations: Object.fromEntries(names.map((name) => [name, station])),
      inputs: {},
      validators: {},
    },
    inputs: {},
    status: stations[current] === "running" ? "running" : stations[current] === "halt" ? "halted" : "ended",
    current,
    enteredAt: ENTERED,
    stations,
    visits: {},
    carried: undefined,
    haltedOn: [],
    answers: {},
    question: undefined,
    problem: undefined,
    outcome: undefined,
    session: undefined,
    denied: {},
    ...changes,
  };
}

function rowOf(run: RunSnapshot, station: string, now = ENTERED): Row | undefined {
  return runSection(run, now).rows.find(({ text }) => text === station);
}

describe("the run's section", () => {
  test("is titled with the state machine's name", () => {
    /** The header names the state machine the run is of. */
    assert.equal(runSection(runWith({ build: "running" }), ENTERED).title, "full");
  });

  test("counts the stations that passed", () => {
    /** The header says how many stations are done out of all of them. */
    const run = runWith({ plan: "pass", build: "running", review: "pending" });
    assert.equal(runSection(run, ENTERED).note, "1 of 3 done");
  });

  test("leaves a failed station out of the count", () => {
    /** Only a station that passed is done. */
    const run = runWith({ plan: "pass", build: "fail", review: "pending" });
    assert.equal(runSection(run, ENTERED).note, "1 of 3 done");
  });

  test("counts none done when the first station has only started", () => {
    /** A run that has just started has nothing done. */
    assert.equal(runSection(runWith({ build: "running", review: "pending" }), ENTERED).note, "0 of 2 done");
  });

  test("has a row per station in the state machine's order", () => {
    /** Every station shows, whether or not the run has reached it. */
    const run = runWith({ plan: "pass", build: "running", review: "pending" });
    assert.deepEqual(
      runSection(run, ENTERED).rows.map(({ text }) => text),
      ["plan", "build", "review"],
    );
  });

  test("says there is no run when the folder has had none", () => {
    /** The section stands in for a missing run with one row that says so. */
    const said = runSection(undefined, ENTERED).rows.map(({ text }) => /no run/i.test(text));
    assert.deepEqual(said, [true]);
  });
});

describe("a station's row", () => {
  const looks: [StationState, string, string | undefined, string][] = [
    ["pending", "○", undefined, "not started"],
    ["pass", "✓", GREEN, "done"],
    ["fail", "✗", RED, "failed"],
    ["halt", "✗", RED, "halted"],
    ["paused", "‖", YELLOW, "paused"],
    ["stopped", "■", YELLOW, "stopped"],
  ];
  for (const [state, symbol, colour, note] of looks) {
    test(`shows its symbol, colour and word when its state is ${state}`, () => {
      /** Each state has the one look the pane gives it, and no timer. */
      const row = rowOf(runWith({ first: "pass", build: state }), "build", ENTERED + 5_000);
      assert.deepEqual(row, { symbol, colour, text: "build", note });
    });
  }

  test("treats a station missing from the snapshot's states as pending", () => {
    const run = runWith({ build: "running", review: "pending" }, { stations: { build: "running" } });
    assert.deepEqual(rowOf(run, "review"), { symbol: "○", colour: undefined, text: "review", note: "not started" });
  });

  test("is cyan while the station runs", () => {
    /** A running station keeps today's colour. */
    assert.equal(rowOf(runWith({ build: "running" }), "build")?.colour, CYAN);
  });

  test("turns its symbol every second while the station runs", () => {
    /** The spinner shows that something still works. */
    const run = runWith({ build: "running" });
    const first = rowOf(run, "build", ENTERED)?.symbol;
    assert.notEqual(rowOf(run, "build", ENTERED + 1_000)?.symbol, first);
  });

  test("shows how long a running station has run", () => {
    /** The timer counts from when the run entered the station. */
    assert.equal(rowOf(runWith({ build: "running" }), "build", ENTERED + 65_000)?.note, "running 1m 05s");
  });

  test("starts the timer at zero", () => {
    /** A station entered this moment has run for no time. */
    assert.equal(rowOf(runWith({ build: "running" }), "build", ENTERED)?.note, "running 0m 00s");
  });

  test("shows zero when the clock was set back", () => {
    /** A start time ahead of the clock never gives a negative timer. */
    assert.equal(rowOf(runWith({ build: "running" }), "build", ENTERED - 5_000)?.note, "running 0m 00s");
  });

  test("counts hours and minutes from an hour on", () => {
    /** A long station's timer drops its seconds, as in today's pane. */
    assert.equal(rowOf(runWith({ build: "running" }), "build", ENTERED + 3_723_000)?.note, "running 1h 02m");
  });

  test("shows no timer when the run holds no start time", () => {
    /** A run stored before start times existed still shows its running station. */
    const run = runWith({ build: "running" }, { enteredAt: undefined });
    assert.equal(rowOf(run, "build")?.note, "running");
  });
});

describe("ignored harness hook failures", () => {
  const withFailure = (): RunSnapshot =>
    runWith(
      { build: "pass", review: "running" },
      { hookFailures: { build: [{ hook: "push", printed: "no remote" }] } },
    );

  test("show right under their station", () => {
    /** The user sees which station each failed hook belongs to. */
    assert.deepEqual(
      runSection(withFailure(), ENTERED).rows.map(({ text }) => text),
      ["build", "  push", "review"],
    );
  });

  test("show their symbol, colour, indented name and note", () => {
    /** A failed hook row stands out in red beneath its station. */
    assert.deepEqual(runSection(withFailure(), ENTERED).rows[1], {
      symbol: "✗",
      colour: RED,
      text: "  push",
      note: "hook failed",
    });
  });
});

const hookPart = (name: string, state: PartState, moment: HookMoment = "enter"): StationPart => ({
  kind: "hook",
  name,
  moment,
  position: 0,
  state,
});
const sessionPart = (state: PartState): StationPart => ({ kind: "session", state });
const validatorPart = (name: string, state: PartState): StationPart => ({ kind: "validator", name, state });

/** A run in `build`, with `review` after it, whose `build` has these parts. */
function runWithParts(build: StationState, parts: readonly StationPart[], changes: Partial<RunSnapshot> = {}): RunSnapshot {
  return runWith({ build, review: "pending" }, { current: "build", parts: { build: parts }, ...changes });
}

const textsOf = (run: RunSnapshot): string[] => runSection(run, ENTERED).rows.map(({ text }) => text);

/** One part in each way a finished visit can leave it. */
const MIXED_PARTS = [
  hookPart("setup", "pass"),
  hookPart("warn", "fail"),
  sessionPart("pass"),
  validatorPart("unit", "pass"),
  validatorPart("lint", "fail"),
  hookPart("notify", "skipped", "exit"),
];
const ALL_PART_ROWS = ["build", "  setup", "  warn", "  session", "  unit", "  lint", "  notify", "review"];
const FAILING_PART_ROWS = ["build", "  warn", "  lint", "review"];

describe("the parts of an active station", () => {
  for (const [state, changes] of [
    ["running", { status: "running" }],
    ["paused", { status: "paused" }],
    ["halt", { status: "halted" }],
    ["stopped", { status: "ended", outcome: "stopped" }],
  ] as const) {
    test(`all show in order while the station is ${state}`, () => {
      /** The user sees every part of the station the run stands in, or was ended in. */
      assert.deepEqual(textsOf(runWithParts(state, MIXED_PARTS, changes)), ALL_PART_ROWS);
    });
  }

  test("include the session of a station with no hooks or validators", () => {
    /** A bare station still shows what works in it. */
    assert.deepEqual(textsOf(runWithParts("running", [sessionPart("running")])), ["build", "  session", "review"]);
  });

  for (const [state, symbol, colour, note] of [
    ["pending", "○", undefined, "not started"],
    ["pass", "✓", GREEN, "done"],
    ["fail", "✗", RED, "failed"],
    ["halt", "✗", RED, "halted"],
    ["paused", "‖", YELLOW, "paused"],
    ["stopped", "■", YELLOW, "stopped"],
    ["skipped", "-", undefined, "skipped"],
  ] as const) {
    test(`have the look of their state when ${state}`, () => {
      /** A part uses the symbols, colours and words the stations use, plus one for skipped. */
      const run = runWithParts("running", [validatorPart("lint", state)]);
      assert.deepEqual(rowOf(run, "  lint"), { symbol, colour, text: "  lint", note });
    });
  }

  test("show no timer on a running part", () => {
    /** Only the station's row counts up. */
    assert.equal(rowOf(runWithParts("running", [sessionPart("running")]), "  session", ENTERED + 65_000)?.note, "running");
  });

  test("turn a running part's symbol every second", () => {
    /** The spinner shows which part works. */
    const run = runWithParts("running", [sessionPart("running")]);
    const first = rowOf(run, "  session", ENTERED)?.symbol;
    assert.notEqual(rowOf(run, "  session", ENTERED + 1_000)?.symbol, first);
  });

  test("show an ignored hook failure once", () => {
    /** The run also keeps what the hook printed, which adds no second row. */
    const run = runWithParts("running", [hookPart("warn", "fail"), sessionPart("running")], {
      hookFailures: { build: [{ hook: "warn", printed: "no remote" }] },
    });
    assert.deepEqual(textsOf(run), ["build", "  warn", "  session", "review"]);
  });
});

describe("the parts of a station that is no longer active", () => {
  test("collapse to the failing ones once the run has moved on", () => {
    /** What went well takes no space. */
    const moved = { current: "review", stations: { build: "fail", review: "running" }, status: "running" } as const;
    assert.deepEqual(textsOf(runWithParts("fail", MIXED_PARTS, moved)), FAILING_PART_ROWS);
  });

  for (const outcome of ["pass", "fail"] as const) {
    test(`collapse to the failing ones once the run ended in ${outcome}`, () => {
      /** The last station collapses too. */
      assert.deepEqual(textsOf(runWithParts(outcome, MIXED_PARTS, { status: "ended", outcome })), FAILING_PART_ROWS);
    });
  }

  test("keep a failed session", () => {
    /** The session itself can be what failed. */
    const parts = [hookPart("setup", "pass"), sessionPart("fail"), validatorPart("unit", "skipped")];
    const run = runWithParts("fail", parts, { status: "ended", outcome: "fail" });
    assert.deepEqual(textsOf(run), ["build", "  session", "review"]);
  });

  test("collapse to the failing ones when a visit limit ended the run", () => {
    /** A run ended by a visit limit is over, so its last station collapses too. */
    const run = runWithParts("halt", MIXED_PARTS, { status: "ended", outcome: "halt" });
    assert.deepEqual(textsOf(run), FAILING_PART_ROWS);
  });
});

describe("a stored run with parts for only some stations", () => {
  test("shows a station without parts as its row alone", () => {
    /** A run started on an older version has no parts for the stations it had already left. */
    const run = runWithParts("pass", [], {
      current: "review",
      stations: { build: "pass", review: "running" },
      status: "running",
      parts: { review: [sessionPart("running")] },
    });
    assert.deepEqual(textsOf(run), ["build", "review", "  session"]);
  });
});

describe("the run's section for a session that does not own it", () => {
  const texts = (section: ReturnType<typeof runSection>) =>
    [section.title, section.note, ...section.rows.flatMap(({ text, note }) => [text, note])].join("\n");

  test("says another session owns the run", () => {
    /** The user learns why there is nothing to do here. */
    assert.match(texts(runSection(runWith({ build: "running" }), ENTERED, "another-session")), /another session owns/i);
  });

  test("says to act on the run in the session that owns it", () => {
    /** The user learns where to go. */
    assert.match(
      texts(runSection(runWith({ build: "running" }), ENTERED, "another-session")),
      /act on it in that session/i,
    );
  });

  test("shows no station of another session's run", () => {
    /** Its progress belongs in the other session's pane. */
    assert.doesNotMatch(texts(runSection(runWith({ build: "running" }), ENTERED, "another-session")), /build/);
  });

  test("marks a cut-off station as interrupted once the owner is gone", () => {
    /** Nothing works on it any more. */
    const row = runSection(runWith({ build: "running" }), ENTERED, "gone").rows.find(({ text }) => text === "build");
    assert.equal(row?.note, "interrupted");
  });

  test("shows nothing as running once the owner is gone", () => {
    /** A cut-off station's parts have stopped too. */
    const run = runWithParts("running", [sessionPart("running")]);
    assert.doesNotMatch(texts(runSection(run, ENTERED, "gone")), /running/);
  });

  test("still shows a halted station as halted once the owner is gone", () => {
    /** The run waits for its answer, whoever owns it. */
    const row = runSection(runWith({ build: "halt" }), ENTERED, "gone").rows.find(({ text }) => text === "build");
    assert.equal(row?.note, "halted");
  });
});
