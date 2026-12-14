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
 * The final-forward dedup (jarate#398, the 2026-12-14 cloudy doubling:
 * a turn's status line landed twice - once via channel-send, once as the
 * auto-forwarded final, near-identical with wording drift; the guard-2
 * byte-identical match above is defeated by the drift). The per-turn
 * state ALSO holds the NORMALIZED form of each landed send (trim +
 * whitespace-collapse + lowercase; deterministic string ops only). The
 * final check compares the normalized final against the normalized
 * landed forms: exact match, 'prefix + repost' containment (a landed
 * form of >= 40 normalized chars inside the final), or the final
 * contained in a landed form. No LLM, no semantic judgement in the
 * enforcement path.
 *
 * Turn-boundary generated (the OP constraint 2026-12-12: the no-armed
 * callback comes via webhook or someone other than the bot itself): the
 * count is read at agent_end, never polled in-turn. The per-turn state
 * is module state (one pi process per home, the single-writer
 * assumption the unarmed tripwire shares, PR #390).
 */

let posted = new Set<string>();
let normalizedPosted = new Set<string>();
let suppressed = 0;

/** Normalize for the final-forward dedup: trim + whitespace-collapse +
 * lowercase. Deterministic string ops only - no inference. */
export function chsendDedupNormalize(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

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

/** Record one LANDED channel-send (after a successful post). Also
 * records the NORMALIZED form for the final-forward dedup (#398). */
export function chsendDedupNote(content: string): void {
  posted.add(content);
  normalizedPosted.add(chsendDedupNormalize(content));
}

/** Check one FINAL text (the message_end auto-forward, jarate#398)
 * against this turn's LANDED channel-sends: true when the normalized
 * final (a) equals a landed send's normalized form, (b) contains a
 * landed form of >= 40 normalized chars as a contiguous substring (the
 * 'prefix + repost' shape), or (c) is contained in a landed form.
 * Logs ONE G1 line when it returns true (the suppression reason). A
 * failed send holds no slot (an identical final may still post). */
export function chsendDedupFinalCheck(text: string): boolean {
  const n = chsendDedupNormalize(text);
  if (!n) return false;
  for (const landed of normalizedPosted) {
    if (
      n === landed ||
      (landed.length >= 40 && n.includes(landed)) ||
      landed.includes(n)
    ) {
      console.log(
        "[channel] final suppressed: reposts a landed channel-send this turn (jarate#398)",
      );
      return true;
    }
  }
  return false;
}

/** Read + reset the turn's suppression count (the turn-end read). */
export function chsendDedupTurnEnd(): number {
  const n = suppressed;
  posted = new Set();
  normalizedPosted = new Set();
  suppressed = 0;
  return n;
}

/** Belt-and-suspenders reset (agent_end's second reset site). */
export function chsendDedupResetRun(): void {
  posted = new Set();
  normalizedPosted = new Set();
  suppressed = 0;
}

/** Test seam: clear the turn state. */
export function __resetChsendDedupForTest(): void {
  posted = new Set();
  normalizedPosted = new Set();
  suppressed = 0;
}
