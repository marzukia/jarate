/**
 * channel/compact-backstop.ts - jarate#396: the mid-run token backstop.
 *
 * Reference incident (2026-12-14, lane jimmy, 11:03-11:57Z): one long
 * never-settled run rode the context from 78.5% to 100%. The 80% gate
 * (maybeAutoCompactByToken) only runs at agent_settled/agent_end, and the
 * 5-min handoff timer leg (rotation-stale) logged "above 1.5 MB" 11x but
 * yielded to the active run; pi's native 100% compact forced the stop.
 * The backstop is the deterministic mid-run answer: the SAME 5-min tick
 * reads ctx.getContextUsage().percent (the same source the token gate
 * uses) and, at/over the handoff threshold with nothing in flight,
 * queues the deferred /compact (the existing pendingCompact slot, flushed
 * by flushPendingCompact at agent_end - after the run settles, never
 * mid-tool-call).
 *
 * Deterministic guards, same order as the token gate:
 *   skipped-active-compact - a compaction window (isCompacting) or a
 *   pi-native compact (isPiCompactInFlight) is in flight;
 *   skipped-breaker - the #384 compact-loop breaker is tripped;
 *   skipped-fresh-window - a handover doc was just written (the 5-min
 *   window) or a doc build is in flight;
 *   skipped-no-usage - the ctx has no context usage (no percent);
 *   below-threshold - percent under the handoff threshold (default 0.8);
 *   skipped-already-pending - a /compact is already queued (at most ONE
 *   pending compact; the re-queue is a no-op);
 *   compacted-queued - the slot is set.
 *
 * Every terminal firing logs ONE line naming the reason (G1):
 *   [handoff] mid-run backstop: <reason>
 *
 * Visibility flag (op order 2026-12-14): 3 CONSECUTIVE timer fires with
 * percent at/over the threshold and the run still not settling (the
 * deferred compact is queued, the run has not settled) post ONE op-lane
 * line (24 h throttle per channel):
 *   [handoff] ctx >= 80% for 15 min, run not settling
 * The streak resets when the run settles or the percent drops under the
 * threshold. The console line lands on every streak hit (recorded, never
 * silent); the op-lane line obeys the throttle.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { autoCompactGateBlocked } from "./compact-breaker";
import { isHandoffFreshWindow, resolveHandoffSettings } from "./handover";
import {
  getPendingCompact,
  isCompacting,
  isHandoffInFlight,
  lastActiveChannel,
  setPendingCompact,
} from "./index";
import { machine } from "./live";
import { sendLivenessEvent } from "./liveness-event";
import { isPiCompactInFlight } from "./pi-compact-guard";
import { getDefaultChannel, loadChannelConfig } from "./types";

/** The reason a backstop firing terminates (G1 log line). */
export type BackstopReason =
  | "compacted-queued"
  | "skipped-active-compact"
  | "skipped-breaker"
  | "skipped-fresh-window"
  | "skipped-no-usage"
  | "below-threshold"
  | "skipped-already-pending";

/** The pure backstop input (testable without a live ctx). */
export interface BackstopInput {
  /** 0..100 from ctx.getContextUsage().percent; null when unavailable. */
  percent: number | null;
  /** The handoff threshold fraction (0..1, default 0.8). */
  threshold: number;
  /** A compaction window is open (isCompacting) or a pi-native compact
   *  is in flight (isPiCompactInFlight). */
  activeCompact: boolean;
  /** The #384 compact-loop breaker is tripped for this channel. */
  breakerBlocked: boolean;
  /** A handover doc was just written (the fresh window) or a doc build
   *  is in flight. */
  freshWindow: boolean;
  /** The run is settled (ctx.isIdle()). Feeds the visibility streak. */
  runSettled: boolean;
  /** A /compact is already queued in the single pending slot. */
  pending: boolean;
}

/** The pure decision: the FIRST blocking guard wins; the threshold
 *  queue is the terminal reason. Deterministic, no I/O. */
export function backstopDecision(i: BackstopInput): BackstopReason {
  if (i.activeCompact) return "skipped-active-compact";
  if (i.breakerBlocked) return "skipped-breaker";
  if (i.freshWindow) return "skipped-fresh-window";
  if (i.percent == null || !Number.isFinite(i.percent))
    return "skipped-no-usage";
  if (i.percent < i.threshold * 100) return "below-threshold";
  if (i.pending) return "skipped-already-pending";
  return "compacted-queued";
}

