# jarate #395 — post-compaction and restart wake replay

Issue: https://github.com/marzukia/jarate/issues/395

## Deterministic behavior

Each post-compaction or post-restart wake is one hall-monitor webhook card containing one line of text and one durable file link; the full handover remains pi compaction context rather than a channel transcript replay.

Restart-class operations keep the receipt cursor and snapshot only pending inbounds that are undelivered and newer than the last delivered commit into `rewake-replay.json`.

A successful summary webhook commits those summarized rows and removes their queued copies, so the next agent end does not re-post N individual rows; the linked record remains on disk for the agent to read when detail is needed.

Recent operator instructions precede the todo board and raw transcript in deterministic handover context, preventing stale school-comparison and WoW content from outranking current operator inbounds.

The existing #393 reploop and final-repeat guards are unchanged.

## Regression coverage

Focused tests cover the one-line durable-link card, one-summary-for-N-rows delivery, last-delivered-commit scanning, amnesia recovery preservation, and the Polly school-comparison/WoW ordering shape.
