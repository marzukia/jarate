// channel/compact-restart-gate.ts tests — issue #391: the compact-
// complete signal + the bounded wait behind the deterministic
// auto-compact restart gate. Hermetic: no pi, no Discord, no systemd.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  awaitCompactComplete,
  isCompactInFlight,
  noteCompactStarted,
  resetCompactRestartGateForTest,
  sessionFileHasCompactionEntry,
  signalCompactComplete,
} from "./compact-restart-gate";

afterEach(() => {
  resetCompactRestartGateForTest();
});

describe("compact-restart-gate signal (#391)", () => {
  test("idle: awaitCompactComplete resolves 'completed' immediately (no wait)", async () => {
    expect(isCompactInFlight()).toBe(false);
    const t0 = Date.now();
    expect(await awaitCompactComplete(10_000)).toBe("completed");
    expect(Date.now() - t0).toBeLessThan(50);
  });

  test("armed + signal: the wait resolves 'completed'", async () => {
    noteCompactStarted();
    expect(isCompactInFlight()).toBe(true);
    const p = awaitCompactComplete(10_000);
    setTimeout(() => signalCompactComplete(), 20);
    expect(await p).toBe("completed");
    expect(isCompactInFlight()).toBe(false);
  });

  test("armed + no signal: the wait resolves 'bound' at the bound", async () => {
    noteCompactStarted();
    const t0 = Date.now();
    expect(await awaitCompactComplete(50)).toBe("bound");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
    // the flag stays armed (the signal never came) until the stale timer
    expect(isCompactInFlight()).toBe(true);
  });

  test("signal is idempotent and wakes every waiter", async () => {
    noteCompactStarted();
    const ps = [
      awaitCompactComplete(10_000),
      awaitCompactComplete(10_000),
      awaitCompactComplete(10_000),
    ];
    signalCompactComplete();
    signalCompactComplete(); // second signal: no-op, no throw
    expect(await Promise.all(ps)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
  });

  test("the stale timer clears the flag when no settle ever arrives", async () => {
    noteCompactStarted(20);
    expect(isCompactInFlight()).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(isCompactInFlight()).toBe(false);
    // a bound wait started after the stale clear resolves immediately
    expect(await awaitCompactComplete(10_000)).toBe("completed");
  });

  test("resetCompactRestartGateForTest clears flag + waiters", async () => {
    noteCompactStarted();
    const p = awaitCompactComplete(50);
    resetCompactRestartGateForTest();
    expect(isCompactInFlight()).toBe(false);
    // the dropped waiter never resolves via signal; the bound still does
    expect(await p).toBe("bound");
  });
});

describe("sessionFileHasCompactionEntry (#391)", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-391-"));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test("a compaction entry is detected (whitespace-tolerant)", () => {
    const f = path.join(tmp, "a.jsonl");
    fs.writeFileSync(
      f,
      '{"type":"message"}\n{"type": "compaction", "summary": "s"}\n',
    );
    expect(sessionFileHasCompactionEntry(f)).toBe(true);
  });

  test("no compaction entry -> false", () => {
    const f = path.join(tmp, "b.jsonl");
    fs.writeFileSync(f, '{"type":"message"}\n{"type":"compactionX"}\n');
    expect(sessionFileHasCompactionEntry(f)).toBe(false);
  });

  test("unreadable file -> true (the guard never trips on an I/O failure)", () => {
    expect(sessionFileHasCompactionEntry(path.join(tmp, "missing.jsonl"))).toBe(
      true,
    );
  });
});
