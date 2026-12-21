---
"agents": patch
---

Compact per-attempt streamed chunks incrementally in `chatTurnDefinition()` and `ThinkHarness`, reset per-attempt chunk state across overflow retries, and coalesce delta runs carrying per-delta `providerMetadata` in `deltaJoiner()`.
