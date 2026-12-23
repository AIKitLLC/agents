---
"agents": patch
---

Compact streamed chunks incrementally in `chatTurnDefinition()` and `ThinkHarness`, preserve prior streamed parts across overflow retries (flushing buffered deltas between attempts), coalesce interleaved delta runs across varying `providerMetadata` in `deltaJoiner()`, and reuse serialized chunk JSON between `record()` and `send()`.
