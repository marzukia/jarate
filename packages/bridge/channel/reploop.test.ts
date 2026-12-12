import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  __resetChsendDedupForTest,
  chsendDedupCheck,
  chsendDedupNote,
} from "./chsend-dedup";
import {
  __resetReploopThrottleForTest,
  foldTurnSummary,
  formatReploopCard,
  loadReploopRecords,
  noteReploopCard,
  persistReploopRecord,
  REPLOOP_CARD_TTL_MS,
  REPLOOP_M,
  REPLOOP_N,
  REPLOOP_RECORD_CAP,
  reploopCardAllowed,
  reploopNote,
  reploopRecordPath,
  reploopResetRun,
  reploopTurnEnd,
  reploopVerdict,
  setReploopCardSend,
  shaOfArgs,
  stableStringify,
} from "./reploop";

let home: string;
let sent: { ch: any; text: string }[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "reploop-"));
  sent = [];
  __resetReploopThrottleForTest();
  __resetChsendDedupForTest();
  reploopResetRun();
  setReploopCardSend(async (ch, text) => {
    sent.push({ ch, text });
    return { success: true, messageId: "m1" };
  });
});
afterEach(() => {
  setReploopCardSend(null);
  fs.rmSync(home, { recursive: true, force: true });
});

const ch: any = { id: "ch1", name: "Test", type: "discord", enabled: true };
const runStart = 1_797_059_223_000; // 2026-12-12T07:07:03Z, a fixed turn id base

/** Feed a synthetic session stream (tool calls in order, 100ms apart). */
function stream(
  calls: [string, unknown][],
  start = 1_000_000,
  step = 100,
): void {
  reploopResetRun();
  for (let i = 0; i < calls.length; i++)
    reploopNote(calls[i][0], calls[i][1], start + i * step);
}

describe("arg identity (same tool name + sha of args)", () => {
  test("key order does not break identical (key-sorted form)", () => {
    expect(shaOfArgs({ a: 1, b: 2 })).toBe(shaOfArgs({ b: 2, a: 1 }));
    expect(stableStringify({ a: { z: 1, y: [2, 3] }, b: "x" })).toBe(
      stableStringify({ b: "x", a: { y: [2, 3], z: 1 } }),
    );
  });

  test("different args -> different sha; different tool -> different key", () => {
    expect(shaOfArgs({ command: "ls" })).not.toBe(
      shaOfArgs({ command: "ls -la" }),
    );
    expect(shaOfArgs({ path: "/a" })).not.toBe(shaOfArgs({ path: "/b" }));
    expect(shaOfArgs(null)).not.toBe(shaOfArgs(undefined));
  });

  test("nested objects, arrays, and scalars are stable", () => {
    const v = { n: 1, s: "x", b: true, arr: [1, { q: 2 }, null], e: {} };
    expect(stableStringify(v)).toBe(
      stableStringify({
        e: {},
        arr: [1, { q: 2 }, null],
        b: true,
        s: "x",
        n: 1,
      }),
    );
  });
});

describe("streak detection on a synthetic session stream", () => {
  test("4 identical calls (N-1 boundary): no verdict", () => {
    stream([
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { path: "/tmp/a", content: "x" }],
    ]);
    expect(reploopVerdict(runStart)).toBeNull();
  });

  test("5 identical calls (N boundary): verdict, not flagged", () => {
    stream(
      Array.from({ length: REPLOOP_N }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    const v = reploopVerdict(runStart);
    expect(v?.hit).toBe(true);
    expect(v?.flagged).toBe(false);
    expect(v?.tool).toBe("write");
    expect(v?.count).toBe(REPLOOP_N);
    expect(v?.turnId).toBe(runStart.toString(36));
  });

  test("14 identical calls (M-1 boundary): verdict, not flagged", () => {
    stream(
      Array.from({ length: REPLOOP_M - 1 }, () => [
        "bash",
        { command: "echo loop" },
      ]) as [string, unknown][],
    );
    const v = reploopVerdict(runStart);
    expect(v?.hit).toBe(true);
    expect(v?.flagged).toBe(false);
    expect(v?.count).toBe(14);
  });

  test("15 identical calls (M boundary): verdict + flagged", () => {
    stream(
      Array.from({ length: REPLOOP_M }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    const v = reploopVerdict(runStart);
    expect(v?.hit).toBe(true);
    expect(v?.flagged).toBe(true);
    expect(v?.count).toBe(REPLOOP_M);
  });

  test("a different call breaks the streak (3+3 is not 6)", () => {
    const w = { path: "/tmp/a", content: "x" };
    stream([
      ["write", w],
      ["write", w],
      ["write", w],
      ["read", { path: "/tmp/b" }],
      ["write", w],
      ["write", w],
      ["write", w],
    ]);
    expect(reploopVerdict(runStart)).toBeNull();
  });

  test("the LARGEST streak wins (6 write then 7 bash -> bash x7)", () => {
    const w = { path: "/tmp/a", content: "x" };
    const calls: [string, unknown][] = [
      ...Array.from({ length: 6 }, () => ["write", w] as [string, unknown]),
      ...Array.from(
        { length: 7 },
        () => ["bash", { command: "echo loop" }] as [string, unknown],
      ),
    ];
    stream(calls);
    const v = reploopVerdict(runStart);
    expect(v?.tool).toBe("bash");
    expect(v?.count).toBe(7);
  });

  test("identical args with different key order are the same streak", () => {
    stream([
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { content: "x", path: "/tmp/a" }],
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { content: "x", path: "/tmp/a" }],
      ["write", { path: "/tmp/a", content: "x" }],
    ]);
    expect(reploopVerdict(runStart)?.count).toBe(5);
  });

  test("first/last timestamps are the streak's (not the run's)", () => {
    stream(
      Array.from({ length: REPLOOP_N }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
      5_000,
      100,
    );
    const v = reploopVerdict(runStart);
    expect(v?.firstMs).toBe(5_000);
    expect(v?.lastMs).toBe(5_000 + (REPLOOP_N - 1) * 100);
  });

  test("state resets between turns (no cross-turn streak)", () => {
    stream([
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { path: "/tmp/a", content: "x" }],
    ]);
    reploopResetRun();
    stream([
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { path: "/tmp/a", content: "x" }],
      ["write", { path: "/tmp/a", content: "x" }],
    ]);
    expect(reploopVerdict(runStart)).toBeNull();
  });
});

