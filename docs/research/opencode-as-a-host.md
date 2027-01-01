# OpenCode as a host

Research for [issue #63](https://github.com/Maxastrand04/harness/issues/63) and [issue #62](https://github.com/Maxastrand04/harness/issues/62), done 2027-01-01. Findings come from OpenCode v2 docs and live probes against local `opencode v2.7.0` run in isolated temporary directories. Points marked **Inferred** were not run live.

## Verdict

OpenCode v2 can host the harness, and it fits our host contract better than oh my pi or Pi Roam. A single plugin package splits cleanly into a per-project server part that runs the engine, a TUI part that draws a real pane beside the chat, and a typed RPC contract that pushes live progress between them. Target v2 only (`@opencode/plugin`), pin a tested version, and prove `ui.panel.open` and `keymap.layer` in a small spike before building the full host.

## What it is

[anomalyco/opencode](https://github.com/anomalyco/opencode), command `opencode`, is an open-source coding agent built as a background server with TUI, web, and desktop clients. Version 2 is a ground-up rewrite built around a plugin-first architecture. The local binary tested here is `opencode v2.7.0`.

Legacy v1 plugins (`@opencode-ai/plugin`) are incompatible with v2 (`@opencode/plugin`).

## UI

Verified live on `opencode v2.7.0`:

- TUI plugins load from `./tui` (`@opencode/plugin/tui`), built on OpenTUI and SolidJS JSX.
- `context.ui.slot({ append: "sidebar.content", render })` (or `prepend`) injects a live SolidJS component directly into the right-hand session sidebar beside the chat, and returns a dispose function.
- `context.ui.panel` exposes `open(name, options)`, `close()`, and `current()` for a plugin-owned panel scoped to the active session, with a `presentation` option. Calling `open` returned `false` in our probe because no panel was registered yet; its registration shape needs checking against `@opencode/plugin/tui` types.
- `context.ui.dialog` provides `alert`, `confirm`, `prompt`, `select`, `show`, `set`, and `clear`, so starting a run, answering a halt, or retrying a paused run can use popup dialogs without fighting focus between the sidebar and the chat composer.
- `context.ui.router` (`register`, `navigate`, `current`), `context.ui.tabs`, `context.ui.toast.show`, and `context.attention.notify` are all present on `context`.
- `context.keymap` exposes `layer`, `commands`, `shortcuts`, `dispatch`, `active`, `mode`, and `pending`. `keymap.active()` returned all 29 active bindings with `{ key, title, description, group, continues }`, including `ctrl+x` with `continues: true` for multi-key chord sequences. `keymap.layer` expects a reactive function returning the layer definition.

**Inferred.** `ui/` stays shared. The OpenCode host writes a thin SolidJS renderer for each `Section` driven by RPC event signals and a one-second timer. An experimental `./gui-experimental` export added in v2.2 could reuse the same server plugin and RPC contract for the desktop app later.

## What the host needs

| Need | Support | Source |
| --- | --- | --- |
| Snapshot storage | Yes. `ctx.storage` (`get`, `set`, `remove`, `scan`) round-tripped a JSON snapshot in the live probe | Live probe (`@opencode/plugin`) |
| `sendProgress` | Yes. `ctx.rpc.register` plus `handle.events.emit` pushed live events straight to `rpc.events.on` in the TUI | Live probe (`@opencode/plugin/rpc`) |
| Files, environment, home folder, wait, now | Yes. Server plugins run in Bun with direct `node:*` access | Live probe |
| `startProcess` | Yes. `node:child_process` spawned a subprocess, streamed output, and unset an environment variable cleanly | Live probe |
| Stopping processes on reload and exit | Yes. Returning a cleanup function from `setup` ran in both the server and TUI plugins on shutdown | Live probe |
| Single chords and chord sequences | Supported in `context.keymap.layer` (reactive accessor). Exact binding schema needs the v2 types | Live probe, OpenCode docs |
| Taken chords | Yes. `context.keymap.active()` lists every active chord and command so the host can warn on clashes | Live probe |
| Agent tools | Yes. `ctx.tool.transform` gives `.add`, `.update`, `.remove`, and `.list` (31 built-in tools present) | Live probe |
| Slash commands | Yes. `ctx.command.transform` on the server and command registration in `context.keymap` on the TUI | Live probe, OpenCode docs |
| Waking the main agent | Yes. `ctx.session.prompt`, plus `synthetic`, `command`, `form`, and `instructions.entry` | Live probe (`ctx.session`) |
| Loading TypeScript | Yes. Local `.opencode/plugins/` folders and `~/.config/opencode/plugins/` load `.ts` and `.tsx` directly with no npm install | Live probe |

**Inferred.** `engine/`, `runner/`, `vc/`, and `ui/` run unchanged because they import only repo files (ADR-0017). Server plugins receive `ctx.location.directory` scoped to one project folder, matching our one-host-per-folder model, and because the engine runs in the background server, runs survive TUI disconnects and reloads.

## Risks

- v2 is a ground-up rewrite and still moves fast (desktop GUI plugins are still marked `gui-experimental`). Pin a tested OpenCode version.
- One project folder can have several OpenCode sessions open at once, so the host must record which `sessionID` owns the run to wake the right session on a halt, problem, or finished run.
- OpenCode uses its own `cli.json` keybindings and a leader key (`ctrl+x` by default), while ADR-0015 says every host reads our global config in Claude Code's chord spelling (ADR-0031). The host must translate our chords into OpenCode keymap layers and watch for priority shadowing.
- The `setup` cleanup function runs on graceful shutdown and reload, not on a hard kill, so orphaned station processes still need care.

## Size

An estimated 1,000 to 1,400 lines without tests, split across server, RPC, and SolidJS TUI files. `host/claude-code` is about 1,400.

## Also possible as a runner

Verified on local `opencode v2.7.0` (`opencode run --help`). OpenCode supports headless runs (`opencode run <message>`), JSON output (`--format json`), session resume (`--session <id>`, `--continue`, `--fork`), model selection (`--model provider/model#variant`), agent selection (`--agent`), auto-approval (`--auto`), archived sessions (`--archived`) to keep scripted runs out of the user's session list, worktrees (`--worktree`), and private servers (`--standalone`).

Tracked in [issue #62](https://github.com/Maxastrand04/harness/issues/62).

## Still open

- How `context.ui.panel.open` registers and renders on screen compared to a `sidebar.content` slot, and what values `presentation` accepts.
- The exact command and binding schema expected by `context.keymap.layer`.
- Whether `opencode run --format json` prints the session id at session start for recovery and logs denied tool calls.
- How per-run allow and deny tool rules and agent hooks are passed to `opencode run` without writing into a project's `.opencode/` folder.