// ─── Visibility flag (op order 2026-12-14) ────────────────────────────────
/** 3 consecutive 5-min fires = 15 minutes at the threshold. */
export const VIS_STREAK_FIRES = 3;
/** The op-lane line is posted at most once per channel per 24 h. */
export const VIS_THROTTLE_MS = 24 * 60 * 60 * 1000;

const visStreak = new Map<string, number>();
const visLastPosted = new Map<string, number>();

/** The visibility flag: 3 consecutive fires at/over the threshold with
 *  the run not settling -> one op-lane line (24 h throttle per channel).
 *  The console line lands on EVERY streak hit (recorded, never silent);
 *  the op-lane post obeys the throttle. Returns true when the op-lane
 *  line was posted. Pure enough to test: the maps are module state,
 *  reset with resetVisibilityForTest. */
export function trackVisibility(
  channelId: string,
  threshold: number,
  percent: number | null,
  runSettled: boolean,
  now = Date.now(),
): boolean {
  const atOrOver =
    percent != null && Number.isFinite(percent) && percent >= threshold * 100;
  if (atOrOver && !runSettled) {
    const n = (visStreak.get(channelId) ?? 0) + 1;
    visStreak.set(channelId, n);
    if (n >= VIS_STREAK_FIRES) {
      const last = visLastPosted.get(channelId) ?? 0;
      if (now - last >= VIS_THROTTLE_MS) {
        visLastPosted.set(channelId, now);
        visStreak.set(channelId, 0);
        console.log(
          `[handoff] ctx >= ${Math.round(threshold * 100)}% for 15 min, run not settling`,
        );
        void sendLivenessEvent(
          "ctx_not_settling",
          machine(
            `ctx >= ${Math.round(threshold * 100)}% for 15 min, run not settling (jarate#396)`,
          ),
        );
        return true;
      }
      console.log(
        `[handoff] ctx >= ${Math.round(threshold * 100)}% for 15 min, run not settling (op line throttled)`,
      );
    }
    return false;
  }
  visStreak.set(channelId, 0);
  return false;
}

/** Test seam: clear the visibility streaks + throttle. */
export function resetVisibilityForTest(): void {
  visStreak.clear();
  visLastPosted.clear();
}

/** Safe percent read: a stale-ctx assert (session replaced) must not
 *  escape the timer callback - it degrades to null (skipped-no-usage). */
function safePercent(ctx: ExtensionContext): number | null {
  try {
    const usage = ctx.getContextUsage?.() ?? null;
    return usage?.percent ?? null;
  } catch {
    return null;
  }
}

/** Safe idle read: a minimal ctx (the rotation-stale test fixtures) may
 *  not implement isIdle - it degrades to "not settled" (the streak
 *  cannot post without a real ctx; the G1 line still lands). */
function safeIdle(ctx: ExtensionContext): boolean {
  try {
    return ctx.isIdle?.() ?? false;
  } catch {
    return false;
  }
}

/** One backstop firing (called from the rotation-stale 5-min tick).
 *  Guards + decision + the single pending slot + the visibility flag.
 *  Never throws: a stale ctx or a missing channel degrades to the
 *  skipped-no-usage / silent path. */
export function backstopMidRun(ctx: ExtensionContext): void {
  let cwd: string;
  try {
    cwd = ctx.cwd;
  } catch {
    // stale ctx (session replaced after the tick armed): skip this firing
    // (the replacement session's own tick re-runs it).
    return;
  }
  const settings = resolveHandoffSettings(cwd);
  if (!settings.enabled) return;
  const ch = lastActiveChannel ?? getDefaultChannel(loadChannelConfig(cwd));
  if (ch?.type !== "discord") return;
  const percent = safePercent(ctx);
  const runSettled = safeIdle(ctx);
  const decision = backstopDecision({
    percent,
    threshold: settings.threshold,
    activeCompact: isCompacting(ch.id) || isPiCompactInFlight(),
    breakerBlocked: autoCompactGateBlocked(cwd, ch.id),
    freshWindow: isHandoffInFlight() || isHandoffFreshWindow(settings.storeDir),
    runSettled,
    pending: getPendingCompact() != null,
  });
  console.log(`[handoff] mid-run backstop: ${decision}`);
  if (decision === "compacted-queued") setPendingCompact({ ch });
  // The visibility flag runs on the SAME firing whether or not the
  // decision queued: the streak tracks "at/over threshold and the run
  // has not settled", not "the slot was just set" (a queued compact
  // that does not settle keeps the streak alive).
  trackVisibility(ch.id, settings.threshold, percent, runSettled);
}
