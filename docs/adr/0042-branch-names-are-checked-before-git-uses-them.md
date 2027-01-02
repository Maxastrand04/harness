# ADR-0042: Check a branch name before git uses it

**Decision:** A branch name from a start MUST pass `git check-ref-format` before it goes into any other git command.

**Reason:** Unknown. Found as a comment in `vc/git/git.ts`, quoted:

> Only a well-formed ref name reaches the commands below, so what was typed is never an option or a pattern.

**Consequence:** Without the check, git could read what the user typed as an option or a pattern instead of a branch. A new git command that takes the branch has to come after the check.

**Scope:** `vc/git/git.ts`, `requireLocalBranch`

**Status:** found

**Date:** 2027-01-02
