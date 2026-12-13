# Mod userConfig vs JSON config file

Research for [issue #2](https://github.com/Maxastrand04/harness/issues/2), which blocks [issue #5](https://github.com/Maxastrand04/harness/issues/5).

## Verdict

Put every user setting in one home, the harness JSON config file (defaulting to `~/.config/harness/config.json`). Keep the Claude Code mod's `userConfig` empty, or limit it to a single optional `configPath` string for users who store the JSON file somewhere else. Repo-specific validators stay in `.harness/` (Repo config), as `CONTEXT.md` already decides.

Three high-impact facts drive this call.

First, the engine has to run inside hosts that have no `userConfig`: OpenCode, pi, nvim, and a headless CLI (ADR-0006). Any engine setting kept in `userConfig` would have to be duplicated or bridged for every other host.

Second, every `userConfig` edit reloads the Claude Code mod and kills any running station, forcing ADR-0008 recovery (resuming the runner session by id, or halting if resume fails). That reload is annoying enough for engine settings, and it is a trap even for pane settings. Tweaking pane width or a keybinding while watching a run should not kill the active station.

Third, a single JSON file unlocks a settings window inside the pane later. One file and one JSON Schema let the pane edit pane appearance, keybindings, models, tool lists, and visit limits in one place, validate before saving, and apply changes live without reloading the mod. Splitting settings across `userConfig` and a JSON file breaks that window in half.

## Settings inventory

Every setting planned across `CONTEXT.md`, ADRs 0001 to 0009, and issues #1 through #6 falls into one of six groups.

| Setting | Group | Who changes it | How often | Needed by non-mod hosts? | Mid-run reload impact | Home |
| --- | --- | --- | --- | --- | --- | --- |
| Start station | State machine | Machine author or power user | Rarely | Yes | Kills active station | JSON config file |
| Transitions per outcome (`pass`, `fail`, `halt`) | State machine | Machine author or power user | Rarely | Yes | Kills active station | JSON config file |
| Declared inputs and required flags | State machine | Machine author | Rarely | Yes | Kills active station | JSON config file |
| Default visit limit | State machine | User or machine author | Occasionally | Yes | Kills active station | JSON config file |
| Skill name | Station | Machine author | Rarely | Yes | Kills active station | JSON config file |
| Runner choice per station | Station | Individual user | Often (cost, quotas, outages) | Yes | Kills active station | JSON config file |
| Model choice per station | Station | Individual user | Often (cost, speed, quality) | Yes | Kills active station | JSON config file |
| Rerun runner and rerun model | Station | Individual user | Occasionally | Yes | Kills active station | JSON config file |
| Extra allowed tools per station | Station | User or machine author | Occasionally (after denied calls) | Yes | Kills active station | JSON config file |
| Per-station visit limit | Station | Individual user | Occasionally | Yes | Kills active station | JSON config file |
| Validator names attached to a station | Station | Machine author | Rarely | Yes | Kills active station | JSON config file |
| Runner allow list | Runner | Individual user | Occasionally (after denied calls) | Yes | Kills active station | JSON config file |
| Runner deny list (including secrets) | Runner | Individual user | Rarely | Yes | Kills active station | JSON config file |
| Extra folders to read | Runner | Individual user | Occasionally | Yes | Kills active station | JSON config file |
| Runner budget cap | Runner | Individual user | Occasionally | Yes | Kills active station | JSON config file |
| Keybindings (open, close, focus pane) | Host UI (Claude Code) | Individual user | Once at setup, rarely after | No (each host binds its own keys) | Kills active station if in `userConfig` | JSON config file (`hosts.claudeCode`) |
| Pane appearance (width, theme, compact mode, auto-open) | Host UI (Claude Code) | Individual user | Occasionally, often while watching a run | No (host-specific UI) | Kills active station if in `userConfig` | JSON config file (`hosts.claudeCode`) |
| Custom config file path (`configPath`) | Bootstrap | Individual user | Once at setup | No (other hosts use `HARNESS_CONFIG` or a CLI flag) | Acceptable (switching configs) | Optional `userConfig` or `HARNESS_CONFIG` |
| Validator definitions (shell commands, CI checks) | Repo config | Repo maintainers | Rarely | Yes | None (read per run) | `.harness/` in project repo |

## Options weighed

Decision: where should user-editable harness settings live?

Options:
1. Everything in mod `userConfig`.
2. Split config: host UI settings (keybindings, pane appearance) in `userConfig`, engine settings (state machines, stations, runners) in the JSON config file.
3. Everything in the JSON config file, with `userConfig` empty (or holding only an optional `configPath`).

### Option 1: Everything in mod userConfig

**Steelman.** Claude Code already gives every plugin a built-in config menu (`/plugin` and `claude plugin configure`) backed by `~/.claude/settings.json`. Putting everything there means zero custom config file discovery, zero extra paths to document, and immediate UI editing on day one.

Pros:
- **[Med]** Built-in config menu inside Claude Code with no UI code to write.
- **[Low]** No separate config file path to invent or document for v1.

Cons:
- **[High]** Breaks ADR-0006. OpenCode, pi, nvim, and the headless CLI have no `userConfig`, so none of them can read stations, state machines, or runner lists without a second config system.
- **[High]** Triggers ADR-0008 on every edit. Swapping a model, bumping a budget, or adding an allowed tool reloads the mod and kills any station currently running.
- **[High]** Unusable for nested graphs and long lists. State machines have transitions, declared inputs, and per-station overrides; runners have dozens of allow and deny rules. Editing those in a flat terminal config menu is slow, error-prone, and cannot be checked into a personal settings repo cleanly.
- **[Med]** Strict plugin manifest loading means a malformed `userConfig` block can prevent the entire mod from loading instead of returning a clean, actionable list of schema errors (Issue #5).

### Option 2: Split config (host UI in userConfig, engine in JSON)

**Steelman.** Each setting lives in the home that matches its scope. Engine config stays pure and portable in the JSON file, so OpenCode, pi, nvim, and the CLI never see Claude Code keybindings or pane widths. Meanwhile, Claude Code users configure Claude Code UI options inside Claude Code's native menu, right where they expect plugin UI settings to live.

Pros:
- **[High]** Keeps the engine JSON file free of host-specific UI fields.
- **[Med]** Gives Claude Code users a native config menu for keybindings and pane appearance in v1 without building a settings UI yet.
- **[Low]** Matches how simple single-host Claude Code mods expose toggles.

Cons:
- **[High]** Still triggers ADR-0008 for pane edits. Adjusting pane width or toggling compact mode while a run is active reloads the mod and kills the running station. Users are most likely to tweak pane appearance while looking at a live run.
- **[High]** Splits a future in-pane settings window. A settings view inside the pane can read and write the JSON file directly, but it cannot write to `userConfig` without triggering a mod reload. Users would have to use the pane for half their settings and Claude Code's `/plugin` menu for the other half.
- **[Med]** Two places to look, back up, and troubleshoot. A user syncing settings across machines has to track both `~/.config/harness/config.json` and the `pluginConfigs` block inside `~/.claude/settings.json`.
- **[Low]** Keybindings in Claude Code already have a native override file (`~/.claude/keybindings.json`). Putting chords in `userConfig` adds a second Claude Code keybinding place on top of it.

### Option 3: Everything in the JSON config file

**Steelman.** One file holds every user setting. Engine settings live at the top level (`runners`, `stations`, `stateMachines`), and host-specific UI settings live in an optional `hosts` section (`hosts.claudeCode`, later `hosts.opencode`, `hosts.nvim`) that `engine/` ignores. The mod reads the JSON file on load and watches it (or reloads it on save) in memory, so edits apply live with zero mod reloads.

Pros:
- **[High]** Zero mod reloads on config changes. Editing pane appearance, keybindings, models, tool lists, or visit limits never reloads the mod and never kills a running station.
- **[High]** Ready for an in-pane settings window. Every setting lives in one validated JSON file, so one settings UI can edit everything and apply UI changes immediately.
- **[High]** Portable across every planned host. OpenCode, pi, nvim, and the headless CLI all read the same file, and each host only reads its own `hosts.<name>` block if it has one.
- **[Med]** One file to back up, share, and validate. A single JSON Schema gives editors autocomplete and powers Issue #5's error reporting.
- **[Low]** Optional `configPath` in `userConfig` (or `HARNESS_CONFIG`) still lets users put the file wherever they want, and acts as a signpost in `/plugin` pointing to the JSON file.

Cons:
- **[Med]** No built-in UI for pane appearance or keybindings in v1. Users edit JSON by hand until a settings window is built.
- **[Low]** The JSON file carries a `hosts` block that the headless CLI ignores. Keeping it optional and ignored by `engine/` avoids coupling, but the schema still has to allow it.

### Why Option 3 wins

Option 1 fails on three `[High]` dealbreakers and is out.

Between Option 2 and Option 3, the deciding weight is two `[High]` cons against Option 2: mid-run mod reloads when adjusting pane UI, and splitting the future settings window across two storage backends. Option 3's only real cost is editing JSON by hand for pane appearance and keybindings during v1, which is a `[Med]` inconvenience that disappears as soon as the pane gets a settings view.

One nuance on Claude Code keybindings. Claude Code supports user keybinding overrides in `~/.claude/keybindings.json`. If the mod registers named actions for opening, closing, and focusing the pane, users who prefer `~/.claude/keybindings.json` can bind them there, while users who want all harness settings in one file can set them in `hosts.claudeCode.keybindings`. Neither path needs `userConfig`.

## Looking ahead: a settings window in the pane

Keeping every setting in one JSON file makes an in-pane settings window straightforward to build later, both in the Claude Code mod and in later interactive hosts (OpenCode, pi, nvim).

1. **One schema drives validation and controls.** Issue #5 already introduces a JSON Schema for the config file. A settings window can read that same schema to validate edits before writing, show field descriptions, and pick the right control (toggle for booleans, selector for installed runners and models, editable list for tool rules, chord capture for keybindings).
2. **Live apply without killing runs.** When the user saves in the settings window, the host writes the updated JSON to a temporary file and renames it into place so a crash never truncates the file. Host UI settings (pane width, theme, keybindings) apply immediately in memory. Engine settings (model choices, budgets, visit limits, tool lists) take effect on the next station or next run, leaving the active station and its ADR-0007 snapshot untouched.
3. **Host blocks stay isolated.** The settings window edits top-level engine sections and its own `hosts.<hostName>` section while preserving every other key under `hosts` untouched. A user who switches between Claude Code and nvim keeps both UI setups in one file without one host wiping the other.
4. **Fast fixes from live failures.** Because runner allow lists and station extra tools live in the same JSON file, the pane can later offer a one-click "Allow this tool" action right next to the denied-call list from Issue #6, writing the rule straight into the config file without reloading the mod.

None of those four pieces work cleanly if part of the config lives in `userConfig`.

## Recommended config file layout

Keep `engine/` unaware of `hosts` (ADR-0006). Issue #5's loader validates `runners`, `stations`, and `stateMachines` strictly, and allows an optional `hosts` object whose inner shape each host validates for itself.

```json
{
  "$schema": "./harness.schema.json",
  "runners": {
    "claude": {
      "allow": [],
      "deny": [],
      "extraFolders": [],
      "budgetUsd": 2.0
    }
  },
  "stations": {
    "implement": {
      "skill": "implement-ticket",
      "runner": "claude",
      "model": "claude-sonnet-4-6",
      "rerunRunner": "claude",
      "rerunModel": "claude-opus-4-6",
      "extraAllowedTools": [],
      "validators": ["tests", "typecheck"]
    }
  },
  "stateMachines": {
    "tdd-medium": {
      "start": "implement",
      "defaultVisitLimit": 3,
      "inputs": {
        "ticket": { "required": true }
      },
      "transitions": {}
    }
  },
  "hosts": {
    "claudeCode": {
      "keybindings": {
        "togglePane": "ctrl+alt+h",
        "focusPane": "ctrl+alt+f"
      },
      "pane": {
        "width": 44,
        "autoOpen": true,
        "compact": false
      }
    }
  }
}
```

## Next steps

1. Decide one minor detail: keep `userConfig` completely empty (relying on `~/.config/harness/config.json` plus a `HARNESS_CONFIG` environment variable), or include a single optional `configPath` field in `userConfig` as a discoverable pointer in Claude Code's `/plugin` menu.
2. Record the settled choice as ADR-0010 so Issue #5 and the mod implementation share one contract.
3. Unblock Issue #5: include all state machine, station, and runner settings in the JSON Schema, and allow an optional top-level `hosts` object that `engine/` ignores.
