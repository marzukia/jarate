import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  clearDiscordStatesForTest,
  seedChannelStateForTest,
  setChannelCursor,
} from "./discord";
import {
  ASK_SELF_CHECK_WINDOW_MS,
  assembleDoc,
  buildHandover,
  buildHeader,
  buildSeedKickoff,
  type ChannelHistoryMessage,
  docAsksIsNone,
  docGateCheck,
  docGateFailed,
  type ExtractCtxState,
  estTokens,
  extractDeterministic,
  extractLinks,
  extractRefs,
  extractWorktrees,
  formatContextLine,
  formatSessionStats,
  HANDOFF_DEFAULTS,
  HANDOFF_FRESH_WINDOW_MS,
  type HandoffSettings,
  type HandoverMessage,
  type HandoverPreparation,
  inboundSender,
  isHandoffFreshWindow,
  isHumanInbound,
  keptTailMessages,
  lastHandoffAt,
  liveKickoffState,
  loadPreviousHandover,
  msgText,
  ORCHESTRATOR_PRIME_LINE,
  parseKickoff,
  parsePriorTags,
  renderDeterministic,
  resolveHandoffSettings,
  runSessionStartAskCheck,
  type SessionStartUnanswered,
  serializeTranscript,
  sessionStartAskFlag,
  setSessionStartSeedFeed,
  shouldHandoff,
  sizeGuard,
  splitDoc,
  writeHandover,
} from "./handover";
import extension, {
  clearAllCompacting,
  handleInbound,
  isCompacting,
  isHandoffInFlight,
  isHandoffRestartArmed,
  opWindowLabel,
  setHandoffInFlight,
  setHandoffRestartArmed,
} from "./index";
import {
  docLastSentIsNone,
  isFinalAssistant,
  lastSentMessage,
  lastSentMissing,
  sessionStartSentFlag,
  tagLastSentMissing,
} from "./last-sent";
import { stopAllOpTicks } from "./live";
import { setLivenessHttp } from "./liveness-event";

// fake liveness event POST (hall-monitor#757 leg B): a queue of
// (status|Error) results per call; records the url, the X-Agent-Key
// header and the body.
function flake(results: Array<number | Error>): {
  calls: Array<{
    url: string;
    headers: Record<string, string>;
    body: string | undefined;
  }>;
  impl: (
    url: string | URL | Request,
    init?: RequestInit,
  ) => Promise<{ ok: boolean; status: number }>;
} {
  const calls: Array<{
    url: string;
    headers: Record<string, string>;
    body: string | undefined;
  }> = [];
  const impl = (
    url: string | URL | Request,
    init?: RequestInit,
  ): Promise<{ ok: boolean; status: number }> =>
    (async () => {
      const r = results.shift();
      calls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (r instanceof Error) throw r;
      const status = r ?? 200;
      return { ok: status >= 200 && status < 300, status };
    })();
  return { calls, impl };
}

import { settlePiCompact } from "./pi-compact-guard";
import { setSystemdRestartHookForTest } from "./restart-ops";
import { renderBoard, saveBoard, type Todo } from "./todos";
import type { ChannelMessage } from "./types";

// ─── Fixtures ───────────────────────────────────────────────────────────────

const NOW = new Date("2026-09-23T14:30:00");

const basePrep = (): HandoverPreparation => ({
  firstKeptEntryId: "entry-keep-1",
  messagesToSummarize: [
    {
      role: "user",
      content: "fix the bug in PR #42 and open https://example.com/a.",
    },
    { role: "assistant", content: "ok, reading /home/monky/code/app/src/a.ts" },
    { role: "toolResult", content: "read file /home/monky/code/app/src/a.ts" },
  ],
  turnPrefixMessages: [
    { role: "user", content: "push branch pi-bg/20260923-021858-3964667" },
  ],
  isSplitTurn: false,
  tokensBefore: 183_000,
  fileOps: {
    read: new Set(["/home/monky/code/app/src/a.ts"]),
    written: new Set(["/home/monky/code/app/src/b.ts"]),
    edited: new Set(["/home/monky/code/app/src/c.ts"]),
  },
});

const emptyCtx: ExtractCtxState = { priorDoc: null };

const PRIOR_DOC = [
  "# Handover - 2026-09-22 · session old · 100k tokens → handoff",
  "",
  "## 1 · Mission",
  "Build the bridge.",
  "",
  "## 2 · In-flight (NOW)",
  "Old task.",
  "",
  "## 7 · References",
  "- PR/issues/tickets: #40",
  "",
  "<read-files>",
  "/home/monky/code/app/src/old1.ts",
  "/home/monky/code/app/src/old2.ts",
  "</read-files>",
  "<modified-files>",
  "/home/monky/code/app/src/old3.ts",
  "</modified-files>",
].join("\n");

// ─── shouldHandoff ──────────────────────────────────────────────────────────

describe("shouldHandoff (gate)", () => {
  const flags = (
    over: Partial<{
      enabled: boolean;
      inFlight: boolean;
      percent: number | null;
      freshWindow: boolean;
    }> = {},
  ) => ({
    enabled: true,
    threshold: 0.8,
    inFlight: false,
    percent: 85,
    freshWindow: false,
    ...over,
  });
  test("disabled → false for manual AND threshold", () => {
    expect(
      shouldHandoff({ reason: "manual" }, { ...flags(), enabled: false }),
    ).toBe(false);
    expect(
      shouldHandoff({ reason: "threshold" }, { ...flags(), enabled: false }),
    ).toBe(false);
  });
  test("in-flight → false (F10 double-compaction guard)", () => {
    expect(shouldHandoff({ reason: "manual" }, flags({ inFlight: true }))).toBe(
      false,
    );
    expect(
      shouldHandoff({ reason: "threshold" }, flags({ inFlight: true })),
    ).toBe(false);
  });
  test("fresh window → false (PR2: just-seeded session not yet eligible)", () => {
    // even a manual /handover within 5m of the last doc write falls to
    // the built-in compact (the doc is the base for the NEXT handoff)
    expect(
      shouldHandoff({ reason: "manual" }, flags({ freshWindow: true })),
    ).toBe(false);
    expect(
      shouldHandoff({ reason: "threshold" }, flags({ freshWindow: true })),
    ).toBe(false);
  });
  test("enabled + manual → true", () => {
    expect(shouldHandoff({ reason: "manual" }, flags())).toBe(true);
  });
  test("threshold: percent at/over fraction of TOTAL window → true", () => {
    // 0.8 of the window = 80%
    expect(shouldHandoff({ reason: "threshold" }, flags({ percent: 80 }))).toBe(
      true,
    );
    expect(shouldHandoff({ reason: "threshold" }, flags({ percent: 95 }))).toBe(
      true,
    );
    expect(
      shouldHandoff({ reason: "threshold" }, flags({ percent: 79.9 })),
    ).toBe(false);
  });
  test("threshold + unknown percent → true (pi already picked the point)", () => {
    expect(
      shouldHandoff({ reason: "threshold" }, flags({ percent: null })),
    ).toBe(true);
  });
  test("overflow and other reasons → false (built-in path)", () => {
    expect(shouldHandoff({ reason: "overflow" }, flags())).toBe(false);
    expect(shouldHandoff({ reason: "something" }, flags())).toBe(false);
  });
});

// ─── parsePriorTags (F9 cumulative base) ────────────────────────────────────

describe("parsePriorTags", () => {
  test("extracts read + modified tags", () => {
    const t = parsePriorTags(PRIOR_DOC);
    expect(t.readFiles).toEqual([
      "/home/monky/code/app/src/old1.ts",
      "/home/monky/code/app/src/old2.ts",
    ]);
    expect(t.modifiedFiles).toEqual(["/home/monky/code/app/src/old3.ts"]);
  });
  test("missing tags → empty arrays", () => {
    const t = parsePriorTags("# no tags here\n");
    expect(t.readFiles).toEqual([]);
    expect(t.modifiedFiles).toEqual([]);
  });
  test("null doc → empty arrays", () => {
    const t = parsePriorTags(null);
    expect(t.readFiles).toEqual([]);
    expect(t.modifiedFiles).toEqual([]);
  });
  test("blank lines and whitespace are skipped", () => {
    const t = parsePriorTags(
      "<read-files>\n\n  /x/y.ts  \n\n</read-files>\n<modified-files>\n </modified-files>",
    );
    expect(t.readFiles).toEqual(["/x/y.ts"]);
    expect(t.modifiedFiles).toEqual([]);
  });
  test("anchors to the LAST occurrence, not the first (RCA F4a)", () => {
    // A transcript scrape of handover.ts source mid-doc can contain the
    // tag text with a dummy body; the doc's own footer is always last.
    const doc = [
      "## Transcript (current state first)",
      "<read-files>",
      "/scrapped/first.ts",
      "</read-files>",
      "...",
      "<read-files>",
      "/real/footer.ts",
      "</read-files>",
    ].join("\n");
    expect(parsePriorTags(doc).readFiles).toEqual(["/real/footer.ts"]);
  });
  test("drops uninterpolated template lines (RCA F4a live bug)", () => {
    // The live 2026-10-05 doc carried the literal footer text below —
    // a template that never interpolated. It must not survive as a path.
    // ("$" + "{..." keeps the placeholder literal out of a template lint.)
    const readLit = "\\n" + "$" + "{list(s.readFiles)}";
    const modifiedLit = "\\n" + "$" + "{list(s.modifiedFiles)}";
    const doc = [
      "<read-files>",
      readLit,
      "/home/monky/projects/jarate/packages/bridge/channel/handover.ts",
      "</read-files>",
      "<modified-files>",
      modifiedLit,
      "/home/monky/projects/jarate/packages/bridge/channel/index.ts",
      "</modified-files>",
    ].join("\n");
    expect(parsePriorTags(doc)).toEqual({
      readFiles: [
        "/home/monky/projects/jarate/packages/bridge/channel/handover.ts",
      ],
      modifiedFiles: [
        "/home/monky/projects/jarate/packages/bridge/channel/index.ts",
      ],
    });
  });
});

// ─── extractDeterministic ───────────────────────────────────────────────────

describe("extractDeterministic", () => {
  test("file tags CUMULATIVE: prior doc ∪ current fileOps (F9)", () => {
    const s = extractDeterministic(basePrep(), [], {
      ...emptyCtx,
      priorDoc: PRIOR_DOC,
    });
    expect(s.readFiles).toEqual(
      expect.arrayContaining([
        "/home/monky/code/app/src/old1.ts",
        "/home/monky/code/app/src/a.ts",
      ]),
    );
    expect(s.modifiedFiles).toEqual(
      expect.arrayContaining([
        "/home/monky/code/app/src/old3.ts",
        "/home/monky/code/app/src/b.ts",
        "/home/monky/code/app/src/c.ts",
      ]),
    );
    // every file appears exactly once
    expect(new Set(s.readFiles).size).toBe(s.readFiles.length);
    expect(new Set(s.modifiedFiles).size).toBe(s.modifiedFiles.length);
  });
  test("modified files are excluded from the read list (pi convention)", () => {
    const s = extractDeterministic(basePrep(), [], emptyCtx);
    expect(s.readFiles).not.toContain("/home/monky/code/app/src/b.ts");
    expect(s.readFiles).not.toContain("/home/monky/code/app/src/c.ts");
    expect(s.readFiles).toContain("/home/monky/code/app/src/a.ts");
  });
  test("prior read file modified in the current span leaves the read list (F4a invariant, PR #156 LOW)", () => {
    const p = {
      ...basePrep(),
      fileOps: {
        ...basePrep().fileOps,
        edited: new Set(["/home/monky/code/app/src/old1.ts"]),
      },
    };
    const s = extractDeterministic(p, [], { ...emptyCtx, priorDoc: PRIOR_DOC });
    expect(s.readFiles).not.toContain("/home/monky/code/app/src/old1.ts");
    expect(s.readFiles).toContain("/home/monky/code/app/src/old2.ts");
    expect(s.modifiedFiles).toContain("/home/monky/code/app/src/old1.ts");
  });
  test("no prior doc → current fileOps only, newest first", () => {
    const s = extractDeterministic(basePrep(), [], emptyCtx);
    expect(s.readFiles).toEqual(["/home/monky/code/app/src/a.ts"]);
    // c.ts was edited after b.ts was written → c first (RCA F4a ordering)
    expect(s.modifiedFiles).toEqual([
      "/home/monky/code/app/src/c.ts",
      "/home/monky/code/app/src/b.ts",
    ]);
  });
  test("file tags are capped at 10, newest first (RCA F4a)", () => {
    const p = basePrep();
    p.fileOps.read = new Set(
      Array.from({ length: 12 }, (_, i) => `/r/f${i}.ts`),
    );
    p.fileOps.edited = new Set();
    p.fileOps.written = new Set();
    const s = extractDeterministic(p, [], emptyCtx);
    expect(s.readFiles).toHaveLength(10);
    expect(s.readFiles[0]).toBe("/r/f11.ts"); // newest first
    expect(s.readFiles[9]).toBe("/r/f2.ts"); // oldest kept
  });
  test("refs: PR #ids + pi-bg ticket ids, deduped, LAST ~50% of span (RCA F4b)", () => {
    // 8-message span: the refs in the OLDEST half are the work the session
    // moved on from — they must drop out of References.
    const p = basePrep();
    p.messagesToSummarize = Array.from({ length: 8 }, (_, i) => ({
      role: "user",
      content:
        i < 4
          ? `old half ${i} PR #41 ticket 20260101-000000-1111111`
          : `new half ${i} PR #42 ticket 20260923-021858-3964667`,
    })) as any;
    p.turnPrefixMessages = [];
    const s = extractDeterministic(p, [], emptyCtx);
    expect(s.refs).toContain("#42");
    expect(s.refs).toContain("20260923-021858-3964667");
    expect(s.refs.filter((r) => r === "#42")).toHaveLength(1);
    expect(s.refs).not.toContain("#41");
    expect(s.refs).not.toContain("20260101-000000-1111111");
  });
  test("worktrees: paths + pi-bg/<id> branches", () => {
    const s = extractDeterministic(
      {
        ...basePrep(),
        messagesToSummarize: [
          {
            role: "user",
            content:
              "work in /home/monky/.pi-bg-wt/jarate/20260923-021858-3964667 on pi-bg/20260923-021858-3964667",
          },
        ],
      },
      [],
      emptyCtx,
    );
    expect(s.worktrees).toContain(
      "/home/monky/.pi-bg-wt/jarate/20260923-021858-3964667",
    );
    expect(s.worktrees).toContain("pi-bg/20260923-021858-3964667");
  });
  test("worktrees: only the LAST ~20 messages (RCA F4b)", () => {
    const p = basePrep();
    p.messagesToSummarize = Array.from({ length: 25 }, (_, i) => ({
      role: "user",
      content:
        i < 5
          ? `old worktree /home/monky/.pi-bg-wt/jarate/20260101-000000-1111111 pi-bg/20260101-000000-1111111`
          : `new worktree /home/monky/.pi-bg-wt/jarate/20260923-021858-3964667 pi-bg/20260923-021858-3964667`,
    })) as any;
    p.turnPrefixMessages = [];
    const s = extractDeterministic(p, [], emptyCtx);
    expect(s.worktrees).toContain("pi-bg/20260923-021858-3964667");
    expect(s.worktrees).toContain(
      "/home/monky/.pi-bg-wt/jarate/20260923-021858-3964667",
    );
    expect(s.worktrees).not.toContain("pi-bg/20260101-000000-1111111");
    expect(s.worktrees).not.toContain(
      "/home/monky/.pi-bg-wt/jarate/20260101-000000-1111111",
    );
  });
  test("links: deduped, trailing punctuation stripped (in the refs window)", () => {
    // The refs window is the LAST ~50% of the span — put the links in the
    // newest message (the turn prefix) so they are in scope.
    const s = extractDeterministic(
      {
        ...basePrep(),
        messagesToSummarize: [{ role: "user", content: "first msg" }],
        turnPrefixMessages: [
          {
            role: "user",
            content:
              "see https://example.com/a. and https://example.com/a and https://example.com/b,",
          },
        ],
      },
      [],
      emptyCtx,
    );
    expect(s.links).toEqual(["https://example.com/a", "https://example.com/b"]);
  });
  // Real channel-inbound entries carry the full prompt text in `content`
  // (channel-ctx block as the FIRST line) plus the clean body in
  // `details.body`. Machine inbounds (Beepy webhook - the `Author: pi-bg`
  // embed, or legacy `[bg:` content) come through the same customType;
  // bridge-injected wakes carry no channel-ctx.
  // Faithful to the CustomMessageEntry shape: timestamp is a string
  // (sendToPi passes new Date().toISOString()) and details carries the
  // channelTitle() string (e.g. "discord/Test").
  const inb = (i: number, from: string | null, body: string) => ({
    id: `e${i}`,
    type: "custom_message",
    customType: "channel-inbound",
    timestamp: String(i),
    content:
      from != null
        ? `<channel-ctx type="discord" name="test" from="${from}" msgId="m${i}">ctx</channel-ctx>\n\n${body}`
        : body,
    details: { title: "discord/Test", body },
  });
  test("last user asks: HUMAN inbounds only, last 2 (RCA F3)", () => {
    const entries = [
      inb(1, "andy", "first ask"),
      // Beepy relay (pi-bg webhook): machine, even with free text
      inb(
        2,
        "Beepy",
        "<embed>\nAuthor: pi-bg ticket · OK\n```bash\n[ok] pass\n```</embed>",
      ),
      inb(
        3,
        "Beepy",
        "<embed>\nAuthor: pi-bg agent-watch · SILENT\nTitle: agent-watch · SILENT\nuser-123 30m\n</embed>",
      ),
      // bridge-injected (no channel-ctx): not a human ask
      inb(
        4,
        null,
        "[task] one-shot task due 2026-10-04 06:00 UTC: fire the morning check",
      ),
      // human, empty body (file-only message): not an ask
      inb(5, "andy", "(empty)"),
      inb(6, "andy", "second ask"),
      inb(7, "andy", "third ask"),
      inb(8, "andy", "fourth ask"),
    ];
    const s = extractDeterministic(basePrep(), entries as any, emptyCtx);
    expect(s.lastUserAsks).toEqual(["third ask", "fourth ask"]);
    // the ctx block never leaks into an ask
    expect(s.lastUserAsks.join("\n")).not.toContain("channel-ctx");
  });
  test("last user asks: (none) when no human inbounds (RCA F3)", () => {
    const p = basePrep();
    p.messagesToSummarize = [];
    p.turnPrefixMessages = [];
    const entries = [
      inb(1, "Beepy", "<embed>x</embed>"),
      inb(
        2,
        null,
        "<embed>\nAuthor: pi-bg restart-wake · planned\nTitle: restart-wake · planned\npi restarted as planned (clean stop) - back online. No in-flight pi-bg work.\nFooter: restart-wake\n</embed>",
      ),
    ];
    const s = extractDeterministic(p, entries as any, emptyCtx);
    expect(s.lastUserAsks).toEqual([]);
    const doc = renderDeterministic(s, "", buildHeader(NOW, "s", 100_000));
    expect(doc).toContain("## Last user asks\n(none)");
  });
  test("last user asks: fallback to user-role messages when no inbound entries", () => {
    const s = extractDeterministic(basePrep(), [], emptyCtx);
    expect(s.lastUserAsks.length).toBeGreaterThan(0);
    expect(s.lastUserAsks[s.lastUserAsks.length - 1]).toContain(
      "push branch pi-bg/",
    );
  });
  test("#291: stale last-ask - answered inbounds are not pending (no stale pointer)", () => {
    // both inbounds have an assistant answer after them in the snapshot -
    // the old list pointed at the handled relay; the pointer must not.
    // empty span: no fallback candidates, so the section is (none).
    const p = basePrep();
    p.messagesToSummarize = [];
    p.turnPrefixMessages = [];
    const entries = [
      inb(1, "warden", "relay: push the main-sync patch"),
      {
        id: "a1",
        type: "message",
        message: { role: "assistant", content: "pushed the patch" },
      },
      inb(2, "warden", "relay: file the issue for it"),
      {
        id: "a2",
        type: "message",
        message: { role: "assistant", content: "filed the issue" },
      },
    ];
    const s = extractDeterministic(p, entries as any, emptyCtx);
    expect(s.lastUserAsks).toEqual([]);
  });
  test("#291: pointer moves to the truly open ask (the last unanswered one)", () => {
    // the relay was processed (an assistant answer landed after it); the
    // open ask is the newest inbound with no answer after it.
    const entries = [
      inb(1, "warden", "relay: push the main-sync patch"),
      {
        id: "a1",
        type: "message",
        message: { role: "assistant", content: "pushed the patch" },
      },
      inb(2, "warden", "now file the issue for it"),
    ];
    const s = extractDeterministic(basePrep(), entries as any, emptyCtx);
    // the handled relay is filtered out; the pointer lands on the open ask.
    expect(s.lastUserAsks).toEqual(["now file the issue for it"]);
  });
  test("#291: fallback - an answered span ask is not pending", () => {
    // no channel inbounds: the fallback reads user-role span messages.
    // "fix the bug" has an assistant answer after it in the span, so only
    // the un-answered "push branch" ask is pending.
    const s = extractDeterministic(basePrep(), [], emptyCtx);
    expect(s.lastUserAsks).toEqual([
      "push branch pi-bg/20260923-021858-3964667",
    ]);
  });
  test("#291: fallback - an assistant in the kept tail answers every span ask", () => {
    const p = basePrep();
    p.messagesToSummarize = [{ role: "user", content: "old ask" }];
    p.turnPrefixMessages = [];
    p.firstKeptEntryId = "keep-0";
    const entries = [
      {
        id: "keep-0",
        type: "message",
        message: { role: "assistant", content: "working on it" },
      },
    ];
    const s = extractDeterministic(p, entries as any, emptyCtx);
    expect(s.lastUserAsks).toEqual([]);
  });
  test("context line: from usage when available, else tokensBefore", () => {
    const withUsage = formatContextLine(
      { tokens: 210_000, contextWindow: 262_144, percent: 80.1 },
      183_000,
    );
    expect(withUsage).toContain("80%");
    expect(withUsage).toContain("262k");
    const without = formatContextLine(null, 183_000);
    expect(without).toBe("183k tokens before compaction");
    const nullTokens = formatContextLine(
      { tokens: null, contextWindow: 262_144, percent: null },
      183_000,
    );
    expect(nullTokens).toContain("?");
  });
  test("session stats: file + size + entries", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-stats-"));
    const f = path.join(tmp, "s.jsonl");
    fs.writeFileSync(f, "x".repeat(2 * 1024 * 1024)); // 2MB
    try {
      const s = formatSessionStats(f, 123);
      expect(s).toContain("s.jsonl");
      expect(s).toContain("2.0MB");
      expect(s).toContain("123 entries");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    expect(formatSessionStats(null, null)).toBe("unknown");
  });
});

