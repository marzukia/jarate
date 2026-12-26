/**
 * channel/thinking-only.ts - jarate #410: the thinking-only stop guard.
 *
 * Incident class (3x 2026-12-17, jimmy): the thinking model (qwen3.8-27b
 * xhigh) ends a turn mid-thinking - a stop token with no text block and
 * no toolCall block (the thinking block is cut off mid-sentence). The
 * bridge's finalText gate (live.ts:497) requires a text block, returns
 * null for a thinking-only final, and the agent_end handler's silent-run
 * branch (failurePostText) is null for a clean stop - so the run settles
 * with ZERO channel output. The operator sees silence for the duration
 * of the agent's idle window (the 70-min instance).
 *
 * Deterministic guard (no inference in the enforcement path):
 * - Detection is structural: the run's last assistant message has no
 *   text block, no toolCall block, and a thinking block (or reasoning
 *   tokens > 0).
 * - A silent run is a thinking-only stop with no visible output across
 *   the whole run (no agent_end finals - the caller is in that branch -
 *   and no live-forwarded step-finals, runHadVisibleOutput).
 * - On a silent run: post the visible class line to the channel + re-wake
 *   the agent with the deterministic nudge (a steer, triggerTurn - the
 *   same vehicle the agent_end re-wake uses).
 * - Loop guard: a per-channel persisted counter (atomic tmp+rename, the
 *   durable-store scheme); at most MAX_REWAKES re-wakes; the counter
 *   resets when any run produces visible output. The (MAX_REWAKES+1)th
 *   silent run posts the class line and leaves the lane for the roll.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { atomicWriteJson } from "./durable-store";
import { sanitizeSensitiveText } from "./sanitize";

/** Max re-wakes per consecutive silent-run chain (the loop guard). */
export const MAX_REWAKES = 2;

/** The deterministic re-wake nudge (the LLM context body). */
export const NUDGE_TEXT =
  "thinking-only stop (jarate #410): your previous turn ended without visible output (the model stopped mid-thinking). Redo the turn: answer the most recent inbound channel post, or post the result of whatever started the run.";

/** The TUI display body (the channel-inbound details). */
export const NUDGE_BODY =
  "thinking-only stop (jarate #410): redo the turn with visible output.";

/**
 * Structural detection (exported for tests): the run's LAST assistant
 * message has no text block, no toolCall block, and a thinking block
 * (or usage.reasoning > 0). Any earlier assistant message is irrelevant
 * (a run with a live-forwarded final is not silent - the caller checks
 * runHadVisibleOutput separately).
 */
export function detectThinkingOnlyStop(messages: unknown[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = (messages[i] ?? {}) as any;
    if (m?.role !== "assistant") continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const hasText = blocks.some(
      (b: any) => b?.type === "text" && String(b.text ?? "").trim() !== "",
    );
    const hasToolCall = blocks.some((b: any) => b?.type === "toolCall");
    const hasThinking =
      blocks.some((b: any) => b?.type === "thinking") ||
      (m.usage?.reasoning ?? 0) > 0;
    return !hasText && !hasToolCall && hasThinking;
  }
  return false;
}

/** The source inbound for a thinking-only diagnostic. */
export interface DroppedInbound {
  id: string;
  body: string;
}

/**
 * Find the most recent channel inbound in the run transcript. agent_end
 * receives the custom channel-inbound messages as well as assistant steps;
 * scanning backwards keeps the diagnostic on the inbound that started the
 * unanswered turn rather than an earlier, already-answered inbound.
 */
export function findDroppedInbound(messages: unknown[]): DroppedInbound | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = (messages[i] ?? {}) as any;
    if (m?.customType !== "channel-inbound") continue;
    const details = m.details ?? {};
    const ids = Array.isArray(details.messageIds) ? details.messageIds : [];
    const id = details.messageId ?? ids[ids.length - 1];
    const body =
      typeof details.body === "string"
        ? details.body
        : typeof m.content === "string"
          ? m.content
          : "";
    // Synthetic nudges and scheduled wakes also use channel-inbound, but
    // have no Discord source id; never mistake one for the dropped inbound.
    if (id === undefined || id === null || id === "") continue;
    return { id: String(id), body };
  }
  return null;
}

/** A bounded, single-line source description for channel diagnostics. */
function droppedInboundDiagnostic(source: DroppedInbound | null): string {
  if (!source) return "";
  const body =
    source.body.length > 280 ? `${source.body.slice(0, 277)}...` : source.body;
  return `dropped inbound ${source.id}: ${JSON.stringify(body)}`;
}

/**
 * True when the run already produced visible output. EarlySentSet records
 * every message handled at message_end, including deliberate no-posts;
 * its suppressed dimension lets collectFinals skip those messages without
 * hiding the thinking-only stop. Plain WeakSet callers remain supported.
 */
export function runHadVisibleOutput(
  messages: unknown[],
  earlySent: WeakSet<object>,
): boolean {
  const tracking = earlySent as WeakSet<object> & {
    wasSuppressed?: (message: object) => boolean;
  };
  return messages.some(
    (m) =>
      (m as any)?.role === "assistant" &&
      earlySent.has(m as object) &&
      !tracking.wasSuppressed?.(m as object),
  );
}

/** The loop-guard action for a silent-run count (1-based). */
export function thinkingOnlyAction(count: number): "rewake" | "roll" {
  return count <= MAX_REWAKES ? "rewake" : "roll";
}

interface CounterFile {
  count: number;
  lastAt: string;
}

export function thinkingOnlyCounterPath(
  stateDir: string,
  channelId: string,
): string {
  return path.join(stateDir, `thinking-only-${channelId}.json`);
}

