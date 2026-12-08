// channel/compact-restart-gate.ts — issue #391: the deterministic
// auto-compact restart gate (the compact-complete signal).
//
// The incident (issue #391, 2026-12-08 21:22-21:27Z): the auto-compact
// restart was issued while the compaction summarization was still in
// flight - the restart command is a fixed 'sleep 3; systemctl --user
// restart' with no completion gate. The restart killed the in-flight
// summary (744 messages on qwen3.8-27b does not fit in 3s); the
// respawned 'pi -c' resumed the UN-COMPACTED live session file (1.8 MB,
// above the 1.5 MB soft cap), the context was immediately back above the
// threshold, and the compact -> restart -> resume chain repeated (two
// systemd restarts in 4.5 minutes, the turn interrupted twice, the #384-D
// compaction breaker one event from tripping).
//
// Enforcement (deterministic, inference-free):
// - a compact-in-flight flag, armed when a compaction STARTS
//   (armCompacting = the bridge startCompact path; armPiCompact = pi's
//   native threshold/overflow path - both call noteCompactStarted) and
//   cleared by the compact-complete signal (settlePiCompact, on both
//   settle events). A bounded stale timer guarantees the flag can never
//   leak when no settle event ever arrives (the armPiCompact pattern).
// - the restart gate (restart-ops.ts gateAutoCompactRestart, called from
//   scheduleOpShutdown before the restart request): a restart issued
//   while a compaction is in flight moves the live session file aside
//   FIRST - the respawn's 'pi -c' can then never resume the pre-compact
//   file - and then waits for the compact-complete signal, bounded by
//   COMPACT_FALLBACK_MS. At the bound the restart proceeds anyway: the
//   move-aside already made the resume deterministic. No compaction in
//   flight (the common fast-summary case): the gate is a no-op - no wait
//   is added, the restart chain is unchanged.
// - the respawn guard (restart-ops.ts consumeOpMarker): the belt for the
//   race case - a handoff restart whose respawn finds an oversized live
//   session file (above the 1.5 MB soft cap) with NO compaction entry
//   (the summary never landed) moves the file aside, keeps the op marker
//   and exits for a fresh seeded boot.
import * as fs from "node:fs";

/** Bounded stale window for the compact-in-flight flag (mirrors
 *  PI_COMPACT_STALE_MS): when no settle event ever arrives, the flag
 *  self-clears after this, so a later restart gate can never wait on a
 *  compaction that is dead. */
export const COMPACT_GATE_STALE_MS = 10 * 60 * 1000;

let inFlight = false;
let staleTimer: ReturnType<typeof setTimeout> | null = null;
let waiters: Array<() => void> = [];

/** Arm the in-flight flag (compaction start; idempotent - re-arming
 *  restarts the stale timer). `staleMs` is injectable for tests. */
export function noteCompactStarted(
  staleMs: number = COMPACT_GATE_STALE_MS,
): void {
  inFlight = true;
  if (staleTimer) clearTimeout(staleTimer);
  staleTimer = setTimeout(() => {
    staleTimer = null;
    if (inFlight) {
      inFlight = false;
      console.warn(
        `[handoff] #391: compact-in-flight for ${Math.round(staleMs / 1000)}s without a settle event; clearing the gate flag (bounded stale window)`,
      );
    }
  }, staleMs);
  (staleTimer as { unref?: () => void }).unref?.();
}

/** The compact-complete signal: clears the flag and resolves every
 *  bounded waiter (idempotent - safe on both settle events). */
export function signalCompactComplete(): void {
  inFlight = false;
  if (staleTimer) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
  const ws = waiters;
  waiters = [];
  for (const w of ws) w();
}

/** True while a compaction is in flight (armed at compaction start,
 *  cleared by the settle signal or the stale timer). */
export function isCompactInFlight(): boolean {
  return inFlight;
}

export type CompactGateOutcome = "completed" | "bound";

/** Wait for the compact-complete signal, bounded. Resolves "completed"
 *  IMMEDIATELY when no compaction is in flight - the fast-summary case
 *  adds no wait. */
export function awaitCompactComplete(
  boundMs: number,
): Promise<CompactGateOutcome> {
  if (!inFlight) return Promise.resolve("completed");
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (o: CompactGateOutcome): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      waiters = waiters.filter((w) => w !== waiter);
      resolve(o);
    };
    const waiter = (): void => finish("completed");
    timer = setTimeout(() => finish("bound"), boundMs);
    (timer as { unref?: () => void }).unref?.();
    waiters.push(waiter);
  });
}

/** Deterministic structural check: does the session file carry a
 *  compaction entry (the summary landed in THIS file)? A session file
 *  grows with every turn; the compaction entry is the only durable
 *  record that a summarization landed. Unreadable file -> true (the
 *  respawn guard never trips on an I/O failure - it would exit-loop). */
export function sessionFileHasCompactionEntry(file: string): boolean {
  try {
    const src = fs.readFileSync(file, "utf8");
    return /"type"\s*:\s*"compaction"/.test(src);
  } catch {
    return true;
  }
}

/** Test isolation: clear the flag, the stale timer and every waiter. */
export function resetCompactRestartGateForTest(): void {
  inFlight = false;
  if (staleTimer) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
  waiters = [];
}