// ─── extract* helpers (standalone) ──────────────────────────────────────────

describe("extractRefs / extractWorktrees / extractLinks", () => {
  test("extractRefs ignores bare issue-looking numbers without #", () => {
    expect(extractRefs("issue 123 no hash, PR #7")).toEqual(["#7"]);
  });
  test("extractWorktrees empty corpus → []", () => {
    expect(extractWorktrees("nothing here")).toEqual([]);
  });
  test("extractLinks empty corpus → []", () => {
    expect(extractLinks("no urls")).toEqual([]);
  });
});

// ─── serializeTranscript ────────────────────────────────────────────────────

describe("serializeTranscript", () => {
  test("role labels + span order (summarize then turn prefix)", () => {
    const t = serializeTranscript(basePrep());
    const iUser = t.indexOf("[user] fix the bug in PR #42");
    const iAsst = t.indexOf("[assistant] ok, reading");
    const iTool = t.indexOf("[tool] read file");
    const iPrefix = t.indexOf("[user] push branch");
    expect(iUser).toBeGreaterThan(-1);
    expect(iAsst).toBeGreaterThan(iUser);
    expect(iTool).toBeGreaterThan(iAsst);
    expect(iPrefix).toBeGreaterThan(iTool);
  });
  test("long messages are truncated per-message", () => {
    const p = basePrep();
    p.messagesToSummarize.push({
      role: "assistant",
      content: "z".repeat(5_000),
    });
    const t = serializeTranscript(p);
    expect(t).toContain("…[truncated]");
  });
  test("kept tail is serialized FIRST, in full (RCA F2)", () => {
    const p = basePrep();
    p.firstKeptEntryId = "keep-1";
    const tail = keptTailMessages(p, [
      {
        id: "sum-1",
        type: "message",
        message: { role: "user", content: "old summarized" },
      } as any,
      {
        id: "keep-1",
        type: "message",
        message: { role: "user", content: "kept work A" },
      } as any,
      {
        id: "keep-2",
        type: "message",
        message: { role: "assistant", content: "kept work B" },
      } as any,
    ]);
    expect(tail.map((m) => msgText(m))).toEqual(["kept work A", "kept work B"]);
    const t = serializeTranscript(p, tail);
    // tail before span, chronological inside the tail
    const iTailA = t.indexOf("[user] kept work A");
    const iTailB = t.indexOf("[assistant] kept work B");
    const iSpan = t.indexOf("[user] fix the bug in PR #42");
    expect(iTailA).toBeGreaterThan(-1);
    expect(iTailA).toBeLessThan(iTailB);
    expect(iTailB).toBeLessThan(iSpan);
    expect(t).toContain("…[older span]");
    // the entry BEFORE firstKeptEntryId is summarized span content, not tail
    expect(t).not.toContain("old summarized");
  });
  test("span over 60K: NEWEST span messages kept, oldest dropped (RCA F2)", () => {
    const p = basePrep();
    p.messagesToSummarize = Array.from({ length: 120 }, (_, i) => ({
      role: "user",
      content: `span msg ${i} ${"x".repeat(600)}`,
    })) as any;
    p.turnPrefixMessages = [];
    const t = serializeTranscript(p);
    // newest span message survives; oldest is cut
    expect(t).toContain("span msg 119 ");
    expect(t).not.toContain("span msg 0 ");
    expect(t).toContain("…[transcript truncated]");
    // chronological order is preserved within the kept subset
    expect(t.indexOf("span msg 118 ")).toBeLessThan(t.indexOf("span msg 119 "));
    // the doc stays under the cap
    expect(t.length).toBeLessThanOrEqual(60_000 + 64);
  });
  test("tail alone over 60K: oldest tail entries dropped, newest kept (RCA F2)", () => {
    const p = basePrep();
    p.messagesToSummarize = [];
    p.turnPrefixMessages = [];
    p.firstKeptEntryId = "k0";
    const entries = Array.from({ length: 120 }, (_, i) => ({
      id: `k${i}`,
      type: "message",
      message: { role: "user", content: `tail msg ${i} ${"y".repeat(600)}` },
    })) as any;
    const tail = keptTailMessages(p, entries);
    expect(tail).toHaveLength(120);
    const t = serializeTranscript(p, tail);
    expect(t).toContain("tail msg 119 ");
    expect(t).not.toContain("tail msg 0 ");
    expect(t).toMatch(
      /…\[kept tail truncated: \d+ oldest kept entries dropped\]/,
    );
  });
});

// ─── #291: handover amnesia (last completed turn + last-ask) ─────────────

describe("#291: capture through the last completed turn", () => {
  test("last turn completed before compact: Q+R survive a huge kept tail (no re-do)", () => {
    const p = basePrep();
    p.isSplitTurn = true;
    // the last completed turn: the user turn + the start of the answer in
    // the turn prefix (span); the rest of the turn (tool-heavy, over 60k)
    // in the kept tail from the cut point on.
    p.messagesToSummarize = [
      { role: "user", content: "old ask" },
      { role: "assistant", content: "old answer" },
    ];
    p.turnPrefixMessages = [
      { role: "user", content: "push the main-sync patch as a PR" },
      { role: "assistant", content: "dispatching the patch" },
    ];
    p.firstKeptEntryId = "keep-0";
    const entries = [
      {
        id: "keep-0",
        type: "message",
        message: { role: "assistant", content: "tool call one" },
      },
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `t${i}`,
        type: "message",
        message: {
          role: "toolResult",
          content: `tool output ${i} ${"x".repeat(700)}`,
        },
      })),
      {
        id: "final",
        type: "message",
        message: {
          role: "assistant",
          content: "done: the patch is pushed as PR #99",
        },
      },
    ];
    const tail = keptTailMessages(p, entries as any);
    const t = serializeTranscript(p, tail);
    // the turn's user turn + the answer's end survive even though the tail
    // alone is over the cap (the old code gave the span zero budget and
    // dropped the question).
    expect(t).toContain("[user] push the main-sync patch as a PR");
    expect(t).toContain("done: the patch is pushed as PR #99");
    // the turn's MIDDLE is dropped, marked - never the turn's start or end.
    expect(t).toMatch(
      /…\[mid-turn truncated: \d+ entries dropped from the middle of the last turn\]/,
    );
    // the doc stays under the cap
    expect(t.length).toBeLessThanOrEqual(60_000 + 256);
  });
  test("last turn wholly in the kept tail: its user turn survives the tail cap", () => {
    const p = basePrep();
    p.messagesToSummarize = [];
    p.turnPrefixMessages = [];
    p.firstKeptEntryId = "k0";
    // the last completed turn sits wholly in the tail: user turn + a
    // tool-heavy answer, over 60k in total.
    const entries = [
      {
        id: "k0",
        type: "message",
        message: { role: "user", content: "ship it" },
      },
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `t${i}`,
        type: "message",
        message: {
          role: "toolResult",
          content: `output ${i} ${"y".repeat(700)}`,
        },
      })),
      {
        id: "final",
        type: "message",
        message: { role: "assistant", content: "shipped" },
      },
    ];
    const tail = keptTailMessages(p, entries as any);
    const t = serializeTranscript(p, tail);
    // the turn's anchor ("ship it") + the newest state survive; the middle
    // is dropped with a marker (the old code dropped the anchor itself).
    expect(t).toContain("[user] ship it");
    expect(t).toContain("[assistant] shipped");
    expect(t).toMatch(
      /…\[mid-turn truncated: \d+ entries dropped from the middle of the last turn\]/,
    );
    expect(t.length).toBeLessThanOrEqual(60_000 + 256);
  });
  test("mid-turn marker present when the boundary is ambiguous (isSplitTurn)", () => {
    const p = basePrep();
    p.isSplitTurn = true;
    p.turnPrefixMessages = [
      { role: "user", content: "push the main-sync patch" },
      { role: "assistant", content: "dispatching" },
    ];
    p.firstKeptEntryId = "keep-0";
    const entries = [
      {
        id: "keep-0",
        type: "message",
        message: { role: "assistant", content: "tool call" },
      },
      {
        id: "t1",
        type: "message",
        message: { role: "toolResult", content: "tool output" },
      },
    ];
    const t = serializeTranscript(p, keptTailMessages(p, entries as any));
    expect(t).toContain("…[mid-turn at compact:");
    // the marker sits at the tail→span boundary (the split turn's
    // continuation meets its user turn).
    const iMarker = t.indexOf("…[mid-turn at compact:");
    const iTail = t.indexOf("[tool] tool output");
    const iSpan = t.indexOf("[user] push the main-sync patch");
    expect(iMarker).toBeGreaterThan(iTail);
    expect(iMarker).toBeLessThan(iSpan);
  });
  test("no mid-turn marker when the boundary is a turn start", () => {
    const p = basePrep();
    p.isSplitTurn = false;
    p.firstKeptEntryId = "keep-0";
    const entries = [
      {
        id: "keep-0",
        type: "message",
        message: { role: "user", content: "new turn question" },
      },
      {
        id: "t1",
        type: "message",
        message: { role: "assistant", content: "new turn answer" },
      },
    ];
    const t = serializeTranscript(p, keptTailMessages(p, entries as any));
    expect(t).not.toContain("…[mid-turn at compact:");
  });
});

// ─── inbound sender + human filter (RCA F3) ─────────────────────────────────

describe("inboundSender / isHumanInbound (RCA F3)", () => {
  const inb = (from: string | null, body: string, content?: string) => ({
    id: "e1",
    type: "custom_message",
    customType: "channel-inbound",
    timestamp: 1,
    content:
      content ??
      (from != null
        ? `<channel-ctx type="discord" from="${from}">ctx</channel-ctx>\n\n${body}`
        : body),
    details: { body },
  });
  test("1:1 from= attribute", () => {
    expect(inboundSender(inb("andy", "hi") as any)).toBe("andy");
  });
  test("room sender= attribute wins over from=", () => {
    const e = inb(
      null,
      "hi",
      `<channel-ctx type="discord" name="fleet" room="general" sender="cain" msgId="m1">ctx</channel-ctx>\n\nhi`,
    );
    expect(inboundSender(e as any)).toBe("cain");
  });
  test("no channel-ctx (bridge-injected wake) → null", () => {
    expect(
      inboundSender(
        inb(
          null,
          "<embed>\nAuthor: pi-bg restart-wake · planned\n</embed>",
        ) as any,
      ),
    ).toBeNull();
  });
  test("human free text → true", () => {
    expect(isHumanInbound(inb("andy", "ship it") as any)).toBe(true);
  });
  test("Beepy relay → false (case-insensitive)", () => {
    expect(isHumanInbound(inb("BEEPY", "hello") as any)).toBe(false);
  });
  test("<embed> body → false", () => {
    expect(
      isHumanInbound(inb("andy", "<embed>\nAuthor: pi-bg</embed>") as any),
    ).toBe(false);
  });
  test("legacy [bg: content body → false (one release)", () => {
    expect(
      isHumanInbound(inb("andy", "[bg: heartbeat] 1 in-flight") as any),
    ).toBe(false);
  });
  test("empty body / (empty) → false", () => {
    expect(isHumanInbound(inb("andy", "") as any)).toBe(false);
    expect(isHumanInbound(inb("andy", "(empty)") as any)).toBe(false);
  });
  test("todo-board-only body → false (framing stripped)", () => {
    expect(
      isHumanInbound(
        inb("andy", "<todo-board>\n- done thing\n</todo-board>") as any,
      ),
    ).toBe(false);
  });
  test("no channel-ctx → false even with free text", () => {
    expect(isHumanInbound(inb(null, "fire the morning check") as any)).toBe(
      false,
    );
  });
});