/** Bump the per-channel counter (missing file = 0); returns the new count. */
export function thinkingOnlyBump(stateDir: string, channelId: string): number {
  const p = thinkingOnlyCounterPath(stateDir, channelId);
  let count = 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as CounterFile;
    count = typeof parsed.count === "number" ? parsed.count : 0;
  } catch {
    // missing/unreadable = 0
  }
  const next = count + 1;
  atomicWriteJson(p, { count: next, lastAt: new Date().toISOString() });
  return next;
}

/** Reset the per-channel counter (any visible output breaks the chain). */
export function thinkingOnlyReset(stateDir: string, channelId: string): void {
  const p = thinkingOnlyCounterPath(stateDir, channelId);
  try {
    if (!fs.existsSync(p)) return;
    atomicWriteJson(p, { count: 0, lastAt: new Date().toISOString() });
  } catch {
    // best effort: a stale counter only costs one extra re-wake
  }
}

/**
 * The agent_end "no finals" legs (#410 guard + A2 failure post + the
 * visible-output reset), wired from index.ts. Moved out of index.ts by
 * the size gate (the ratchet only shrinks - the t4083 review finding:
 * GROWTH index.ts 3862 > budget 3815).
 *
 * Returns true when userStoppedRun must be reset: the visible-output
 * path and the A2 leg. The guard leg returns false (a guard-fire run
 * keeps userStoppedRun for the next turn_start reset - the original
 * index.ts semantics). The caller early-returns when finals.length === 0
 * (the original branch's `return;` - the no-finals path never reached
 * the ackUpTo leg, the #380 I1 ack invariant: a posted FINAL answers
 * every unacked ledger inbound, and a silent run has no final).
 *
 * User-stop scoping (t4083 minor 2): a user-stopped thinking-only run
 * is operator intent - the class line posts for visibility, but there
 * is no counter bump and no nudge (a re-wake would resurrect a turn
 * the operator stopped; /stop semantics preserved).
 *
 * Known limitation (t4083 minor 3, out of scope - the #410 secondary
 * finding): the counter read-modify-write is not atomic ACROSS two
 * bridge processes (the dual-process overlap class); within one
 * process the tmp+rename write is atomic.
 */
export interface NoFinalsLegs {
  msgs: unknown[];
  stateDir: string;
  channelId: string;
  earlySent: WeakSet<object>;
  send: (
    text: string,
    replyTo?: string,
  ) => Promise<{ success: boolean; error?: string }>;
  sendToPi: (
    pi: ExtensionAPI,
    channelId: string,
    text: string,
    title: string,
    displayBody: string,
  ) => boolean;
  pi: ExtensionAPI;
  rewakeStarted: boolean;
  userStoppedRun: boolean;
  failurePostText: (
    messages: unknown[],
    userStoppedRun: boolean,
  ) => string | null;
}

export async function noFinalsLegs(
  finals: unknown[],
  d: NoFinalsLegs,
): Promise<boolean> {
  if (finals.length > 0) {
    // #410: visible output (an agent_end final) breaks the silent-run chain.
    thinkingOnlyReset(d.stateDir, d.channelId);
    return true; // the caller resets userStoppedRun (the original leg).
  }
  const visibleOut = runHadVisibleOutput(d.msgs, d.earlySent);
  if (visibleOut) thinkingOnlyReset(d.stateDir, d.channelId);
  if (!visibleOut && detectThinkingOnlyStop(d.msgs)) {
    const source = findDroppedInbound(d.msgs);
    const sourceNote = source ? `; ${droppedInboundDiagnostic(source)}` : "";
    const nudgeSource = source ? ` ${droppedInboundDiagnostic(source)}.` : "";
    if (d.userStoppedRun) {
      // A user-stopped thinking-only run: the stop is operator intent -
      // the class line only (visibility), no counter bump, no nudge.
      try {
        const r = await d.send(
          `[thinking-only stop] user-stopped turn ended without visible output (jarate #410)${sourceNote}; no re-wake`,
        );
        if (!r.success)
          console.error(
            `[channel] thinking-only class line failed: ${sanitizeSensitiveText(r.error || "")}`,
          );
      } catch {}
      return false; // no reset: the guard-fire path kept userStoppedRun
    }
    const n = thinkingOnlyBump(d.stateDir, d.channelId);
    const action = thinkingOnlyAction(n);
    const line =
      `[thinking-only stop] the turn ended without visible output (jarate #410)${sourceNote}; ` +
      (action === "rewake"
        ? `re-wake ${n}/${MAX_REWAKES}`
        : "lane left for roll");
    try {
      const r = await d.send(line);
      if (!r.success)
        console.error(
          `[channel] thinking-only class line failed: ${sanitizeSensitiveText(r.error || "")}`,
        );
    } catch {}
    if (action === "rewake" && !d.rewakeStarted)
      d.sendToPi(
        d.pi,
        d.channelId,
        `${NUDGE_TEXT}${nudgeSource}`,
        "thinking-only nudge",
        `${NUDGE_BODY}${nudgeSource}`,
      );
    return false; // no reset: the guard-fire path kept userStoppedRun
  }
  // A2: surface silent run failures (a model/API error with an
  // empty-text failure message ends the run with no channel output).
  const failText = d.failurePostText(d.msgs, d.userStoppedRun);
  if (failText) {
    try {
      const r = await d.send(failText);
      if (!r.success)
        console.error(
          `[channel] error post failed: ${sanitizeSensitiveText(r.error || "")}`,
        );
    } catch {}
  }
  return true; // the caller resets userStoppedRun (the original A2 leg).
}
