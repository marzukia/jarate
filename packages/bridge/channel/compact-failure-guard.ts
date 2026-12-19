// channel/compact-failure-guard.ts — jarate#412 recovery for a failed
// compaction. Pi can reject an incomplete summary after its output token
// cap; the old failed-settle path only closed the op window. This module
// keeps the failed attempt's preparation, writes the same deterministic,
// capped handover used by #384, and sends that handover through the existing
// restart-into-fresh-session chain. A machine-wake failure notice uses the
// current branch as a fallback preparation, so a notice arriving after a
// restart can recover too. No LLM call is made by the guard.

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import {
  buildHandover,
  type HandoffSettings,
  type HandoverPreparation,
  resolveHandoffSettings,
} from "./handover";
import { isCompacting, lastActiveChannel } from "./index";
import { isPiCompactInFlight } from "./pi-compact-guard";
import {
  archiveStaleSessions,
  beginRestartOp,
  moveSessionFileAside,
  safeSessionFile,
  scheduleOpShutdown,
} from "./restart-ops";
import { sanitizeUnknownValue } from "./sanitize";
import {
  type ChannelConfig,
  type ChannelMessage,
  getDefaultChannel,
  loadChannelConfig,
} from "./types";

/** The part of pi's before-compact event needed to rebuild a handover. */
export interface CompactAttempt {
  preparation: HandoverPreparation;
  branchEntries: SessionEntry[];
  customInstructions?: string;
}

/** A failed-settle event, kept structural so wake notices need no pi event. */
export interface CompactFailureSignal {
  reason?: string;
  errorMessage?: string;
  aborted?: boolean;
}

export type CompactFailureAction =
  | "restart"
  | "in-flight"
  | "ignored"
  | "active"
  | "unsupported"
  | "no-session"
  | "no-preparation"
  | "handover-failed";

export interface CompactFailureResult {
  action: CompactFailureAction;
  error?: unknown;
}

/** Test seams: production uses the real handover builder + restart chain. */
export interface CompactFailureGuardDeps {
  buildHandover?: (args: {
    preparation: HandoverPreparation;
    branchEntries: SessionEntry[];
    ctx: ExtensionContext;
    settings: HandoffSettings;
    instructions?: string;
  }) => Promise<string>;
  restart?: (args: {
    pi: ExtensionAPI;
    ctx: ExtensionContext;
    ch: ChannelConfig;
    live: string;
  }) => void;
}

let capturedAttempt: CompactAttempt | null = null;
const recovering = new Set<string>();

/** Capture before pi falls back to its built-in summarizer. The failed
 *  event does not carry preparation, so this is the only lossless source
 *  for the handover's transcript and file-operation tags. */
export function rememberCompactAttempt(event: SessionBeforeCompactEvent): void {
  if (!event?.preparation || !Array.isArray(event.branchEntries)) {
    capturedAttempt = null;
    return;
  }
  capturedAttempt = {
    preparation: event.preparation,
    branchEntries: event.branchEntries,
    customInstructions: event.customInstructions,
  };
}

/** A successful compaction consumes the attempt; a later failure must not
 *  accidentally reuse an older preparation. */
export function clearCompactAttempt(): void {
  capturedAttempt = null;
}

/** Test/process-lifecycle reset. */
export function resetCompactFailureGuardForTest(): void {
  capturedAttempt = null;
  recovering.clear();
}

/** True for a real failed compaction, not an operator abort or pi's
 *  by-design no-op errors. */
export function isCompactFailure(event: CompactFailureSignal): boolean {
  if (event.aborted || !event.errorMessage) return false;
  return !/(?:Already compacted|Nothing to compact \(session too small\))/i.test(
    event.errorMessage,
  );
}

/** A compact-failed machine wake is a line-first notice, not arbitrary
 *  prose mentioning compaction. Both the bridge's `compact failed:` face
 *  and pi's `Summarization failed:` face are recognized. */
export function isCompactFailureNotice(body: string): boolean {
  return body.split(/\r?\n/).some((raw) => {
    const line = raw
      .trim()
      .replace(/^\*+/, "")
      .replace(/^\[[!..]+\]\s*/, "")
      .trim();
    return /^(?:compact(?:ation)?[ -]failed|auto-compaction failed|summarization failed)\s*:/i.test(
      line,
    );
  });
}

/** Only webhook-originated wakes enter this recovery path. Ordinary human
 *  messages and ordinary machine wakes return false without touching pi. */
export function isCompactFailureWake(
  msg: Pick<ChannelMessage, "body" | "fromWebhook">,
): boolean {
  return msg.fromWebhook === true && isCompactFailureNotice(msg.body);
}

/** Build a fallback attempt from the live branch when a wake arrives in a
 *  fresh process (there is no in-memory before-compact event). The normal
 *  failed-settle path uses the captured preparation instead. */
function currentCompactAttempt(ctx: ExtensionContext): CompactAttempt | null {
  try {
    const entries = (ctx.sessionManager as any)?.getBranch?.() ?? [];
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const messages = entries.flatMap((entry: SessionEntry) => {
      try {
        return sessionEntryToContextMessages(entry);
      } catch {
        return [];
      }
    });
    let tokensBefore = 0;
    try {
      tokensBefore = ctx.getContextUsage?.()?.tokens ?? 0;
    } catch {
      tokensBefore = 0;
    }
    return {
      preparation: {
        firstKeptEntryId: "",
        messagesToSummarize: messages,
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore,
        fileOps: {
          read: new Set<string>(),
          written: new Set<string>(),
          edited: new Set<string>(),
        },
      },
      branchEntries: entries,
    };
  } catch {
    return null;
  }
}

