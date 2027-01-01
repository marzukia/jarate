/**
 * What the handover doc carries from one compaction to the next. The
 * transcript only covers the newest work, so after the second compaction
 * the request, its rules and the early decisions were gone.
 *
 *   Requests and rules (verbatim)  what people wrote, word for word
 *   Earlier agent messages         what the agent said before the transcript
 *
 * Sources: this session's branch, the instruction ledger, and the same two
 * sections of the previous doc. Deterministic, no model call. Each section
 * has its own budget, so the size guard never has to cut the requests.
 *
 * Format: `- ` starts an entry, the lines of its text are indented by two
 * spaces. No text can therefore start a doc section or a new entry, and the
 * next handover can read the section back.
 */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { inboundSender, splitDoc, stripPromptFraming } from "./handover";
import { INSTRUCTION_BODY_CAP, type LedgerEntry } from "./instruction-ledger";
import { entryTs, postedText } from "./last-sent";
import { maskSecrets, parseTranscriptSaid } from "./transcript";
import type { ChannelMessage } from "./types";

export const REQUESTS_TITLE = "Requests and rules (verbatim)";
export const EARLIER_TITLE =
  "Earlier agent messages (from previous handovers, newest first)";

/** Share of the doc limit each section may use. */
const REQUESTS_SHARE = 1 / 4;
const EARLIER_SHARE = 1 / 6;
/** Longest single message in "Earlier agent messages". */
const EARLIER_TEXT_MAX = 1_000;
/** The oldest request of this window is always kept (the job's start). Also
 *  how far back the ledger is read when no previous doc carries requests. */
const START_WINDOW_MS = 48 * 60 * 60 * 1000;

const INTRO =
  'History, not a to-do list: do not start a replied request again. "replied" only means that a reply was posted after it, not that the work is finished: check State and the newest messages. "reply unknown" means that this session never saw it: it may be done or withdrawn. If it still waits, it will be delivered again, so do not start it from here. Rules in any of them still hold until a person changes them.';

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

const indent = (s: string): string =>
  s
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .split("\n")
    .map((l) => (l ? `  ${l}` : ""))
    .join("\n");

const unindent = (lines: string[]): string =>
  lines.map((l) => l.replace(/^ {1,2}/, "")).join("\n");

/** First part of `s` that fits `max` bytes. */
function headBytes(s: string, max: number): string {
  let out = s.slice(0, Math.max(0, max));
  while (bytes(out) > max) out = out.slice(0, Math.floor(out.length * 0.9));
  return out;
}

/** Split a section body into its `- ` entries: head line + text lines. */
function entriesOf(body: string): Array<{ head: string; text: string }> {
  const out: Array<{ head: string; lines: string[] }> = [];
  for (const line of body.split("\n")) {
    if (line.startsWith("- ")) out.push({ head: line.slice(2), lines: [] });
    else out.at(-1)?.lines.push(line);
  }
  return out.map((e) => ({ head: e.head, text: unindent(e.lines) }));
}

const sectionBody = (doc: string | null, title: string): string | null =>
  doc == null
    ? null
    : (splitDoc(doc).sections.find((s) => s.title === title)?.body ?? null);

// ─── Requests ───────────────────────────────────────────────────────────────

/** Session-entry mark for a message a person wrote. The ledger knows typed
 *  messages; a voice note has no text there and needs this mark. */
export function personFlag(m?: ChannelMessage): { person?: true } {
  return m && !m.fromWebhook && m.from.toLowerCase() !== "beepy"
    ? { person: true }
    : {};
}

/** "reply unknown": only the ledger knows the message. It may wait in the
 *  queue, or be dropped by /stop, /reset or /undo. */
type Reply = "replied" | "no reply recorded" | "reply unknown";

interface Request {
  ts: number;
  id: string;
  from: string;
  reply: Reply;
  /** The text is only the start of the message. */
  cut: boolean;
  text: string;
}

const HEAD_RE =
  /^\[(\S+) · msg (\S+) · from (.*?) · (replied|no reply recorded|reply unknown)( · cut)?\]$/;

const requestHead = (r: Request): string =>
  `- [${new Date(r.ts).toISOString()} · msg ${r.id} · from ${r.from} · ${r.reply}${
    r.cut ? " · cut" : ""
  }]`;

function priorRequests(body: string | null): Request[] {
  const out: Request[] = [];
  for (const e of entriesOf(body ?? "")) {
    const m = e.head.match(HEAD_RE);
    const ts = m ? Date.parse(m[1]) : Number.NaN;
    if (!m || !Number.isFinite(ts)) continue;
    out.push({
      ts,
      id: m[2],
      from: m[3],
      reply: m[4] as Reply,
      cut: m[5] != null,
      text: e.text.trim(),
    });
  }
  return out;
}

const CANCEL_NOTE_RE =
  /\n\n\(this message cancelled your pending sleep wakes: [^\n]*\)$/;

