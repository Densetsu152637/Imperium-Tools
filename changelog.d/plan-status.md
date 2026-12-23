---
section: Added
---
- `plan status` shows for each group what is left, merged, released and in which version, and waiting on the owner, plus postponed requests. It writes nothing. `sync --releases` reads the published releases it needs, and `add --requested` / `set <ID> requested` record the day the owner asked for something; earlier releases of the tool refuse a plan that uses that field.
