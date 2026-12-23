---
"agents": patch
---

Deliver freshly flushed chunks in memory to caught-up `Streams.readBatches()` live readers (falling back to SQLite replay on gaps or overflow) and remove the redundant `JSON.stringify`/`JSON.parse` round-trip on replay, eliminating quadratic per-block `SELECT` amplification.
