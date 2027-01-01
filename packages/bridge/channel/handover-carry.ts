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
import { censor } from "./censor";
import { inboundSender, splitDoc, stripPromptFraming } from "./handover";
import { INSTRUCTION_BODY_CAP, type LedgerEntry } from "./instruction-ledger";
import { entryTs } from "./last-sent";
import { parseTranscriptSaid } from "./transcript";
import type { ChannelMessage } from "./types";

export const REQUESTS_TITLE = "Requests and rules (verbatim)";
export const EARLIER_TITLE =
  "Earlier agent messages (from previous handovers, newest first)";

/** Share of the doc limit each section may use. */
const REQUESTS_SHARE = 1 / 4;
const EARLIER_SHARE = 1 / 6;
/** Longest single message in "Earlier agent messages". */
const EARLIER_TEXT_MAX = 1_000;
/** The oldest request of this window is always kept (the job's start). */
const START_WINDOW_MS = 48 * 60 * 60 * 1000;

const INTRO =
  "History, not a to-do list. Do not do an answered request again. Rules in any of them still hold until a person changes them.";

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

interface Request {
  ts: number;
  id: string;
  from: string;
  answered: boolean;
  /** The text is only the start of the message. */
  cut: boolean;
  text: string;
}

const HEAD_RE =
  /^\[(\S+) · msg (\S+) · from (.*?) · (answered|no answer recorded)( · cut)?\]$/;

const requestHead = (r: Request): string =>
  `- [${new Date(r.ts).toISOString()} · msg ${r.id} · from ${r.from} · ${
    r.answered ? "answered" : "no answer recorded"
  }${r.cut ? " · cut" : ""}]`;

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
      answered: m[4] === "answered",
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
  lastFinalTs: number | null,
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
    const ts = known?.ts ?? entryTs(e);
    out.push({
      ts,
      id,
      from: (inboundSender(e) ?? "a person").replace(/[\]\s·]+/g, " ").trim(),
      answered: known
        ? known.ackedTs != null
        : lastFinalTs != null && lastFinalTs > ts,
      cut: false,
      text,
    });
  }
  return out;
}

export interface RequestsInput {
  branchEntries: SessionEntry[];
  /** All ledger entries up to now. */
  ledger: LedgerEntry[];
  priorDoc: string | null;
  sessionId: string;
  sessionFile: string | null;
  /** ts of the last final assistant message, null when none. */
  lastFinalTs: number | null;
  /** The doc's size limit. */
  limit: number;
}

/** Body of the "Requests and rules" section. Always kept: the oldest request
 *  without an answer and the oldest of the last two days. Then newest first
 *  until the budget is used. */
export function renderRequests(input: RequestsInput): string {
  const prior = sectionBody(input.priorDoc, REQUESTS_TITLE);
  const ledger = new Map(input.ledger.map((e) => [e.msgId, e]));
  const old = priorRequests(prior);
  const sessionStart =
    input.branchEntries.map(entryTs).find((t) => t > 0) ??
    Number.POSITIVE_INFINITY;
  // The ledger fills the gap between the previous doc and this session: a
  // message written while a compaction ran may never have become a turn.
  const since = old.length
    ? Math.min(sessionStart, Math.max(...old.map((r) => r.ts)))
    : sessionStart;
  const own = [
    ...input.ledger
      .filter((e) => e.ts >= since)
      .map(
        (e): Request => ({
          ts: e.ts,
          id: e.msgId,
          from: "a person",
          answered: e.ackedTs != null,
          cut: e.body.length >= INSTRUCTION_BODY_CAP,
          text: stripPromptFraming(e.body),
        }),
      ),
    ...branchRequests(input.branchEntries, ledger, input.lastFinalTs),
  ];
  const ownIds = new Set(
    own.filter((r) => r.ts >= sessionStart).map((r) => r.id),
  );

  const byId = new Map<string, Request>();
  for (const r of [...old, ...own]) {
    const had = byId.get(r.id);
    const best = had && !had.cut && r.cut ? had : r;
    byId.set(r.id, {
      ...best,
      answered:
        r.answered || !!had?.answered || ledger.get(r.id)?.ackedTs != null,
    });
  }
  const all = [...byId.values()]
    .filter((r) => r.text)
    .sort((a, b) => b.ts - a.ts);

  const newest = all[0];
  const pins = new Set<Request>();
  const open = all.filter((r) => !r.answered).at(-1);
  if (open) pins.add(open);
  const start = all.filter((r) => r.ts >= newest.ts - START_WINDOW_MS).at(-1);
  if (start) pins.add(start);

  const budget = Math.floor(input.limit * REQUESTS_SHARE) - 800; // intro + marker
  const max = Math.max(200, Math.floor(budget / 3));
  let left = budget;
  const lines: string[] = [];
  let droppedOwn = 0;
  let droppedEarlier = 0;
  for (const r of [...pins, ...all.filter((x) => !pins.has(x))]) {
    const full = indent(censor(r.text));
    const text = headBytes(full, max);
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
  const sameSession = priorSessionId(input.priorDoc) === input.sessionId;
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
    const entry = `- ${indent(censor(text)).trimStart()}`;
    left -= bytes(entry) + 1;
    if (left < 0) {
      dropped = true;
      break;
    }
    out.push(entry);
  }
  return [...(dropped ? ["… older ones dropped"] : []), ...out].join("\n");
}