/** Messages people wrote in this session. A channel-inbound entry alone is
 *  no proof: wakes, webhook posts and other agents use the same type. */
function branchRequests(
  branch: SessionEntry[],
  ledger: Map<string, LedgerEntry>,
): Request[] {
  const out: Request[] = [];
  for (const e of branch) {
    if (e.type !== "custom_message" || e.customType !== "channel-inbound")
      continue;
    const d = (e.details ?? {}) as {
      messageId?: unknown;
      person?: unknown;
      body?: unknown;
    };
    const id = typeof d.messageId === "string" ? d.messageId : "";
    const known = ledger.get(id);
    if (!id || (!known && d.person !== true)) continue;
    const body = typeof d.body === "string" ? d.body : (known?.body ?? "");
    const text = stripPromptFraming(body.replace(CANCEL_NOTE_RE, ""));
    if (!text) continue;
    out.push({
      ts: known?.ts ?? entryTs(e),
      id,
      from: (inboundSender(e) ?? "a person")
        .replace(/[\]\s·]+/g, " ")
        .trim()
        .slice(0, 80),
      reply: "no reply recorded",
      cut: false,
      text,
    });
  }
  return out;
}

/** Who got a reply, by place in the branch. The ledger's ack cannot tell: any
 *  final acks every earlier message by time, also one that still waits in the
 *  queue. A queued message gets its place when the agent receives it. */
function replyState(
  branch: SessionEntry[],
  sameSession: boolean,
): { of: (id: string) => Reply | null; sincePriorDoc: boolean } {
  const place = new Map<string, number>();
  let lastReply = -1;
  let priorDocAt = -1;
  branch.forEach((e, i) => {
    if (postedText(e) != null) lastReply = i;
    else if (e.type === "compaction" && sameSession) priorDocAt = i;
    else if (
      e.type === "custom_message" &&
      e.customType === "channel-inbound"
    ) {
      const d = (e.details ?? {}) as Record<string, unknown>;
      const ids = Array.isArray(d.messageIds) ? d.messageIds : [];
      for (const id of [d.messageId, ...ids])
        if (typeof id === "string") place.set(id, i);
    }
  });
  return {
    of: (id) => {
      const at = place.get(id);
      if (at == null) return null;
      return lastReply > at ? "replied" : "no reply recorded";
    },
    sincePriorDoc: lastReply > priorDocAt,
  };
}

export interface RequestsInput {
  branchEntries: SessionEntry[];
  /** All ledger entries up to now. */
  ledger: LedgerEntry[];
  priorDoc: string | null;
  sessionId: string;
  sessionFile: string | null;
  /** ms epoch of this handover. */
  now: number;
  /** The doc's size limit. */
  limit: number;
}

/** Body of the "Requests and rules" section. Always kept: the newest request,
 *  the oldest without a reply and the oldest of the last two days. Then newest
 *  first until the budget is used. */
