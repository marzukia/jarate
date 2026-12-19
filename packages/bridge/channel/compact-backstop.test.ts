// jarate#396 mid-run token backstop tests: the pure decision (every
// terminal reason, G1), the single pending slot (at most one deferred
// /compact), the guard order, and the visibility flag (3 consecutive
// fires -> ONE op-lane line, 24 h throttle, streak reset). Hermetic:
// temp HOME/cwd, no fetch, console captured for the G1 lines.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  backstopDecision,
  backstopMidRun,
  resetVisibilityForTest,
  trackVisibility,
  VIS_STREAK_FIRES,
  VIS_THROTTLE_MS,
} from "./compact-backstop";
import { noteCompactionEvent } from "./compact-breaker";
import {
  beginCompacting,
  clearAllCompacting,
  getPendingCompact,
  lastActiveChannel,
  setHandoffInFlight,
  setPendingCompact,
} from "./index";
import { armPiCompact, settlePiCompact } from "./pi-compact-guard";
import { getDefaultChannel, loadChannelConfig } from "./types";

let tmp = "";
let log: string[];
let origLog: typeof console.log;
let originalXdg: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarate-backstop-"));
  process.env.HOME = tmp;
  originalXdg = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = "/run/user/0";
  // enabled is driven by the PROJECT settings file (the house pattern
  // the handover settings tests use; the env override is flaky under
  // bun's process.env proxy - the 1->0 flip is not reliable).
  delete process.env.HANDOVER_ENABLED;
  delete process.env.HANDOFF_THRESHOLD;
  fs.mkdirSync(path.join(tmp, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, ".pi", "settings.json"),
    JSON.stringify({ handoff: { enabled: true } }),
  );
  // shared module state (bun runs test files concurrently in one
  // process): the tests reset it at the START OF THE TEST BODY (sync,
  // no interleaving) via resetShared(); the log capture stays here.
  log = [];
  origLog = console.log;
  console.log = (...a: unknown[]) => {
    log.push(a.join(" "));
  };
});

