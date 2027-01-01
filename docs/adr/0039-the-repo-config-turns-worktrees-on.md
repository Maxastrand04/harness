# ADR-0039: The repo config decides whether runs get worktrees

**Decision:** Every run in a project MUST work in a git worktree of its own when the project's repo config turns worktrees on, and every run MUST work in the project folder when it does not.

**Reason:** Two alternatives lost. Choosing at each start, by naming a branch or leaving it out, mixes runs in the project folder with runs in worktrees, and it is easy to forget the branch. A setting in the global config would break every project without git once it is on.

**Consequence:** Worktrees are off without a repo config. With them off, a project has one unfinished run at a time and a start takes no branch. With them on, every start has to name a branch, even for a small run, and no run works in the project folder.

**Scope:** `engine/`, `host/`, `vc/`

**Date:** 2027-01-01