// ─── keptTailMessages edge cases (RCA F2) ──────────────────────────────────

describe("keptTailMessages (RCA F2)", () => {
  test("firstKeptEntryId not on the branch → [] (span-only doc)", () => {
    const p = basePrep();
    p.firstKeptEntryId = "no-such-id";
    expect(
      keptTailMessages(p, [
        {
          id: "other",
          type: "message",
          message: { role: "user", content: "x" },
        } as any,
      ]),
    ).toEqual([]);
  });
  test("no branch entries → []", () => {
    expect(keptTailMessages(basePrep(), [])).toEqual([]);
  });
  test("custom_message tail entries project to context messages", () => {
    const p = basePrep();
    p.firstKeptEntryId = "c1";
    const tail = keptTailMessages(p, [
      {
        id: "c1",
        type: "custom_message",
        customType: "channel-inbound",
        timestamp: 1,
        content:
          '<channel-ctx type="discord" from="andy">ctx</channel-ctx>\n\ntail ask',
        details: { body: "tail ask" },
      } as any,
    ]);
    expect(tail).toHaveLength(1);
    expect(msgText(tail[0])).toContain("tail ask");
  });
});

// ─── sizeGuard ──────────────────────────────────────────────────────────────

describe("sizeGuard", () => {
  const state = extractDeterministic(basePrep(), [], emptyCtx);
  const header = buildHeader(NOW, "s", 1_000);
  const bigTranscript = Array.from(
    { length: 300 },
    (_, i) =>
      `[assistant] did thing number ${i} with a fairly long description to burn space`,
  ).join("\n");
  const doc = renderDeterministic(state, bigTranscript, header);
  test("small doc passes through unchanged", () => {
    const small = renderDeterministic(state, "[user] x", header);
    expect(sizeGuard(small, 12_000)).toBe(small);
  });
  test("oversized doc is cut under budget, condensed marker present", () => {
    expect(estTokens(doc)).toBeGreaterThan(4_000);
    const out = sizeGuard(doc, 4_000);
    expect(estTokens(out)).toBeLessThanOrEqual(4_000);
    expect(out).toContain("… (condensed by size guard)");
  });
  test("protected sections survive the cut", () => {
    const out = sizeGuard(doc, 4_000);
    for (const t of ["References", "State", "Last user asks"]) {
      expect(out).toContain(`## ${t}`);
    }
    // the State body is never condensed (only the Transcript span is)
    expect(out).toContain("- dispatch:");
    // file tags survive at the end
    expect(out).toMatch(/<read-files>[\s\S]*<\/modified-files>\s*$/);
  });
  test("idempotent: guarding an already-guarded doc changes nothing", () => {
    const once = sizeGuard(doc, 4_000);
    const twice = sizeGuard(once, 4_000);
    expect(twice).toBe(once);
  });
  test("#306: condense keeps the transcript head AND the tail (task framing)", () => {
    // current-state-first layout: line 0 = newest work, last line = the
    // oldest active-task framing (the 212k-token handover symptom).
    const framing =
      "[user] ACTIVE TASK: finish the #306 handover fixes and open the PR";
    const lines = [
      "[assistant] latest work item 0 in flight",
      ...Array.from(
        { length: 298 },
        (_, i) =>
          `[assistant] middle work item ${i} with a fairly long description to burn space`,
      ),
      framing,
    ];
    const d = renderDeterministic(state, lines.join("\n"), header);
    expect(estTokens(d)).toBeGreaterThan(4_000);
    const out = sizeGuard(d, 4_000);
    expect(out).toContain("… (condensed by size guard)");
    // newest work (head) survives
    expect(out).toContain("latest work item 0 in flight");
    // the oldest task framing (tail) survives, untruncated
    expect(out).toContain(framing);
    // middle is condensed
    expect(out).not.toContain(
      "middle work item 150 with a fairly long description to burn space",
    );
  });
  test("#306: long tail lines survive untruncated (framing > 200 chars)", () => {
    const framing = `[user] ACTIVE TASK: ${"x".repeat(300)} finish the #306 fixes`;
    const lines = [
      "[assistant] latest work item 0",
      ...Array.from(
        { length: 298 },
        (_, i) =>
          `[assistant] middle work item ${i} to burn a considerable amount of space`,
      ),
      framing,
    ];
    const d = renderDeterministic(state, lines.join("\n"), header);
    expect(estTokens(d)).toBeGreaterThan(4_000);
    const out = sizeGuard(d, 4_000);
    expect(out).toContain("… (condensed by size guard)");
    expect(out).toContain(framing);
  });
  test("#380 (I4): a MIDDLE HUMAN line survives the condense (short: whole; long: truncated, not dropped)", () => {
    const humanShort =
      "HUMAN: [user] helium stays as is, the upgrade option is off the table";
    const longBody = `helium stays as is ${"y".repeat(280)} end of the long instruction`;
    const humanLong = `HUMAN: [user] ${longBody}`;
    const lines = [
      "[assistant] latest work item 0 in flight",
      ...Array.from(
        { length: 149 },
        (_, i) =>
          `[assistant] middle work item ${i} with a fairly long description to burn space`,
      ),
      humanShort,
      ...Array.from(
        { length: 149 },
        (_, i) =>
          `[assistant] middle work item ${1000 + i} with a fairly long description to burn space`,
      ),
      humanLong,
      "[assistant] tail work item 0 in flight",
    ];
    const d = renderDeterministic(state, lines.join("\n"), header);
    expect(estTokens(d)).toBeGreaterThan(4_000);
    const out = sizeGuard(d, 4_000);
    expect(out).toContain("… (condensed by size guard)");
    // both HUMAN lines survive the cut
    expect(out).toContain(humanShort);
    expect(out).toContain("HUMAN: [user]");
    // the long one is truncated to the 200-char cap, not dropped
    expect(out).toContain(humanLong.slice(0, 197));
    expect(out).not.toContain(longBody);
  });
});

// ─── splitDoc / assembleDoc header round-trip (issue #134 double-##) ────────

describe("splitDoc / assembleDoc headers (issue #134)", () => {
  const doc = [
    "# Handover - 2026-10-03 · session s · 246k tokens → handoff",
    "",
    "## Transcript (about to be compacted)",
    "[user] x",
    "",
    "## State",
    "- dispatch:",
    "┌ jobs · none in flight",
    "└",
    "",
    "## Last user asks",
    "1. ask",
    "",
    "<read-files>\n</read-files>\n<modified-files>\n</modified-files>",
  ].join("\n");
  test("titles carry no '## ' prefix; round-trip keeps a single '## '", () => {
    const parts = splitDoc(doc);
    expect(parts.sections.map((s) => s.title)).toEqual([
      "Transcript (about to be compacted)",
      "State",
      "Last user asks",
    ]);
    const out = assembleDoc(parts);
    expect(out).not.toContain("## ##");
    expect(out).toContain("## Transcript (about to be compacted)");
    // stable: a second round-trip changes nothing
    expect(assembleDoc(splitDoc(out))).toBe(out);
  });
  test("sizeGuard reassembly over budget → single-## headers, no '## ## '", () => {
    const big = Array.from(
      { length: 500 },
      (_, i) => `line ${i} to burn space in the state box`,
    ).join("\n");
    const d = doc.replace(
      "┌ jobs · none in flight",
      `┌ jobs · none in flight\n${big}`,
    );
    expect(estTokens(d)).toBeGreaterThan(4_000);
    const out = sizeGuard(d, 4_000);
    expect(out).not.toContain("## ##");
    expect(out).toContain("## State");
  });
});

// ─── store: writeHandover / loadPreviousHandover ────────────────────────────

describe("writeHandover + loadPreviousHandover", () => {
  let tmp = "";
  let oldHome = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-store-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = tmp;
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  test("missing store → null (first handover)", () => {
    expect(loadPreviousHandover()).toBeNull();
  });
  test("write → file + latest.md pointer; reload roundtrip", () => {
    const doc = "# Handover - 2026-09-23 · test\ntext";
    const { path: p, latest } = writeHandover(doc, { now: NOW });
    expect(p).toMatch(/\.jarate\/handovers\/20260923-1430-[0-9a-z]+\.md$/);
    expect(fs.existsSync(p)).toBe(true);
    expect(fs.readFileSync(p, "utf8")).toBe(doc);
    const latestRaw = fs.readFileSync(latest, "utf8");
    expect(latestRaw).toContain(`path: ${p}`);
    expect(latestRaw).toContain("fingerprint:");
    expect(loadPreviousHandover()).toBe(doc);
  });
  test("second write → pointer moves to the newest file", () => {
    writeHandover("# first", { now: new Date("2026-09-23T14:00:00") });
    const second = writeHandover("# second", {
      now: new Date("2026-09-23T15:00:00"),
    });
    expect(loadPreviousHandover()).toBe("# second");
    expect(second.path).toContain("20260923-1500");
  });
  test("explicit storeDir override (settings)", () => {
    const dir = path.join(tmp, "custom");
    writeHandover("# d", { storeDir: dir, now: NOW });
    expect(loadPreviousHandover({ storeDir: dir })).toBe("# d");
    expect(loadPreviousHandover()).toBeNull();
  });
});

// ─── parseKickoff (PR2 groundwork) ──────────────────────────────────────────

describe("parseKickoff", () => {
  const doc = [
    "# Handover - 2026-09-23 · session s · 100k tokens → handoff",
    "",
    "## 1 · Mission",
    "Ship the bridge with tests.",
    "",
    "## 2 · In-flight (NOW)",
    "Wiring the compact handler.",
    "More detail line.",
    "",
    "## 3 · Done (condensed)",
    "Nothing yet.",
    "",
    "## 10 · Last 3 user asks",
    "1. do the thing",
    "2. and this",
  ].join("\n");
  test("5 lines: mission, in-flight, last ask (NEWEST), scheduled + orchestrator priming", () => {
    const k = parseKickoff(doc);
    const lines = k.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("Mission: Ship the bridge with tests.");
    expect(lines[1]).toBe("In-flight: Wiring the compact handler.");
    // MINOR-1: the pending ask is the newest (line 2), not the oldest.
    expect(lines[2]).toBe("Last ask: 2. and this");
    // issue #140: no live task store → (none); never doc-scraped.
    expect(lines[3]).toBe("Scheduled: (none)");
    // issue #134: the fresh session re-learns its orchestrator role.
    expect(lines[4]).toBe(ORCHESTRATOR_PRIME_LINE);
  });
  test("missing sections → (none) lines", () => {
    const k = parseKickoff("# bare doc\nno sections");
    const lines = k.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain("(none)");
    expect(lines[3]).toBe("Scheduled: (none)");
    expect(lines[4]).toBe(ORCHESTRATOR_PRIME_LINE);
  });
});

// ─── issue #140: boot seed loses pending scheduled tasks ────────────────────

describe("parseKickoff scheduled tasks (issue #140)", () => {
  // Pre-fix doc shape: no scheduled section anywhere, and the pending task
  // only shows up as a CONSUMED [task] fire in the inbound asks.
  const doc = [
    "# Handover - 2026-10-04 · session s · 100k tokens → handoff",
    "",
    "## State",
    "- dispatch:",
    "  (none)",
    "- todos:",
    "  (none)",
    "",
    "## Last user asks",
    "1. [task] one-shot task due 2026-10-04 06:00 UTC: fire the morning check",
  ].join("\n");
  const taskLine =
    "- m3x2k9-ab12 · franky · at 2026-10-04T06:00:00.000Z · next 2026-10-04T06:00:00.000Z (in 5h) · check the build";

  test("live.scheduledText present → Scheduled line verbatim", () => {
    const k = parseKickoff(doc, { scheduledText: taskLine });
    expect(k.split("\n")[3]).toBe(`Scheduled: ${taskLine}`);
  });
  test("multiple tasks → every line carried under Scheduled", () => {
    const k = parseKickoff(doc, {
      scheduledText: `${taskLine}\n- cron-1-x · franky · cron "0 6 * * *" (system tz) · next 2026-10-05T06:00:00.000Z (in 15h) · run the fleet check`,
    });
    const lines = k.split("\n");
    expect(lines[3]).toBe(`Scheduled: ${taskLine}`);
    expect(lines[4]).toContain("- cron-1-x ·");
    expect(lines[5]).toBe(ORCHESTRATOR_PRIME_LINE);
  });
  test("absent and explicit null → Scheduled: (none)", () => {
    expect(parseKickoff(doc).split("\n")[3]).toBe("Scheduled: (none)");
    expect(parseKickoff(doc, { scheduledText: null }).split("\n")[3]).toBe(
      "Scheduled: (none)",
    );
    expect(parseKickoff(doc, { scheduledText: "" }).split("\n")[3]).toBe(
      "Scheduled: (none)",
    );
  });
  test("never doc-scraped: a doc State box with scheduled lines does not leak", () => {
    const fakeDoc = [
      "# Handover - 2026-10-04 · session s · 100k tokens → handoff",
      "",
      "## State",
      "- scheduled:",
      "- ghost-1 · franky · at 2026-10-04T06:00:00.000Z · next 2026-10-04T06:00:00.000Z (in 5h) · ghost prompt",
    ].join("\n");
    // no live state at all: doc-scraping would surface the ghost line
    expect(parseKickoff(fakeDoc).split("\n")[3]).toBe("Scheduled: (none)");
    // and the pre-fix doc without any scheduled section contributes nothing
    expect(parseKickoff(doc).split("\n")[3]).toBe("Scheduled: (none)");
  });
});

describe("boardSummaryLine open-only math (issue #140)", () => {
  const doc = "# Handover - 2026-10-04 · session s · 100k tokens → handoff\n";
  const t = (content: string, status: Todo["status"]): Todo => ({
    content,
    status,
  });
  // Fixtures are REAL renderBoard output (markdown, Andryo 2026-10-18):
  // closed items are '- ~~x~~' (skipped by the parser), so the
  // string-parse fallback is open-only. The production Mission path still
  // reads structured openTodos — this text is the doc-scraping fallback.

  test("structured path: 2 pending after 3 completed → open-only line (F1 repro)", () => {
    // The reviewer's exact repro: completed items listed first (normal
    // top-down work order). The string-parse fallback over the SAME board
    // would show 'done one; done two; done three' as the mission.
    const todos: Todo[] = [
      t("done one", "completed"),
      t("done two", "completed"),
      t("done three", "completed"),
      t("open one", "pending"),
      t("open two", "pending"),
    ];
    const board = renderBoard(todos);
    const k = parseKickoff(doc, {
      todoBoard: board,
      openTodos: { count: 2, items: ["open one", "open two"] },
    });
    expect(k.split("\n")[0]).toBe("Mission: 2 open: open one; open two");
  });
  test("structured path: 5 open + 2 completed + 1 cancelled → first 3 open (+2 more)", () => {
    const todos: Todo[] = [
      t("done one", "completed"),
      t("done two", "completed"),
      t("dropped one", "cancelled"),
      t("open one", "pending"),
      t("open two", "pending"),
      t("open three", "in_progress"),
      t("open four", "pending"),
      t("open five", "pending"),
    ];
    const board = renderBoard(todos);
    const k = parseKickoff(doc, {
      todoBoard: board,
      openTodos: {
        count: 5,
        items: ["open one", "open two", "open three", "open four", "open five"],
      },
    });
    expect(k.split("\n")[0]).toBe(
      "Mission: 5 open: open one; open two; open three (+2 more)",
    );
  });
  test("structured path: all completed → '0 open'", () => {
    const board = renderBoard([
      t("done one", "completed"),
      t("done two", "completed"),
    ]);
    const k = parseKickoff(doc, {
      todoBoard: board,
      openTodos: { count: 0, items: [] },
    });
    expect(k.split("\n")[0]).toBe("Mission: 0 open");
  });
  test("fallback on REAL render: 6 open + 5 completed → '(+3 more)' open-only math", () => {
    // no openTodos: the string-parse fallback over real renderer output.
    // Open items listed first, so the shown list is open; the (+N more)
    // math must be open-only (max(0, 6 - 3) = 3, not 11 - 3 = 8).
    const todos: Todo[] = [
      t("open one", "pending"),
      t("open two", "pending"),
      t("open three", "in_progress"),
      t("open four", "pending"),
      t("open five", "pending"),
      t("open six", "pending"),
      t("done one", "completed"),
      t("done two", "completed"),
      t("done three", "completed"),
      t("done four", "completed"),
      t("done five", "completed"),
    ];
    const k = parseKickoff(doc, { todoBoard: renderBoard(todos) });
    expect(k.split("\n")[0]).toBe(
      "Mission: 6 open: open one; open two; open three (+3 more)",
    );
  });
  test("fallback: closed items (~~) are excluded - old gutter limit is gone", () => {
    // Same board as the F1 repro, parsed as a string: strikethrough marks
    // closed items, so the shown list is genuinely open-only (the old
    // renderBoardPlain limit - completed shared the pending gutter - is
    // gone with the markdown board).
    const todos: Todo[] = [
      t("done one", "completed"),
      t("done two", "completed"),
      t("done three", "completed"),
      t("open one", "pending"),
      t("open two", "pending"),
    ];
    const board = renderBoard(todos);
    expect(parseKickoff(doc, { todoBoard: board }).split("\n")[0]).toBe(
      "Mission: 2 open: open one; open two",
    );
  });
  test("fallback no header → item-count branch (synthetic shape)", () => {
    // renderBoard always emits a header; this synthetic no-header shape
    // pins the fallback's count branch. Closed items (~~) are excluded,
    // so the count is open-only.
    const b = ["- open a", "- open b", "- ~~done c~~"].join("\n");
    expect(parseKickoff(doc, { todoBoard: b }).split("\n")[0]).toBe(
      "Mission: 2 todos: open a; open b",
    );
  });
  test("fallback: '~~' closed items are skipped (strikethrough = closed)", () => {
    // The markdown board's closed marker is the parser's skip rule; this
    // pins it for hand-written / doc-scraped strings too.
    const b = ["- open a", "- ~~done c~~"].join("\n");
    expect(parseKickoff(doc, { todoBoard: b }).split("\n")[0]).toBe(
      "Mission: 1 todos: open a",
    );
  });
});

