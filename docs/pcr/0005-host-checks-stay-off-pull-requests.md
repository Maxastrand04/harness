# PCR-0005: Host checks run before a release, on a schedule and by hand

**Decision:** Checks that need a host's own program, such as `claude plugin test`, MUST live in a workflow of their own that runs before a release, on a schedule and by hand, and MUST NOT run on pull requests.

**Reason:** The alternative was one more job in the pull request workflow. It lost because installing and running a host's program is slow and would stall merges. A pull request also can't show the other thing these checks are for, which is a new version of the host breaking a mod nobody changed.

**Consequence:** A pull request can merge with its host code broken, so whoever changes a host runs its checks locally first. The scheduled run installs the newest version of the host's program, since a pinned one would hide the change it looks for. `npm run check` covers no file that needs a host's own types. A new host adds its own checks under the same three triggers.

**Date:** 2026-12-19
