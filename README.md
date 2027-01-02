# Harness

A Claude Code mod that runs coding agents through a sequence of stations you define, checks the work between them, and shows progress in a pane beside the chat.

State machines and stations live in `~/.config/harness/config.json`. Start one with `/run <state machine>`, and open the pane with `/harness`.

To keep runs out of your project folder, set `"worktrees": true` in the project's `.harness/config.json`. Every run then works in a git worktree under `~/.harness/worktrees/`, on an existing branch you name with `/run <state machine> --branch <branch>` or in the pane.