afterEach(() => {
  console.log = origLog;
  clearAllCompacting();
  settlePiCompact();
  setHandoffInFlight(false);
  fs.rmSync(path.join(tmp, ".tmp", "compact-breaker.json"), {
    force: true,
  });
  resetVisibilityForTest();
  delete process.env.HANDOVER_ENABLED;
  if (originalXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = originalXdg;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function mkCtx(over: Record<string, unknown> = {}) {
  return {
    cwd: tmp,
    isIdle: () => true,
    getContextUsage: () => ({ percent: 85 }),
    ...over,
  } as any;
}

/** Reset the shared module state at the start of the test body (the
 *  test body is sync - no interleaving with the concurrently running
 *  test files): the single pending slot, the pi-compact flag, the
 *  compaction windows, the handover-in-flight flag. */
function resetShared(): void {
  setPendingCompact(null);
  settlePiCompact();
  clearAllCompacting();
  setHandoffInFlight(false);
}

/** The channel backstopMidRun resolves (lastActiveChannel ?? default):
 *  the same read the code under test makes, so the guards are armed on
 *  the channel the firing actually sees. */
function chId(): string {
  return (lastActiveChannel ?? getDefaultChannel(loadChannelConfig(tmp)))!.id;
}

function writeFreshWindow() {
  // isHandoffFreshWindow reads the settings storeDir (the default is
  // "~/.jarate/handovers", expandHome -> $HOME/.jarate/handovers).
  const storeDir = path.join(tmp, ".jarate", "handovers");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(
    path.join(storeDir, "latest.md"),
    `updated: ${new Date().toISOString()}\n`,
  );
}

describe("#396 backstop: the pure decision (every terminal reason)", () => {
  test("the guard order: compact in flight beats the breaker", () => {
    expect(
      backstopDecision({
        percent: 90,
        threshold: 0.8,
        activeCompact: true,
        breakerBlocked: true,
        freshWindow: true,
        runSettled: false,
        pending: false,
      }),
    ).toBe("skipped-active-compact");
  });

  test("the breaker beats the fresh window", () => {
    expect(
      backstopDecision({
        percent: 90,
        threshold: 0.8,
        activeCompact: false,
        breakerBlocked: true,
        freshWindow: true,
        runSettled: false,
        pending: false,
      }),
    ).toBe("skipped-breaker");
  });

  test("the fresh window beats the usage read", () => {
    expect(
      backstopDecision({
        percent: null,
        threshold: 0.8,
        activeCompact: false,
        breakerBlocked: false,
        freshWindow: true,
        runSettled: false,
        pending: false,
      }),
    ).toBe("skipped-fresh-window");
  });

  test("no usage beats the threshold", () => {
    expect(
      backstopDecision({
        percent: null,
        threshold: 0.8,
        activeCompact: false,
        breakerBlocked: false,
        freshWindow: false,
        runSettled: false,
        pending: false,
      }),
    ).toBe("skipped-no-usage");
  });

  test("below threshold (79.9% < 80%)", () => {
    expect(
      backstopDecision({
        percent: 79.9,
        threshold: 0.8,
        activeCompact: false,
        breakerBlocked: false,
        freshWindow: false,
        runSettled: true,
        pending: false,
      }),
    ).toBe("below-threshold");
  });

  test("an already-pending compact is not re-queued (at most one)", () => {
    expect(
      backstopDecision({
        percent: 90,
        threshold: 0.8,
        activeCompact: false,
        breakerBlocked: false,
        freshWindow: false,
        runSettled: false,
        pending: true,
      }),
    ).toBe("skipped-already-pending");
  });

  test("at/over the threshold queues (the reference: 100%)", () => {
    expect(
      backstopDecision({
        percent: 100,
        threshold: 0.8,
        activeCompact: false,
        breakerBlocked: false,
        freshWindow: false,
        runSettled: false,
        pending: false,
      }),
    ).toBe("compacted-queued");
  });
});

describe("#396 backstop: backstopMidRun (the live firing)", () => {
  test("at/over threshold queues the deferred /compact (one slot, G1 line)", () => {
    resetShared();
    backstopMidRun(mkCtx());
    expect(getPendingCompact()).not.toBeNull();
    expect(
      log.some((l) => l.includes("mid-run backstop: compacted-queued")),
    ).toBe(true);
    // the second firing: the slot is set -> skipped-already-pending
    backstopMidRun(mkCtx());
    expect(log.some((l) => l.includes("skipped-already-pending"))).toBe(true);
  });

  test("below threshold: no queue (79%)", () => {
    resetShared();
    backstopMidRun(mkCtx({ getContextUsage: () => ({ percent: 79 }) }));
    expect(getPendingCompact()).toBeNull();
    expect(
      log.some((l) => l.includes("mid-run backstop: below-threshold")),
    ).toBe(true);
  });

  test("no usage: the guard names skipped-no-usage", () => {
    resetShared();
    backstopMidRun(mkCtx({ getContextUsage: () => ({ percent: null }) }));
    expect(getPendingCompact()).toBeNull();
    expect(log.some((l) => l.includes("skipped-no-usage"))).toBe(true);
  });

  test("a compaction in flight: skipped-active-compact", () => {
    resetShared();
    beginCompacting({} as any, { id: chId() } as any, mkCtx());
    backstopMidRun(mkCtx());
    expect(getPendingCompact()).toBeNull();
    expect(log.some((l) => l.includes("skipped-active-compact"))).toBe(true);
  });

  test("a pi-native compact in flight: skipped-active-compact", () => {
    resetShared();
    armPiCompact();
    backstopMidRun(mkCtx());
    expect(log.some((l) => l.includes("skipped-active-compact"))).toBe(true);
  });

  test("a doc build in flight: skipped-fresh-window", () => {
    resetShared();
    setHandoffInFlight(true);
    backstopMidRun(mkCtx());
    expect(log.some((l) => l.includes("skipped-fresh-window"))).toBe(true);
  });

  test("the #384 breaker tripped: skipped-breaker", () => {
    resetShared();
    // autoCompactGateBlocked reads cwd/.tmp/compact-breaker.json; the
    // trip threshold is 2 (the 3rd event inside the 60m window trips).
    const stateDir = path.join(tmp, ".tmp");
    fs.mkdirSync(stateDir, { recursive: true });
    noteCompactionEvent(stateDir, chId());
    noteCompactionEvent(stateDir, chId());
    noteCompactionEvent(stateDir, chId());
    backstopMidRun(mkCtx());
    expect(log.some((l) => l.includes("skipped-breaker"))).toBe(true);
  });

  test("the fresh window: skipped-fresh-window", () => {
    resetShared();
    writeFreshWindow();
    backstopMidRun(mkCtx());
    expect(log.some((l) => l.includes("skipped-fresh-window"))).toBe(true);
  });

  test("handoff disabled: the firing is a no-op (no decision, no queue)", () => {
    resetShared();
    fs.writeFileSync(
      path.join(tmp, ".pi", "settings.json"),
      JSON.stringify({ handoff: { enabled: false } }),
    );
    backstopMidRun(mkCtx());
    expect(getPendingCompact()).toBeNull();
    expect(log.filter((l) => l.includes("mid-run backstop:"))).toHaveLength(0);
  });
});

describe("#396 visibility flag: 3 fires -> ONE op-lane line, 24 h throttle", () => {
  test("3 consecutive fires at/over threshold (run not settling) -> one op line", () => {
    const now = Date.now();
    let posted = 0;
    for (let i = 0; i < VIS_STREAK_FIRES; i++) {
      if (trackVisibility("discord", 0.8, 85, false, now)) posted++;
    }
    expect(posted).toBe(1); // exactly ONE op-lane line
    expect(
      log.some((l) => l.includes("ctx >= 80% for 15 min, run not settling")),
    ).toBe(true);
  });

  test("a 4th fire within 24 h: no second op line (throttled)", () => {
    const now = Date.now();
    for (let i = 0; i < VIS_STREAK_FIRES; i++)
      trackVisibility("discord", 0.8, 85, false, now);
    // the post reset the streak; the next fire alone cannot re-post
    expect(trackVisibility("discord", 0.8, 85, false, now + 1000)).toBe(false);
    // after the 24 h throttle window the streak rebuilds and posts again
    let posted = 0;
    for (let i = 0; i < VIS_STREAK_FIRES; i++) {
      if (
        trackVisibility(
          "discord",
          0.8,
          85,
          false,
          now + VIS_THROTTLE_MS + i * 1000,
        )
      )
        posted++;
    }
    expect(posted).toBe(1);
  });

  test("the streak resets when the run settles", () => {
    const now = Date.now();
    let posted = 0;
    trackVisibility("discord", 0.8, 85, false, now);
    trackVisibility("discord", 0.8, 85, false, now + 1000);
    trackVisibility("discord", 0.8, 85, true, now + 2000); // settled: reset
    if (trackVisibility("discord", 0.8, 85, false, now + 3000)) posted++;
    if (trackVisibility("discord", 0.8, 85, false, now + 4000)) posted++;
    // only 2 consecutive fires after the reset: no post (without the
    // reset the 3rd fire would have posted)
    expect(posted).toBe(0);
  });

  test("the streak resets below the threshold", () => {
    const now = Date.now();
    let posted = 0;
    trackVisibility("discord", 0.8, 85, false, now);
    trackVisibility("discord", 0.8, 85, false, now + 1000);
    trackVisibility("discord", 0.8, 79, false, now + 2000); // below: reset
    if (trackVisibility("discord", 0.8, 85, false, now + 3000)) posted++;
    if (trackVisibility("discord", 0.8, 85, false, now + 4000)) posted++;
    // only 2 consecutive after the reset: no post
    expect(posted).toBe(0);
  });

  test("a different channel has its own streak + throttle", () => {
    const now = Date.now();
    for (let i = 0; i < VIS_STREAK_FIRES; i++)
      trackVisibility("discord", 0.8, 85, false, now);
    // channel2 is at 1 fire: no post
    expect(trackVisibility("channel2", 0.8, 85, false, now)).toBe(false);
  });
});
