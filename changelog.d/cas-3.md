---
section: Security
---

- Add CAS regressions for missing protections, CLI bytes across confinement adapters, parent CPU enforcement, and macOS network refusal per protection layer, with a removal check for the macOS descriptor limit.
- Correct the macOS claim of the CAS worker: Seatbelt denies network use, the descriptor limit denies socket creation. The Seatbelt profile alone does not stop a bare socket from being made.