/** The existing restart chain, kept here so restart-ops.ts stays at its
 *  size budget. The marker's seeded:false contract makes the respawn seed
 *  from the handover just written; the pre-shutdown move makes the resume
 *  deterministic even though the failed compaction left no compaction entry. */
function restartWithHandover(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  ch: ChannelConfig,
  live: string,
): void {
  // A manual ctx.compact onError belt runs after session_compact_failed and
  // calls clearCompacting. Open the restart op on the next macrotask so that
  // belt cannot erase the new handing-off window (the #391 defer pattern).
  setTimeout(() => {
    try {
      const placeholderP = beginRestartOp(
        pi,
        ctx,
        ch,
        "handoff",
        "handing-off",
        "compaction failed -> handover + restart",
        { seeded: false },
      );
      scheduleOpShutdown(pi, ctx, ch, placeholderP, () => {
        moveSessionFileAside(ctx, live);
        archiveStaleSessions(live);
      });
    } catch (e) {
      console.error(
        "[handoff] #412 restart op failed:",
        sanitizeUnknownValue(e),
      );
    } finally {
      recovering.delete(ch.id);
    }
  }, 0);
}

/** Recover one failed compaction. Returns a terminal action for the wake
 *  adapter and for tests; failures are logged and never escape into pi's
 *  failed-settle handler. */
export async function recoverCompactFailure(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: CompactFailureSignal,
  ch: ChannelConfig | null,
  attempt?: CompactAttempt | null,
  deps: CompactFailureGuardDeps = {},
): Promise<CompactFailureResult> {
  let channel: ChannelConfig | null = ch;
  let locked = false;
  let deferredRestart = false;
  try {
    if (!isCompactFailure(event)) return { action: "ignored" };
    channel ??= getDefaultChannel(loadChannelConfig(ctx.cwd)) ?? null;
    if (channel?.type !== "discord") return { action: "ignored" };
    if (isCompacting(channel.id) || isPiCompactInFlight())
      return { action: "active" };
    if (recovering.has(channel.id)) return { action: "in-flight" };
    if (!process.env.XDG_RUNTIME_DIR) return { action: "unsupported" };
    // Failure recovery deliberately forces a handover even when routine
    // handoff is disabled; the #384 caps and store settings still apply.
    const settings = resolveHandoffSettings(ctx.cwd);
    const live = safeSessionFile(ctx);
    if (!live) return { action: "no-session" };
    const snapshot = attempt ?? currentCompactAttempt(ctx);
    if (!snapshot) return { action: "no-preparation" };
    recovering.add(channel.id);
    locked = true;
    const makeHandover = deps.buildHandover ?? buildHandover;
    await makeHandover({
      preparation: snapshot.preparation,
      branchEntries: snapshot.branchEntries,
      ctx,
      settings,
      instructions: snapshot.customInstructions,
    });
    if (deps.restart) deps.restart({ pi, ctx, ch: channel, live });
    else {
      restartWithHandover(pi, ctx, channel, live);
      deferredRestart = true;
    }
    return { action: "restart" };
  } catch (e) {
    const error = sanitizeUnknownValue(e);
    console.error("[handoff] #412 compaction recovery failed:", error);
    return { action: "handover-failed", error };
  } finally {
    if (locked && channel && !deferredRestart) recovering.delete(channel.id);
  }
}

/** Adapt a compact-failed machine wake to the same recovery path. False
 *  means the caller should continue its normal inbound handling (including
 *  the existing queue behavior while another op is active). */
export async function recoverCompactFailureWake(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  msg: ChannelMessage,
  ch: ChannelConfig,
  deps: CompactFailureGuardDeps = {},
): Promise<boolean> {
  if (!isCompactFailureWake(msg)) return false;
  const result = await recoverCompactFailure(
    pi,
    ctx,
    { reason: "threshold", errorMessage: msg.body, aborted: false },
    ch,
    null,
    deps,
  );
  return result.action === "restart" || result.action === "in-flight";
}

/** The failed-settle adapter. The caller's settle function receives a
 *  pre-flush hook: when recovery owns the restart op, the old pending
 *  compact/drain path is skipped; otherwise the original #384/#391 settle
 *  behavior runs unchanged. */
export type CompactFailureSettle = (
  ctx: ExtensionContext,
  beforeFlush: () => Promise<boolean>,
) => Promise<void>;

/** Bind the pi failed-settle event without growing the god file's wiring. */
export function compactFailureHandler(
  pi: ExtensionAPI,
  settle: CompactFailureSettle,
): (event: CompactFailureSignal, ctx: ExtensionContext) => Promise<void> {
  return (event, ctx) =>
    handleCompactFailure(pi, ctx, event, lastActiveChannel, settle);
}

export async function handleCompactFailure(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: CompactFailureSignal,
  ch: ChannelConfig | null,
  settle: CompactFailureSettle,
  deps: CompactFailureGuardDeps = {},
): Promise<void> {
  // Take the attempt BEFORE settle can flush a queued compact and capture a
  // newer preparation over the failed one.
  const attempt = capturedAttempt;
  capturedAttempt = null;
  try {
    await settle(ctx, async () => {
      const result = await recoverCompactFailure(
        pi,
        ctx,
        event,
        ch,
        attempt,
        deps,
      );
      return result.action === "restart" || result.action === "in-flight";
    });
  } catch (e) {
    console.error(
      "[handoff] #412 failed-settle recovery failed:",
      sanitizeUnknownValue(e),
    );
  }
}
