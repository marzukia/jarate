/**
 * Handover transcript capture (split from handover.ts for the size gate;
 * #291 — capture through the last completed turn).
 *
 * The transcript is the doc's evidence of the session's state at
 * compaction: pi-prep's kept tail in full + the older span filling the
 * remaining cap, newest first.
 */

import {
  type SessionEntry,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { censor } from "./censor";
import type { HandoverMessage, HandoverPreparation } from "./handover";

export function msgText(m: HandoverMessage | null | undefined): string {
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (typeof b === "string") return b;
        if (b && typeof b === "object" && "text" in b)
          return String((b as { text: unknown }).text ?? "");
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

const MSG_CAP = 4_000;
/** Tool output is the cheapest to get again: cut hard. */
const OUTPUT_CAP = 1_250;
const CALL_CAP = 400;
const TRANSCRIPT_CAP = 60_000;
/** Shares of the cap held for the newest tool calls / outputs, so a talkative
 *  session still shows what it was running. */
const CALL_SHARE = 0.15;
const OUTPUT_SHARE = 0.15;

type Kind = "human" | "said" | "call" | "output";
interface Item {
  kind: Kind;
  line: string;
}

/** Lines that would read as doc or transcript structure get a leading
 *  space, so quoted text can never open a section or pose as a speaker. */
const STRUCTURE_RE =
  /^(?=## |HUMAN: |\[(?:assistant|tool|call|user)\] |…|<\/?(?:read|modified)-files>)/gm;
export const inert = (s: string): string =>
  s.replace(/\r\n?|\u2028|\u2029/g, "\n").replace(STRUCTURE_RE, " ");

/**
 * Serialize the transcript for the doc. Layout (RCA F2, #291): pi-prep's
 * KEPT TAIL first (the restart drops it from pi's context, so the doc is its
 * only copy), then the older span, each chronological.
 *
 * What fits is chosen by worth, not only by age: the last human line always,
 * then a small share of the newest tool calls and outputs, then everything
 * people and the agent SAID, newest first, then more calls and outputs.
 * Every gap gets a marker; a capture boundary inside a turn too.
 */
export function serializeTranscript(
  p: HandoverPreparation,
  keptTail: HandoverMessage[] = [],
  cap: number = TRANSCRIPT_CAP,
): string {
  const spanItems = [
    ...(p.messagesToSummarize ?? []),
    ...(p.turnPrefixMessages ?? []),
  ].flatMap(transcriptItems);
  const items = [...spanItems, ...keptTail.flatMap(transcriptItems)];
  const spanLen = spanItems.length;
  const anchor = items.map((x) => x.kind).lastIndexOf("human");

  const kept = new Set<number>();
  let total = 0;
  const fill = (kinds: Kind[], max: number): void => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (kept.has(i) || !kinds.includes(items[i].kind)) continue;
      const cost = items[i].line.length + 1;
      if (total + cost > max) return;
      total += cost;
      kept.add(i);
    }
  };
  if (anchor >= 0) {
    if (items[anchor].line.length > cap / 4)
      items[anchor].line = `${items[anchor].line.slice(0, cap / 4)}…`;
    total += items[anchor].line.length + 1;
    kept.add(anchor);
  }
  fill(["call"], total + cap * CALL_SHARE);
  fill(["output"], total + cap * OUTPUT_SHARE);
  fill(["human", "said"], cap);
  fill(["call"], cap);
  fill(["output"], cap);

  // The last turn (anchor + everything after it) has one marker for its
  // gaps; before it, lost words and lost tool lines are told apart.
  const dropped = (from: number, to: number, kinds?: Kind[]): number => {
    let n = 0;
    for (let i = from; i < to; i++)
      if (!kept.has(i) && (!kinds || kinds.includes(items[i].kind))) n++;
    return n;
  };
  const turnStart = anchor >= 0 ? anchor : items.length;
  const midTurn = dropped(turnStart, items.length);
  const midTurnLine = `…[mid-turn truncated: ${midTurn} entries dropped from the middle of the last turn]`;
  const toolsLost = (from: number, to: number): string[] => {
    const n = dropped(from, to, ["call", "output"]);
    return n > 0 ? [`…[${n} older tool calls and outputs left out]`] : [];
  };
  const lines = (from: number, to: number): string[] =>
    items
      .slice(from, to)
      .flatMap((x, i) => (kept.has(from + i) ? [x.line] : []));

  const out: string[] = [];
  const tail = lines(spanLen, items.length);
  if (tail.length > 0) {
    const preEnd = Math.max(spanLen, turnStart);
    const lost = dropped(spanLen, preEnd, ["human", "said"]);
    if (lost > 0)
      out.push(`…[kept tail truncated: ${lost} oldest kept entries dropped]`);
    out.push(...toolsLost(spanLen, preEnd));
    if (midTurn > 0 && anchor >= spanLen) out.push(midTurnLine);
    out.push(...tail);
  }
  const span = lines(0, spanLen);
  if (span.length > 0) {
    if (tail.length > 0) {
      if (p.isSplitTurn)
        out.push(
          "…[mid-turn at compact: the capture boundary splits the last turn - its user turn is in the older span below, its continuation in the kept tail above]",
        );
      out.push(OLDER_SPAN);
    }
    const preEnd = Math.min(spanLen, turnStart);
    if (dropped(0, preEnd, ["human", "said"]) > 0)
      out.push("…[transcript truncated]");
    out.push(...toolsLost(0, preEnd));
    if (midTurn > 0 && anchor >= 0 && anchor < spanLen) out.push(midTurnLine);
    out.push(...span);
  }
  return out.join("\n");
}

const OLDER_SPAN = "…[older span]";

const cut = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, max)}\n…[truncated]` : s;

/** An inbound's channel-ctx block is a fixed prompt of about 2,000
 *  characters: only the sender and the message id are worth keeping. */
function dropFraming(s: string): string {
  return s
    .replace(/<todo-board>[\s\S]*?<\/todo-board>\s*/g, "")
    .replace(/<channel-ctx[\s\S]*?<\/channel-ctx>\s*/g, (block) => {
      const attrs = block.split("\n", 1)[0];
      const from = attrs.match(/\b(?:sender|from)="([^"]*)"/)?.[1];
      const id = attrs.match(/\bmsgId="([^"]*)"/)?.[1];
      return `(from ${from ?? "unknown"}${id ? `, msg ${id}` : ""}) `;
    });
}

// NAME_PASSWORD=x, X_TOKEN="x y", DB_SECRET='x'. The censor's own rule needs
// the bare word (`password=`). The part before the word is not matched, so a
// long run of letters costs nothing.
const SECRET_NAME =
  /((?:PASSWORD|PASSWD|PASSPHRASE|_PASS|_PWD|TOKEN|SECRET|CREDENTIALS?|(?:API|ACCESS|SECRET|PRIVATE|AUTH|ENCRYPTION)_?KEY)(?:_?\d+)?)/
    .source;
/** In a URL the value ends at the next parameter. */
const URL_PARAM_RE = new RegExp(
  `(?<=[?&][\\w.-]{0,64})${SECRET_NAME}(=)[^\\s&#"']+`,
  "gi",
);
/** $(command), $OTHER and ${OTHER} name a secret, they do not show it. */
const REFERENCE =
  /(?:\\?")?\$\(|\$(?:[A-Za-z_]\w*|\{\w+\})(?=[\s;&|)"'\\]|$)|(?<q>\\?")\$(?:[A-Za-z_]\w*|\{\w+\})\k<q>/
    .source;
/** A value never goes past its line, also when its quote is not closed. */
const ASSIGNED_RE = new RegExp(
  `${SECRET_NAME}([ \\t]*=(?!=)[ \\t]*)(?!\\[REDACTED|${REFERENCE})${
    /(?:\\"(?:(?!\\")[^\n])*\\"|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|["'][^\n]*|\S+)/
      .source
  }`,
  "gi",
);

/** The egress censor plus values assigned to a secret-looking name. For text
 *  the handover doc did not hold before: commands and carried messages. */
export const maskSecrets = (s: string): string =>
  // Line by line first: the censor's rule for `password="` runs to the next
  // quote, even lines further down. Registered secrets go before the mask,
  // which could cut one in two.
  censor(
    s
      .split("\n")
      .map((line) => censor(line))
      .join("\n")
      .replace(URL_PARAM_RE, "$1$2[REDACTED:kv]")
      .replace(ASSIGNED_RE, "$1$2[REDACTED:kv]"),
  );

/** A tool call as `name: input`. The input can hold a token the chat never
 *  showed, so it goes through the same censor as a posted tool line. */
function callText(b: { name?: unknown; arguments?: unknown }): string {
  const a = (b.arguments ?? {}) as Record<string, unknown>;
  const input = typeof a.command === "string" ? a.command : JSON.stringify(a);
  // a whole file can be in there; what is cut here is far behind CALL_CAP
  const text = maskSecrets(
    `${String(b.name ?? "tool")}: ${input.slice(0, CALL_CAP * 50)}`,
  );
  return text.length > CALL_CAP ? `${text.slice(0, CALL_CAP)}…` : text;
}

/** Transcript lines of one message: `[role] body`, per-message capped. Human
 *  turns (the user role) carry the stable `HUMAN: ` prefix (#380 I4: the size
 *  guard's condense never drops a HUMAN line). An assistant message gives its
 *  text and one `[call]` line per tool call. */
function transcriptItems(m: HandoverMessage | null | undefined): Item[] {
  const text = msgText(m).trim();
  const out: Item[] = [];
  const add = (kind: Kind, prefix: string, body: string): void => {
    if (body) out.push({ kind, line: `${prefix} ${body}` });
  };
  if (m?.role === "assistant") {
    add("said", "[assistant]", saidText(text));
    for (const b of Array.isArray(m.content) ? m.content : [])
      if (b?.type === "toolCall") add("call", "[call]", inert(callText(b)));
  } else if (m?.role === "toolResult")
    add("output", "[tool]", cut(inert(text), OUTPUT_CAP));
  else
    add(
      "human",
      "HUMAN: [user]",
      cut(inert(dropFraming(text).trim()), MSG_CAP),
    );
  return out;
}

const saidText = (text: string): string => cut(inert(text), MSG_CAP);

/** The agent's own texts as the transcript prints them, in order. */
export const saidTexts = (messages: HandoverMessage[]): string[] =>
  messages
    .filter((m) => m?.role === "assistant")
    .map((m) => saidText(msgText(m).trim()))
    .filter(Boolean);

/** Read the agent's texts back out of a printed transcript, oldest first. */
export function parseTranscriptSaid(body: string): string[] {
  const parts: string[][] = [[], []]; // kept tail (newer), older span
  let part = parts[0];
  let open = false;
  for (const line of body.split("\n")) {
    if (line === OLDER_SPAN) part = parts[1];
    if (line.startsWith("[assistant] ")) {
      part.push(line.slice("[assistant] ".length));
      open = true;
    } else if (line === "…[truncated]") {
      if (open) part[part.length - 1] += `\n${line}`;
    } else if (/^(?:HUMAN: |\[(?:tool|call)\] |…)/.test(line)) open = false;
    else if (open) part[part.length - 1] += `\n${line}`;
  }
  return [...parts[1], ...parts[0]];
}

/**
 * pi-prep's KEPT TAIL as context messages (RCA F2): the branch entries at/
 * after preparation.firstKeptEntryId — the newest work pi keeps in context
 * across the compaction. The restart still drops it (pi boots from the LLM
 * summary, not the tail), so the handover doc carries it in full. Returns
 * [] when the id is not on the branch (safe: span-only doc).
 */
export function keptTailMessages(
  preparation: HandoverPreparation,
  branchEntries: SessionEntry[],
): HandoverMessage[] {
  if (branchEntries.length === 0) return [];
  const idx = branchEntries.findIndex(
    (e) => e.id === preparation.firstKeptEntryId,
  );
  if (idx < 0) return [];
  const out: HandoverMessage[] = [];
  for (let i = idx; i < branchEntries.length; i++) {
    for (const m of sessionEntryToContextMessages(branchEntries[i])) {
      out.push(m as HandoverMessage);
    }
  }
  return out;
}