describe("card throttle (24h per channel, the unarmed pattern)", () => {
  test("one card per channel per 24h; other channels unaffected", () => {
    expect(reploopCardAllowed("ch1")).toBe(true);
    noteReploopCard("ch1");
    expect(reploopCardAllowed("ch1")).toBe(false);
    expect(reploopCardAllowed("ch2")).toBe(true);
  });

  test("the slot releases after the TTL", () => {
    noteReploopCard("ch1", 1_000);
    expect(reploopCardAllowed("ch1", 1_000 + REPLOOP_CARD_TTL_MS - 1)).toBe(
      false,
    );
    expect(reploopCardAllowed("ch1", 1_000 + REPLOOP_CARD_TTL_MS + 1)).toBe(
      true,
    );
  });
});

describe("card format (one line, machine-first)", () => {
  const v = {
    hit: true,
    flagged: false,
    tool: "write",
    count: 5,
    firstMs: 1_797_059_223_000,
    lastMs: 1_797_059_223_400,
    turnId: runStart.toString(36),
  };

  test("N card: tool, count, first/last timestamps, turn id", () => {
    const line = formatReploopCard(v);
    expect(line.includes("\n")).toBe(false);
    expect(line.startsWith("[rep-loop]")).toBe(true);
    expect(line).toContain("write x5");
    expect(line).toContain("2026-12-12T07:07:03Z");
    expect(line).toContain(`turn ${runStart.toString(36)}`);
    expect(line).toContain("stuck loop");
  });

  test("M card: carries the flag note (record persisted, never a kill)", () => {
    const line = formatReploopCard({ ...v, flagged: true, count: 15 });
    expect(line).toContain("write x15");
    expect(line).toContain("flagged");
    expect(line).toContain("record persisted");
    expect(line).toContain("never a kill");
  });
});

describe("foldTurnSummary (the turn summary line)", () => {
  const usage = "│ ~219.9k tok · ~$0.042";

  test("no notes: the usage line verbatim (#40 behavior)", () => {
    expect(foldTurnSummary(usage, [null, null])).toBe(usage);
    expect(foldTurnSummary(null, [null])).toBeNull();
  });

  test("notes only: the notes line", () => {
    expect(foldTurnSummary(null, ["rep-loop", "dedup 2"])).toBe(
      "│ rep-loop · dedup 2",
    );
  });

  test("notes + usage: the notes come first (they outrank the estimate when the 40-col line clips)", () => {
    expect(foldTurnSummary(usage, [null, "dedup 2"])).toBe(
      "│ dedup 2 · ~219.9k tok · ~$0.042",
    );
    expect(foldTurnSummary(usage, ["rep-loop", null])).toBe(
      "│ rep-loop · ~219.9k tok · ~$0.042",
    );
  });
});

