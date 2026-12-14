/**
 * channel/compact-hold.ts - jarate#396 (op order 2026-12-14, verbatim:
 * "when its compacting theres just a hard stop until it resumes"): the
 * deterministic inbound hold during compaction.
 *
 * While a compaction is in progress (the channel op window,
 * isCompacting, or a pi-native compact, isPiCompactInFlight) OR inside
 * the handover fresh window (a doc was written <5 min ago), the inbound
 * path HOLDS the message: it is queued in the existing re-wake queue
 * (midTurnQueues, the "[queued] N in line" ack) and NO new turn starts.
 * The predicate is deterministic - compact-in-progress OR fresh-window,
 * no inference.
 *
 * Release (the existing at-least-once delivery, in order):
 *   - a compaction hold drains when the compaction settles
 *     (drainQueuedAfterCompact, deferred one macrotask) or at the next
 *     agent_end;
 *   - a handoff restart moves the live file aside and respawns; the
 *     queued entries are mirrored into the per-channel state file
 *     (queueMidTurnInbound's rewakeAddPending) and the respawn's
 *     session_start drain (drainRewakeSurvival) re-delivers them;
 *   - a fresh-window hold with pi IDLE (no run, no compaction to drain
 *     it) would stall the queue with nothing to release it -
 *     armFreshWindowDrain arms a one-shot drain at the window expiry.
 */

import {
  HANDOFF_FRESH_WINDOW_MS,
  isHandoffFreshWindow,
  lastHandoffAt,
} from "./handover";
import { isCompacting } from "./index";
import { isPiCompactInFlight } from "./pi-compact-guard";
import { sanitizeUnknownValue } from "./sanitize";

/** The deterministic hold predicate: compact-in-progress OR the
 *  handover fresh window. No inference. */
export function inboundHoldActive(
  chId: string,
  storeDir: string,
  now = Date.now(),
): boolean {
  return (
    isCompacting(chId) ||
    isPiCompactInFlight() ||
    isHandoffFreshWindow(storeDir, now)
  );
}

/** The hold + the fresh-window release in one call (the inbound path's
 *  single entry): the deterministic predicate, and - when the hold is
 *  the fresh window only (no compaction in flight: a compaction hold
 *  drains via the settle path, and isIdle() is false during a
 *  compaction) - the one-shot window-expiry drain (see
 *  armFreshWindowDrain). Returns the predicate. */
export function inboundHold(
  chId: string,
  storeDir: string,
  drain: () => void,
  now = Date.now(),
): boolean {
  const hold = inboundHoldActive(chId, storeDir, now);
  if (hold && !isCompacting(chId) && !isPiCompactInFlight())
    armFreshWindowDrain(chId, storeDir, drain, now);
  return hold;
}

const freshDrainTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Arm the one-shot fresh-window drain (see the module doc): when the
 *  hold is the fresh window and pi is idle, the queue has no other
 *  release - the window expiry is it. One timer per channel (re-arming
 *  replaces the earlier); the drain callback is invoked on the expiry
 *  (drainQueuedAfterCompact no-ops when a run is active then). Never
 *  throws: a stale ctx in the callback logs, it does not escape. */
export function armFreshWindowDrain(
  chId: string,
  storeDir: string,
  drain: () => void,
  now = Date.now(),
): void {
  const at = lastHandoffAt(storeDir) + HANDOFF_FRESH_WINDOW_MS;
  const delay = at - now;
  // the window already expired: drain on the next settle
  if (delay <= 0) return;
  const prev = freshDrainTimers.get(chId);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    freshDrainTimers.delete(chId);
    try {
      drain();
    } catch (e) {
      console.error(
        "[channel] fresh-window drain failed:",
        sanitizeUnknownValue(e),
      );
    }
  }, delay);
  (t as { unref?: () => void }).unref?.();
  freshDrainTimers.set(chId, t);
}

/** Test seam: clear the armed window-expiry drains. */
export function clearFreshWindowDrainsForTest(): void {
  for (const t of freshDrainTimers.values()) clearTimeout(t);
  freshDrainTimers.clear();
}
