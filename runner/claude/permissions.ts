import type { RunnerSettings } from "../../engine/config.ts";

const SECRET_PATHS = [
  "~/.ssh/**",
  "~/.aws/**",
  "~/.gnupg/**",
  "~/.config/gh/**",
  "./.env",
  "./.env.*",
  "./**/.env",
  "./**/.env.*",
];

/**
 * What every Claude session starts from, before the global config and the
 * station add to it (ADR-0002). It holds nothing specific to one user.
 */
export const BASE_PERMISSIONS: Omit<RunnerSettings, "budget"> = {
  allow: [
    "Skill",
    "Agent",
    // Files in the project, and scratch files outside it.
    "Read(./**)",
    "Glob(./**)",
    "Grep(./**)",
    "Edit(./**)",
    "Write(./**)",
    "Edit(//tmp/**)",
    "Write(//tmp/**)",
    // Reading git.
    "Bash(git status:*)",
    "Bash(git log:*)",
    "Bash(git diff:*)",
    "Bash(git show:*)",
    "Bash(git blame:*)",
    "Bash(git branch:*)",
    "Bash(git rev-list:*)",
    "Bash(git rev-parse:*)",
    "Bash(git ls-tree:*)",
    "Bash(git fetch:*)",
    // Writing git.
    "Bash(git add:*)",
    "Bash(git commit:*)",
    "Bash(git push:*)",
    "Bash(git checkout:*)",
    "Bash(git restore:*)",
    "Bash(git worktree:*)",
    "Bash(git mv:*)",
    "Bash(git rm:*)",
    // Issues, pull requests and CI. No merge and no close.
    "Bash(gh issue view:*)",
    "Bash(gh issue comment:*)",
    "Bash(gh pr view:*)",
    "Bash(gh pr list:*)",
    "Bash(gh pr checks:*)",
    "Bash(gh pr create:*)",
    "Bash(gh pr comment:*)",
    "Bash(gh pr edit:*)",
    "Bash(gh pr ready:*)",
    "Bash(gh pr reopen:*)",
    "Bash(gh repo view:*)",
    "Bash(gh run view:*)",
    // Reading a PR's comments, and editing one by its id, such as the decisions comment.
    "Bash(gh api repos/*/*/issues/*/comments*)",
    "Bash(gh api -X GET repos/*/*/issues/*/comments *)",
    "Bash(gh api -X GET repos/*/*/issues/comments/* *)",
    "Bash(gh api -X PATCH repos/*/*/issues/comments/* *)",
    // Common test runners and type checkers.
    "Bash(npm test:*)",
    "Bash(npm run test:*)",
    "Bash(npm run typecheck:*)",
    "Bash(pnpm test:*)",
    "Bash(node --test:*)",
    "Bash(pytest:*)",
    "Bash(python3 -m pytest:*)",
    "Bash(python3 -m unittest:*)",
    "Bash(uv run pytest:*)",
    "Bash(go test:*)",
    "Bash(cargo test:*)",
    "Bash(make test:*)",
    "Bash(claude plugin test:*)",
  ],
  deny: [
    "AskUserQuestion",
    "Bash(rm:*)",
    "Bash(git push --force:*)",
    "Bash(git push --force-with-lease:*)",
    "Bash(git push -f:*)",
    "Bash(git push --delete:*)",
    "Bash(git push * --force*)",
    "Bash(git push * -f*)",
    "Bash(git push * --delete*)",
    ...SECRET_PATHS.flatMap((path) => [`Read(${path})`, `Glob(${path})`, `Grep(${path})`]),
  ],
  extraFolders: ["~/.claude/skills", "/tmp"],
};
