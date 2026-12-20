# PCR-0005: Host checks run on pull requests only when that host's code changes

**Decision:** Checks that need a host's own program, such as `claude plugin test`, MUST live in a workflow of their own that runs before a release, on a schedule, by hand, and on a pull request only when it changes code specific to that host.

**Reason:** Two alternatives lost. Running them on every pull request would make engine changes wait for a host's program to install. Keeping them off all pull requests let changes to the mod merge with no check in CI. The scheduled run stays, since a new version of the host can break a mod nobody changed.

**Consequence:** The workflow lists the host's paths, so a new folder of host code has to be added there. A change to shared code, such as `engine/`, can merge with a host broken, so whoever makes a risky one runs the host's checks locally. Every run installs the newest version of the host's program, so a new version can fail a pull request that did nothing wrong. The workflow can't be a required check, since it is skipped on most pull requests. `npm run check` covers no file that needs a host's own types. A new host adds its own checks under the same four triggers.

**Date:** 2026-12-20
