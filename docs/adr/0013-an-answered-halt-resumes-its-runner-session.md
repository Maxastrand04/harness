# ADR-0013: An answered halt resumes the halted runner session

**Decision:** When the user answers a question a station itself asked, the engine MUST resume that station's runner session by its id and send the answer into it, and MUST NOT start a fresh session for the station.

**Reason:** The alternative was rerunning the halted station in a fresh session with every answer so far in its prompt. It lost because the fresh session has to rebuild what the halted one already knew from a prompt, and can redo or fight work the halted one already pushed, the same reason ADR-0008 resumes killed stations.

**Consequence:** A halt caused by failed validators is not a station's question, and ADR-0020 says where its answer goes. Every halt needs the session id the runner reported, so the snapshot has to store it before the run stops. The resumed session gets only the new answer, since it already holds the earlier ones. A resume that fails, or reports a different session id, pauses the run on a problem (ADR-0036). A retry sends the same answer into the same session, so the snapshot has to keep what was being sent. Some CLIs start a fresh session instead of failing when an id is unknown, so each runner in `runner/<name>/` has to detect that and fail the resume rather than return the fresh session's report.

**Scope:** `engine/`, `runner/`

**Date:** 2026-12-27
