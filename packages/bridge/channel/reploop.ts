/**
 * In-turn rep-loop tripwire (jarate#393; the 2026-12-12 cloudy hourly
 * pulse incident: the task fired ONCE, then the turn looped in-turn for
 * 41 min - 91 write calls (89 byte-identical to numbered /tmp paths),
 * 40 bash, 8 channel-sends (7 identical lines), 4 fleet says (1 dup
 * pair); context burned to 97%, forced compaction + restart. The loop
 * was a model in-turn repetition, NOT a delivery re-fire).
 *
 * Guard 1: N consecutive identical tool calls (same tool name + sha of
 * args) WITHIN one turn. N = 5 -> the [rep-loop] card to the run's
 * channel (tool name, count, first/last timestamps, turn id),
 * best-effort, 24h throttle per channel (the unarmed-turn tripwire
 * pattern, PR #390). M = 15 -> additionally FLAG the turn: a persisted
 * record fact (atomic JSON under ~/.pi/agent/reploop/) + visible on the
 * run surface (the done-frame trailing line). Record + flag, never a
 * kill: this guard never aborts or interrupts the run.
 *
 * Both signals are generated at TURN BOUNDARY by the bridge from the
 * session tool-call stream (the tool_call / agent_end events, exactly
 * like channel/unarmed.ts - no in-turn polling). OP constraint
 * 2026-12-12 (verbatim: "The no armed callback needs to come via
 * webhook or someone other than the bot itself"): the in-turn self-check
 * ("did I repeat?" polled during the turn) is OUT OF SCOPE by design and
 * is not built here.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { chsendDedupTurnEnd } from "./chsend-dedup";
import { sendDiscordMessage } from "./discord";
import { atomicWriteJson, generateStoreId } from "./durable-store";
import type { ChannelConfig } from "./types";

// ─── Thresholds (jarate#393) ─────────────────────────────────────────

/** N: consecutive identical calls -> the [rep-loop] card. */
export const REPLOOP_N = 5;
/** M: consecutive identical calls -> the card + the turn flag + record. */
export const REPLOOP_M = 15;
/** 24h card throttle per channel (the unarmed-turn pattern, PR #390). */
export const REPLOOP_CARD_TTL_MS = 24 * 60 * 60 * 1000;
/** The persisted record list is capped this many entries (keep newest). */
export const REPLOOP_RECORD_CAP = 100;

// ─── Arg identity ────────────────────────────────────────────────────

/** Deterministic arg identity: sha256 over a key-sorted JSON form (key
 *  order in the model's args does not break "identical"). */
export function shaOfArgs(input: unknown): string {
  return createHash("sha256").update(stableStringify(input)).digest("hex");
}

