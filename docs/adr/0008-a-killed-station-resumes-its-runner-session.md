# ADR-0008: A killed station resumes its runner session or pauses

**Decision:** When the engine finds a station marked running with no live process, it MUST resume that station's own runner session by id, and MUST pause the run on a problem if the session cannot be resumed. It MUST NOT restart the station from its start without the user's answer.

**Reason:** Two alternatives lost. The first was restarting the killed station from the beginning and counting it as a visit. It lost because a half-finished station may already have pushed commits, and a fresh session would redo or fight that work blind. The second was ending the run as a halt, which lost because a resume can fail for a reason someone can fix, such as a missing command, and the rest of the run was thrown away with it. Every runner planned so far resumes by id headless: `claude --resume`, `codex exec resume`, `opencode run --session`, `pi --session` and `agy --conversation`.

**Consequence:** Every runner has to report the session id it started, and the snapshot stores it. A runner without resume by id is still allowed, but every reload or crash during its stations pauses the run. The main agent may retry the resume on its own, and has to ask the user before it starts the station over. Developing the mod should happen in a separate session started with `--plugin-dir`, so edits do not reload the session running real work.

**Scope:** `engine/`, `runner/`

**Date:** 2026-12-27
