# Harness

An orchestrator that runs coding agents through a chosen sequence of stations, validates between them, and shows progress in a pane beside the chat.

## Language

**Station**:
One step of a run: a skill run in a fresh agent session on a set runner and model.
_Avoid_: Stage, step, leg

**Runner**:
An agent CLI a station runs in, such as Claude Code, Codex or OpenCode.
_Avoid_: Harness, agent, provider

**Host**:
The program the engine runs inside, which gives it processes, storage and a place to show progress; the Claude Code mod is the first.
_Avoid_: Front-end, client, pane (a host only opens and draws the pane)

**Pane**:
The view beside or near the chat that shows where a run stands; what it shows is the same in every host, and each host draws it in its own way.
_Avoid_: Panel, window, sidebar

**Section**:
One titled part of the **Pane**, with a short note and rows of text, such as a run's stations.
_Avoid_: Widget, block, view

**Action**:
Something the user can do to the **Pane** with a key press, such as opening it or starting a run, named the same in every host.
_Avoid_: Command, shortcut, keybinding (a keybinding is the pairing of an action with a chord)

**Chord**:
One key with any modifiers held, such as `ctrl+h`, or a sequence of those pressed one after the other, that the user presses to run an **Action**.
_Avoid_: Hotkey, shortcut, keystroke

**Main agent**:
The agent the user chats with in the host, which can start, answer, retry, take over and end runs and is told when one halts, pauses or ends.
_Avoid_: Orchestrator, chat agent, station (a station is a session the engine started)

**Run**:
One pass of a state machine in one folder, the project folder or a **Worktree**, from its start station until it ends.
_Avoid_: Job, execution, session (a session belongs to a runner)

**Owner**:
The **Host** session that started a **Run** or took it over, and the only one that can answer, retry, recover or end it; it stays the owner until the run ends or the session's process is gone.
_Avoid_: Claim, lock, holder

**Take over**:
Becoming the **Owner** of a run whose owner's process is gone.
_Avoid_: Steal, claim, adopt

**Worktree**:
An extra folder of the same git repo with its own checked-out branch, which a **Run** works in when the **Repo config** turns worktrees on.
_Avoid_: Workspace, clone, checkout

**Setup command**:
A shell command from the **Repo config** that the engine runs in a new run's **Worktree** before the first **Station**, such as one that installs dependencies.
_Avoid_: Harness hook (that belongs to a station), init script

**Validator**:
A named check the orchestrator runs after a station, either a shell command that passes on exit 0 or the CI checks a version control module reads, defined by a state machine or by a repo's repo config.
_Avoid_: Gate, test step

**Agent hook**:
A named shell command the **Runner**'s CLI runs by itself at a set moment in a station's session, such as before a tool call or when the session tries to end, and which can refuse that step.
_Avoid_: Hook (say which kind), validator (a validator is run by the harness, after the session)