// ─── issue #134: post-compact worker amnesia (live seed state) ───────────────

describe("parseKickoff live state (issue #134)", () => {
  // The deterministic doc shape: NO Mission / In-flight sections — the LLM
  // prose was retired, so doc-scraping both always yielded (none).
  const detDoc = [
    "# Handover - 2026-10-03 · session s · 246k tokens → handoff",
    "",
    "## Transcript (about to be compacted)",
    "[user] work the thing",
    "",
    "## State",
    "- context: 246k / 262k tokens (94%)",
    "- dispatch:",
    "**jobs · 1 in flight**",
    "",
    "- 20261003-081922-478435 worker · 01:07:43 · task line",
    "- todos:",
    "**todos · 2 open**",
    "",
    "- ship the bridge",
    "- **wire the compact**",
    "",
    "## Last user asks",
    "1. first ask",
    "2. Don't matter neon is down",
  ].join("\n");
  const jobsFrame = [
    "**jobs · 1 in flight**",
    "",
    "- 20261003-081922-478435 worker · 01:07:43 · task line",
    "",
    "**recent (newest first) · 1**",
    "",
    "- ok · 2h · 20261003-010101-111111",
  ].join("\n");
  const board = [
    "**todos · 2 open**",
    "",
    "- ship the bridge",
    "- **wire the compact**",
  ].join("\n");

  test("live dispatch frame → In-flight carries the ticket id", () => {
    const k = parseKickoff(detDoc, {
      dispatchText: jobsFrame,
      todoBoard: board,
    });
    const lines = k.split("\n");
    expect(lines[1]).toBe(
      "In-flight: 20261003-081922-478435 worker · 01:07:43",
    );
    // last ask is preserved from the doc as before
    expect(lines[2]).toBe("Last ask: 2. Don't matter neon is down");
  });
  test("live board → Mission is the open-board summary", () => {
    const k = parseKickoff(detDoc, {
      dispatchText: jobsFrame,
      todoBoard: board,
    });
    expect(k.split("\n")[0]).toBe(
      "Mission: 2 open: ship the bridge; wire the compact",
    );
  });
  test("empty board + zero jobs → both (none)", () => {
    const k = parseKickoff(detDoc, {
      dispatchText: "**jobs · none in flight**",
      todoBoard: "",
    });
    const lines = k.split("\n");
    expect(lines[0]).toBe("Mission: (none)");
    expect(lines[1]).toBe("In-flight: (none)");
  });
  test("deterministic doc without live state → (none) (the amnesia pin)", () => {
    const k = parseKickoff(detDoc);
    const lines = k.split("\n");
    expect(lines[0]).toBe("Mission: (none)");
    expect(lines[1]).toBe("In-flight: (none)");
    expect(lines[4]).toBe(ORCHESTRATOR_PRIME_LINE);
  });
  test("multiple in-flight jobs → '; '-joined on one line", () => {
    const multi = [
      "**jobs · 2 in flight**",
      "",
      "- 20261003-081922-478435 worker · 01:07:43",
      "- 20261003-090000-123456 reviewer · 00:12:00",
    ].join("\n");
    const k = parseKickoff(detDoc, { dispatchText: multi, todoBoard: "" });
    expect(k.split("\n")[1]).toBe(
      "In-flight: 20261003-081922-478435 worker · 01:07:43; 20261003-090000-123456 reviewer · 00:12:00",
    );
  });
  test("renderDeterministic doc + live state → seed carries the ticket id", () => {
    const state = extractDeterministic(basePrep(), [], {
      ...emptyCtx,
      dispatchText: jobsFrame,
      todoText: board,
    });
    const doc = renderDeterministic(
      state,
      serializeTranscript(basePrep()),
      buildHeader(NOW, "s", 246_000),
    );
    const k = parseKickoff(doc, { dispatchText: jobsFrame, todoBoard: board });
    expect(k).toContain("In-flight: 20261003-081922-478435 worker · 01:07:43");
    expect(k).toContain("Mission: 2 open: ship the bridge; wire the compact");
    expect(k).toContain(ORCHESTRATOR_PRIME_LINE);
  });
});

// ─── Fresh window + seed kickoff (PR2 mechanism B) ───────────────────────────

describe("fresh window (just-seeded guard)", () => {
  let tmp = "";
  let storeDir = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-fresh-"));
    storeDir = path.join(tmp, "handovers");
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  test("no store → not fresh", () => {
    expect(lastHandoffAt(storeDir, tmp)).toBe(0);
    expect(isHandoffFreshWindow(storeDir, NOW.getTime(), tmp)).toBe(false);
  });
  test("fresh doc (now) → fresh; 6m later → not fresh", () => {
    writeHandover("# d", { storeDir, now: NOW });
    expect(lastHandoffAt(storeDir, tmp)).toBe(NOW.getTime());
    expect(isHandoffFreshWindow(storeDir, NOW.getTime() + 60_000, tmp)).toBe(
      true,
    );
    expect(
      isHandoffFreshWindow(storeDir, NOW.getTime() + 6 * 60_000, tmp),
    ).toBe(false);
    expect(
      isHandoffFreshWindow(
        storeDir,
        NOW.getTime() + HANDOFF_FRESH_WINDOW_MS,
        tmp,
      ),
    ).toBe(false);
  });
  test("corrupt latest.md → not fresh (guard degrades open)", () => {
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(path.join(storeDir, "latest.md"), "path: /nope\n");
    expect(isHandoffFreshWindow(storeDir, Date.now(), tmp)).toBe(false);
  });
});

describe("buildSeedKickoff (F4/F8)", () => {
  const doc = [
    "# Handover - 2026-09-23 · session s · 100k tokens → handoff",
    "",
    "## 1 · Mission",
    "Ship the bridge with tests.",
    "",
    "## 2 · In-flight (NOW)",
    "Wiring the compact handler.",
    "",
    "## 10 · Last 3 user asks",
    "1. do the thing",
  ].join("\n");
  test("digest + forced read of latest.md + pending-question instruction", () => {
    const home = "/home/monky";
    const k = buildSeedKickoff(doc, "~/.jarate/handovers", home);
    const lines = k.split("\n");
    // preamble + 5-line digest + the read instruction
    expect(lines[1]).toBe("Mission: Ship the bridge with tests.");
    expect(lines[2]).toBe("In-flight: Wiring the compact handler.");
    expect(lines[3]).toBe("Last ask: 1. do the thing");
    expect(lines[4]).toBe("Scheduled: (none)");
    expect(lines[5]).toBe(ORCHESTRATOR_PRIME_LINE);
    expect(lines[6]).toBe(
      `Read ${path.join(home, ".jarate", "handovers", "latest.md")} before continuing. Answer the last pending user question if any.`,
    );
  });
  test("live state → seed carries ticket id + orchestrator line (issue #134)", () => {
    const detDoc = [
      "# Handover - 2026-10-03 · session s · 246k tokens → handoff",
      "",
      "## State",
      "- dispatch:",
      "┌ jobs · 1 in flight",
      "┣ 20261003-081922-478435 worker · 01:07:43",
      "└",
      "",
      "## Last user asks",
      "1. ask",
    ].join("\n");
    const k = buildSeedKickoff(detDoc, "/abs/handovers", "/home/monky", {
      dispatchText:
        "**jobs · 1 in flight**\n\n- 20261003-081922-478435 worker · 01:07:43",
      todoBoard: "**todos · 1 open**\n\n- ship it",
    });
    expect(k).toContain("In-flight: 20261003-081922-478435 worker · 01:07:43");
    expect(k).toContain("Mission: 1 open: ship it");
    expect(k).toContain(ORCHESTRATOR_PRIME_LINE);
    expect(k).toContain("Last ask: 1. ask");
  });
  test("absolute storeDir is not re-expanded", () => {
    const k = buildSeedKickoff(doc, "/abs/handovers", "/home/monky");
    expect(k).toContain("Read /abs/handovers/latest.md before continuing.");
  });
});

describe("#380 (I3): buildSeedKickoff leads with the in-window ledger lines", () => {
  let tmp = "";
  let oldHome = "";
  let storeDir = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-380s-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = tmp;
    storeDir = path.join(tmp, "handovers");
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("in-window ledger lines (one acked + two unacked) lead the seed, before the Mission line", () => {
    fs.mkdirSync(path.join(tmp, "instructions"), { recursive: true });
    const now = Date.now();
    const lines = [
      JSON.stringify({
        ts: now - 25 * 60_000,
        msgId: "case1",
        authorId: "op1",
        body: "helium stays as is, the upgrade option is off the table",
      }),
      JSON.stringify({ ackAllBefore: now - 24 * 60_000 }),
      JSON.stringify({
        ts: now - 27_000,
        msgId: "case2a",
        authorId: "op1",
        body: "do not restart the box",
      }),
      JSON.stringify({
        ts: now - 5_000,
        msgId: "case2b",
        authorId: "op1",
        body: "keep the 1-GPU pin",
      }),
    ];
    fs.writeFileSync(
      path.join(tmp, "instructions", "ch1.jsonl"),
      lines.join("\n"),
    );
    const k = buildSeedKickoff(
      [
        "# Handover - 2026-11-24 · session s · 100k tokens → handoff",
        "",
        "## 1 · Mission",
        "64G box upgrade decision (the board framing the instruction kills)",
        "",
        "## State",
        "- todos: 1 open: 64G box upgrade decision",
        "",
        "## Last user asks",
        "(none)",
      ].join("\n"),
      storeDir,
      tmp,
    );
    // every in-window ledger line is in the seed (I3: acked OR unacked)
    expect(k).toContain(
      "helium stays as is, the upgrade option is off the table",
    );
    expect(k).toContain("do not restart the box");
    expect(k).toContain("keep the 1-GPU pin");
    // and BEFORE the Mission line (the board-derived framing)
    expect(k.indexOf("case1")).toBeLessThan(k.indexOf("Mission:"));
    expect(k.indexOf("case2a")).toBeLessThan(k.indexOf("Mission:"));
    // unacked entries lead the block
    expect(k.indexOf("case2a")).toBeLessThan(k.indexOf("case1"));
  });
  test("no ledger → seed is unchanged (no inbounds block)", () => {
    const k = buildSeedKickoff(
      [
        "# Handover - 2026-11-24 · session s · 100k tokens → handoff",
        "",
        "## 1 · Mission",
        "1 open: ship it",
        "",
        "## Last user asks",
        "(none)",
      ].join("\n"),
      storeDir,
      tmp,
    );
    expect(k).not.toContain("Recent operator inbounds");
    expect(k.split("\n")[1]).toBe("Mission: 1 open: ship it");
  });
});

// ─── resolveHandoffSettings ─────────────────────────────────────────────────

describe("resolveHandoffSettings", () => {
  let tmp = "";
  let oldHome = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-cfg-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = path.join(tmp, "home");
    fs.mkdirSync(path.join(tmp, "home", ".pi", "agent"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "proj", ".pi"), { recursive: true });
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const write = (p: string, obj: unknown) =>
    fs.writeFileSync(p, JSON.stringify(obj));

  test("defaults: enabled TRUE (PR2), threshold 0.8", () => {
    const s = resolveHandoffSettings(path.join(tmp, "proj"), {});
    expect(s.enabled).toBe(true);
    expect(s.threshold).toBe(0.8);
    // (restartFileCap removed — c863c341 made every compact restart,
    // "no size gate"; the dead config is gone, test-fidelity audit F3.)
    expect(s.sizeGuardTokens).toBe(12_000);
    expect(s.storeDir).toBe("~/.jarate/handovers");
  });
  test("global handoff block is read", () => {
    write(path.join(tmp, "home", ".pi", "agent", "settings.json"), {
      handoff: { enabled: true, threshold: 0.9 },
    });
    const s = resolveHandoffSettings(path.join(tmp, "proj"), {});
    expect(s.enabled).toBe(true);
    expect(s.threshold).toBe(0.9);
  });
  test("project block overrides global", () => {
    write(path.join(tmp, "home", ".pi", "agent", "settings.json"), {
      handoff: { enabled: true, threshold: 0.9 },
    });
    write(path.join(tmp, "proj", ".pi", "settings.json"), {
      handoff: { threshold: 0.7, sizeGuardTokens: 9000 },
    });
    const s = resolveHandoffSettings(path.join(tmp, "proj"), {});
    expect(s.enabled).toBe(true);
    expect(s.threshold).toBe(0.7);
    expect(s.sizeGuardTokens).toBe(9000);
  });
  test("env HANDOFF_THRESHOLD overrides settings", () => {
    write(path.join(tmp, "proj", ".pi", "settings.json"), {
      handoff: { threshold: 0.7 },
    });
    const s = resolveHandoffSettings(path.join(tmp, "proj"), {
      HANDOFF_THRESHOLD: "0.55",
    } as NodeJS.ProcessEnv);
    expect(s.threshold).toBe(0.55);
  });
  test("env HANDOFF_ENABLED overrides settings both ways", () => {
    write(path.join(tmp, "home", ".pi", "agent", "settings.json"), {
      handoff: { enabled: false },
    });
    expect(
      resolveHandoffSettings(path.join(tmp, "proj"), {
        HANDOFF_ENABLED: "1",
      } as NodeJS.ProcessEnv).enabled,
    ).toBe(true);
    expect(
      resolveHandoffSettings(path.join(tmp, "proj"), {
        HANDOFF_ENABLED: "true",
      } as NodeJS.ProcessEnv).enabled,
    ).toBe(true);
    write(path.join(tmp, "home", ".pi", "agent", "settings.json"), {
      handoff: { enabled: true },
    });
    expect(
      resolveHandoffSettings(path.join(tmp, "proj"), {
        HANDOFF_ENABLED: "0",
      } as NodeJS.ProcessEnv).enabled,
    ).toBe(false);
    // unset env → settings value stands
    expect(
      resolveHandoffSettings(path.join(tmp, "proj"), {} as NodeJS.ProcessEnv)
        .enabled,
    ).toBe(true);
  });
  test("invalid values fall back to defaults", () => {
    write(path.join(tmp, "proj", ".pi", "settings.json"), {
      handoff: { threshold: 2.5, sizeGuardTokens: -5, storeDir: "" },
    });
    const s = resolveHandoffSettings(path.join(tmp, "proj"), {});
    expect(s.threshold).toBe(HANDOFF_DEFAULTS.threshold);
    expect(s.sizeGuardTokens).toBe(HANDOFF_DEFAULTS.sizeGuardTokens);
    expect(s.storeDir).toBe(HANDOFF_DEFAULTS.storeDir);
  });
  test("env override wins over an invalid settings value", () => {
    write(path.join(tmp, "proj", ".pi", "settings.json"), {
      handoff: { threshold: "nope" },
    });
    const s = resolveHandoffSettings(path.join(tmp, "proj"), {
      HANDOFF_THRESHOLD: "0.6",
    } as NodeJS.ProcessEnv);
    expect(s.threshold).toBe(0.6);
  });
});

// ─── buildHandover (LLM seam) ───────────────────────────────────────────────

