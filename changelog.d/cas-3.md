---
section: Security
---

- Add CAS regressions for missing protections, CLI bytes across confinement adapters, parent CPU enforcement, and macOS socket creation.
- On macOS the CAS worker's Seatbelt profile now names the socket operation (`deny system-socket`), and tests cover socket creation, connect, bind and UDP send per protection layer.
