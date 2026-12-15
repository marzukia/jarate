/**
 * Un-armed promise tripwire (hall-monitor issue #1056, the 2026-12-08
 * jimmy 5h-dormancy incident, op ruling: "Not defect closed").
 *
 * A run that backgrounds a job (nohup, bare &, disown, screen/tmux -d,
 * systemd-run, ssh -f) and neither (a) schedules a wake during the run (a
 * row in the tasks/sleep stores with createdAt inside the run window) nor
 * (b) files work that owns a native callback (POST to the control-plane
 * dispatch/plan endpoints) leaves a promise that nothing can fire. This
 * module is the deterministic half: a marker scan over the run's raw bash
 * commands + a deployed-wake check against the durable stores. No inference
 * in the enforcement path.
 *
 * Markers are deliberately over-eager (a false-positive marker only
 * triggers the cheap arm check; a false-negative is the defect this
 * tripwire exists to close). The store is per-home with one pi process per
 * home (single-writer assumption); a fleet-pool run sharing the home can
 * write a row inside the window and suppress a true hit - suppression
 * direction, documented, pinned by test.
 */

import { loadWakes, scheduleWake } from "./sleep";
import { loadTasks } from "./tasks";
import type { ChannelConfig } from "./types";
import { sendDiscordWakeMessage } from "./wake-egress";

/** One matched background-job marker. */
export interface BgMarker {
  name: string;
}

const TOKEN_PATTERNS: [string, RegExp][] = [
  ["nohup", /\bnohup\b/],
  ["disown", /\bdisown\b/],
  ["screen-dm", /\bscreen\b(?=[^\n|;&]*-[a-z]*d)(?=[^\n|;&]*-[a-z]*m)/],
  ["tmux-d", /\btmux\s+(?:new-session|new)\b[^\n|;&]*\s-d(?:\s|$)/],
  ["systemd-run", /\bsystemd-run\b/],
  ["ssh-f", /\bssh\s+(?:-\S+\s+)*-f\b/],
];

/**
 * True when a line carries a bare background `&`: NOT followed by `&` (&&),
 * `>` (&>) or a digit (fd refs like 2>&1). Bash backgrounds on an unquoted
 * `&` regardless of what precedes it (cmd&, curl url?a=1&b=2), so no
 * lookbehind - only the following char is the discriminator.
 */
function hasBgAmp(cmd: string): boolean {
  const re = /(^|[^&])&(?![&>])(?!\d)/;
  return cmd.split(/\r?\n/).some((line) => re.test(line));
}

/** All background markers present in one raw bash command (deduped). */
export function bgJobMarkers(cmd: string): BgMarker[] {
  const names = new Set<string>();
  for (const [name, re] of TOKEN_PATTERNS) if (re.test(cmd)) names.add(name);
  if (hasBgAmp(cmd)) names.add("bg-&");
  return [...names].map((name) => ({ name }));
}

