# Pi Roam as a host

Research for [issue #55](https://github.com/Maxastrand04/harness/issues/55), done 2026-12-30. Everything here comes from reading source and docs. Nothing was installed or run, and points marked **Inferred** are not stated in a source.

## Verdict

Pi Roam can host the harness, and it can show a real side pane beside the chat. Its plugin API is very new, so start with a throwaway plugin that has one live pane, one halt answer and one long-running process. Hold off on the full host until the API has settled.

A pi host would not work inside it. Pi Roam has its own plugin API, and no pi extension API turned up in the package.

## What it is

`@earendil-works/pi-roam` comes from pi's own repo, [earendil-works/pi](https://github.com/earendil-works/pi), in `apps/roam`. It is a local server with one worker process per session and a React web page, which talk over a WebSocket. It also has Mac and Windows apps and a phone layout.

The version read is 1.12.0, released 2026-12-25. The first real npm release was 2026-12-21. The repo is MIT licensed, though the npm package has no licence field.

## UI

Read in source:

- A plugin adds a side pane beside the chat with `sidePart` (`docs/recipes.md`). `benvinegar/pi-roam-projects` ships one.
- Rows, buttons, live state and a one-second timer work.
- `useSessionSide()?.open(pane, { focus: false })` opens the pane without taking focus.
- A phone shows one view at a time, so there the pane is not beside the chat.
- Each session opens its own pane.
- Pi's terminal widgets and overlays don't carry over.

**Inferred:** hex colours and the text box for a halt's answer work, because the pane is ordinary React. `pane.tsx` needs a rewrite for the browser, while `ui/` stays shared.

## What the host needs

Paths are in the npm package unless a repo is named.

| Need | Support | Source |
| --- | --- | --- |
| Snapshot storage | Yes, server tables that survive plugin reloads. We key them by folder and run id | `docs/recipes/rc-tally/store.ts`, `docs/plugins.md` |
| `sendProgress` | Yes, live state reaches the page | `examples/hello/` |
| Files, environment, home folder, wait, now | Yes, through Node in server code (**Inferred**) | `docs/recipes.md` |
| `startProcess` | Yes, with `node:child_process`. The built-in `MachineProcess` can't unset a variable, which our interface needs | `plugins/environments/contract.worker.ts` |
| Processes when the browser disconnects | Keep running if the engine is in the server part (**Inferred**) | `README.md` |
| Stopping processes on reload and exit | We stop them in the close function of `self.open` | `docs/plugins.md` §7 |
| Chords and sequences | Yes, commands take default keys and two-step sequences | `plugins/commands/README.md` |
| Agent tools | Yes, `thingTools` and `defineTool` | `docs/harness.md` |
| Slash command | Partial. Cmd+K commands are built in, and a `/harness` entry might fit the composer's `suggestions` slot | `docs/ui-extension-points.md` |
| Waking the main agent | Yes, `SessionControl.send` | `docs/recipes.md` |
| Loading TypeScript | Yes, plugins ship as source from npm, git or a folder | `docs/writing-plugins.md`, `docs/plugins.md` |

**Inferred:** `engine/`, `runner/` and `ui/` run unchanged.

## Design points

- Run the engine in the server part. An idle session worker closes after 5 minutes unless something counts as busy (`plugins/runner/README.md`).
- One server covers many folders and sessions, while our `Host` serves one folder. The plugin needs one host per folder and a record of which session to message when a run halts.
- Pi Roam has its own `keybindings.json`, while ADR-0015 says every host reads our global config. The plugin has to turn our chords into Pi Roam commands.

## Risks

- The API may change quickly, and no written promise about its compatibility turned up.
- It needs Node 26.15.1 or newer.
- The desktop apps can't install `npm:` sources yet, according to `ben-vargas/pi-packages`, which cites pi issue 13504. A git source works.
- Sessions can work on remote machines over SSH, where a local process would run on the wrong computer. Version one should accept only local folders.
- A server crash could leave station processes running unless we add a watchdog like the one in `plugins/environments/node-process.ts`.
- `benvinegar/pi-roam-projects` and `HazAT/ultimate` already offer orchestration. Validators and fixed state machines are what we add.

## Compared with nvim and plain pi

Pi Roam gives users a graphical pane, phone access and runs that should outlive a closed window. It has a built-in agent to message, which nvim has only through another plugin. Nvim keeps users in their editor and has a far older API. A run in plain pi ends with its terminal session.

## Size

An estimated 1,300 to 1,800 lines without tests. `host/claude-code` is about 1,400.

## Still open

- Whether a browser or the desktop app takes any of our default chords first.
- Whether a plugin can add a `/` command to the composer.
- Whether a plugin that imports our shared folders builds and runs.