describe("reploopTurnEnd (the agent_end entry point)", () => {
  test("no streak: verdict null, the trailing is the usage line verbatim", async () => {
    stream([["write", { path: "/tmp/a", content: "x" }]]);
    const r = await reploopTurnEnd(ch, home, runStart, "│ ~1k tok · ~$0.001");
    expect(r.verdict).toBeNull();
    expect(r.trailing).toBe("│ ~1k tok · ~$0.001");
    expect(sent).toHaveLength(0);
  });

  test("N streak: the card posts once, no record, no trailing note", async () => {
    stream(
      Array.from({ length: REPLOOP_N }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    const r = await reploopTurnEnd(ch, home, runStart, null);
    expect(r.verdict?.hit).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("[rep-loop] write x5");
    expect(r.trailing).toBeNull(); // no notes, no usage
    expect(loadReploopRecords(home)).toHaveLength(0);
  });

  test("M streak: the card + the persisted record + the trailing flag", async () => {
    stream(
      Array.from({ length: REPLOOP_M }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    const r = await reploopTurnEnd(ch, home, runStart, "│ ~1k tok · ~$0.001");
    expect(r.verdict?.flagged).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("flagged");
    const recs = loadReploopRecords(home);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      channelId: "ch1",
      turnId: runStart.toString(36),
      tool: "write",
      count: 15,
    });
    expect(r.trailing).toBe("│ rep-loop · ~1k tok · ~$0.001");
  });

  test("the dedup count rides in the trailing (the turn summary line)", async () => {
    stream([["write", { path: "/tmp/a", content: "x" }]]);
    chsendDedupCheck("line"); // first send: not a dup
    chsendDedupNote("line"); // the tool's successful post
    expect(chsendDedupCheck("line").dup).toBe(true); // suppressed
    expect(chsendDedupCheck("line").dup).toBe(true); // suppressed again
    const r = await reploopTurnEnd(ch, home, runStart, null);
    expect(r.verdict).toBeNull();
    expect(r.trailing).toBe("│ dedup 2");
  });

  test("a card failure is best-effort (the verdict + record stand)", async () => {
    setReploopCardSend(async () => {
      throw new Error("discord down");
    });
    stream(
      Array.from({ length: REPLOOP_M }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    const r = await reploopTurnEnd(ch, home, runStart, null);
    expect(r.verdict?.flagged).toBe(true);
    expect(loadReploopRecords(home)).toHaveLength(1);
  });

  test("a throttled channel: no card, but the record + flag still land", async () => {
    noteReploopCard("ch1"); // the slot is burned
    stream(
      Array.from({ length: REPLOOP_M }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    const r = await reploopTurnEnd(ch, home, runStart, null);
    expect(sent).toHaveLength(0);
    expect(loadReploopRecords(home)).toHaveLength(1);
    expect(r.trailing).toBe("│ rep-loop");
  });

  test("a failed card send keeps the throttle slot (the unarmed pattern)", async () => {
    setReploopCardSend(async () => ({ success: false, error: "503" }));
    stream(
      Array.from({ length: REPLOOP_N }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    await reploopTurnEnd(ch, home, runStart, null);
    expect(reploopCardAllowed("ch1")).toBe(true); // slot kept
  });

  test("the run state resets (a second turn-end is a no-op)", async () => {
    stream(
      Array.from({ length: REPLOOP_N }, () => [
        "write",
        { path: "/tmp/a", content: "x" },
      ]) as [string, unknown][],
    );
    await reploopTurnEnd(ch, home, runStart, null);
    const r2 = await reploopTurnEnd(ch, home, runStart, null);
    expect(r2.verdict).toBeNull();
    expect(sent).toHaveLength(1); // no second card
  });
});

describe("persistReploopRecord (the record fact)", () => {
  const rec = (i: number) => ({
    id: `id-${i}`,
    channelId: "ch1",
    turnId: `t${i}`,
    tool: "write",
    count: REPLOOP_M,
    firstMs: 1,
    lastMs: 2,
    recordedAt: "2026-12-12T08:00:00.000Z",
  });

  test("writes the atomic JSON shape {reploop: [...]} under ~/.pi/agent/reploop/", () => {
    expect(persistReploopRecord(rec(0), home)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(reploopRecordPath(home), "utf8"));
    expect(raw.reploop).toHaveLength(1);
    expect(raw.reploop[0].id).toBe("id-0");
  });

  test("appends to the existing list", () => {
    persistReploopRecord(rec(0), home);
    persistReploopRecord(rec(1), home);
    expect(loadReploopRecords(home).map((r) => r.id)).toEqual(["id-0", "id-1"]);
  });

  test("caps the list (keep the newest)", () => {
    for (let i = 0; i < REPLOOP_RECORD_CAP + 5; i++)
      persistReploopRecord(rec(i), home);
    const recs = loadReploopRecords(home);
    expect(recs).toHaveLength(REPLOOP_RECORD_CAP);
    expect(recs[0].id).toBe(`id-5`);
    expect(recs[recs.length - 1].id).toBe(`id-${REPLOOP_RECORD_CAP + 4}`);
  });

  test("a corrupt file loads as a fresh list (no throw)", () => {
    fs.mkdirSync(path.dirname(reploopRecordPath(home)), { recursive: true });
    fs.writeFileSync(reploopRecordPath(home), "{not json");
    expect(persistReploopRecord(rec(0), home)).toBe(true);
    expect(loadReploopRecords(home)).toHaveLength(1);
  });

  test("a missing file loads as an empty list", () => {
    expect(loadReploopRecords(home)).toHaveLength(0);
  });
});
