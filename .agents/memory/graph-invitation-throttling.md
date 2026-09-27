---
name: Graph invitation throttling
description: Hosted One-Off invitation campaigns encountered Graph 429 during partial delivery.
---

One-Off invitation reminders on the self-hosted Microsoft Graph sender encountered HTTP 429 after some recipients had already been accepted. Do not assume Graph can accept an entire large campaign in one fast loop, or that an HTTP request can remain open long enough once sends are paced.

**Why:** A real campaign partially succeeded before Graph throttled the remaining recipients. Blindly retrying everyone with No response would duplicate emails to those already accepted.

**How to apply:** Keep per-mailbox send pacing and respect Graph's Retry-After. For bulk UI flows, use resumable short requests and exclude recently successful sends. For recovery of an older partially sent campaign, do not infer failed recipients solely from current No response status.