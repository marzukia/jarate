/**
 * channel-send dedup (jarate#393, guard 2; the 2026-12-12 cloudy hourly
 * pulse incident: 8 channel-sends in one turn, 7 byte-identical lines).
 *
 * Within one turn, a channel-send whose content is byte-identical to an
 * earlier channel-send in the SAME turn is suppressed (not posted) and
 * counted; the count rides in the turn summary line (the done-frame
 * trailing, folded by reploop.ts's foldTurnSummary at turn end).
 * Suppression is deterministic (exact content match, same turn) - no
 * inference: no trim, no case-fold, no "similar enough".
 *
 * The dedup slot is held only by content that actually LANDED (a
 * successful post): an identical repeat of a failed send is a retry,
 * not a duplicate (a failed send put nothing in the channel).
 *
 * Turn-boundary generated (the OP constraint 2026-12-12: the no-armed
 * callback comes via webhook or someone other than the bot itself): the
 * count is read at agent_end, never polled in-turn. The per-turn state
 * is module state (one pi process per home, the single-writer
 * assumption the unarmed tripwire shares, PR #390).
 */

let posted = new Set<string>();
let suppressed = 0;

export interface ChsendDedupCheck {
  /** true = the content already landed this turn; do not post it. */
  dup: boolean;
  /** The turn's running suppression count (0 when this call is not a dup). */
  count: number;
}

/** Check one channel-send BEFORE posting (the tool call site). */
export function chsendDedupCheck(content: string): ChsendDedupCheck {
  if (posted.has(content)) {
    suppressed += 1;
    return { dup: true, count: suppressed };
  }
  return { dup: false, count: 0 };
}

/** Record one LANDED channel-send (after a successful post). */
export function chsendDedupNote(content: string): void {
  posted.add(content);
}

/** Read + reset the turn's suppression count (the turn-end read). */
export function chsendDedupTurnEnd(): number {
  const n = suppressed;
  posted = new Set();
  suppressed = 0;
  return n;
}

/** Belt-and-suspenders reset (agent_end's second reset site). */
export function chsendDedupResetRun(): void {
  posted = new Set();
  suppressed = 0;
}

/** Test seam: clear the turn state. */
export function __resetChsendDedupForTest(): void {
  posted = new Set();
  suppressed = 0;
}
