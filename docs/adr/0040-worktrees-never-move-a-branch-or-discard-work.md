# ADR-0040: Worktrees never move a branch or discard work

**Decision:** The code that makes and removes worktrees MUST NOT move an existing local branch, switch the branch of a folder it did not make, or remove a worktree that holds uncommitted changes or unpushed commits.

**Reason:** Two alternatives lost. Fetching and moving the branch up to its remote before every run would force the latest version on a user who has a reason to stay behind, and the setup command can pull for those who want it. Offering to force a removal would put one key press between a user and lost work, while git already has a command for that.

**Consequence:** A run works on the local branch as it stands, even when it is behind. A branch that exists only on the remote is fetched, which creates its local copy. A branch that exists nowhere, or is checked out in a folder the harness did not make, refuses the start. A finished run's worktree can stay on disk until the user commits and pushes its work, or discards it with git.

**Scope:** `vc/`

**Date:** 2027-01-01
