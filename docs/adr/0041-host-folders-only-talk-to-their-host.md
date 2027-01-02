# ADR-0041: A host's folder only talks to its host

**Decision:** Code in `host/<name>/` MUST only translate between the harness and that host's own API, and logic that would work the same in another host MUST live outside that folder.

**Reason:** The alternative was leaving shared logic in the first host's folder and moving it out once a second host needs it. It lost because nobody notices at that point that the logic already exists, so the second host gets a copy and the two drift apart. Logic that grows inside a host's folder also gets tied to that host's API, which makes the later move harder.

**Consequence:** A file in `host/<name>/` that uses nothing of its host is in the wrong place. What the user typed, such as the text after `/run`, is read by shared code in `host/`, and the host's folder only passes the text on. Shared code is tested under Node, and a host's own tests cover only how that host is called and what it shows. What differs between hosts, such as default chords (ADR-0032) and drawing (ADR-0030), stays in each host's folder.

**Scope:** `host/`

**Date:** 2027-01-02