describe("buildHandover", () => {
  let tmp = "";
  let oldHome = "";
  let storeDir = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-build-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = tmp;
    storeDir = path.join(tmp, "handovers");
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const settings = (over: Partial<HandoffSettings> = {}): HandoffSettings => ({
    ...HANDOFF_DEFAULTS,
    storeDir,
    enabled: true,
    ...over,
  });
  const ctx: any = {
    cwd: tmp,
    model: { id: "m", name: "M", provider: "p" },
    modelRegistry: {},
    sessionManager: {
      getSessionFile: () => null,
      getSessionId: () => "sess-77",
      getEntries: () => new Array(5).fill({ type: "message" }),
    },
    getContextUsage: () => ({
      tokens: 200_000,
      contextWindow: 262_144,
      percent: 76,
    }),
  };

  test("deterministic: doc returned, written to store", async () => {
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      now: NOW,
    });
    expect(doc).toContain("session sess-77");
    expect(doc).toContain("## Transcript");
    expect(doc).toContain("## References");
    expect(doc).toContain("## State");
    const files = fs.readdirSync(storeDir);
    expect(files).toContain("latest.md");
    expect(loadPreviousHandover({ storeDir })).toBe(doc);
    const tags = parsePriorTags(doc);
    expect(tags.readFiles).toContain("/home/monky/code/app/src/a.ts");
    expect(tags.modifiedFiles).toContain("/home/monky/code/app/src/b.ts");
  });

  test("deterministic: transcript span is embedded in the doc", async () => {
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      now: NOW,
    });
    // the actual user/assistant/tool text from the span is in the doc
    expect(doc).toContain("fix the bug in PR #42"); // user ask
    expect(doc).toContain("ok, reading /home/monky/code/app/src/a.ts"); // assistant reply
  });
  test("deterministic: kept tail is carried into the doc in full (RCA F2)", async () => {
    const p = basePrep();
    p.firstKeptEntryId = "keep-tail-1";
    const doc = await buildHandover({
      preparation: p,
      branchEntries: [
        {
          id: "summarized-1",
          type: "message",
          message: { role: "user", content: "old summarized work" },
        } as any,
        {
          id: "keep-tail-1",
          type: "message",
          message: { role: "user", content: "kept work A" },
        } as any,
        {
          id: "keep-tail-2",
          type: "message",
          message: { role: "assistant", content: "kept work B" },
        } as any,
      ],
      ctx,
      settings: settings(),
      now: NOW,
    });
    // new deterministic section title: the doc leads with current state
    expect(doc).toContain("## Transcript (current state first)");
    // the kept tail (dropped from pi's context by the restart) is in the doc
    expect(doc).toContain("[user] kept work A");
    expect(doc).toContain("[assistant] kept work B");
    expect(doc).toContain("…[older span]");
    // tail before span, and the summarized entry stays out of the tail
    const iTail = doc.indexOf("kept work A");
    const iSpan = doc.indexOf("fix the bug in PR #42");
    expect(iTail).toBeGreaterThan(-1);
    expect(iTail).toBeLessThan(iSpan);
    expect(doc).not.toContain("old summarized work");
  });

  test("deterministic: prior tags flow into the new doc", async () => {
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      priorDoc: PRIOR_DOC,
      now: NOW,
    });
    const tags = parsePriorTags(doc);
    expect(tags.readFiles).toContain("/home/monky/code/app/src/old1.ts");
    expect(tags.readFiles).toContain("/home/monky/code/app/src/a.ts");
    expect(tags.modifiedFiles).toContain("/home/monky/code/app/src/old3.ts");
  });

  test("deterministic: huge transcript is size-guarded to the budget", async () => {
    const hugePrep = {
      ...basePrep(),
      messagesToSummarize: Array.from(
        { length: 200 },
        (_, i) =>
          ({
            role: "assistant",
            content: [
              {
                type: "text",
                text: `done item ${i} with enough words to burn real token budget for the size guard test`,
              },
            ],
          }) as any,
      ),
    };
    const doc = await buildHandover({
      preparation: hugePrep,
      branchEntries: [],
      ctx,
      settings: settings({ sizeGuardTokens: 5_000 }),
      now: NOW,
    });
    expect(estTokens(doc)).toBeLessThanOrEqual(5_000);
  });

  test("deterministic: empty transcript -> (none), no throw", async () => {
    const prep = {
      ...basePrep(),
      messagesToSummarize: [],
      turnPrefixMessages: [],
    };
    const doc = await buildHandover({
      preparation: prep,
      branchEntries: [],
      ctx,
      settings: settings(),
      now: NOW,
    });
    expect(doc).toContain("## Transcript");
  });

  test("doc State box carries the pending task (issue #140)", async () => {
    // HOME is tmp: write the task store the way tasks.test.ts does it.
    const dir = path.join(tmp, ".pi", "agent", "tasks");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        tasks: [
          {
            id: "m3x2k9-ab12",
            channelId: "ch1",
            channelName: "franky",
            prompt: "fire the morning check",
            kind: "at",
            atMs: NOW.getTime() + 5 * 3600_000,
            createdAt: NOW.getTime(),
            nextFireAt: NOW.getTime() + 5 * 3600_000,
            status: "pending",
          },
        ],
      }),
    );
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      now: NOW,
    });
    expect(doc).toContain("- scheduled:");
    expect(doc).toContain("m3x2k9-ab12");
    expect(doc).toContain("fire the morning check");
    // the scheduled block sits after dispatch, before todos
    const iDispatch = doc.indexOf("- dispatch:");
    const iScheduled = doc.indexOf("- scheduled:");
    const iTodos = doc.indexOf("- todos:");
    expect(iDispatch).toBeGreaterThan(-1);
    expect(iScheduled).toBeGreaterThan(iDispatch);
    expect(iTodos).toBeGreaterThan(iScheduled);
  });

  test("empty task store → '- scheduled:' (none) in the doc State box", async () => {
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      now: NOW,
    });
    expect(doc).toMatch(/- scheduled:\n {2}\(none\)/);
  });

  test("instructions: 'Operator focus' line in the State section", async () => {
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      instructions: "focus on the deploy gate",
      now: NOW,
    });
    expect(doc).toContain("- Operator focus: focus on the deploy gate");
    // the line sits inside the State section (after todos, before the
    // next section) — nothing else in the doc format changes
    const iState = doc.indexOf("## State");
    const iTodos = doc.indexOf("- todos:");
    const iFocus = doc.indexOf("- Operator focus:");
    const iNext = doc.indexOf("## References");
    expect(iFocus).toBeGreaterThan(iState);
    expect(iFocus).toBeGreaterThan(iTodos);
    expect(iFocus).toBeLessThan(iNext);
  });

  test("no instructions: no 'Operator focus' line (format unchanged)", async () => {
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      now: NOW,
    });
    expect(doc).not.toContain("Operator focus");
  });

  test("blank instructions: trimmed, no line", async () => {
    const doc = await buildHandover({
      preparation: basePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      instructions: "   ",
      now: NOW,
    });
    expect(doc).not.toContain("Operator focus");
  });
});

// ─── liveKickoffState: the task store enters the seed (issue #140) ─────────

describe("liveKickoffState scheduled pipe (issue #140)", () => {
  let tmp = "";
  let oldHome = "";

  const writeTasks = (tasks: unknown[]) => {
    const dir = path.join(tmp, ".pi", "agent", "tasks");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "tasks.json"), JSON.stringify({ tasks }));
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-live-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = tmp;
  });

  afterEach(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("pending + claimed tasks → scheduledText, cap 5 lines", () => {
    const t = (id: string) => ({
      id,
      channelId: "ch1",
      channelName: "franky",
      prompt: `prompt for ${id}`,
      kind: "at",
      atMs: NOW.getTime() + 60_000,
      createdAt: NOW.getTime(),
      nextFireAt: NOW.getTime() + 60_000,
      status: "pending",
    });
    const tasks: unknown[] = Array.from({ length: 7 }, (_, i) =>
      t(`task-${i}`),
    );
    tasks.push({
      ...t("claimed-1"),
      status: "claimed",
      claimedAt: NOW.getTime(),
    });
    writeTasks(tasks);
    const lines = (liveKickoffState(tmp).scheduledText ?? "").split("\n");
    expect(lines).toHaveLength(5); // cap 5
    expect(lines[0]).toContain("task-0");
    expect(lines[0]).toContain("prompt for task-0");
  });
  test("empty store → null", () => {
    writeTasks([]);
    expect(liveKickoffState(tmp).scheduledText).toBeNull();
  });
  test("missing file → null (a missing store cannot break the seed)", () => {
    expect(liveKickoffState(tmp).scheduledText).toBeNull();
  });
  test("corrupt store → null (a corrupt store cannot break the seed)", () => {
    const dir = path.join(tmp, ".pi", "agent", "tasks");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "tasks.json"), "{not json");
    expect(liveKickoffState(tmp).scheduledText).toBeNull();
  });
  test("wrong-shape store → null", () => {
    const dir = path.join(tmp, ".pi", "agent", "tasks");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "tasks.json"), JSON.stringify({ nope: 1 }));
    expect(liveKickoffState(tmp).scheduledText).toBeNull();
  });
  test("liveKickoffState: todoBoard + openTodos from ONE board load (F1)", () => {
    // channel config scoped to the tmp cwd (one default channel, ch1)
    const piDir = path.join(tmp, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({
        channels: [{ id: "ch1", name: "franky", enabled: true, default: true }],
      }),
    );
    const todos: Todo[] = [
      { content: "done one", status: "completed" },
      { content: "done two", status: "completed" },
      { content: "open one", status: "pending" },
      { content: "open two", status: "in_progress" },
    ];
    saveBoard({ channelId: "ch1", todos, updatedAt: "" }, tmp);
    const live = liveKickoffState(tmp);
    // todoBoard is the REAL renderBoard markdown text (completed = ~~)
    expect(live.todoBoard).toBe(renderBoard(todos));
    // openTodos: open only (pending | in_progress), board order
    expect(live.openTodos).toEqual({
      count: 2,
      items: ["open one", "open two"],
    });
  });
  test("liveKickoffState: empty board → todoBoard + openTodos both null", () => {
    const piDir = path.join(tmp, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({
        channels: [{ id: "ch1", name: "franky", enabled: true, default: true }],
      }),
    );
    saveBoard({ channelId: "ch1", todos: [], updatedAt: "" }, tmp);
    const live = liveKickoffState(tmp);
    expect(live.todoBoard).toBeNull();
    expect(live.openTodos).toBeNull();
  });
});

// ─── session_before_compact wiring (index.ts) ───────────────────────────────

describe("session_before_compact wiring", () => {
  let tmp = "";
  let oldHome = "";
  let handlers: Record<string, (...a: any[]) => any> = {};
  let fetchCalls: { url: string; method: string; body?: any }[] = [];
  let sent: any[] = [];
  let ctx: any;
  let compacts = 0;
  const realFetch = globalThis.fetch;

  const mkEvent = (reason: string, customInstructions?: string) => ({
    type: "session_before_compact",
    preparation: basePrep(),
    branchEntries: [],
    reason,
    willRetry: false,
    signal: new AbortController().signal,
    customInstructions,
  });

  const channelPosts = () =>
    fetchCalls
      .filter(
        (c) => c.url.includes("/channels/ch1/messages") && c.method === "POST",
      )
      .map(
        (c) =>
          (typeof c.body === "string" ? JSON.parse(c.body) : c.body).content,
      );

  const writeSettings = (obj: unknown) =>
    fs.writeFileSync(
      path.join(tmp, "proj", ".pi", "settings.json"),
      JSON.stringify(obj),
    );

  const CHANNELS = [
    {
      id: "ch1",
      name: "Test",
      type: "discord",
      botToken: "tok1",
      ownerUserId: "uid",
      ack: true,
    },
  ];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-wiring-"));
    oldHome = process.env.HOME || "";
    const home = path.join(tmp, "home");
    process.env.HOME = home;
    fs.mkdirSync(path.join(tmp, "proj", ".pi"), { recursive: true });
    writeSettings({
      channels: CHANNELS,
      handoff: {
        enabled: true,
        storeDir: path.join(home, ".jarate", "handovers"),
      },
    });
    handlers = {};
    fetchCalls = [];
    sent = [];
    compacts = 0;
    const pi: any = {
      registerMessageRenderer: () => {},
      registerTool: () => {},
      on: (n: string, fn: any) => {
        handlers[n] = fn;
      },
      sendMessage: (m: any) => {
        sent.push(m);
      },
    };
    extension(pi);
    ctx = {
      cwd: path.join(tmp, "proj"),
      ui: { setStatus: () => {} },
      isIdle: () => true,
      hasPendingMessages: () => false,
      abort: () => {},
      compact: () => {
        compacts++;
      },
      modelRegistry: { getAvailable: () => [] },
      getContextUsage: () => ({
        tokens: 210_000,
        contextWindow: 262_144,
        percent: 80.1,
      }),
      model: { id: "cur", name: "Cur", provider: "test" },
      sessionManager: {
        getSessionFile: () => null,
        getSessionId: () => "sess-9",
        getEntries: () => new Array(12).fill({ type: "message" }),
      },
      shutdown: () => {},
    };
    globalThis.fetch = (async (url: any, init?: any) => {
      fetchCalls.push({
        url: String(url),
        method: init?.method ?? "GET",
        body: init?.body,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "out1" }),
        text: async () => "",
      };
    }) as any;
    seedChannelStateForTest("ch1", "ch1", path.join(tmp, "tmp"));
    setChannelCursor("ch1", "1000");
    setSystemdRestartHookForTest(() => {});
  });

  afterEach(() => {
    setHandoffInFlight(false);
    setHandoffRestartArmed(false);
    stopAllOpTicks();
    clearAllCompacting();
    settlePiCompact();
    clearDiscordStatesForTest();
    process.env.HOME = oldHome;
    globalThis.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("disabled (explicit opt-out): built-in path", async () => {
    writeSettings({ channels: CHANNELS, handoff: { enabled: false } }); // explicit opt-out
    const out = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(out).toBeUndefined();
    expect(isHandoffInFlight()).toBe(false);
  });

  test("enabled + manual → CompactionResult with durable doc + details tags", async () => {
    const out = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(out).toBeDefined();
    const c = out.compaction;
    expect(c.summary).toContain("# Handover - ");
    expect(c.summary).toContain("## Transcript");
    expect(c.summary).toContain("fix the bug in PR #42");
    expect(c.firstKeptEntryId).toBe("entry-keep-1");
    expect(c.tokensBefore).toBe(183_000);
    expect(c.details.readFiles).toContain("/home/monky/code/app/src/a.ts");
    expect(c.details.modifiedFiles).toContain("/home/monky/code/app/src/b.ts");
    // doc persisted to the store
    expect(
      fs.existsSync(
        path.join(tmp, "home", ".jarate", "handovers", "latest.md"),
      ),
    ).toBe(true);
    expect(isHandoffInFlight()).toBe(false);
  });

  test("/compact instructions: 'Operator focus' line in the doc State section", async () => {
    const out = await handlers.session_before_compact(
      mkEvent("manual", "focus on the deploy gate"),
      ctx,
    );
    expect(out).toBeDefined();
    expect(out.compaction.summary).toContain(
      "- Operator focus: focus on the deploy gate",
    );
    // the line sits inside the State section (before the next section)
    const iState = out.compaction.summary.indexOf("## State");
    const iFocus = out.compaction.summary.indexOf("- Operator focus:");
    const iNext = out.compaction.summary.indexOf("## References");
    expect(iFocus).toBeGreaterThan(iState);
    expect(iFocus).toBeLessThan(iNext);
  });

  test("no /compact instructions: no 'Operator focus' line", async () => {
    const out = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(out).toBeDefined();
    expect(out.compaction.summary).not.toContain("Operator focus");
  });

  test("arms the restart when it writes a doc (issue #85: compact -> fresh session)", async () => {
    expect(isHandoffRestartArmed()).toBe(false);
    const out = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(out).toBeDefined();
    // A doc was written -> the triggering restart is armed, so it is exempt
    // from the fresh window this doc just set (maybeHandoffRestart).
    expect(isHandoffRestartArmed()).toBe(true);
  });

  test("does not arm the restart on the built-in path (no doc written)", async () => {
    writeSettings({ channels: CHANNELS, handoff: { enabled: false } });
    expect(isHandoffRestartArmed()).toBe(false);
    const out = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(out).toBeUndefined();
    expect(isHandoffRestartArmed()).toBe(false); // no doc -> no arm
  });

  test("enabled + threshold: at/over HANDOFF_THRESHOLD → handover", async () => {
    const out = await handlers.session_before_compact(
      mkEvent("threshold"),
      ctx,
    );
    expect(out).toBeDefined();
    expect(out.compaction.summary).toContain("183k tokens → handoff");
  });

  test("enabled + threshold under the line → built-in path", async () => {
    ctx.getContextUsage = () => ({
      tokens: 180_000,
      contextWindow: 262_144,
      percent: 68.7,
    });
    const out = await handlers.session_before_compact(
      mkEvent("threshold"),
      ctx,
    );
    expect(out).toBeUndefined();
  });

  test("deterministic: no LLM call, so no fallback needed (500 is gone)", async () => {
    // The old LLM-failure→fallback path is gone: there is no LLM call, so
    // there is no 500 to fall back from. A manual compact always produces
    // the doc.
    const out = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(out).toBeDefined();
    expect(out?.compaction?.summary).toContain("## Transcript");
    expect(isHandoffInFlight()).toBe(false);
  });

  test("F10: in-flight flag set synchronously; concurrent compaction refused", async () => {
    const p1 = handlers.session_before_compact(mkEvent("manual"), ctx);
    // handler entry is sync up to the first await: flag is already set
    expect(isHandoffInFlight()).toBe(true);
    const p2 = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(p2).toBeUndefined(); // gated while p1 is in flight
    const out1 = await p1;
    expect(out1).toBeDefined();
    expect(isHandoffInFlight()).toBe(false);
  });

  test("/handover: owner triggers compact, disabled notice posted (opt-out)", async () => {
    writeSettings({ channels: CHANNELS, handoff: { enabled: false } }); // handoff opted out
    const msg: ChannelMessage = {
      channelId: "ch1",
      channelName: "Test",
      channelType: "discord",
      messageId: "m1",
      from: "owner",
      fromId: "uid",
      body: "/handover",
      timestamp: new Date().toISOString(),
      attachments: [],
      isRoom: false,
    };
    await handleInbound(
      { on: () => {}, sendMessage: () => {} } as any,
      msg,
      ctx,
    );
    expect(compacts).toBe(1);
    expect(
      channelPosts().some((p: string) => p.includes("handoff disabled")),
    ).toBe(true);
  });

  test("/handover: non-owner not executed, falls through as plain text", async () => {
    const msg: ChannelMessage = {
      channelId: "ch1",
      channelName: "Test",
      channelType: "discord",
      messageId: "m2",
      from: "stranger",
      fromId: "other",
      body: "/handover",
      timestamp: new Date().toISOString(),
      attachments: [],
      isRoom: false,
    };
    const pi: any = {
      on: () => {},
      sendMessage: (m: any) => {
        sent.push(m);
      },
    };
    await handleInbound(pi, msg, ctx);
    expect(compacts).toBe(0);
    expect(isCompacting("ch1")).toBe(false);
    // not the owner: refused explicitly — never handed to pi as plain text
    // (2026-09-23: a recognised command silently became a prompt when the
    // sender was not permitted, which reads as the bridge ignoring commands)
    expect(sent).toHaveLength(0);
  });
});

