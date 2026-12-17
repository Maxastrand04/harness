# ADR-0023: Version control code lives in vc/<name>/

**Decision:** Everything specific to one version control service, including how its CI checks are read and how a failed log is fetched, MUST live in `vc/<name>/`, and code in `engine/` and `host/` MUST NOT run or name git, GitHub or any other version control tool.

**Reason:** Two alternatives lost. Git and GitHub calls inside the engine would keep anyone without git from using the harness and would bury the CI check where GitLab support would need a second branch in every place. Dropping the CI validator and leaving CI to each user's scripts would keep the engine clean, but reading CI checks works the same way for everyone on a service, and every user would write the same script.

**Consequence:** A run works in any folder, with or without version control. CI is a validator a station opts into by naming the service, and a config that names none never touches `vc/`. Each module implements the interface every validator handler shares, so the engine runs a CI validator the way it runs any other. Through it, the module gives the sentence and the commands a session gets up front, then judges the checks on the current work and returns a pass, or a reason with the commands that read the failed logs. Adding GitLab means adding `vc/gitlab/`, with no change to `engine/`. A version control module finds the branch and commit itself, since the engine holds neither. A runner's base tool lists may still name git commands, since they are permission rules and do nothing in a folder without git.

**Scope:** `engine/`, `host/`, `vc/`

**Date:** 2026-12-17
