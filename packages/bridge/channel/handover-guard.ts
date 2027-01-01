/**
 * The handover doc's size guard (split from handover.ts for the size gate):
 * condense the prose and the transcript, then cut what is still too long.
 */
import {
  assembleDoc,
  type DocSection,
  estTokens,
  HANDOFF_DEFAULTS,
  splitDoc,
} from "./handover";

/** Never condensed: the sections that must survive any size cut. */
const GUARD_PROTECTED = [
  "In-flight",
  "References",
  "Gotchas",
  "State (machine)",
  "Operator instructions",
  "Requests and rules",
  "user asks",
  "sent message",
];
/** Condense order: retired/cheap-to-lose content first. Transcript is LAST
 *  (B2, polish sweep): it is the raw conversation content, not prose
 *  metadata - only the actual exchange gets condensed, and only after
 *  every LLM section is already at its 40% floor. */
const GUARD_CONDENSE_ORDER = [
  "Done",
  "Open follow-ups",
  "Blockers",
  "Decisions & Rationale",
  "Mission",
  "Transcript",
];

const CONDENSE_MARKER = "… (condensed by size guard)";

// #380 (I4): human turn lines carry a stable "HUMAN:" role prefix
// (transcript.ts formatTranscriptLine). The size cut NEVER drops a human
// line: the cut applies to non-human lines only; a human line that alone
// exceeds the budget is TRUNCATED (the 200-char head rule), not dropped.
const HUMAN_LINE_PREFIX = "HUMAN: ";

// #306: the Transcript section is current-state-first (transcript.ts:
// serializeTranscript renders the newest span at the top and the oldest
// task framing at the bottom) — keep BOTH ends and condense the middle.
// Head lines are truncated (newest work, cheap to summarize); tail lines
// are kept whole (the active-task framing must survive). Repeated passes
// converge: an existing marker is stripped before re-cutting, and a
// 2-content-line body is the fixed point (idempotent).
export function condenseBody(body: string): string {
  const lines = body.split("\n");
  if (lines.length <= 2) return body;
  const content = lines.filter((l) => l !== CONDENSE_MARKER);
  if (content.length <= 2) return body;
  const human = content.filter((l) => l.startsWith(HUMAN_LINE_PREFIX));
  const rest = content.filter((l) => !l.startsWith(HUMAN_LINE_PREFIX));
  const trunc = (l: string) => (l.length > 200 ? `${l.slice(0, 197)}...` : l);
  const keep = Math.max(2, Math.floor(rest.length * 0.4));
  const headKeep = Math.max(1, Math.floor(keep / 2));
  const tailKeep = Math.max(0, keep - headKeep);
  if (headKeep + tailKeep >= rest.length) {
    // Nothing to cut among the non-human lines: human lines stay whole
    // (the truncation applies only when a cut actually happens).
    return body;
  }
  const head = rest.slice(0, headKeep).map(trunc);
  const tail = tailKeep > 0 ? rest.slice(-tailKeep) : [];
  // #380: human lines are never dropped — kept (truncated to the 200-char
  // cap when alone over budget) between the marker and the tail.
  return [...head, CONDENSE_MARKER, ...human.map(trunc), ...tail].join("\n");
}

/** Cap the doc at maxTokens (default 12k). Deterministic sections and the
 *  protected prose sections are never touched first: condense
 *  Done → Follow-ups → Blockers → Decisions → Mission, one section per
 *  pass until under budget. Idempotent under repeated passes. */
export function sizeGuard(
  doc: string,
  maxTokens: number = HANDOFF_DEFAULTS.sizeGuardTokens,
): string {
  if (estTokens(doc) <= maxTokens) return doc;
  const parts = splitDoc(doc);
  const isProtected = (t: string) => GUARD_PROTECTED.some((p) => t.includes(p));
  // A section at its condense fixed point is skipped, or the loop would stay
  // on it and never reach the next one.
  const done = new Set<DocSection>();
  for (let pass = 0; pass < 200; pass++) {
    if (estTokens(assembleDoc(parts)) <= maxTokens) break;
    const target = GUARD_CONDENSE_ORDER.map((name) =>
      parts.sections.find(
        (s) =>
          s.title.includes(name) &&
          !isProtected(s.title) &&
          s.body.length > 80 &&
          !done.has(s),
      ),
    ).find((s) => s);
    if (!target) break;
    const next = condenseBody(target.body);
    if (next === target.body) done.add(target);
    target.body = next;
  }
  return fitDoc(assembleDoc(parts), maxTokens * 4);
}

/** The most each section may keep when the doc is still over its limit, as
 *  a share of the limit, in the order they are cut. "Requests and rules" is
 *  not in the list: it is written within its own budget and never cut. */
const FIT_SHARES: ReadonlyArray<readonly [title: string, share: number]> = [
  ["Transcript tail", 0.05],
  ["Transcript (", 0.08],
  ["References", 0.05],
  ["State", 0.18],
  ["Earlier agent messages", 0.1],
  ["Last sent message", 0.1],
  ["Operator instructions", 0.1],
  ["Last user asks", 0.03],
];

const CUT_LINE = "… (cut: doc size limit)";

/** Whole lines of `body` that fit, from the start (or the end). Closed todos
 *  go first: they are more than half of a long board. */
function clipBody(
  body: string,
  max: number,
  size: (s: string) => number,
  fromEnd: boolean,
): string {
  if (size(body) <= max) return body;
  const lines = body.split("\n").filter((l) => !l.startsWith("- ~~"));
  const close = body.includes("</todo-board>") ? "\n</todo-board>" : "";
  let left = max - size(CUT_LINE) - size(close) - 2;
  const kept: string[] = [];
  for (const line of fromEnd ? lines.reverse() : lines) {
    const cost = size(line) + 1;
    if (cost > left) {
      // a single long line: keep the part that fits (4 bytes per char max)
      const part = Math.floor(left / (size(line) / line.length) - 2);
      if (part > 40)
        kept.push(fromEnd ? line.slice(-part) : line.slice(0, part));
      break;
    }
    left -= cost;
    kept.push(line);
  }
  if (fromEnd) return [CUT_LINE, ...kept.reverse()].join("\n");
  const text = [...kept, CUT_LINE].join("\n");
  return close && !text.includes("</todo-board>") ? text + close : text;
}

/** Bring a doc under `max`, measured by `size`: cut one section after the
 *  other to its share, until it fits. Unchanged when it already fits. */
export function fitDoc(
  doc: string,
  max: number,
  size: (s: string) => number = (s) => s.length,
): string {
  if (size(doc) <= max) return doc;
  const parts = splitDoc(doc);
  const known = (t: string) =>
    t.startsWith("Requests and rules") ||
    FIT_SHARES.some(([name]) => t.startsWith(name));
  const cuts: Array<[DocSection, number]> = [
    ...parts.sections
      .filter((s) => !known(s.title))
      .map((s): [DocSection, number] => [s, 0.02]),
    ...FIT_SHARES.flatMap(([name, share]) =>
      parts.sections
        .filter((s) => s.title.startsWith(name))
        .map((s): [DocSection, number] => [s, share]),
    ),
  ];
  for (const [s, share] of cuts) {
    if (size(assembleDoc(parts)) <= max) break;
    s.body = clipBody(
      s.body,
      share * max,
      size,
      s.title.startsWith("Transcript tail"),
    );
  }
  return assembleDoc(parts);
}