// ─── Proactive token-% auto-compact gate (agent_end wiring) ───────────────
// After every settled turn: context at/over the handoff threshold, nothing
// in flight → the same compact /compact runs (startCompact). The doc is
// written by the session_before_compact path; the size gate on
// session_compact decides the restart as before.

describe("auto-compact token-% gate", () => {
  let tmp = "";
  let oldHome = "";
  let handlers: Record<string, (...a: any[]) => any> = {};
  let fetchCalls: { url: string; method: string; body?: any }[] = [];
  let ctx: any;
  let compacts = 0;
  const realFetch = globalThis.fetch;

  const mkEvent = (reason: string) => ({
    type: "session_before_compact",
    preparation: basePrep(),
    branchEntries: [],
    reason,
    willRetry: false,
    signal: new AbortController().signal,
  });

  const writeSettings = (obj: unknown) =>
    fs.writeFileSync(
      path.join(tmp, "proj", ".pi", "settings.json"),
      JSON.stringify(obj),
    );

  const CHANNELS = [
    {
      id: "ch1",
      name: "Test",
      type: "discord",
      botToken: "tok1",
      ownerUserId: "uid",
      ack: true,
    },
  ];

  const flushMacrotasks = () => new Promise((r) => setTimeout(r, 20));

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-autocompact-"));
    oldHome = process.env.HOME || "";
    const home = path.join(tmp, "home");
    process.env.HOME = home;
    fs.mkdirSync(path.join(tmp, "proj", ".pi"), { recursive: true });
    writeSettings({
      channels: CHANNELS,
      handoff: {
        enabled: true,
        storeDir: path.join(home, ".jarate", "handovers"),
      },
    });
    handlers = {};
    fetchCalls = [];
    compacts = 0;
    const pi: any = {
      registerMessageRenderer: () => {},
      registerTool: () => {},
      on: (n: string, fn: any) => {
        handlers[n] = fn;
      },
      sendMessage: () => {},
    };
    extension(pi);
    ctx = {
      cwd: path.join(tmp, "proj"),
      ui: { setStatus: () => {} },
      isIdle: () => true,
      hasPendingMessages: () => false,
      abort: () => {},
      compact: () => {
        compacts++;
      },
      modelRegistry: { getAvailable: () => [] },
      // 80.1%: at/over the default 0.8 threshold.
      getContextUsage: () => ({
        tokens: 210_000,
        contextWindow: 262_144,
        percent: 80.1,
      }),
      model: { id: "cur", name: "Cur", provider: "test" },
      sessionManager: {
        getSessionFile: () => null,
        getSessionId: () => "sess-9",
        getEntries: () => new Array(12).fill({ type: "message" }),
      },
      shutdown: () => {},
    };
    globalThis.fetch = (async (url: any, init?: any) => {
      fetchCalls.push({
        url: String(url),
        method: init?.method ?? "GET",
        body: init?.body,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "out1" }),
        text: async () => "",
      };
    }) as any;
    seedChannelStateForTest("ch1", "ch1", path.join(tmp, "tmp"));
    setChannelCursor("ch1", "1000");
    setSystemdRestartHookForTest(() => {});
    // lastActiveChannel = ch1, no run started: /status is read-only.
    await handleInbound(
      { on: () => {}, sendMessage: () => {} } as any,
      {
        channelId: "ch1",
        channelName: "Test",
        channelType: "discord",
        messageId: "s1",
        from: "owner",
        fromId: "uid",
        body: "/status",
        timestamp: new Date().toISOString(),
        attachments: [],
        isRoom: false,
      },
      ctx,
    );
  });

  afterEach(() => {
    setHandoffInFlight(false);
    setHandoffRestartArmed(false);
    stopAllOpTicks();
    clearAllCompacting();
    settlePiCompact();
    clearDiscordStatesForTest();
    process.env.HOME = oldHome;
    globalThis.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("at/over threshold + idle + enabled + nothing in flight → compact", async () => {
    const logs: string[] = [];
    const realLog = console.log;
    console.log = (...a: any[]) => {
      logs.push(a.join(" "));
    };
    try {
      await handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
      await flushMacrotasks();
    } finally {
      console.log = realLog;
    }
    expect(compacts).toBe(1);
    // the /compact path was used: op window open, label "compacting"
    expect(isCompacting("ch1")).toBe(true);
    expect(opWindowLabel("ch1")).toBe("compacting");
    expect(
      logs.some(
        (l) =>
          l ===
          `[handoff] auto-compact: ctx 80.1% >= ${HANDOFF_DEFAULTS.threshold * 100}%`,
      ),
    ).toBe(true);
  });

  test("under threshold → not triggered (invisible)", async () => {
    ctx.getContextUsage = () => ({
      tokens: 200_000,
      contextWindow: 262_144,
      percent: 79.9,
    });
    await handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
    await flushMacrotasks();
    expect(compacts).toBe(0);
    expect(isCompacting("ch1")).toBe(false);
  });

  test("over threshold but handoff in flight → not triggered (no double)", async () => {
    setHandoffInFlight(true);
    await handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
    await flushMacrotasks();
    expect(compacts).toBe(0);
    expect(isCompacting("ch1")).toBe(false);
  });

  test("over threshold but in the fresh window → not triggered", async () => {
    // a doc was just written (e.g. by the compact this gate would start):
    // the seeded session is not handoff-eligible for HANDOFF_FRESH_WINDOW_MS
    const home = path.join(tmp, "home");
    writeHandover("# Handover - just written\n", {
      storeDir: path.join(home, ".jarate", "handovers"),
      home,
    });
    expect(isHandoffFreshWindow(path.join(home, ".jarate", "handovers"))).toBe(
      true,
    );
    await handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
    await flushMacrotasks();
    expect(compacts).toBe(0);
    expect(isCompacting("ch1")).toBe(false);
  });

  test("disabled → not triggered", async () => {
    const home = path.join(tmp, "home");
    writeSettings({
      channels: CHANNELS,
      handoff: {
        enabled: false,
        storeDir: path.join(home, ".jarate", "handovers"),
      },
    });
    await handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
    await flushMacrotasks();
    expect(compacts).toBe(0);
    expect(isCompacting("ch1")).toBe(false);
  });

  test("no loop: settle → compact → doc → settle does NOT re-fire", async () => {
    // 1) settled turn over threshold: the gate fires the compact.
    await handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
    await flushMacrotasks();
    expect(compacts).toBe(1);
    expect(isCompacting("ch1")).toBe(true);
    // 2) pi compacts: session_before_compact writes the handover doc
    //    (the SAME path /compact + shouldHandoff uses).
    const out = await handlers.session_before_compact(mkEvent("manual"), ctx);
    expect(out).toBeDefined();
    expect(
      fs.existsSync(
        path.join(tmp, "home", ".jarate", "handovers", "latest.md"),
      ),
    ).toBe(true);
    // 3) the compact settles: window closed, size gate ran (no-op — the
    //    mock session file is null, far under the restart cap).
    handlers.session_compact({}, ctx);
    await flushMacrotasks();
    expect(isCompacting("ch1")).toBe(false);
    // 4) next settled turn: still over threshold, but the fresh window
    //    (doc just written) blocks a re-fire — no tight loop.
    await handlers.agent_end({ type: "agent_end", messages: [] }, ctx);
    await flushMacrotasks();
    expect(compacts).toBe(1);
    expect(isCompacting("ch1")).toBe(false);
  });
});

// ─── #315 P1: amnesia guards (doc write + session start) ───────────────

describe("#315 P1: docAsksIsNone", () => {
  const doc = (asks: string) =>
    [
      "# Handover - 2026-11-01 · session x · 100k tokens → handoff",
      "",
      "## Last user asks",
      asks,
      "",
      "<read-files>",
      "</read-files>",
      "<modified-files>",
      "</modified-files>",
    ].join("\n");
  test("(none) → true; a listed ask → false; missing section → false", () => {
    expect(docAsksIsNone(doc("(none)"))).toBe(true);
    expect(docAsksIsNone(doc("1. do the thing"))).toBe(false);
    expect(
      docAsksIsNone(
        "# Handover\n\n<read-files>\n</read-files>\n<modified-files>\n</modified-files>",
      ),
    ).toBe(false);
  });
});

describe("#315 P1: sessionStartAskFlag (the exact condition)", () => {
  const docNone = [
    "# Handover - 2026-11-01 · session x · 100k tokens → handoff",
    "",
    "## Last user asks",
    "(none)",
    "",
    "<read-files>",
    "</read-files>",
    "<modified-files>",
    "</modified-files>",
  ].join("\n");
  const docListed = docNone.replace("(none)", "1. do the thing");
  const t = 1_762_000_000_000;
  const op = (ts: number, id = "op1"): ChannelHistoryMessage => ({
    ts,
    bot: false,
    webhook: false,
    authorId: id,
    msgId: "",
    body: "",
  });
  const bot = (ts: number, id: string): ChannelHistoryMessage => ({
    ts,
    bot: true,
    webhook: false,
    authorId: id,
    msgId: "",
    body: "",
  });
  const wake = (ts: number, id: string): ChannelHistoryMessage => ({
    ts,
    bot: true,
    webhook: true,
    authorId: id,
    msgId: "",
    body: "",
  });

  test("doc (none) + unanswered operator message < 30 min old = flag", () => {
    const line = sessionStartAskFlag(docNone, [op(t - 10 * 60_000)], "bot1", t);
    expect(line).toContain("1 unanswered operator message(s)");
    expect(line).toContain("issue #315 P1");
  });
  test("answered (a bot post by the bot after it) → null", () => {
    expect(
      sessionStartAskFlag(
        docNone,
        [op(t - 10 * 60_000), bot(t - 9 * 60_000, "bot1")],
        "bot1",
        t,
      ),
    ).toBeNull();
  });
  test("a machine-wake card after it is not an answer (bot id known) → flag", () => {
    expect(
      sessionStartAskFlag(
        docNone,
        [op(t - 10 * 60_000), wake(t - 9 * 60_000, "wk1")],
        "bot1",
        t,
      ),
    ).not.toBeNull();
  });
  test("a different bot's post is not an answer (bot id known) → flag", () => {
    expect(
      sessionStartAskFlag(
        docNone,
        [op(t - 10 * 60_000), bot(t - 9 * 60_000, "otherbot")],
        "bot1",
        t,
      ),
    ).not.toBeNull();
  });
  test("bot id unknown: a non-webhook bot post counts as an answer → null", () => {
    expect(
      sessionStartAskFlag(
        docNone,
        [op(t - 10 * 60_000), bot(t - 9 * 60_000, "bot1")],
        null,
        t,
      ),
    ).toBeNull();
  });
  test("bot id unknown: a webhook card does not count → flag", () => {
    expect(
      sessionStartAskFlag(
        docNone,
        [op(t - 10 * 60_000), wake(t - 9 * 60_000, "wk1")],
        null,
        t,
      ),
    ).not.toBeNull();
  });
  test("a 45 min old operator message (outside the 30 min window) → null", () => {
    expect(
      sessionStartAskFlag(docNone, [op(t - 45 * 60_000)], "bot1", t),
    ).toBeNull();
  });
  test("an operator message exactly 30 min old is outside (strict <) → null", () => {
    expect(
      sessionStartAskFlag(
        docNone,
        [op(t - ASK_SELF_CHECK_WINDOW_MS)],
        "bot1",
        t,
      ),
    ).toBeNull();
  });
  test("the doc lists an ask (not (none)) → null even when unanswered", () => {
    expect(
      sessionStartAskFlag(docListed, [op(t - 10 * 60_000)], "bot1", t),
    ).toBeNull();
  });
  test("an unparseable ts (NaN) is excluded → null", () => {
    const bad: ChannelHistoryMessage = {
      ts: NaN,
      bot: false,
      webhook: false,
      authorId: "op1",
      msgId: "",
      body: "",
    };
    expect(sessionStartAskFlag(docNone, [bad], "bot1", t)).toBeNull();
  });
});

describe("#380: buildHandover doc-write gate (INCOMPLETE-ASKS, the ledger source)", () => {
  let tmp = "";
  let oldHome = "";
  let storeDir = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-380-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = tmp;
    storeDir = path.join(tmp, "handovers");
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const settings = (over: Partial<HandoffSettings> = {}): HandoffSettings => ({
    ...HANDOFF_DEFAULTS,
    storeDir,
    enabled: true,
    ...over,
  });
  const ctx: any = {
    cwd: tmp,
    model: { id: "m", name: "M", provider: "p" },
    modelRegistry: {},
    sessionManager: {
      getSessionFile: () => null,
      getSessionId: () => "sess-380",
      getEntries: () => new Array(5).fill({ type: "message" }),
    },
    getContextUsage: () => ({
      tokens: 200_000,
      contextWindow: 262_144,
      percent: 90,
    }),
  };
  /** prep whose "Last user asks" falls back to (none) (no pending span ask). */
  const nonePrep = (): HandoverPreparation => ({
    ...basePrep(),
    turnPrefixMessages: [],
  });
  const writeLedger = (
    entries: Array<{
      msgId: string;
      ts: number;
      body: string;
      ackedTs?: number | null;
    }>,
  ): void => {
    fs.mkdirSync(path.join(tmp, "instructions"), { recursive: true });
    const lines = entries.map((e) =>
      JSON.stringify({
        ts: e.ts,
        msgId: e.msgId,
        authorId: "op1",
        body: e.body,
      }),
    );
    for (const e of entries)
      if (typeof e.ackedTs === "number")
        lines.push(JSON.stringify({ ackAllBefore: e.ackedTs }));
    fs.writeFileSync(
      path.join(tmp, "instructions", "ch1.jsonl"),
      `${lines.join("\n")}\n`,
    );
  };
  const finalEntry = (id: string, ts: number): any => ({
    id,
    parentId: "",
    type: "message",
    timestamp: new Date(ts).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Understood" }],
    },
  });

  test("case-2 regression (queued inbounds): the section carries them even when branchEntries does not; asks still (none)", async () => {
    const t = Date.now();
    writeLedger([
      {
        msgId: "m1",
        ts: t - 27_000,
        body: "helium stays as is, the upgrade option is off the table",
      },
      { msgId: "m2", ts: t - 5_000, body: "also: do not restart the box" },
    ]);
    const doc = await buildHandover({
      preparation: nonePrep(),
      branchEntries: [],
      ctx,
      settings: settings(),
      now: new Date(t),
    });
    expect(doc).toContain("## Operator instructions (recent)");
    expect(doc).toContain(
      "helium stays as is, the upgrade option is off the table",
    );
    expect(doc).toContain("also: do not restart the box");
    // extraction unchanged: the asks section is still (none)
    const { sections } = splitDoc(doc);
    const asks = sections.find((x) => x.title.includes("user asks"));
    expect(asks?.body).toContain("(none)");
    // the (none) rule fails the gate (unacked, no final on the branch)
    expect(docGateFailed(doc)).toBe(true);
  });
  test("case-1 ordering: the instructions section sits positionally before ## State", async () => {
    const t = Date.now();
    writeLedger([
      {
        msgId: "m1",
        ts: t - 60_000,
        body: "helium stays as is, the upgrade option is off the table",
        ackedTs: t - 55_000,
      },
    ]);
    const doc = await buildHandover({
      preparation: nonePrep(),
      branchEntries: [finalEntry("f1", t - 55_000)],
      ctx,
      settings: settings(),
      now: new Date(t),
    });
    expect(doc).toContain("## Operator instructions (recent)");
    expect(doc.indexOf("## Operator instructions")).toBeLessThan(
      doc.indexOf("## State"),
    );
  });
  test("gate fails on an uncovered in-window inbound (pure docGateCheck)", () => {
    const t = Date.now();
    const doc = ["# Handover", "", "## Last user asks", "(none)", ""].join(
      "\n",
    );
    const gate = docGateCheck(
      doc,
      [
        {
          ts: t - 27_000,
          msgId: "m1",
          authorId: "op1",
          body: "b1",
          ackedTs: null,
        },
      ],
      t - 5_000,
    );
    expect(gate.fail).toBe(true);
  });
  test("gate fails when (none) but an unacked inbound is newer than the last final → tag + docGateFailed", async () => {
    const t = Date.now();
    writeLedger([{ msgId: "m1", ts: t - 27_000, body: "b1" }]);
    const doc = await buildHandover({
      preparation: nonePrep(),
      branchEntries: [finalEntry("f1", t - 40_000)],
      ctx,
      settings: settings(),
      now: new Date(t),
    });
    expect(doc).toContain("INCOMPLETE-ASKS");
    expect(docGateFailed(doc)).toBe(true);
  });
  test("covered ledger (acked, older than the last final) → no tag, complete", async () => {
    const t = Date.now();
    writeLedger([
      { msgId: "m1", ts: t - 40_000, body: "b1", ackedTs: t - 30_000 },
    ]);
    const doc = await buildHandover({
      preparation: nonePrep(),
      branchEntries: [finalEntry("f1", t - 20_000)],
      ctx,
      settings: settings(),
      now: new Date(t),
    });
    expect(doc).not.toContain("INCOMPLETE-ASKS");
    expect(docGateFailed(doc)).toBe(false);
  });
});

