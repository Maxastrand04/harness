# ADR-0002: Tool lists belong to the runner, and stations only add

**Decision:** Each runner MUST have its own allow list and deny list in that runner's syntax, and a station MAY add allow entries for its runner but MUST NOT remove an entry from the runner's deny list.

**Reason:** Two alternatives lost. Lists per station only would repeat the same base list in every station definition. One shared list translated into each runner's syntax lost for the reason Custom-skills ADR-0018 gave: runners spell and allow rules differently, and a translator hides what a station may actually run.

**Consequence:** A station's effective list is its runner's list plus its own additions. Adding a runner means writing its lists by hand. A station that needs a tool the runner denies needs the runner's deny list changed, which affects every station on that runner.

**Date:** 2026-12-11
