# ADR-0002: Each runner ships base tool lists that the user's config overrides

**Decision:** Each runner MUST ship a base allow list, deny list and extra folders in that runner's syntax, the global config MUST be able to override any base rule, and a station MAY add allow entries but MUST NOT remove a deny rule.

**Reason:** Four alternatives lost. Lists that live only in the global config would make every user write a full set before a first run. Base deny rules that no config can lift would force one user's choices on everyone, and this tool is built to be adapted. Lists per station only would repeat the same base list in every station definition. One shared list translated into each runner's syntax lost because runners spell and allow rules differently, and a translator hides what a station may actually run.

**Consequence:** A session's lists are the base lists, plus the global config's entries for that runner, plus the station's allow entries. A config deny rule beats a base allow rule. A config allow rule spelled exactly like a base deny rule drops that deny rule, while a broader allow rule leaves it standing. A station that needs a tool the runner denies needs the global config changed, which affects every station on that runner. Adding a runner means writing its base lists by hand, and they hold nothing specific to one user's machine or skills.

**Date:** 2026-12-16