describe("#315 P1: runSessionStartAskCheck (session_start wiring; hall-monitor#757 leg B)", () => {
  let tmp = "";
  let oldHome = "";
  let storeDir = "";
  const realFetch = globalThis.fetch;
  let fl: {
    calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: string | undefined;
    }>;
    impl: (
      url: string | URL | Request,
      init?: RequestInit,
    ) => Promise<{ ok: boolean; status: number }>;
  };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-315w-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = path.join(tmp, "home");
    fs.mkdirSync(path.join(tmp, "home", ".pi", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "home", ".pi", "agent", "settings.json"),
      JSON.stringify({ handoff: { storeDir: path.join(tmp, "handovers") } }),
    );
    storeDir = path.join(tmp, "handovers");
    fs.mkdirSync(storeDir, { recursive: true });
    // the bridge's hall-monitor setting (the event target; leg B)
    process.env.JARATE_INBOX_URL = "http://hm.example/api";
    process.env.JARATE_INBOX_KEY = "test-agent-key";
    process.env.JARATE_INBOX_AGENT = "testagent";
    process.env.JARATE_INBOX_KEY_FILE = "/nonexistent/jarate-test-agent-key";
    fl = flake([200]);
    setLivenessHttp(fl.impl);
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes("/messages?limit=")) {
        // the history fetch: one unanswered operator message 10 min ago
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              id: "m1",
              timestamp: new Date(Date.now() - 10 * 60_000).toISOString(),
              author: { id: "op1", bot: false },
            },
          ],
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => "",
      };
    }) as any;
  });
  afterEach(() => {
    setLivenessHttp(null);
    globalThis.fetch = realFetch;
    process.env.HOME = oldHome;
    delete process.env.JARATE_INBOX_URL;
    delete process.env.JARATE_INBOX_KEY;
    delete process.env.JARATE_INBOX_AGENT;
    delete process.env.JARATE_INBOX_KEY_FILE;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ch = {
    id: "ch1",
    name: "Test",
    type: "discord" as const,
    enabled: true,
    channel: "12345",
    botToken: "tok1",
  };
  const writeDoc = (asks: string) => {
    const doc = [
      "# Handover - 2026-11-01 \u00b7 session x \u00b7 100k tokens \u2192 handoff",
      "",
      "## Last user asks",
      asks,
      "",
      "<read-files>",
      "</read-files>",
      "<modified-files>",
      "</modified-files>",
    ].join("\n");
    fs.writeFileSync(path.join(storeDir, "20261101-0700-x.md"), doc);
    fs.writeFileSync(
      path.join(storeDir, "latest.md"),
      `# Handover pointer\npath: ${path.join(storeDir, "20261101-0700-x.md")}\nupdated: 2026-11-01T07:00:00Z\n`,
    );
  };

  test("doc (none) + an unanswered operator message < 30 min in history \u2192 ONE session_start event (no channel post)", async () => {
    writeDoc("(none)");
    await runSessionStartAskCheck(tmp, [ch] as any);
    expect(fl.calls.length).toBe(1);
    expect(fl.calls[0].url).toBe("http://hm.example/api/fleet/liveness/event");
    expect(fl.calls[0].headers["X-Agent-Key"]).toBe("test-agent-key");
    const body = JSON.parse(fl.calls[0].body ?? "{}");
    expect(body.agent).toBe("testagent");
    expect(body.event).toBe("session_start");
    expect(body.detail).toContain("issue #315 P1");
  });
  test("no doc in the store \u2192 no history fetch, no event", async () => {
    let historyFetched = false;
    const probe = globalThis.fetch;
    globalThis.fetch = (async (url: any, init?: any) => {
      if (String(url).includes("/messages?limit=")) historyFetched = true;
      return (probe as any)(url, init);
    }) as any;
    await runSessionStartAskCheck(tmp, [ch] as any);
    expect(historyFetched).toBe(false);
    expect(fl.calls.length).toBe(0);
  });
  test("the doc lists an ask (not (none)) \u2192 no event", async () => {
    writeDoc("1. do the thing");
    await runSessionStartAskCheck(tmp, [ch] as any);
    expect(fl.calls.length).toBe(0);
  });
});

// ─── #315 P1 leg: last-sent-message guards (field + guards) ─────────────

const T0 = 1_762_000_000_000;

const finalEntry = (id: string, ts: number, text: string) => ({
  id,
  type: "message",
  timestamp: new Date(ts).toISOString(),
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: ts,
  },
});
const toolCallEntry = (id: string, ts: number, withText = false) => ({
  id,
  type: "message",
  timestamp: new Date(ts).toISOString(),
  message: {
    role: "assistant",
    content: [
      ...(withText ? [{ type: "text", text: "checking on it" }] : []),
      { type: "toolCall", name: "bash", arguments: {} },
    ],
    timestamp: ts,
  },
});
const toolResultEntry = (id: string, ts: number, text = "ok") => ({
  id,
  type: "message",
  timestamp: new Date(ts).toISOString(),
  message: {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "bash",
    content: [{ type: "text", text }],
    timestamp: ts,
  },
});
const humanEntry = (id: string, body: string, ts: number) => ({
  id,
  type: "custom_message",
  customType: "channel-inbound",
  timestamp: new Date(ts).toISOString(),
  content: `<channel-ctx type="discord" from="op1">ctx</channel-ctx>\n\n${body}`,
  details: { body },
});
const splitPrep = (
  firstKept: string,
  span: HandoverMessage[] = [],
): HandoverPreparation => ({
  firstKeptEntryId: firstKept,
  messagesToSummarize: span,
  turnPrefixMessages: [],
  isSplitTurn: true,
  tokensBefore: 183_000,
  fileOps: {
    read: new Set(),
    written: new Set(),
    edited: new Set(),
  },
});

describe("#315 P1 leg: isFinalAssistant + lastSentMessage", () => {
  test("text-only assistant = final; a toolCall present is NOT a final", () => {
    expect(isFinalAssistant(finalEntry("a1", T0, "reply") as any)).toBe(true);
    expect(isFinalAssistant(toolCallEntry("a2", T0) as any)).toBe(false);
    // an intermediate early-send message (text + toolCall) is NOT a final
    expect(isFinalAssistant(toolCallEntry("a3", T0, true) as any)).toBe(false);
    expect(isFinalAssistant(toolResultEntry("a4", T0) as any)).toBe(false);
  });
  test("a textless final (thinking only) is NOT a final", () => {
    const e = {
      id: "a5",
      type: "message",
      timestamp: new Date(T0).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "hmm" }],
        timestamp: T0,
      },
    };
    expect(isFinalAssistant(e as any)).toBe(false);
  });
  test("mid-turn transcript (last entry = a tool call) → the last final", () => {
    const entries = [
      humanEntry("h1", "do the thing", T0 - 30 * 60_000),
      finalEntry("f1", T0 - 25 * 60_000, "the reply that was sent"),
      toolCallEntry("tc1", T0 - 24 * 60_000),
      toolResultEntry("tr1", T0 - 24 * 60_000 + 1_000),
      toolCallEntry("tc2", T0 - 24 * 60_000 + 2_000),
    ] as any[];
    const sent = lastSentMessage(entries);
    expect(sent?.text).toBe("the reply that was sent");
    expect(sent?.ts).toBe(T0 - 25 * 60_000);
  });
  test("the NEWEST final wins; no finals → null", () => {
    const entries = [
      finalEntry("f1", T0 - 40 * 60_000, "older reply"),
      finalEntry("f2", T0 - 10 * 60_000, "newer reply"),
    ] as any[];
    expect(lastSentMessage(entries)?.text).toBe("newer reply");
    expect(
      lastSentMessage([
        toolCallEntry("tc1", T0),
        toolResultEntry("tr1", T0 + 1_000),
      ] as any[]),
    ).toBeNull();
  });
});

describe("#315 P1 leg: send-pipeline gate (r1 F1)", () => {
  const thinkOnlyEntry = (id: string, ts: number, text: string) => ({
    id,
    type: "message",
    timestamp: new Date(ts).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp: ts,
    },
  });
  test("(a) a NO_REPLY-only last final is NOT sent; the field = the previous posted final", () => {
    const entries = [
      humanEntry("h1", "watch", T0 - 60 * 60_000),
      finalEntry("f1", T0 - 30 * 60_000, "the posted reply"),
      finalEntry("f2", T0 - 10 * 60_000, "NO_REPLY"),
    ] as any[];
    const sent = lastSentMessage(entries);
    expect(sent?.text).toBe("the posted reply");
    expect(sent?.ts).toBe(T0 - 30 * 60_000);
  });
  test("(a) a NO_REPLY-only final with no other final → null", () => {
    expect(
      lastSentMessage([
        finalEntry("f2", T0 - 10 * 60_000, "NO_REPLY"),
      ] as any[]),
    ).toBeNull();
  });
  test("(b) a thinking-tag-only last final is NOT sent; the field = the previous posted final", () => {
    const entries = [
      humanEntry("h1", "watch", T0 - 60 * 60_000),
      finalEntry("f1", T0 - 30 * 60_000, "the posted reply"),
      thinkOnlyEntry("f2", T0 - 10 * 60_000, "\u003cthink\u003e"),
    ] as any[];
    const sent = lastSentMessage(entries);
    expect(sent?.text).toBe("the posted reply");
    expect(sent?.ts).toBe(T0 - 30 * 60_000);
  });
  test("(b) content + leaked thinking tags → the field shows the cleaned text the operator saw", () => {
    expect(
      lastSentMessage([
        thinkOnlyEntry(
          "f1",
          T0 - 10 * 60_000,
          "\u003cthink\u003ehmm\u003c/think\u003e done",
        ),
      ] as any[])?.text,
    ).toBe("done");
  });
  test("content + NO_REPLY token lines → the field shows the token-stripped text", () => {
    expect(
      lastSentMessage([
        finalEntry("f1", T0 - 10 * 60_000, "NO_REPLY\nthe posted reply"),
      ] as any[])?.text,
    ).toBe("the posted reply");
  });
  test("(c) the third consecutive identical final is dropped (recordFinalRepeat); the field = the previous posted one", () => {
    const entries = [
      humanEntry("h1", "a", T0 - 60 * 60_000),
      finalEntry("f1", T0 - 50 * 60_000, "loop"),
      finalEntry("f2", T0 - 40 * 60_000, "loop"),
      finalEntry("f3", T0 - 30 * 60_000, "loop"),
    ] as any[];
    const sent = lastSentMessage(entries);
    expect(sent?.text).toBe("loop");
    expect(sent?.ts).toBe(T0 - 40 * 60_000);
  });
  test("(c) a new inbound resets the repeat streak (live semantics) → the third is posted", () => {
    const entries = [
      humanEntry("h1", "a", T0 - 60 * 60_000),
      finalEntry("f1", T0 - 50 * 60_000, "loop"),
      humanEntry("h2", "b", T0 - 45 * 60_000),
      finalEntry("f2", T0 - 40 * 60_000, "loop"),
      finalEntry("f3", T0 - 30 * 60_000, "loop"),
    ] as any[];
    expect(lastSentMessage(entries)?.ts).toBe(T0 - 30 * 60_000);
  });
  test("(d) doc-write guard: a silent (NO_REPLY-only) NEWER final does not fire LAST-SENT-MISSING", () => {
    const entries = [
      finalEntry("f1", T0 - 30 * 60_000, "the posted reply"),
      finalEntry("f2", T0 - 10 * 60_000, "NO_REPLY"),
    ] as any[];
    expect(
      lastSentMissing("the posted reply", T0 - 30 * 60_000, entries),
    ).toBeNull();
  });
  test("(d) doc-write guard: a thinking-tag-only NEWER final does not fire", () => {
    const entries = [
      finalEntry("f1", T0 - 30 * 60_000, "the posted reply"),
      thinkOnlyEntry("f2", T0 - 10 * 60_000, "\u003cthink\u003e"),
    ] as any[];
    expect(
      lastSentMissing("the posted reply", T0 - 30 * 60_000, entries),
    ).toBeNull();
  });
  test("(d) doc-write guard: a repeat-dropped NEWER final does not fire", () => {
    const entries = [
      finalEntry("f1", T0 - 50 * 60_000, "loop"),
      finalEntry("f2", T0 - 40 * 60_000, "loop"),
      finalEntry("f3", T0 - 30 * 60_000, "loop"),
    ] as any[];
    expect(lastSentMissing("loop", T0 - 40 * 60_000, entries)).toBeNull();
  });
  test("(d) doc-write guard still fires for a genuinely posted newer final", () => {
    const entries = [
      finalEntry("f1", T0 - 30 * 60_000, "the posted reply"),
      finalEntry("f2", T0 - 10 * 60_000, "a real newer reply"),
    ] as any[];
    expect(
      lastSentMissing("the posted reply", T0 - 30 * 60_000, entries)?.text,
    ).toBe("a real newer reply");
  });
});

