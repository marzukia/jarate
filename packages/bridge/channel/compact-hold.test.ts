// jarate#396 (op order 2026-12-14) hard-stop hold tests: the
// deterministic predicate (compact-in-progress OR the handover fresh
// window), the fresh-window-only release (the one-shot window-expiry
// drain), and the no-release-while-compacting rule. Hermetic: temp
// HOME/cwd, fake timers for the window expiry.
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  armFreshWindowDrain,
  clearFreshWindowDrainsForTest,
  inboundHold,
  inboundHoldActive,
} from "./compact-hold";
import { HANDOFF_FRESH_WINDOW_MS } from "./handover";
import { beginCompacting, clearAllCompacting } from "./index";
import { armPiCompact, settlePiCompact } from "./pi-compact-guard";

let tmp = "";
let storeDir = "";

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarate-hold-"));
  storeDir = path.join(tmp, "handover");
  fs.mkdirSync(storeDir, { recursive: true });
});

afterEach(() => {
  jest.useRealTimers(); // bun runs all files in one process: fake timers leak
  jest.restoreAllMocks();
  clearFreshWindowDrainsForTest();
  clearAllCompacting();
  settlePiCompact();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeLatest(stamp: string) {
  fs.writeFileSync(path.join(storeDir, "latest.md"), `updated: ${stamp}\n`);
}

describe("#396 hold: the deterministic predicate (no inference)", () => {
  test("no state: no hold", () => {
    expect(inboundHoldActive("discord", storeDir)).toBe(false);
  });

  test("a compaction window is a hold", () => {
    beginCompacting({} as any, { id: "discord" } as any, {} as any);
    expect(inboundHoldActive("discord", storeDir)).toBe(true);
  });

  test("a pi-native compact in flight is a hold", () => {
    armPiCompact();
    expect(inboundHoldActive("discord", storeDir)).toBe(true);
  });

  test("a just-written handover doc (fresh window) is a hold", () => {
    writeLatest(new Date().toISOString());
    expect(inboundHoldActive("discord", storeDir)).toBe(true);
  });

  test("a stale handover doc (past the 5-min window) is NOT a hold", () => {
    writeLatest(
      new Date(Date.now() - HANDOFF_FRESH_WINDOW_MS - 60_000).toISOString(),
    );
    expect(inboundHoldActive("discord", storeDir)).toBe(false);
  });
});

describe("#396 hold: the release (the existing at-least-once delivery)", () => {
  test("a compaction hold does NOT arm the window-expiry drain (the settle path releases)", () => {
    jest.useFakeTimers();
    beginCompacting({} as any, { id: "discord" } as any, {} as any);
    let drained = 0;
    const hold = inboundHold("discord", storeDir, () => drained++);
    expect(hold).toBe(true);
    jest.advanceTimersByTime(HANDOFF_FRESH_WINDOW_MS + 60_000);
    expect(drained).toBe(0);
  });

  test("a fresh-window hold arms the one-shot drain at the window expiry", () => {
    jest.useFakeTimers();
    writeLatest(new Date().toISOString());
    let drained = 0;
    const hold = inboundHold("discord", storeDir, () => drained++);
    expect(hold).toBe(true);
    // before the expiry: nothing
    jest.advanceTimersByTime(HANDOFF_FRESH_WINDOW_MS - 1000);
    expect(drained).toBe(0);
    // at the expiry: the release
    jest.advanceTimersByTime(2000);
    expect(drained).toBe(1);
  });

  test("re-arming replaces the earlier timer (one drain per channel)", () => {
    jest.useFakeTimers();
    writeLatest(new Date().toISOString());
    let drained = 0;
    inboundHold("discord", storeDir, () => drained++);
    inboundHold("discord", storeDir, () => drained++);
    jest.advanceTimersByTime(HANDOFF_FRESH_WINDOW_MS + 60_000);
    expect(drained).toBe(1);
  });

  test("a stale window (already expired) arms nothing", () => {
    jest.useFakeTimers();
    writeLatest(
      new Date(Date.now() - HANDOFF_FRESH_WINDOW_MS - 60_000).toISOString(),
    );
    let drained = 0;
    const hold = inboundHold("discord", storeDir, () => drained++);
    expect(hold).toBe(false);
    jest.advanceTimersByTime(10 * 60_000);
    expect(drained).toBe(0);
  });

  test("armFreshWindowDrain: the drain callback runs once at the expiry", () => {
    jest.useFakeTimers();
    let drained = 0;
    armFreshWindowDrain("discord", storeDir, () => drained++);
    // no latest.md: lastHandoffAt = 0 -> delay <= 0 -> no timer at all
    jest.advanceTimersByTime(10 * 60_000);
    expect(drained).toBe(0);
    writeLatest(new Date().toISOString());
    armFreshWindowDrain("discord", storeDir, () => drained++);
    jest.advanceTimersByTime(HANDOFF_FRESH_WINDOW_MS + 1000);
    expect(drained).toBe(1);
  });
});
