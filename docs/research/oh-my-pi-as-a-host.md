# Oh my pi as a host

Research for [issue #54](https://github.com/Maxastrand04/harness/issues/54), done 2026-12-30. Everything here comes from reading source and docs. Nothing was installed or run, and points marked **Inferred** are not stated in a source.

## Verdict

Oh my pi can host the harness, and the UI part is possible with limits. Build it after the plain pi host, as an add-on that shares the pi host's storage, processes, tools and messages. If oh my pi turns out to be the agent people use most, build it first instead.

## What it is

[can1357/oh-my-pi](https://github.com/can1357/oh-my-pi), command `omp`, is a terminal coding agent. Its README calls it a fork of pi, now `earendil-works/pi`. It is MIT licensed. The last tagged release was v19.9.0 on 2026-12-29.

`ifiokjr/monopi`, a setup pack for pi, is the only other project that plausibly fits the name.

## UI

Read in source:

- `ctx.ui.setWidget` shows a widget (a block of text an extension draws) above or below the prompt. It stays while the user chats.
- Widgets made of plain lines stop at 10 lines. A widget drawn by a function has no such cap in the code read.
- `ctx.setInterval` with `requestRender()` redraws on a timer, and text takes hex colours.
- There is no side panel. Overlays are full width at the bottom, or full screen.
- Widgets can't take focus. Keys and text input need `ctx.ui.custom()`, which replaces the prompt and restores its text on close.

**Inferred** design: a widget shows progress, and `pane.focus` swaps the prompt for a form that starts a run, answers a halt, or retries and ends a run. The user can't type in the chat while the form is open.

## What the host needs

Paths are in the oh-my-pi repo. `ext/` is `packages/coding-agent/src/extensibility/extensions/`.

| Need | Support | Source |
| --- | --- | --- |
| Snapshot storage | Partial. `appendEntry` saves per conversation, so we write our own JSON file keyed by `ctx.cwd` | `docs/extensions.md` |
| `sendProgress` | Yes, `setWidget` and `setStatus` | `ext/types.ts` |
| Files, environment, home folder, wait, now | Yes, through the Bun runtime, since extensions are not sandboxed | `docs/extension-loading.md` |
| `startProcess` | `pi.exec` returns output only at the end, so start processes with `node:child_process` or Bun | `src/exec/exec.ts` |
| Stopping processes on reload and exit | `session_shutdown` fires on both, with a 2-second limit. The host has to stop its own processes there | `ext/runner.ts` |
| Single chords | Yes, `registerShortcut` | `docs/extensions.md` |
| Chord sequences | Not in `registerShortcut`. `composer.addKeyHandler` sees each key first, so we can match them ourselves | `ext/types.ts` |
| Taken chords | Yes, `getShortcutConflict` names the holder, so we could warn at startup | `ext/runner.ts` |
| Agent tools and slash commands | Yes, `registerTool` and `registerCommand` | `ext/types.ts` |
| Waking the main agent | Yes, `sendMessage` with `triggerTurn: true` | `docs/extensions.md` |
| Loading TypeScript | Yes, through `omp.extensions` in `package.json` or a file in `.omp/extensions` | `docs/extension-loading.md` |

**Inferred:** `engine/`, `runner/`, `vc/` and `ui/` run unchanged, because they import only repo files (ADR-0017).

## Sharing code with a pi host

Compared with upstream pi 1.12.0.

- Storage, processes, tools, commands, messages and basic shortcuts can be shared. The method names match closely.
- Drawing can't be shared as is. An extension that imports upstream's `pi-tui` fails to load in oh my pi. Oh my pi does accept an object with `render(width)` and `handleInput(data)`, close to upstream's shape, so progress drawn as plain text lines could serve both.
- Upstream pi's overlays can be placed, sized and opened without taking focus. A floating side panel looks possible there and not here.

## Risks

- There were 100 releases between 7 October and 30 December, and the UI library was replaced with a breaking change. Pin a tested version.
- An uncaught error in a raw timer or a detached promise ends the user's whole session, so every run needs its own catch.
- Oh my pi loads the extension again for every subagent session. The host must act only when `ctx.agent.kind` is `"main"`.
- `/new` and `/resume` remove widgets, so the host must add them again on `session_switch`.
- A crash skips `session_shutdown`. A station's process may live on, and resuming it could put two sessions on the same files.

## Size

An estimated 1,000 to 1,400 lines without tests, or 500 to 700 once a pi host has a shared module. `host/claude-code` is about 1,400.

## Also possible as a runner

`omp -p --mode json` prints events as JSON lines, `--resume <id>` continues a session, and `--tools` and `--approval-mode` limit it (`docs/cli-reference.md`). Whether its permissions can express our allow and deny rules is unchecked.

## Still open

- How a tall widget behaves in a short terminal.
- Whether a mouse click can focus an input inside a widget.
- Whether station processes die with oh my pi when no cleanup runs.
- How it behaves in Tern, a terminal that oh my pi draws in natively.