describe("#315 P1 leg: buildHandover - the Last sent message field", () => {
  let tmp = "";
  let oldHome = "";
  let storeDir = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-ls-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = tmp;
    storeDir = path.join(tmp, "handovers");
  });
  afterEach(() => {
    process.env.HOME = oldHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const settings = (over: Partial<HandoffSettings> = {}): HandoffSettings => ({
    ...HANDOFF_DEFAULTS,
    storeDir,
    enabled: true,
    ...over,
  });
  const ctx: any = {
    cwd: tmp,
    model: { id: "m", name: "M", provider: "p" },
    modelRegistry: {},
    sessionManager: {
      getSessionFile: () => null,
      getSessionId: () => "sess-ls",
      getEntries: () => [],
    },
    getContextUsage: () => ({
      tokens: 200_000,
      contextWindow: 262_144,
      percent: 90,
    }),
  };

  test("mid-turn split (last entry = a tool call) → the doc carries the last sent message verbatim, and ONLY in the field", async () => {
    const entries = [
      humanEntry("h1", "do the thing", T0 - 30 * 60_000),
      finalEntry("f1", T0 - 25 * 60_000, "the reply that was sent"),
      toolCallEntry("tc1", T0 - 24 * 60_000),
      toolResultEntry("tr1", T0 - 24 * 60_000 + 1_000),
      toolCallEntry("tc2", T0 - 24 * 60_000 + 2_000),
    ] as any[];
    const doc = await buildHandover({
      preparation: splitPrep("tc1"),
      branchEntries: entries,
      ctx,
      settings: settings(),
      now: new Date(T0),
    });
    expect(doc).toContain("## Last sent message\nthe reply that was sent");
    // not in the size-limited tail window: exactly ONE occurrence
    expect(doc.split("the reply that was sent").length - 1).toBe(1);
  });
  test("long turn, the sent message sits OUTSIDE the tail window + size guard ran → still in the field verbatim", async () => {
    const longTurn: any[] = [];
    for (let i = 0; i < 10; i++) {
      longTurn.push(
        toolCallEntry(`tc${i}`, T0 - 10 * 60_000 + i * 10_000, true),
        toolResultEntry(
          `tr${i}`,
          T0 - 10 * 60_000 + i * 10_000 + 1_000,
          `x`.repeat(2_000),
        ),
      );
    }
    const entries = [
      humanEntry("h1", "do the thing", T0 - 40 * 60_000),
      finalEntry(
        "f1",
        T0 - 35 * 60_000,
        "SENT-OUTSIDE-TAIL the long-turn reply",
      ),
      ...longTurn,
    ];
    const doc = await buildHandover({
      preparation: splitPrep("tc0"),
      branchEntries: entries,
      ctx,
      settings: settings({ sizeGuardTokens: 1_500 }),
      now: new Date(T0),
    });
    // the doc was cut to its limit
    expect(doc).toContain("older tool calls and outputs left out]");
    expect(estTokens(doc)).toBeLessThanOrEqual(1_500);
    // the protected field survived the size cut, verbatim
    expect(doc).toContain(
      "## Last sent message\nSENT-OUTSIDE-TAIL the long-turn reply",
    );
  });
  test("no assistant final in the transcript → the section renders (none)", async () => {
    const entries = [
      humanEntry("h1", "do the thing", T0 - 30 * 60_000),
      toolCallEntry("tc1", T0 - 24 * 60_000),
      toolResultEntry("tr1", T0 - 24 * 60_000 + 1_000),
    ] as any[];
    const doc = await buildHandover({
      preparation: splitPrep("tc1"),
      branchEntries: entries,
      ctx,
      settings: settings(),
      now: new Date(T0),
    });
    expect(doc).toContain("## Last sent message\n(none)");
  });
  test("consistent extraction → no LAST-SENT-MISSING tag on the written doc", async () => {
    const entries = [
      humanEntry("h1", "do the thing", T0 - 30 * 60_000),
      finalEntry("f1", T0 - 25 * 60_000, "the reply that was sent"),
      toolCallEntry("tc1", T0 - 24 * 60_000),
    ] as any[];
    const doc = await buildHandover({
      preparation: splitPrep("tc1"),
      branchEntries: entries,
      ctx,
      settings: settings(),
      now: new Date(T0),
    });
    expect(doc).not.toContain("LAST-SENT-MISSING");
    expect(loadPreviousHandover({ storeDir })).not.toContain(
      "LAST-SENT-MISSING",
    );
  });
  test("(a) last final is NO_REPLY-only → the field = the previous posted final, no tag", async () => {
    const entries = [
      humanEntry("h1", "watch", T0 - 60 * 60_000),
      finalEntry("f1", T0 - 25 * 60_000, "the reply that was sent"),
      finalEntry("f2", T0 - 10 * 60_000, "NO_REPLY"),
    ] as any[];
    const doc = await buildHandover({
      preparation: splitPrep("f9"), // outside the branch → empty transcript tail
      branchEntries: entries,
      ctx,
      settings: settings(),
      now: new Date(T0),
    });
    expect(doc).toContain("## Last sent message\nthe reply that was sent");
    expect(doc).not.toContain("NO_REPLY");
    expect(doc).not.toContain("LAST-SENT-MISSING");
  });
  test("(b) last final is thinking-tag-only → the field = the previous posted final, no tag", async () => {
    const thinkOnly = {
      id: "f2",
      type: "message",
      timestamp: new Date(T0 - 10 * 60_000).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "\u003cthink\u003e" }],
        timestamp: T0 - 10 * 60_000,
      },
    };
    const entries = [
      humanEntry("h1", "watch", T0 - 60 * 60_000),
      finalEntry("f1", T0 - 25 * 60_000, "the reply that was sent"),
      thinkOnly,
    ] as any[];
    const doc = await buildHandover({
      preparation: splitPrep("f9"), // outside the branch → empty transcript tail
      branchEntries: entries,
      ctx,
      settings: settings(),
      now: new Date(T0),
    });
    expect(doc).toContain("## Last sent message\nthe reply that was sent");
    expect(doc).not.toContain("\u003cthink\u003e");
    expect(doc).not.toContain("LAST-SENT-MISSING");
  });
  test("(b) a content + leaked thinking tags final → the field shows the cleaned text the operator saw", async () => {
    const entries = [
      finalEntry(
        "f1",
        T0 - 10 * 60_000,
        "\u003cthink\u003ehmm\u003c/think\u003e done",
      ),
    ] as any[];
    const doc = await buildHandover({
      preparation: splitPrep("f9"), // outside the branch → empty transcript tail
      branchEntries: entries,
      ctx,
      settings: settings(),
      now: new Date(T0),
    });
    expect(doc).toContain("## Last sent message\ndone");
  });
  test("(c) every final is silent (NO_REPLY-only) → the section renders (none)", async () => {
    const entries = [
      humanEntry("h1", "watch", T0 - 60 * 60_000),
      finalEntry("f1", T0 - 25 * 60_000, "NO_REPLY"),
    ] as any[];
    const doc = await buildHandover({
      preparation: splitPrep("f9"), // outside the branch → empty transcript tail
      branchEntries: entries,
      ctx,
      settings: settings(),
      now: new Date(T0),
    });
    expect(doc).toContain("## Last sent message\n(none)");
  });
});

describe("#315 P1 leg: lastSentMissing (the doc-write guard)", () => {
  const newer = [finalEntry("f1", T0 - 10 * 60_000, "newer reply")] as any[];
  test("field (none) + a final in the transcript → the final is the miss", () => {
    expect(lastSentMissing("(none)", 0, newer)?.text).toBe("newer reply");
  });
  test("empty field + a final in the transcript → the final is the miss", () => {
    expect(lastSentMissing("", 0, newer)?.text).toBe("newer reply");
  });
  test("stale field (older ts) + a newer final → the newer one is the miss", () => {
    const stale = [finalEntry("f0", T0 - 40 * 60_000, "stale reply"), ...newer];
    expect(lastSentMissing("stale reply", T0 - 40 * 60_000, stale)?.text).toBe(
      "newer reply",
    );
  });
  test("field is current (the latest final) → no miss", () => {
    expect(lastSentMissing("newer reply", T0 - 10 * 60_000, newer)).toBeNull();
  });
  test("field (none) but the transcript has NO final → no miss", () => {
    expect(
      lastSentMissing("(none)", 0, [
        toolCallEntry("tc1", T0),
        toolResultEntry("tr1", T0 + 1_000),
      ] as any[]),
    ).toBeNull();
  });
  test("numeric compare only: an unorderable field (ts 0) vs a dated final → miss", () => {
    expect(lastSentMissing("stale reply", 0, newer)?.text).toBe("newer reply");
  });
});

describe("#315 P1 leg: tagLastSentMissing (the tag mechanism)", () => {
  const doc = [
    "# Handover - 2026-11-02 · session x · 100k tokens → handoff",
    "",
    "## Last sent message",
    "(none)",
    "",
    "<read-files>",
    "</read-files>",
    "<modified-files>",
    "</modified-files>",
  ].join("\n");
  const missed = { text: "newer reply", ts: T0 - 10 * 60_000 };
  test("tags the section body with one > line (the #315 P1 mechanism)", () => {
    const tagged = tagLastSentMissing(doc, missed);
    expect(tagged).toContain("> LAST-SENT-MISSING:");
    expect(tagged).toContain(`(ts=${missed.ts})`);
    // the tag lands in the section body (inert for the boot seed)
    const { sections } = splitDoc(tagged);
    const s = sections.find((x) => x.title.includes("sent message"));
    expect(s?.body.split("\n").filter((l) => l.startsWith(">")).length).toBe(1);
  });
  test("no section → the doc is returned unchanged", () => {
    expect(tagLastSentMissing("# Handover\n", missed)).toBe("# Handover\n");
  });
  test("a tagged (none) doc still reads (none) (docLastSentIsNone)", () => {
    expect(docLastSentIsNone(tagLastSentMissing(doc, missed))).toBe(true);
  });
});

describe("#315 P1 leg: docLastSentIsNone", () => {
  const doc = (sent: string) =>
    [
      "# Handover - 2026-11-02 · session x · 100k tokens → handoff",
      "",
      "## Last sent message",
      sent,
      "",
      "<read-files>",
      "</read-files>",
      "<modified-files>",
      "</modified-files>",
    ].join("\n");
  test("(none) → true; a listed message → false; missing section → false", () => {
    expect(docLastSentIsNone(doc("(none)"))).toBe(true);
    expect(docLastSentIsNone(doc("the reply that was sent"))).toBe(false);
    expect(
      docLastSentIsNone(
        "# Handover\n\n<read-files>\n</read-files>\n<modified-files>\n</modified-files>",
      ),
    ).toBe(false);
  });
  test("a multi-line message → false", () => {
    expect(docLastSentIsNone(doc("line one\nline two"))).toBe(false);
  });
});

describe("#315 P1 leg: sessionStartSentFlag (the session-start guard)", () => {
  const docNone = [
    "# Handover - 2026-11-02 · session x · 100k tokens → handoff",
    "",
    "## Last sent message",
    "(none)",
    "",
    "<read-files>",
    "</read-files>",
    "<modified-files>",
    "</modified-files>",
  ].join("\n");
  const docListed = docNone.replace("(none)", "the reply that was sent");
  const own = (ts: number, id: string): ChannelHistoryMessage => ({
    ts,
    bot: true,
    webhook: false,
    authorId: id,
    msgId: "",
    body: "",
  });
  const wake = (ts: number, id: string): ChannelHistoryMessage => ({
    ts,
    bot: true,
    webhook: true,
    authorId: id,
    msgId: "",
    body: "",
  });
  const other = (ts: number, id: string): ChannelHistoryMessage => ({
    ts,
    bot: false,
    webhook: false,
    authorId: id,
    msgId: "",
    body: "",
  });

  test("doc (none) + a post by this agent < 30 min old = flag", () => {
    const line = sessionStartSentFlag(
      docNone,
      [own(T0 - 10 * 60_000, "bot1")],
      "bot1",
      T0,
    );
    expect(line).toContain("1 message(s) < 30m ago");
    expect(line).toContain("issue #315 P1 leg");
  });
  test("a 45 min old post (outside the 30 min window) → null", () => {
    expect(
      sessionStartSentFlag(
        docNone,
        [own(T0 - 45 * 60_000, "bot1")],
        "bot1",
        T0,
      ),
    ).toBeNull();
  });
  test("a post exactly 30 min old is outside (strict <) → null", () => {
    expect(
      sessionStartSentFlag(
        docNone,
        [own(T0 - ASK_SELF_CHECK_WINDOW_MS, "bot1")],
        "bot1",
        T0,
      ),
    ).toBeNull();
  });
  test("bot id known: a different bot's post is not this agent's → null", () => {
    expect(
      sessionStartSentFlag(
        docNone,
        [own(T0 - 10 * 60_000, "otherbot")],
        "bot1",
        T0,
      ),
    ).toBeNull();
  });
  test("bot id unknown: a non-webhook bot post counts → flag", () => {
    expect(
      sessionStartSentFlag(docNone, [own(T0 - 10 * 60_000, "bot1")], null, T0),
    ).not.toBeNull();
  });
  test("bot id unknown: a machine-wake card is not the agent's reply → null", () => {
    expect(
      sessionStartSentFlag(docNone, [wake(T0 - 10 * 60_000, "wk1")], null, T0),
    ).toBeNull();
  });
  test("a human post is not this agent's → null", () => {
    expect(
      sessionStartSentFlag(
        docNone,
        [other(T0 - 10 * 60_000, "op1")],
        "bot1",
        T0,
      ),
    ).toBeNull();
  });
  test("the doc lists the sent message (not (none)) → null even with a recent post", () => {
    expect(
      sessionStartSentFlag(
        docListed,
        [own(T0 - 10 * 60_000, "bot1")],
        "bot1",
        T0,
      ),
    ).toBeNull();
  });
  test("an unparseable ts (NaN) is excluded → null", () => {
    const bad: ChannelHistoryMessage = {
      ts: NaN,
      bot: true,
      webhook: false,
      authorId: "bot1",
      msgId: "",
      body: "",
    };
    expect(sessionStartSentFlag(docNone, [bad], "bot1", T0)).toBeNull();
  });
});

describe("#315 P1 leg: runSessionStartAskCheck last-sent wiring (hall-monitor#757 leg B)", () => {
  let tmp = "";
  let oldHome = "";
  let storeDir = "";
  const realFetch = globalThis.fetch;
  let fl: {
    calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: string | undefined;
    }>;
    impl: (
      url: string | URL | Request,
      init?: RequestInit,
    ) => Promise<{ ok: boolean; status: number }>;
  };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-lsw-"));
    oldHome = process.env.HOME || "";
    process.env.HOME = path.join(tmp, "home");
    fs.mkdirSync(path.join(tmp, "home", ".pi", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "home", ".pi", "agent", "settings.json"),
      JSON.stringify({ handoff: { storeDir: path.join(tmp, "handovers") } }),
    );
    storeDir = path.join(tmp, "handovers");
    fs.mkdirSync(storeDir, { recursive: true });
    process.env.JARATE_INBOX_URL = "http://hm.example/api";
    process.env.JARATE_INBOX_KEY = "test-agent-key";
    process.env.JARATE_INBOX_AGENT = "testagent";
    process.env.JARATE_INBOX_KEY_FILE = "/nonexistent/jarate-test-agent-key";
    fl = flake([200]);
    setLivenessHttp(fl.impl);
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes("/messages?limit=")) {
        // the history fetch: one post by this agent 10 min ago
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              id: "b1",
              timestamp: new Date(Date.now() - 10 * 60_000).toISOString(),
              author: { id: "bot1", bot: true },
            },
          ],
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => "",
      };
    }) as any;
  });
  afterEach(() => {
    setLivenessHttp(null);
    globalThis.fetch = realFetch;
    process.env.HOME = oldHome;
    delete process.env.JARATE_INBOX_URL;
    delete process.env.JARATE_INBOX_KEY;
    delete process.env.JARATE_INBOX_AGENT;
    delete process.env.JARATE_INBOX_KEY_FILE;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const ch = {
    id: "ch1",
    name: "Test",
    type: "discord" as const,
    enabled: true,
    channel: "12345",
    botToken: "tok1",
  };
  const writeDoc = (sent: string) => {
    const doc = [
      "# Handover - 2026-11-02 \u00b7 session x \u00b7 100k tokens \u2192 handoff",
      "",
      "## Last user asks",
      "1. do the thing",
      "",
      "## Last sent message",
      sent,
      "",
      "<read-files>",
      "</read-files>",
      "<modified-files>",
      "</modified-files>",
    ].join("\n");
    fs.writeFileSync(path.join(storeDir, "20261102-0300-x.md"), doc);
    fs.writeFileSync(
      path.join(storeDir, "latest.md"),
      `# Handover pointer\npath: ${path.join(storeDir, "20261102-0300-x.md")}\nupdated: 2026-11-02T03:00:00Z\n`,
    );
  };

  test("doc (none) + a post by this agent < 30 min in history \u2192 ONE session_start event (no channel post)", async () => {
    writeDoc("(none)");
    await runSessionStartAskCheck(tmp, [ch] as any);
    expect(fl.calls.length).toBe(1);
    const body = JSON.parse(fl.calls[0].body ?? "{}");
    expect(body.event).toBe("session_start");
    expect(body.detail).toContain("issue #315 P1 leg");
  });
  test("the doc lists the sent message (not (none)) \u2192 no event", async () => {
    writeDoc("the reply that was sent");
    await runSessionStartAskCheck(tmp, [ch] as any);
    expect(fl.calls.length).toBe(0);
  });
  const writeDocNone = () => {
    const doc = [
      "# Handover - 2026-11-02 \u00b7 session x \u00b7 100k tokens \u2192 handoff",
      "",
      "## Last user asks",
      "(none)",
      "",
      "## Last sent message",
      "(none)",
      "",
      "<read-files>",
      "</read-files>",
      "<modified-files>",
      "</modified-files>",
    ].join("\n");
    fs.writeFileSync(path.join(storeDir, "20261102-0300-x.md"), doc);
    fs.writeFileSync(
      path.join(storeDir, "latest.md"),
      `# Handover pointer\npath: ${path.join(storeDir, "20261102-0300-x.md")}\nupdated: 2026-11-02T03:00:00Z\n`,
    );
  };

  test("#380: the check feeds the in-window entries to the seed (spy seam)", async () => {
    writeDocNone();
    const now = Date.now();
    const realFetchInner = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes("/messages?limit="))
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              id: "a1",
              timestamp: new Date(now - 27_000).toISOString(),
              author: { id: "op1", bot: false },
              content: "helium stays as is",
            },
            {
              id: "a2",
              timestamp: new Date(now - 5_000).toISOString(),
              author: { id: "op1", bot: false },
              content: "do not restart the box",
            },
          ],
          text: async () => "",
        };
      return realFetchInner(url);
    }) as any;
    const fed: SessionStartUnanswered[][] = [];
    setSessionStartSeedFeed((_chId, _storeDir, items) => {
      fed.push(items);
    });
    try {
      await runSessionStartAskCheck(tmp, [ch] as any);
    } finally {
      setSessionStartSeedFeed(null);
      globalThis.fetch = realFetchInner;
    }
    const all = fed.flat();
    expect(all.some((m) => m.msgId === "a1")).toBe(true);
    expect(all.some((m) => m.msgId === "a2")).toBe(true);
    expect(fl.calls.length).toBe(1); // the session_start event still fired
  });
  test("#380: the default seam appends the in-window entries to the ledger (I1)", async () => {
    writeDocNone();
    const now = Date.now();
    const realFetchInner = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes("/messages?limit="))
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              id: "s1",
              timestamp: new Date(now - 27_000).toISOString(),
              author: { id: "op1", bot: false },
              content: "helium stays as is",
            },
          ],
          text: async () => "",
        };
      return realFetchInner(url);
    }) as any;
    try {
      await runSessionStartAskCheck(tmp, [ch] as any);
    } finally {
      globalThis.fetch = realFetchInner;
    }
    const file = path.join(tmp, "instructions", "ch1.jsonl");
    expect(fs.existsSync(file)).toBe(true);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).msgId).toBe("s1");
  });
});
