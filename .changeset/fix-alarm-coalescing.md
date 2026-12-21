---
"agents": patch
---

Skip redundant startup fallback alarms on warm `alarm()` wakes, ignore millisecond skew over active drive fallbacks in `#rearm()`, and coalesce staggered `cf:facet-wake` deadlines on the root Durable Object.
