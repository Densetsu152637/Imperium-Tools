---
section: Fixed
---
- The usage report weighed cache reads and writes with one factor for every model. It now takes weights per model family and per cache lifetime (5-minute, 1-hour) from Anthropic's public price list, and prints the page and the date it was checked. "Units" changes meaning: each model is weighed with its own ratios to its own base input price, and a model that is not in the table adds no units and is listed as unknown, so totals differ from earlier reports. In the JSON output, `weights` is now keyed by model family, with `cacheWrite5m` and `cacheWrite1h` in place of `cacheWrite`; `priceTable`, `unknownModels` and the per-lifetime cache write counts are new. A cache write recorded as a lifetime split with a zero total is now counted.