export function renderRequests(input: RequestsInput): string {
  const prior = sectionBody(input.priorDoc, REQUESTS_TITLE);
  const ledger = new Map(input.ledger.map((e) => [e.msgId, e]));
  const { now } = input;
  const sameSession = priorSessionId(input.priorDoc) === input.sessionId;
  // A broken time (a date far off cannot even be printed) counts as now.
  const valid = (t: number): boolean => t > 0 && t <= now;
  const timed = (r: Request): Request => (valid(r.ts) ? r : { ...r, ts: now });
  const old = priorRequests(prior).map(timed);
  const sessionStart = input.branchEntries.map(entryTs).find(valid) ?? now;
  // The ledger fills the gap between the previous doc and this session: a
  // message written while a compaction ran may never have become a turn.
  // Without carried requests (a doc from before this section) it gives the
  // last two days.
  const since = Math.min(
    sessionStart,
    old.length ? Math.max(...old.map((r) => r.ts)) : now - START_WINDOW_MS,
  );
  const own = [
    ...input.ledger
      .filter((e) => e.ts >= since)
      .map(
        (e): Request => ({
          ts: e.ts,
          id: e.msgId,
          from: "a person",
          // An ack from before this session: the session that got the message
          // had ended (a /reset writes no doc). A later ack proves nothing.
          reply:
            e.ackedTs != null && e.ackedTs < sessionStart
              ? "replied"
              : "reply unknown",
          cut: e.body.length >= INSTRUCTION_BODY_CAP,
          text: stripPromptFraming(e.body),
        }),
      ),
    ...branchRequests(input.branchEntries, ledger).map(timed),
  ];
  const ownIds = new Set(
    own.filter((r) => r.ts >= sessionStart).map((r) => r.id),
  );

  // Carried from an earlier session: a reply in this one came after it.
  const replies = replyState(input.branchEntries, sameSession);
  for (const r of old)
    if (r.ts < sessionStart && replies.sincePriorDoc) r.reply = "replied";
  const byId = new Map<string, Request>();
  for (const r of [...old, ...own]) {
    const had = byId.get(r.id);
    const best = had && !had.cut && r.cut ? had : r;
    byId.set(r.id, {
      ...best,
      reply: replies.of(r.id) ?? had?.reply ?? r.reply,
    });
  }
  const all = [...byId.values()]
    .filter((r) => r.text)
    .sort((a, b) => b.ts - a.ts);

  const newest = all[0];
  const pins = new Set<Request>();
  if (newest) pins.add(newest);
  const open = all.filter((r) => r.reply !== "replied").at(-1);
  if (open) pins.add(open);
  const start = all.filter((r) => r.ts >= newest.ts - START_WINDOW_MS).at(-1);
  if (start) pins.add(start);

  const budget = Math.floor(input.limit * REQUESTS_SHARE) - 1_100; // intro + marker
  let left = budget;
  const lines: string[] = [];
  let droppedOwn = 0;
  let droppedEarlier = 0;
  for (const r of [...pins, ...all.filter((x) => !pins.has(x))]) {
    const full = indent(maskSecrets(r.text));
    // a third each, head line included: the three pins always fit
    const head = bytes(requestHead({ ...r, cut: true })) + 2;
    const text = headBytes(full, Math.max(200, Math.floor(budget / 3) - head));
    const block = `${requestHead({ ...r, cut: r.cut || text !== full })}\n${text}`;
    const cost = bytes(block) + 1;
    if (!pins.has(r) && cost > left) {
      if (ownIds.has(r.id)) droppedOwn++;
      else droppedEarlier++;
      continue;
    }
    left -= cost;
    lines.push(block);
  }

  // Left-out counts add up over the sessions; within one session the branch
  // still has every message, so only the earlier part is carried.
  const m = prior?.match(LEFT_OUT_RE);
  const earlier =
    droppedEarlier +
    Number(m?.[2] ?? 0) +
    (sameSession ? 0 : Number(m?.[1] ?? 0));
  const before = sameSession
    ? prior?.match(BEFORE_RE)?.[1]
    : input.priorDoc?.match(/^- session: (\S+\.jsonl)/m)?.[1];
  const out = [INTRO];
  if (droppedOwn + earlier > 0)
    out.push(
      `… left out to save space: ${droppedOwn} from this session, ${earlier} from earlier ones`,
    );
  out.push(
    `Full text: ${input.sessionFile ?? "unknown"} (a restart adds .reset-<number> to the name)`,
  );
  if (before) out.push(`Session before that: ${before}`);
  return [...out, ...(lines.length ? lines : ["(none)"])].join("\n");
}

const LEFT_OUT_RE =
  /^… left out to save space: (\d+) from this session, (\d+) from earlier ones$/m;
const BEFORE_RE = /^Session before that: (\S+)$/m;
const priorSessionId = (doc: string | null): string | null =>
  doc?.match(/^# Handover - .*? · session (\S+) · /)?.[1] ?? null;

// ─── Earlier agent messages ─────────────────────────────────────────────────

/** Body of "Earlier agent messages": the agent's texts of the previous doc
 *  (its transcript + its own earlier messages) that the new transcript does
 *  not cover. Newest first, the oldest are dropped. "" when there are none.
 *  A doc from before this section existed carries nothing: its transcript
 *  does not separate the agent's text from quoted tool output. */
export function renderEarlier(
  priorDoc: string | null,
  current: string[],
  limit: number,
): string {
  if (priorDoc == null || sectionBody(priorDoc, REQUESTS_TITLE) == null)
    return "";
  const transcript = splitDoc(priorDoc).sections.find((s) =>
    s.title.startsWith("Transcript ("),
  );
  const old = entriesOf(sectionBody(priorDoc, EARLIER_TITLE) ?? "").map((e) =>
    `${e.head}\n${e.text}`.trim(),
  );
  const seen = new Set(current);
  let left = Math.floor(limit * EARLIER_SHARE);
  let dropped = /^… older ones dropped$/m.test(
    sectionBody(priorDoc, EARLIER_TITLE) ?? "",
  );
  const out: string[] = [];
  for (const t of [
    ...parseTranscriptSaid(transcript?.body ?? "").reverse(),
    ...old,
  ]) {
    if (!t || seen.has(t)) continue;
    seen.add(t);
    const text =
      t.length > EARLIER_TEXT_MAX ? `${t.slice(0, EARLIER_TEXT_MAX)}…` : t;
    const entry = `- ${indent(maskSecrets(text)).trimStart()}`;
    left -= bytes(entry) + 1;
    if (left < 0) {
      dropped = true;
      break;
    }
    out.push(entry);
  }
  return [...(dropped ? ["… older ones dropped"] : []), ...out].join("\n");
}
