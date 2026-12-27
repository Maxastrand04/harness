# Runs in their own worktrees

Research for [issue #30](https://github.com/Maxastrand04/harness/issues/30).

A **worktree** is an extra folder that belongs to the same git repo, with its own checked-out branch and its own uncommitted files.

Code references are to `main` at `d5c0630`. Branch `46-station-slash-command` has the same files as that commit (`git diff main 46-station-slash-command` is empty), so #46 changes nothing here. Each claim marked **Tested** comes from a throwaway repo with git 2.55.0. "Mod types" means `claude-code.d.ts` as Claude Code 2.1.356 writes it out. The installed CLI is 2.1.358.

## Verdict

Give every run a folder of its own in the engine, and let a new `vc/git/` module make that folder when the user asks for one. The start form, `/run` and the `start` tool get an optional branch. With a branch, the run works in a new worktree on it. Without one, the run works in the project folder, as it does now.

Three facts drive this.

First, one session can already run work in another folder. The mod's process API takes an absolute `cwd` for each process (mod types 12851-12856), and the host already passes one ([process.ts:39](../../host/claude-code/process.ts)). No second Claude Code session is needed.

Second, the engine is closer to several runs than the pane is. It tracks live runs in a map by run id ([run.ts:77](../../engine/run.ts)), and answering and ending already take an id. What allows only one run is the storage key, the single value the pane reads, and the pane's layout.

Third, Claude Code's own worktree features can't put a run on a branch you name. `--worktree` and the mod call `$.vcs.isolate` both choose the branch themselves, and a ticket run needs the ticket's branch.

The hard part is not making the folder. A new worktree has no `node_modules` and no `.env`, so many validators would fail in it until something installs them.

## What happens today

| Step | What the code does | Where |
| --- | --- | --- |
| Folder is chosen | The mod takes `cwd` from `session.start` once and builds one host and one `Runs` on it | [register.ts:27-34](../../host/claude-code/register.ts) |
| Run is stored | One snapshot per folder, under the key `folder:<path>`. A new run overwrites the ended one | [host.ts:22-24, 92-94](../../host/claude-code/host.ts) |
| Run is found by id | Reads the folder's one snapshot and compares its id | [host.ts:26-29](../../host/claude-code/host.ts) |
| Second run is refused | `Engine.start` throws `RunInProgressError` when the folder has an unfinished run | [run.ts:111-112](../../engine/run.ts) |
| Processes start | Every runner session, validator command, `git` and `gh` call runs in the host's one folder | [host.ts:63](../../host/claude-code/host.ts) |
| Repo config is read | `.harness/config.json` under the session's folder | [runs.ts:105-111](../../host/claude-code/runs.ts), [config.ts:104](../../engine/config.ts) |
| Pane reads the run | One value, `harness.run`, which every run's progress would overwrite | [state.ts:14-29](../../host/claude-code/state.ts), [contract.d.ts:6](../../host/claude-code/contract.d.ts) |
| Pane draws | A working or halted run fills the pane, so the start form can't be reached | [pane.tsx:184-196](../../host/claude-code/pane.tsx) |

### What already works for several runs

- `Engine.working` is a map by run id, and each run has its own `LiveRun`, which tracks and stops only that run's processes ([run.ts:161-178](../../engine/run.ts), [live.ts:35-41](../../engine/live.ts)).
- `LiveRun.viewOf` already gives each run its own view of the host, with that run's environment variables added to every process ([live.ts:52-69](../../engine/live.ts)). A run's folder fits in the same place.
- The `answer` and `end` tools take a run id, and the halt message to the main agent includes it ([tools.ts:37-63](../../host/claude-code/tools.ts), [message.ts:30-36](../../host/claude-code/message.ts)).
- The Claude runner's path rules start with `./` ([permissions.ts:36-40](../../runner/claude/permissions.ts)), and Claude Code reads such a path [relative to the current directory](https://code.claude.com/docs/en/permissions). The runner also takes the folder it checks refused calls against from the session's own output ([claude.ts:178](../../runner/claude/claude.ts)). Both follow the run's folder with no change.
- The GitHub module asks git for the current branch and commit in the folder it runs in ([github.ts:27-32](../../vc/github/github.ts)). It needs a real branch. On a detached HEAD, meaning a commit checked out with no branch, `git symbolic-ref` exits 128 (**Tested**) and the run would halt on `NoBranchError`.

### What gets in the way

- `Engine.inTurn` lets one start, answer or end through at a time ([run.ts:154-158](../../engine/run.ts)). A two-minute install inside a start would hold up every other run's answer and end.
- Nothing resumes a station whose process died. ADR-0008 asks for it, but `start` refuses while the stored run is unfinished and `answer` accepts only a halted run ([run.ts:111-112, 248](../../engine/run.ts)). Such a run can only be ended. Epic [#1](https://github.com/Maxastrand04/harness/issues/1) lists this as not yet specified. Unloading the mod kills every process it started (mod types 5135-5137), so with four runs, one mod reload would cut off four stations.
- The mod's store is shared by all sessions and holds at most 4 MiB in total (mod types 4891-4893, 4911-4913). Snapshots of deleted worktrees would stay there unless something removes them.

## What git does

| Behaviour | Source | What it means here |
| --- | --- | --- |
| A branch can be checked out in only one worktree. `git worktree add` refuses, and so does `git checkout` in the main clone | [git-worktree](https://git-scm.com/docs/git-worktree), **Tested** | The main clone must not be on the ticket's branch when the run starts |
| A branch that exists only on `origin` gets a local branch that tracks it | **Tested** | `git worktree add <path> <branch>` is enough after a fetch |
| An existing local branch is used as it is, even when it is behind `origin` | **Tested** | The module has to fast-forward it or refuse |
| Only committed files arrive. Edits, untracked files and ignored files stay behind | **Tested** | No `node_modules`, no `.env`, and no uncommitted `.harness/` |
| `remove` refuses modified or untracked files without `--force` | [git-worktree](https://git-scm.com/docs/git-worktree), **Tested** | Plain `remove` is a safe default |
| `remove` deletes ignored files without a word | **Tested** | An `.env` edited during a run is lost |
| `remove` keeps the branch and its unpushed commits | **Tested** | Removing a finished worktree loses no commit |
| `remove` accepts a detached worktree with new commits, which no branch then holds | **Tested** | Always use a branch |
| A failed `add -b` can leave the new branch behind | **Tested**, when the target folder already existed | Check the path first |
| `add --lock --reason` locks with no gap. A locked worktree survives `remove`, `remove --force` and `prune` | [git-worktree](https://git-scm.com/docs/git-worktree), **Tested** | Lock while a run is unfinished, unlock before removing |
| Six `add` calls at once all worked | **Tested**, once, on a tiny repo | No sign that adds need a queue |

Git also calls multiple checkouts "still experimental" and advises against them for repos with submodules ([BUGS](https://git-scm.com/docs/git-worktree#_bugs)).

## What Claude Code does

- **`--worktree`.** It makes `.claude/worktrees/<name>/` on a new branch `worktree-<name>`. The base is the remote's default branch or the local HEAD, and [the setting can't name a branch](https://code.claude.com/docs/en/worktrees). With `-p` it never cleans up, and the lock stays.
- **`.worktreeinclude`.** This file lists ignored files to copy into a new worktree. It applies to [worktrees Claude Code makes](https://code.claude.com/docs/en/worktrees), so one made with plain `git worktree add` gets nothing from it.
- **`EnterWorktree`.** It moves [the session itself](https://code.claude.com/docs/en/worktrees), including its write access and project settings. The chat would follow one run, which doesn't help with several.
- **`$.vcs.isolate`.** A mod can ask Claude Code for a worktree. The input is a name, a source folder and a base of `fresh` or `head`, with no branch (mod types 23876-23905). `$.vcs.release` removes only worktrees made "in this process" (mod types 5407-5409), so after a restart the harness would need its own removal anyway.
- **Git hooks.** The mod's process API runs git with the repo's hooks off (mod types 5120, and 5139 for `spawn`). A repo that sets up new worktrees in a `post-checkout` hook would not get that setup.
- **Resume.** `claude --resume <id>` looks in [the current project folder and its worktrees first, then in every other project](https://code.claude.com/docs/en/sessions). A run that keeps its folder resumes from the same place each time.
- **Trust.** A `-p` session [shows no trust prompt](https://code.claude.com/docs/en/headless), so a new folder does not block a station. Allow rules in the project's `.claude/settings.json` [wait for trust](https://code.claude.com/docs/en/settings). The harness passes its own rules as flags ([claude.ts:157-159](../../runner/claude/claude.ts)), so only repos that rely on project allow rules could notice.

## Who else reads `.worktreeinclude`

Checked on 2026-12-26. It began with Claude Code and other tools now share it, but there is no agreed spec. "Installed build" means a search for the string `worktreeinclude` in the program on this machine, which could miss compressed code.

| Tool | Reads it? | Evidence |
| --- | --- | --- |
| Claude Code | Yes | [Docs](https://code.claude.com/docs/en/worktrees) |
| Codex desktop app | Yes, for local worktrees it makes | [Docs](https://learn.chatgpt.com/docs/environments/git-worktrees) |
| Codex CLI | No, though it has `--worktree` | [codex#60015](https://github.com/openai/codex/issues/60015), open. Not in installed build 0.174.0 |
| OpenCode | No. It has a per-project setup script instead ([#44455](https://github.com/anomalyco/opencode/pull/44455), merged) | [#56220](https://github.com/anomalyco/opencode/issues/56220), open. [PR #25379](https://github.com/anomalyco/opencode/pull/25379) was closed unmerged. Not in installed build 2.4.6 |
| pi | No evidence in pi itself. Search results describe third-party extensions that read it | No code hit in [earendil-works/pi](https://github.com/earendil-works/pi), and not in installed build 1.10.0 |
| agy | No evidence | No docs hit, and not in installed build 1.6.4 |
| Orca | Yes | [Docs source](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/model/orca-yaml.mdx) |
| worktrunk | Yes, as a filter. Without the file it copies every ignored file | [Docs source](https://github.com/max-sixty/worktrunk/blob/main/docs/src/content/docs/step.md) |
| Conductor | Yes. Without the file or its own setting it copies `.env*` | [Docs](https://www.conductor.build/docs/reference/files-to-copy) |
| Cline | Yes | [Source](https://github.com/cline/cline/blob/main/apps/vscode/src/utils/worktree-include.ts) |
| JetBrains IDEs | Yes in RubyMine 2026.3. Other IDEs not confirmed | [Docs](https://www.jetbrains.com/help/ruby/use-git-worktrees.html) |
| VS Code | No. It uses the setting `git.worktreeIncludeFiles` | [vscode#323888](https://github.com/microsoft/vscode/issues/323888), open |
| Cursor | No. It uses `worktrees.json`, and staff call the file "on our radar" | [Forum](https://forum.cursor.com/t/support-for-a-worktreeinclude-file/169513) |

The earliest uses found, from November 2025, [credit Claude Code's desktop app](https://github.com/coderabbitai/git-worktree-runner/pull/28). One person's [spec proposal](https://github.com/bastos/dot-worktreeinclude) allows only literal paths, which conflicts with the `.gitignore` patterns the tools above accept.

Claude Code, Codex, Orca and Conductor agree on the main rule: a file is copied only if it matches a pattern and git ignores it. Codex also says it skips symlinks and never overwrites a file already in the worktree.

## Options weighed

### Option 1: One Claude Code session per worktree

The user runs `claude --worktree <name>`, or opens Claude Code in a worktree they made, and starts the run there.

**Steelman.** From the code, this works today with no change. The storage key is the session's folder, so each worktree gets a run of its own. ADR-0007 already describes it.

- **[High]** Con: no pane shows all the runs, and each run needs an open chat.
- **[Med]** Con: the user makes, prepares and removes every folder.

### Option 2: Pass `--worktree` to each station's session

- **[High]** Con: validators and the GitHub check run outside that session, so they would judge the main clone.
- **[High]** Con: it can't use the ticket's branch.
- **[Med]** Con: it covers one runner, and `-p` leaves the folders behind.

### Option 3: Let the host make it with `$.vcs.isolate`

**Steelman.** It needs little code, names no version control tool in `host/`, and mods for other version control systems can answer the same call.

- **[High]** Con: no choice of branch, and no removal after a restart.
- **[Med]** Con: every other host would need its own version, which ADR-0023 avoids by putting this in `vc/`.

### Option 4: Start a run in a folder the user names

`start` takes a `folder`, and the user's own script makes the worktree.

**Steelman.** It is the smallest engine change, works for any version control or none, and keeps branch names and setup in the user's scripts, as ADR-0022 wants.

- **[High]** Con: the pane alone can't start a second run, which is what #30 asks for.
- **[Med]** Con: every user writes the same script. ADR-0023 rejected that for CI checks.

### Option 5: A version control module makes it (recommended)

The engine gives each run a folder, as in Option 4, and `vc/git/` makes and removes it.

- **[High]** Pro: one pane and one chat for every run, on the branch the user names.
- **[High]** Pro: `engine/` and `host/` still run no git, and a folder without git works as it does now.
- **[Med]** Con: the pane has to show and switch between several runs, which is the largest piece of work.
- **[Med]** Con: worktrees need setup and cleanup.

Option 5 contains Option 4, so the folder change can ship first and be useful alone.

## How it would work

1. **The run stores two folders.** The snapshot gets the folder the run works in and the project folder it was started from. The first is needed to resume and end it after a restart. The second tells a new session which runs to show. Neither is a branch or a commit, so ADR-0007 and ADR-0023 hold.
2. **Runs are stored by run id.** That is what ADR-0007 already says. "One unfinished run" becomes a check on the folder the run works in.
3. **`LiveRun.viewOf` sets the folder.** `Host.startProcess` takes a folder, and the run's view fills it in. Runners, validators and the GitHub module need no change.
4. **`vc/git/` gets its own small interface.** It makes a worktree for a branch and removes one. The existing table only holds validator handlers ([vc.ts:25-28](../../vc/vc.ts)), and worktrees belong to git, not to GitHub, so this is a second table.
5. **The worktree is made before the engine's turn.** Then a slow fetch does not hold up other runs. If the start is then refused, the module removes the worktree again.
6. **Ignored files are copied, then the repo config is read from the worktree.** `vc/git/` reads `.worktreeinclude` from the project folder, since the file may itself be ignored. It copies files that match a pattern and that git ignores, skips symlinks and overwrites nothing. Without the file it copies nothing. A private `.harness/` listed there is copied too, so it is in place before the config is read. The branch may define other validators than the main clone's.
7. **Setup is a command in the repo config,** such as `npm ci`. The engine runs it as the run's first work, so ending the run stops it and a failure can halt the run. The worktree's path and the project folder are passed as variables, so a script can find both. Copying files is left to `.worktreeinclude`. This keeps to ADR-0022, since the harness only runs a command it is given.
8. **Worktrees go outside the repo,** for example under `~/.harness/worktrees/<repo>/`. Inside the repo they show up as untracked files (**Tested**), and tools that search every subfolder find a second copy of the code. In this repo, `claude plugin test` runs every `.test.ts` under the root (PCR-0006). The one thing lost is that a nested worktree finds the main clone's `node_modules` (**Tested**), which breaks quietly once the branch changes a dependency.
9. **Cleanup is cautious.** The worktree stays locked while the run is unfinished. When the run ends in `pass` and every commit is pushed, the module unlocks it and tries a plain `git worktree remove`. If commits are unpushed, git refuses, or the run ended any other way, the folder stays and the pane shows its path. The harness never uses `--force`.

### In the pane

- `harness.run` becomes one value per run id. The mod API supports that with `StateFamily` (mod types 19189-19193).
- The pane gets a list of runs, halted ones first, and opens one at a time. `ui/` describes the list and the host draws it (ADR-0030).
- "Start a new run" has to stay reachable while a run works.
- `PaneControl` holds one typed answer and one refusal for the whole pane ([pane.tsx:111-131](../../host/claude-code/pane.tsx)). They have to be kept per run, or text typed for one run could be sent to another.

## Records and terms this touches

| Record | Change |
| --- | --- |
| ADR-0007 | Its rule stands. Its consequence, "two runs at once need two folders", becomes something the harness does. The snapshot gains the two folders |
| ADR-0023 | Its scope grows from reading CI checks to making a run's folder, and `vc/git/` appears beside `vc/github/` |
| ADR-0008 | Unchanged, but not built. It matters more with several runs |
| ADR-0010 | The repo config gains a setup command, and today it says `.harness/` holds only validators |
| ADR-0006, 0013, 0022, 0024, 0026, 0027 | No conflict found. One engine object still tracks every run |
| ADR-0011 | Retired, so it does not apply |
| New ADR | When a run gets its own worktree, where it goes, and when it is removed |
| PCRs | No conflict found. PCR-0003 limits the default suite to fake runners and hosts, so whether real git may run there needs an answer |

In `CONTEXT.md`, "A **Host** serves one project folder" and "A project folder has at most one **Run** that has not ended" both need rewording, and so does **Run** ("in one project folder"). A new term is needed for the folder a run works in, since "project folder" now means two things. **Version control module** is defined only by CI checks. **Repo config** is defined only by validators.

## Other issues

- [#45](https://github.com/Maxastrand04/harness/issues/45) runs harness hooks "in the project root". With this change that has to mean the run's folder. Its enter hooks can't replace the setup command, since they run per station and leave repo config out of scope.
- [#49](https://github.com/Maxastrand04/harness/issues/49) lets a paused run survive a restart and retry a dead session. Building it first would remove the worst risk of several runs. A failed setup is also one of its "problems".
- The user's own workflow needs a change. `scripts/ticket_start.py` in [harness-config](https://github.com/Maxastrand04/harness-config) ends with `git checkout` of the ticket's branch in the main clone, and git then refuses a worktree on that branch. `ticket_setup.py`, which it calls, touches no local branch, so it can stay as it is.

## Suggested order

[#49](https://github.com/Maxastrand04/harness/issues/49) comes first, so that a mod reload no longer cuts off every live run for good. Then:

1. Runs carry a folder and are stored by id. Nothing visible changes.
2. The pane lists several runs.
3. `vc/git/` makes and removes worktrees, and start takes a branch.
4. Copying the files `.worktreeinclude` lists.
5. The repo config's setup command.

Step 3 is of little use to a repo with dependencies until step 5 is in.

## Not verified

- No station was run in a worktree with a real runner. The runner behaviour above comes from the code and Claude Code's docs.
- Whether a new worktree counts as trusted when its main clone is. The docs suggest it does but don't say so directly.
- How several Claude sessions at once affect usage limits. The budget setting is passed to each session ([claude.ts:147](../../runner/claude/claude.ts)), so nothing caps the total.
- Submodules, Git LFS and Windows.

## Settled with the user

- **Both `.worktreeinclude` and a setup command.** The first copies ignored files such as `.env`. The second installs things, such as `npm ci`. Both are optional.
- **No limit on simultaneous runs for now.** The user starts each run by hand. A limit is worth another look if something starts runs automatically.
- **A worktree is opt-in per start.** Naming a branch asks for one. A start without a branch works in the project folder.
- **A branch that doesn't exist is refused.** The module never creates one, so a typo can't start a run on a new branch, and branch names stay with the user's scripts.
- **A finished worktree is removed at once if it is clean and pushed.** Otherwise it stays until the user says so. While it stays, its branch can't be checked out in the main clone.
- **#49 comes first.** Several runs at once multiply what one mod reload can break.