/** Key-sorted JSON form: same logical value, same string, always. */
export function stableStringify(v: unknown): string {
  if (v === null) return "null";
  const t = typeof v;
  if (t === "string" || t === "number" || t === "boolean")
    return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (t === "object") {
    const entries = Object.entries(v as Record<string, unknown>).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
    );
    return `{${entries
      .map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(v)); // undefined / function / symbol
}

// ─── Turn-scoped streak state (module state, one pi process per home) ──

interface Streak {
  key: string;
  tool: string;
  count: number;
  firstMs: number;
  lastMs: number;
}

let cur: Streak | null = null;
let max: Streak | null = null;

/**
 * Record one tool call (every call, any tool). Called from the bridge
 * tool_call event - the session stream, not a poll. A streak is a run of
 * consecutive calls with the same tool name + sha of args; any different
 * call breaks it (the finished streak is banked, then the new one
 * starts). One run = one turn (the agent_start..agent_end window).
 */
export function reploopNote(
  toolName: string,
  input: unknown,
  now = Date.now(),
): void {
  const key = `${toolName}:${shaOfArgs(input)}`;
  if (cur && cur.key === key) {
    cur.count += 1;
    cur.lastMs = now;
  } else {
    if (cur && cur.count > (max?.count ?? 0)) max = { ...cur };
    cur = { key, tool: toolName, count: 1, firstMs: now, lastMs: now };
  }
}

/** Clear the turn's streak state (turn end / reset). */
export function reploopResetRun(): void {
  cur = null;
  max = null;
}

// ─── Verdict ─────────────────────────────────────────────────────────

export interface ReploopVerdict {
  hit: boolean;
  /** M reached: the turn is flagged + recorded (the card carries it). */
  flagged: boolean;
  tool: string;
  count: number;
  firstMs: number;
  lastMs: number;
  /** The turn id: the run's start ms in base36 (one run = one turn). */
  turnId: string;
}

/** Evaluate the turn's banked streaks (called once at turn end). */
export function reploopVerdict(runStartMs: number): ReploopVerdict | null {
  if (cur && cur.count > (max?.count ?? 0)) max = { ...cur };
  if (!max || max.count < REPLOOP_N) return null;
  return {
    hit: true,
    flagged: max.count >= REPLOOP_M,
    tool: max.tool,
    count: max.count,
    firstMs: max.firstMs,
    lastMs: max.lastMs,
    turnId: runStartMs.toString(36),
  };
}

// ─── Card (24h throttle per channel, best-effort) ────────────────────

const lastCardAt = new Map<string, number>();

/** True when the channel may receive the card now (24h throttle). */
export function reploopCardAllowed(
  channelId: string,
  now = Date.now(),
): boolean {
  const last = lastCardAt.get(channelId);
  return last === undefined || now - last > REPLOOP_CARD_TTL_MS;
}

/** Record a DELIVERED card for the throttle (a failed send keeps the slot). */
export function noteReploopCard(channelId: string, now = Date.now()): void {
  lastCardAt.set(channelId, now);
}

/** Test seam: clear the throttle map. */
export function __resetReploopThrottleForTest(): void {
  lastCardAt.clear();
}

/** One UTC stamp for the card (the incident-log shape, no ms when zero). */
function isoUtc(ms: number): string {
  const s = new Date(ms).toISOString();
  return s.endsWith(".000Z") ? `${s.slice(0, -5)}Z` : s;
}

/** The one-line operator card body (machine-first, no fence). */
export function formatReploopCard(v: ReploopVerdict): string {
  return (
    `[rep-loop] ${v.tool} x${v.count} in a row this turn ` +
    `(first ${isoUtc(v.firstMs)}, last ${isoUtc(v.lastMs)}, turn ${v.turnId})` +
    (v.flagged
      ? " -- flagged: record persisted, the turn continues (never a kill)"
      : " -- identical calls in a row; check the run for a stuck loop")
  );
}

// Injectable send leg (unit tests mock it; the inbox/liveness pattern).
type CardSendFn = (
  ch: ChannelConfig,
  text: string,
) => Promise<{ success: boolean; messageId?: string; error?: string }>;
let cardSend: CardSendFn = sendDiscordMessage;

/** Swap the card send leg (tests); null restores the real one. */
export function setReploopCardSend(fn: CardSendFn | null): void {
  cardSend = fn ?? sendDiscordMessage;
}

// ─── Persisted record (the M-flag fact) ──────────────────────────────

export interface ReploopRecord {
  id: string;
  channelId: string;
  turnId: string;
  tool: string;
  count: number;
  firstMs: number;
  lastMs: number;
  recordedAt: string;
}

/** The record file: ~/.pi/agent/reploop/records.json (atomic JSON). */
export function reploopRecordPath(home: string): string {
  return path.join(home, ".pi", "agent", "reploop", "records.json");
}

function isRecord(r: any): r is ReploopRecord {
  return r && typeof r.id === "string" && typeof r.count === "number";
}

/**
 * Persist one record fact (best-effort: a write failure is logged and
 * never breaks turn end). The list is capped (keep the newest).
 */
export function persistReploopRecord(
  rec: ReploopRecord,
  home: string,
): boolean {
  try {
    const file = reploopRecordPath(home);
    let list: ReploopRecord[] = [];
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (data && Array.isArray(data.reploop))
        list = data.reploop.filter(isRecord);
    } catch {
      // missing/corrupt file -> fresh list
    }
    list.push(rec);
    if (list.length > REPLOOP_RECORD_CAP)
      list = list.slice(list.length - REPLOOP_RECORD_CAP);
    atomicWriteJson(file, { reploop: list });
    return true;
  } catch (e) {
    console.error(
      "[reploop] record persist failed:",
      e instanceof Error ? e.message : e,
    );
    return false;
  }
}

/** Read the persisted records (missing/corrupt -> empty list). */
export function loadReploopRecords(home: string): ReploopRecord[] {
  try {
    const data = JSON.parse(fs.readFileSync(reploopRecordPath(home), "utf8"));
    if (!data || !Array.isArray(data.reploop)) return [];
    return data.reploop.filter(isRecord);
  } catch {
    return [];
  }
}

// ─── Turn summary line (the done-frame trailing fold) ────────────────

/**
 * Fold the turn-boundary notes into the done-frame trailing line. The
 * notes (the rep-loop flag, the channel-send dedup count) come FIRST:
 * when the 40-col line clips, the guard signals outrank the decorative
 * usage estimate. No notes = the usage line verbatim (#40 behavior).
 */
export function foldTurnSummary(
  usage: string | null,
  notes: (string | null)[],
): string | null {
  const kept = notes.filter(
    (n): n is string => typeof n === "string" && n !== "",
  );
  if (kept.length === 0) return usage;
  const body = usage?.startsWith("│ ") ? usage.slice(2) : usage;
  return `│ ${[...kept, body].filter(Boolean).join(" · ")}`;
}

// ─── Turn-end entry point ────────────────────────────────────────────

export interface ReploopEnd {
  /** The verdict (null = no streak reached N). */
  verdict: ReploopVerdict | null;
  /** The folded done-frame trailing line (the usage line when no notes). */
  trailing: string | null;
}

/**
 * The agent_end entry point: bank the turn's streaks, read the
 * channel-send dedup count, at M persist the record + flag the turn, at
 * N post the [rep-loop] card (24h throttle per channel, best-effort - a
 * card failure is logged and never breaks turn end), and return the
 * folded trailing line for the done frame. Record + flag, never a kill:
 * nothing here aborts or interrupts the run.
 */
export async function reploopTurnEnd(
  ch: ChannelConfig,
  home: string,
  runStartMs: number,
  usage: string | null,
): Promise<ReploopEnd> {
  const verdict = reploopVerdict(runStartMs);
  reploopResetRun();
  const dedupCount = chsendDedupTurnEnd();
  const trailing = foldTurnSummary(usage, [
    verdict?.flagged ? "rep-loop" : null,
    dedupCount > 0 ? `dedup ${dedupCount}` : null,
  ]);
  if (!verdict) return { verdict: null, trailing };
  if (verdict.flagged)
    persistReploopRecord(
      {
        id: generateStoreId(Date.now()),
        channelId: ch.id,
        turnId: verdict.turnId,
        tool: verdict.tool,
        count: verdict.count,
        firstMs: verdict.firstMs,
        lastMs: verdict.lastMs,
        recordedAt: new Date().toISOString(),
      },
      home,
    );
  if (reploopCardAllowed(ch.id)) {
    try {
      const r = await cardSend(ch, formatReploopCard(verdict));
      if (r.success) noteReploopCard(ch.id);
    } catch (e) {
      console.error(
        "[reploop] card failed:",
        e instanceof Error ? e.message : e,
      );
    }
  }
  return { verdict, trailing };
}