**Harness hook**:
A named shell command the engine runs in the folder its **Run** works in when a station is entered, when its session has reported or when its outcome is final, and which never changes that outcome.
_Avoid_: Hook (say which kind), validator (a validator judges the station's work), station script

**Part**:
One piece of a **Station** visit with a state of its own: a **Harness hook**, the agent session or a **Validator**.
_Avoid_: Step, substation, phase

**Handler**:
The harness's code for one kind of validator, which tells a station what its work has to meet and then judges that work.
_Avoid_: Checker, adapter, validator (a validator is the named check, its handler is what runs it)

**Version control module**:
The harness's code for one version control tool or service: git's makes and removes **Worktrees**, and GitHub's reads the checks on the current work for a CI validator that names it.
_Avoid_: Provider, git integration

**Input**:
A named value a state machine declares and a run is started with, such as a ticket or an acceptance command, put in every station's prompt and readable as an environment variable by its session and its validator commands.
_Avoid_: Argument, parameter

**Global config**:
The one JSON file holding a user's runners, stations, state machines and host settings, at `~/.config/harness/config.json` unless `HARNESS_CONFIG` names another path.
_Avoid_: User config, userConfig, settings

**Repo config**:
The `.harness/` folder inside a project repo, whose `config.json` defines that repo's validators and says whether its runs work in worktrees; a repo without one adds no validators and uses no worktrees.
_Avoid_: Project settings, `.config`

**State machine**:
A named set of stations and the transitions between them, picked by the user to start a run.
_Avoid_: Route, pipeline, workflow

**Outcome**:
How a station ended, one of `pass`, `fail` or `halt`, which picks the next transition.
_Avoid_: Result, status

**Halt**:
An outcome where the run stops to ask the user something, either the station's own question, whose answer resumes the session that asked, or a **Validator halt**.
_Avoid_: Escalation, pause (a **Paused** run waits on a **Problem**, not a question)

**Problem**:
Anything that stops a run other than a station's **Outcome**, a validator's verdict or the **Visit limit**, such as a session that can't start, holding the step that broke and what it printed.
_Avoid_: Error, failure (a failure is a station's or validator's `fail`), halt

**Paused**:
Where a run stands while it waits on a **Problem**, until someone retries the step that broke or ends the run.
_Avoid_: Halted, broken, crashed

**Retry**:
Repeating only the step a paused run broke on, after which the run carries on; not counted as a station visit.
_Avoid_: Rerun, answer, restart

**Start over**:
A **Retry** that runs the station again from its first enter **Harness hook**, in a new session instead of the one it had, done only once the user has agreed.
_Avoid_: Restart, reset

**Recovery**:
What the engine does when a **Host** starts and finds a **Run** marked as running with nothing working on it: it carries on from the **Part** that had not finished, or pauses the run on a **Problem**; not counted as a station visit.
_Avoid_: Retry (someone asks for a retry), restart, restore

**Stopped**:
How a run ended when the user ended it, instead of a station's **Outcome** ending it.
_Avoid_: Cancelled, killed, aborted

**Validator halt**:
A halt the engine makes, not the station: the station reported `pass`, a validator failed, and the station is set to ask the user first.
_Avoid_: Failed halt, CI halt

**Denied call**:
A tool call a station's session asked for and was refused that no allow or deny rule covers, reported so the user can add a rule for it.
_Avoid_: Blocked call, permission error

**Visit limit**:
The most times one run may enter a station, set in the state machine's config; passing it ends the run as a halt.
_Avoid_: Retry count, max loops

## Relationships

- A **Station** runs in exactly one **Runner** and is judged by zero or more **Validators**
- A **State machine** has one or more **Stations**; a **Station** can appear in many **State machines**
- A `pass` or `fail` **Outcome** of a **Station** maps to at most one next **Station** in a given **State machine**, and `fail` may map to `resume`, which continues the same session; a station's own question maps to none, since the answer resumes the same **Station**
- A **Validator halt** follows the **Station**'s `fail` transition once the user has answered
- A **Station** visit has one **Part** per listed **Harness hook** and **Validator**, plus one for the agent session, in the order they run; a later visit replaces them
- A **Station** reports zero or more **Denied calls** beside its **Outcome**, and they never change it; a **Run** keeps each distinct one under its **Station**, over all that station's visits
- A **Host** runs many **Runs** over its life; a **Run** belongs to one **Host** and one **State machine**
- A **Run** starts one **Runner** session per **Station** visit, except a visit that answers a station's own question or follows `resume`, which continues the earlier session
- A **Validator** is named in a station definition and defined by the **State machine** or by the **Repo config** of the repo the run is in; the **Repo config**'s wins on a name clash
- A **Station** lists zero or more **Agent hooks**, defined once in the **Global config**; the **Runner**'s CLI runs them and the harness never does
- A **Station** lists zero or more **Harness hooks**, defined once in the **Global config**, and may override a hook's settings but not its moment or command; the engine runs them and the **Runner** never does
- A **Validator** is run by exactly one **Handler**, and a **Version control module** gives the **Handler** for its service's CI checks
- A CI **Validator** names exactly one **Version control module**; a **Run** with no CI **Validator** uses none
- A folder has at most one **Run** that has not ended, so runs at the same time each need a **Worktree**
- A **Host** serves one project folder
- A **Run** that has not ended has exactly one **Owner**; a **Host** session can own many **Runs**, each in a folder of its own
- A **Run** has one id, made when it starts, which names it wherever it is stored, answered, ended or reported
- A **State machine** declares zero or more **Inputs**; a **Run** gets a value for every required one and for none the **State machine** does not declare
- A **Run** reads one **Global config** and the **Repo config** of the repo it runs in; its **State machine** stays as it was at the start, while the **Runner** settings are read again at every answer, **Retry** and **Recovery**
- A **Host** tells the **Main agent** when a **Run** halts, pauses or ends
- A **Problem** goes to the **Main agent**, which may fix it and **Retry**; a **Halt**'s question goes to the user, and the **Main agent** only passes the answer on
- A **Paused** run has exactly one **Problem**
- An **Action** has at most one **Chord** in a given **Host**, from the **Global config** or else that host's own default
- The **Pane** shows one or more **Sections**; a **Section** describes what to show, and the **Host** draws it

## Example dialogue

> **Dev:** "Does the implement **Station** know to run `pytest`?"
> **Domain expert:** "No. It names the `tests` **Validator**. This repo's **Repo config** says `tests` means `pytest -x`, and another repo can say `npm test`."

## Flagged ambiguities

- "harness" meant both this whole project and the agent CLI a station runs in (Custom-skills ADR-0018). Resolved: the agent CLI is a **Runner**. "Harness" is only the project name.