const CP_HOST = /100\.95\.144\.25(:8001|\/)/;
const POST_VERB =
  /(?:-X\s*["']?(?:POST|PUT)|--request\s*=?["']?(?:POST|PUT)|\s-d\b|\s--data(?:[= ]|$)|\s--data-[A-Za-z]+\s)/;
const FILE_PATH = /\/api\/(?:fleet\/dispatch|vault\/plans)/;

/**
 * Native-callback justify, anchored (review fix): the command must be an
 * HTTP post (curl/wget with a POST verb or data flag) to the control-plane
 * host on the dispatch/plan paths. GET-polling an existing plan, an echo
 * that mentions the path, or the same path on another host do not justify.
 */
export function nativelyArmed(cmd: string): boolean {
  return (
    /\b(?:curl|wget)\b/.test(cmd) &&
    CP_HOST.test(cmd) &&
    POST_VERB.test(cmd) &&
    FILE_PATH.test(cmd)
  );
}

/**
 * Deployed-wake check: a wake actually landed in the durable stores during
 * the run (createdAt inside [sinceMs - 5s, now]). Reading the store - not
 * the transcript - is the "actually deployed" half: a task/sleep tool call
 * that errored never wrote a row and does not count.
 */
export function wakesDeployedSince(home: string, sinceMs: number): boolean {
  const floor = sinceMs - 5_000;
  for (const t of loadTasks(home)) if (t.createdAt >= floor) return true;
  for (const w of loadWakes(home)) if (w.createdAt >= floor) return true;
  return false;
}

export interface UnarmedVerdict {
  hit: boolean;
  markers: string[];
  nativelyArmed: boolean;
  wakeArmed: boolean;
}

/** The turn-end check: markers present, no native callback, no deployed wake. */
export function checkUnarmedTurn(opts: {
  cmds: string[];
  home: string;
  runStartMs: number;
}): UnarmedVerdict {
  const markers = new Set<string>();
  let native = false;
  for (const c of opts.cmds) {
    for (const m of bgJobMarkers(c)) markers.add(m.name);
    if (nativelyArmed(c)) native = true;
  }
  const wakeArmed =
    markers.size > 0 && wakesDeployedSince(opts.home, opts.runStartMs);
  return {
    hit: markers.size > 0 && !native && !wakeArmed,
    markers: [...markers],
    nativelyArmed: native,
    wakeArmed,
  };
}

// ─── Run-scoped command collection (module state, one process per home) ────

let cmdsThisRun: string[] = [];

/** Collect one tool call (bash commands only). Called from the bridge tool event. */
export function unarmedNote(toolName: string, input: unknown): void {
  if (
    toolName === "bash" &&
    input &&
    typeof (input as { command?: unknown }).command === "string"
  )
    cmdsThisRun.push((input as { command: string }).command);
}

/** Clear the run's collected commands (run end / reset). */
export function unarmedResetRun(): void {
  cmdsThisRun = [];
}

// ─── Card throttle (one card per agent per day, honest on send failure) ───

const CARD_TTL_MS = 24 * 60 * 60 * 1000;
const lastCardAt = new Map<string, number>();

/**
 * Auto-wake backstop interval (op 2026-12-15: "Jimmy was stuck waiting
 * on nothing though is there no way around that"). The card only fires
 * a turn; the promise is revisited deterministically by a re-check wake
 * scheduled THIS far out when the card is DELIVERED. Named so it is
 * tunable. Bounded by the 24h card throttle: one auto-wake per
 * delivered card, never more.
 */
export const AUTO_WAKE_AFTER_MS = 15 * 60 * 1000;

/** The re-check wake note (machine-first, names the origin turn). */
export function autoWakeNote(runStartMs: number): string {
  return (
    "unarmed recheck: the bg job from the " +
    new Date(runStartMs).toISOString() +
    " turn has no armed wake - collect it or arm one " +
    "(the [unarmed-turn] card class)"
  );
}

/** True when the agent (home) may receive the card now (24h throttle). */
export function unarmedCardAllowed(home: string, now = Date.now()): boolean {
  const last = lastCardAt.get(home);
  return last === undefined || now - last > CARD_TTL_MS;
}

/** Record a DELIVERED card for the throttle (a failed send keeps the slot). */
export function noteUnarmedCard(home: string, now = Date.now()): void {
  lastCardAt.set(home, now);
}

/** Test seam: clear the throttle map. */
export function __resetUnarmedThrottleForTest(): void {
  lastCardAt.clear();
}

/** The one-line operator card body (machine-first, no fence). */
export function formatUnarmedCard(v: UnarmedVerdict): string {
  return (
    `[unarmed-turn] bg job this turn (${v.markers.join(", ")}), no scheduled ` +
    "wake, no native callback — the follow-up has nothing to fire it. " +
    "Arm a task/sleep before ending the turn."
  );
}

/**
 * The agent_end entry point: evaluate the collected commands, deliver the
 * card through the channel's WEBHOOK lane when the verdict hits (the
 * machine-wake lane, isBgWebhook - a webhook post starts a new turn; a
 * plain bot post is the agent's own voice and the inbound path skips it
 * as self, so the card would be inert), throttled per home, best effort
 * (a card failure is logged and never breaks run end), then reset the run
 * state. A delivered card is the only thing that burns the throttle
 * slot AND schedules the auto-wake backstop (a deterministic re-check
 * at now + AUTO_WAKE_AFTER_MS, so the promise is revisited even if the
 * woken agent does not act on the card); a failed wake post keeps it
 * and schedules no wake (the failed-send class - nothing was delivered,
 * so nothing owes a re-check). No fallback to the bot post (the op
 * order - the agent's own post is the thing that does not work).
 */
export async function unarmedTurnEnd(
  ch: ChannelConfig,
  home: string,
  runStartMs: number,
): Promise<void> {
  const cmds = cmdsThisRun;
  cmdsThisRun = [];
  if (cmds.length === 0) return;
  try {
    const v = checkUnarmedTurn({ cmds, home, runStartMs });
    if (!v.hit || !unarmedCardAllowed(home)) return;
    const r = await sendDiscordWakeMessage(ch, formatUnarmedCard(v));
    if (r.success) {
      noteUnarmedCard(home);
      // Deterministic backstop (no inference: one scheduleWake call on
      // the delivered-card seam). The 24h card throttle bounds the wake
      // rate: one auto-wake per delivered card, never more.
      const now = Date.now();
      scheduleWake({
        channelId: ch.id,
        channelName: ch.name,
        wakeAt: now + AUTO_WAKE_AFTER_MS,
        note: autoWakeNote(runStartMs),
        home,
        now,
      });
    }
  } catch (e) {
    console.error("[unarmed] card failed:", e instanceof Error ? e.message : e);
  }
}
