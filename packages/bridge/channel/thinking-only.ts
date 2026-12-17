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
import { atomicWriteJson } from "./durable-store";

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

/**
 * True when the run already produced visible output: an assistant
 * message live-forwarded at message_end (the earlySent WeakSet, live.ts
 * - the same set collectFinals consults).
 */
export function runHadVisibleOutput(
  messages: unknown[],
  earlySent: WeakSet<object>,
): boolean {
  return messages.some(
    (m) => (m as any)?.role === "assistant" && earlySent.has(m as object),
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
