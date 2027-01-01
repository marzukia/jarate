# Handover defects — #306 (P0)

Diagnosis for the three handover defect classes, verified in code at
`22d8bf58` (base `main`). One root cause per symptom; all three are
fixable in place, no protocol change.

## 1. Restart boundary

### 1a. Duplicate `restart-wake · planned` embeds, 21.7 min apart

Evidence: snowflakes `1565239434729754655`
(2026-10-29T05:42:41.982Z) and `1565244903061987410`
(2026-10-29T06:04:25.734Z) — 21.73 min (1310 s) apart. A single
retry cannot produce this: `postWakePayload`
(`packages/bridge/channel/restart-wake.ts:263-290`) retries at most 3
times at 15 s spacing (`sleep(15_000)`, :274). Two embeds 1310 s apart
are therefore **two separate process startups, each posting its own
card**.

Root cause: the wake is posted on every real startup —
`runRestartWake` (`restart-wake.ts:364-385`) finds a clean-stop marker
(`readCleanStop`, :366-371) and posts "planned". The marker is
rewritten on every clean shutdown (`writeCleanStop`, :122-146, called
from `session_shutdown`, `index.ts:1950-1964`) and consumed on the next
startup, so every real startup after a clean stop re-classifies as
"planned" and re-posts. The dedupe, `claimWake`
(`restart-wake.ts:169-191`), only suppresses startups within
`WAKE_DEDUP_WINDOW_MS = 60_000` (:157). Two clean startups 21.7 min
apart (e.g. a planned restart whose respawn is followed by a second
restart) both post.

Secondary: `postWakePayload` is not idempotent — if attempt N succeeds
server-side but the response is lost, attempt N+1 creates a second
message with identical content (Discord message-create has no
idempotency key). A consumer-side dedupe key is required for
at-most-once regardless of the window.

### 1b. Older message replayed after a newer one (out of order)

Root cause: the op window rewinds the persisted cursor and the delivery
filter is cursor-only.

- `beginRestartOp` (`packages/bridge/channel/restart-ops.ts:314-335`)
  records `rewindTo = getChannelCursor(ch.id)` at op start;
  `rewindOpCursor` (:338-341) applies it; `session_shutdown`
  (`index.ts:1966-1970`) re-rewinds before the disconnects.
- On respawn the first poll (`pollDiscord`,
  `packages/bridge/channel/discord.ts:1127-1179`, `after=cursor`)
  re-fetches every message between the rewind point and the pre-shutdown
  cursor — including messages already delivered (the older wake card,
  inbounds committed during the op window).
- The delivery filter, `deliverInboundMessage`
  (`discord.ts:571-610`), is cursor-only: `id === lastMessageId` or
  `isOlderSnowflake(id, lastMessageId)` (:513-520). There is no
  persistent per-message-id record, so anything re-fetched after a
  rewind is re-delivered even though it was already delivered. An older
  message (the pre-rewind wake card) is thus delivered after the newer
  one — the observed out-of-order replay.

### 1c. The message just before/during a restart does not reach the
resumed session (silent amnesia)

Root cause: the delivered-set commit happens at pi's *acceptance*, not
at pi's *persistence*.

1. `sendToPi` (`index.ts:3860-3900`) calls
   `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })` and
   immediately (synchronously) commits the id to the persistent
   delivered set (`rewakeCommitDelivered`, `index.ts:3897`;
   `restart-queue.ts:266-282`) and drops the in-memory queue copy
   (`dropQueuedInbound`, :3900).
2. While pi is streaming, `sendCustomMessage` routes the message into
   the **in-memory steering queue** (`agent.steer` →
   `steeringQueue.enqueue`, pi-agent-core `agent.js:173-175`) — it is
   not appended to the session file until the current turn ends
   (`continue()` drains the queue).
3. A planned restart (SIGTERM) in that window kills the process before
   the drain. On respawn: the id is in the delivered set, so the #180
   startup history scan (`restart-queue.ts:296-355`) skips it; the
   persisted cursor is past it, so the poll (`after=cursor`) never
   re-fetches it. The message is gone from pi's context — the resume
   acts without it, silently.

## 2. Size-guard head-condense: task framing cut from a 212k-token
handover

Root cause: `condenseBody` (`packages/bridge/channel/handover.ts:155-162`)
keeps only the first ~40% of a section's lines. The Transcript section
is rendered **current-state-first** by `serializeTranscript`
(`packages/bridge/channel/transcript.ts:30-60`: newest span first, then
`…[older span]`, then the oldest span) — so the section's first lines
are the newest work and its last lines are the oldest task framing.
Cutting the tail removes exactly the active-task framing; the "condensed
by size guard" result keeps only the newest head.

