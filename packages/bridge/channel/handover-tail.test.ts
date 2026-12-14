// jarate#396 transcript-tail tests: the verbatim word-bounded slice,
// the top-of-doc insertion (current-state-first invariant), the config
// resolution (settings -> env -> default 400), and the buildHandover
// integration (the section sits above the first "## " section).
// Hermetic: temp HOME/cwd, no fetch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildHandover,
  type HandoverPreparation,
  resolveHandoffSettings,
} from "./handover";
import {
  DEFAULT_TAIL_WORDS,
  insertTailSection,
  resolveTailWords,
  transcriptTail,
} from "./handover-tail";

let tmp = "";
let log: string[];
let warnLog: string[];
let origLog: typeof console.log;
let origWarn: typeof console.warn;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarate-tail-"));
  process.env.HOME = tmp;
  log = [];
  warnLog = [];
  origLog = console.log;
  origWarn = console.warn;
  console.log = (...a: unknown[]) => {
    log.push(a.join(" "));
  };
  console.warn = (...a: unknown[]) => {
    warnLog.push(a.join(" "));
  };
});

afterEach(() => {
  console.log = origLog;
  console.warn = origWarn;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const words = (n: number) =>
  Array.from({ length: n }, (_, i) => `w${i + 1}`).join(" ");

describe("#396 tail: the verbatim word-bounded slice", () => {
  test("the last N words, verbatim (no reflow, no rewording)", () => {
    const raw = words(10);
    expect(transcriptTail(raw, 4)).toBe("w7 w8 w9 w10");
  });

  test("N or fewer words: the whole text", () => {
    const raw = words(5);
    expect(transcriptTail(raw, 100)).toBe(raw);
    expect(transcriptTail(raw, 5)).toBe(raw);
  });

  test("an empty transcript: the empty string", () => {
    expect(transcriptTail("", 400)).toBe("");
  });

  test("N = 0: the whole text (the guard)", () => {
    expect(transcriptTail("a b c", 0)).toBe("a b c");
  });

  test("multi-line text: the line structure inside the window is untouched", () => {
    const raw = "line one\nline two\nline three\nline four\nline five";
    const tail = transcriptTail(raw, 6);
    expect(tail).toBe("line three\nline four\nline five");
  });
});

describe("#396 tail: the top-of-doc insertion (current-state-first)", () => {
  test("the section sits after the header, before the first '## ' section", () => {
    const doc =
      "# Handoff 20261214-1200 (pi-bg/396)\n\nupdated: 2026-12-14T12:00:00Z\n\n## Handoff context (state)\n- none\n\n## Transcript (current state first)\n> user: hi\n";
    const out = insertTailSection(doc, "the tail words");
    const headerEnd = out.indexOf("# Handoff");
    const tailI = out.indexOf("## Transcript tail (verbatim)");
    const ctxI = out.indexOf("## Handoff context (state)");
    const trI = out.indexOf("## Transcript (current state first)");
    expect(tailI).toBeGreaterThan(headerEnd);
    expect(tailI).toBeLessThan(ctxI);
    expect(tailI).toBeLessThan(trI);
    expect(out).toContain("the tail words");
  });

  test("an empty tail: the doc is untouched", () => {
    const doc = "# h\n\n## A\nx\n";
    expect(insertTailSection(doc, "")).toBe(doc);
    expect(insertTailSection(doc, "   \n ")).toBe(doc);
  });

  test("a doc with no '## ' section: the section is appended", () => {
    const out = insertTailSection("# h\n", "t");
    expect(out).toContain("## Transcript tail (verbatim)\nt");
  });
});

describe("#396 tail: the config (defaults -> settings -> env, default 400)", () => {
  test("the default: 400", () => {
    expect(resolveTailWords(tmp, {})).toBe(DEFAULT_TAIL_WORDS);
    expect(DEFAULT_TAIL_WORDS).toBe(400);
  });

  test("the env override", () => {
    expect(resolveTailWords(tmp, { HANDOVER_TAIL_WORDS: "77" })).toBe(77);
  });

  test("the agent settings.json override", () => {
    const agentDir = path.join(tmp, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ handoff: { tailWords: 50 } }),
    );
    expect(resolveTailWords(tmp, {})).toBe(50);
  });

  test("the project settings.json wins over the agent", () => {
    const agentDir = path.join(tmp, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ handoff: { tailWords: 50 } }),
    );
    const projDir = path.join(tmp, ".pi");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, "settings.json"),
      JSON.stringify({ handoff: { tailWords: 33 } }),
    );
    expect(resolveTailWords(tmp, {})).toBe(33);
  });

  test("the settings files beat the env override (house pattern)", () => {
    const agentDir = path.join(tmp, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ handoff: { tailWords: 50 } }),
    );
    expect(resolveTailWords(tmp, { HANDOVER_TAIL_WORDS: "77" })).toBe(50);
  });

  test("an invalid value falls back to the default (with a warning)", () => {
    const agentDir = path.join(tmp, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ handoff: { tailWords: "not-a-number" } }),
    );
    expect(resolveTailWords(tmp, {})).toBe(DEFAULT_TAIL_WORDS);
    expect(warnLog.some((l) => l.includes("invalid handoff.tailWords"))).toBe(
      true,
    );
  });
});

describe("#396 tail: the buildHandover integration", () => {
  test("the verbatim tail section sits at the TOP of the doc", async () => {
    const cwd = fs.mkdtempSync(path.join(tmp, "run-"));
    const agentDir = path.join(tmp, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ handoff: { enabled: true, tailWords: 4 } }),
    );
    fs.writeFileSync(
      path.join(cwd, "session.jsonl"),
      [
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "first message" },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "second message" },
        }),
      ].join("\n"),
    );
    const ctx = {
      cwd,
      sessionManager: {
        getSessionFile: () => path.join(cwd, "session.jsonl"),
        getSessionId: () => "sess-tail",
      },
    } as any;
    const settings = resolveHandoffSettings(cwd);
    const prep: HandoverPreparation = {
      firstKeptEntryId: "entry-1",
      messagesToSummarize: [
        { role: "user", content: "first message" },
        { role: "user", content: "second message" },
      ],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 10_000,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    };
    const doc = await buildHandover({
      preparation: prep,
      branchEntries: [],
      ctx,
      settings,
    });
    expect(typeof doc).toBe("string");
    expect(doc).toContain("## Transcript tail (verbatim)");
    // the tail is the last 4 words of the transcript, verbatim:
    // "second message" is the last utterance (the tail covers it).
    expect(doc).toContain("second message");
    // the top-of-doc invariant: the tail section precedes every other
    // "## " section.
    const tailI = doc.indexOf("## Transcript tail (verbatim)");
    const stI = doc.indexOf("## State");
    const trI = doc.indexOf("## Transcript (current state first)");
    expect(tailI).toBeGreaterThanOrEqual(0);
    expect(tailI).toBeLessThan(stI);
    expect(tailI).toBeLessThan(trI);
  });
});
