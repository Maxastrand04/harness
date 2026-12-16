# ADR-0021: The engine holds no personal station rules

**Decision:** The rules the engine adds to every station prompt on its own MUST be only those that follow from running a session headless under a fixed allow list, and every other rule MUST come from `stationRules` in the global config.

**Reason:** The alternative was one fixed list in the engine that also held one user's ways of working, such as never amending an ADR or PCR. It lost because ADRs, PCRs and skills that name a next skill are conventions of that user's projects, and a rule about them means nothing to anyone else. Shipping those rules as defaults the config can remove lost because a rule nobody wrote in their own config is hard to find when a station follows it.

**Consequence:** A config with no `stationRules` sends only the engine's own rules. A user sees every rule of theirs in one list and adds or removes a line to change it. The engine's own rules cannot be switched off. The rules apply to every station, so one meant for a single station belongs in that station's skill.

**Scope:** `engine/`

**Date:** 2026-12-16