`sizeGuard` (`handover.ts:134-150`) is the only condenser and is applied
from `handoverCompaction` (:778-790). `## State`, `## References`,
`## Last user asks` are protected (`GUARD_PROTECTED`, :123-127) and the
Transcript is the only condensed section — so its framing is the only
thing lost.

## 3. Reference: #291 last-turn drop (fixed at `f82fa69d` — do not
regress)

`serializeTranscript` (`transcript.ts:82-94`) captures the transcript
through the last completed turn on the compact path. The size-guard fix
must keep the transcript HEAD (newest span, which contains the
protected last turn) intact — see fix (c).

## Fixes

(a) **Idempotent restart-wake post** — (i) widen
`WAKE_DEDUP_WINDOW_MS` to 30 min, class-aware (an "unplanned" startup
still posts — the crash signal must not be suppressed); (ii)
consumer-side dedupe: a persistent seen-key set (hash of the wake
embed) in the bridge state JSON, checked in `deliverInboundMessage`,
so a double-posted card reaches the session at most once.

(b) **At-most-once, in-order delivery across restarts** — (i) a
persistent seen-message-id set per channel in `channel-state.json`
(snowflake-ordered, capped, age-pruned); `deliverInboundMessage` drops
ids already seen in addition to the cursor checks; (ii) amnesia fix: at
startup, cross-check the delivered set against the resumed session file
(same-file guard) and re-queue accepted-but-unpersisted ids, so a
message committed at acceptance but lost to a mid-turn restart is
delivered to the resumed session.

(c) **Size guard protects the transcript head + task framing** —
`condenseBody` keeps the first 20% (newest work) AND the last 20%
(oldest task framing, untruncated) and condenses the middle; repeated
passes converge (nested shrink) and the guarded output is idempotent.

Regression tests for all three, following the existing bridge test
pattern (`discord.test.ts`, `handover.test.ts`, `restart-queue.test.ts`,
`restart-wake.test.ts`).

# The job was lost after the second compaction

Measured on `f5cc9dde` with pi's own compaction code, 40 tool steps per
round: the request and its rule were gone from the second doc on, a decision
from step 4 was not even in the first one, no command was ever visible, and
the doc had about 14 500 tokens at a limit of 12 000. Same result inside one
session and over a restart chain.

| Cause | Fix |
| --- | --- |
| Only file tags came over from the previous doc. | `handover-carry.ts`: "Requests and rules (verbatim)" and "Earlier agent messages" are carried from doc to doc. |
| The transcript kept the newest entries of any kind, so tool output filled it. Tool calls were not printed. | `transcript.ts`: words first, then `[call]` lines, then tool output cut at 1 250 characters. |
| The size guard picked "Transcript tail" as the section to condense, reached its fixed point and never got to the transcript. | `handover-guard.ts`: a section that cannot shrink is skipped, and `fitDoc` cuts what is still too long. |
| A quoted `## ` line or `<read-files>` tag was read as doc structure, which could make a section uncuttable. | Quoted lines are indented by a space; the footer is the last tag block only, bare paths on their own lines, so a complete quoted one does not count. |

"Requests and rules (verbatim)":

- Holds only messages from people: the instruction ledger knows the id, or
  the session entry has the `person` mark (voice notes). Wakes, webhook
  posts, other agents, tool output and the boot seed never get in.
- Has a quarter of the doc limit (3 000 tokens). Always kept, at most a third
  of it each: the newest request, the oldest without a reply and the oldest of
  the last 48 hours. Then newest first. A line counts what was left out and
  names the session files.
- A message that reached the agent in this session is `replied` when a posted
  final comes after it, else `no reply recorded`. The ledger's ack is not used
  for it, because any final acks every earlier message by time, also one that
  still waits in the queue.
- A message only the ledger knows is `replied` when the ack is older than this
  session (the session that got it ended by `/reset`, which writes no doc).
  Otherwise it is `reply unknown`: it waits in the queue, or `/stop`, `/reset`
  or `/undo` dropped it.
- A carried entry turns `replied` as soon as a final is posted after the
  previous doc. That also holds for one that was never delivered. When it is
  delivered later, its place in the session decides again.
- The section opens with the note that it is history: replied requests are not
  started again, a reply does not prove that the work is finished, a message
  with an unknown reply is not started from the doc, rules still hold.
- When the previous doc has no such section (the first handover after the
  update), the ledger gives the requests of the last 48 hours.
- Here, in the earlier agent messages and in commands the egress censor runs,
  plus a mask for values assigned to a secret-looking name (`DB_PASSWORD=`,
  `X_TOKEN=`). `$(command)`, `$OTHER` and `${OTHER}` stay readable. A masked
  value ends at the end of its line, in a URL at `&`.
- The size guard and the byte cap do not cut it.

"Earlier agent messages" has a sixth of the limit, newest first, at most
1 000 characters per message. Docs from before these sections parse as
before; they carry no agent messages, because their transcript does not
separate the agent's words from quoted tool output.
