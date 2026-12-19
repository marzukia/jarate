// jarate#412 compaction-failure guard tests. Hermetic: the handover and
// restart seams are spies, while the real settings/session guards run against
// an isolated HOME and a fake extension context.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { isolateHomeForTests } from "../test/home-isolation";
import {
  type CompactAttempt,
  type CompactFailureGuardDeps,
  clearCompactAttempt,
  handleCompactFailure,
  isCompactFailure,
  isCompactFailureNotice,
  isCompactFailureWake,
  recoverCompactFailure,
  recoverCompactFailureWake,
  rememberCompactAttempt,
  resetCompactFailureGuardForTest,
} from "./compact-failure-guard";
import { clearAllCompacting, opWindowLabel } from "./index";
import { settlePiCompact } from "./pi-compact-guard";
import { setSystemdRestartHookForTest } from "./restart-ops";

isolateHomeForTests();

const TOKEN_CAP =
  "Summarization failed: generation hit the token cap and the summary is incomplete";

let originalXdg: string | undefined;
let pi: any;
let ctx: any;
let ch: any;
let builds: any[];
let restarts: any[];
let deps: CompactFailureGuardDeps;

beforeEach(() => {
  resetCompactFailureGuardForTest();
  clearAllCompacting();
  settlePiCompact();
  originalXdg = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = "/run/user/jarate-test";
  pi = {};
  ctx = {
    cwd: process.env.HOME,
    sessionManager: {
      getSessionFile: () => path.join(process.env.HOME!, "session.jsonl"),
      getBranch: () => [
        {
          id: "entry-1",
          type: "custom_message",
          customType: "channel-inbound",
          content: "hello",
          details: { body: "hello" },
        },
      ],
    },
    getContextUsage: () => ({
      tokens: 520_000,
      contextWindow: 524_000,
      percent: 99,
    }),
    isIdle: () => true,
    shutdown: () => {},
  };
  ch = {
    id: "ch1",
    name: "Test",
    type: "discord",
    enabled: true,
    channel: "123",
  };
  builds = [];
  restarts = [];
  deps = {
    buildHandover: async (args) => {
      builds.push(args);
      return "handover";
    },
    restart: (args) => restarts.push(args),
  };
});

afterEach(() => {
  clearAllCompacting();
  settlePiCompact();
  resetCompactFailureGuardForTest();
  setSystemdRestartHookForTest(null);
  if (originalXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = originalXdg;
});

function attempt(): CompactAttempt {
  return {
    preparation: {
      firstKeptEntryId: "entry-1",
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 520_000,
      fileOps: {
        read: new Set<string>(),
        written: new Set<string>(),
        edited: new Set<string>(),
      },
    },
    branchEntries: [],
    customInstructions: "preserve the operator asks",
  };
}

function wake(body: string, fromWebhook = true): any {
  return { body, fromWebhook };
}

describe("compact-failure notice classification (#412)", () => {
  test("recognizes the token-cap notice and only machine wakes", () => {
    expect(isCompactFailureNotice(`compact failed: ${TOKEN_CAP}`)).toBe(true);
    expect(isCompactFailureNotice(`*${TOKEN_CAP}*`)).toBe(true);
    expect(isCompactFailureWake(wake(TOKEN_CAP))).toBe(true);
    expect(isCompactFailureWake(wake(TOKEN_CAP, false))).toBe(false);
    expect(isCompactFailureWake(wake("restart-wake · unplanned"))).toBe(false);
    expect(isCompactFailureWake(wake("please compact this conversation"))).toBe(
      false,
    );
  });

  test("normal compaction and by-design no-op failures are not failures", () => {
    expect(isCompactFailure({ reason: "manual", aborted: false })).toBe(false);
    expect(
      isCompactFailure({
        errorMessage: "Compaction failed: Already compacted",
        aborted: false,
      }),
    ).toBe(false);
    expect(
      isCompactFailure({
        errorMessage:
          "Compaction failed: Nothing to compact (session too small)",
        aborted: false,
      }),
    ).toBe(false);
    expect(isCompactFailure({ errorMessage: TOKEN_CAP, aborted: true })).toBe(
      false,
    );
  });
});

describe("compact-failure recovery (#412)", () => {
  test("a failed settle captures preparation, writes a handover, and owns restart", async () => {
    rememberCompactAttempt({
      ...attempt(),
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    } as any);
    let settled = false;
    let flushSkipped = false;
    await handleCompactFailure(
      pi,
      ctx,
      { reason: "threshold", errorMessage: TOKEN_CAP, aborted: false },
      ch,
      async (_ctx, beforeFlush) => {
        settled = true;
        flushSkipped = await beforeFlush();
      },
      deps,
    );
    expect(settled).toBe(true);
    expect(flushSkipped).toBe(true);
    expect(builds).toHaveLength(1);
    expect(builds[0].preparation.tokensBefore).toBe(520_000);
    expect(builds[0].instructions).toBe("preserve the operator asks");
    expect(restarts).toHaveLength(1);
    expect(restarts[0].ch.id).toBe("ch1");
  });

  test("a compact-failed wake triggers recovery from the live branch", async () => {
    const handled = await recoverCompactFailureWake(
      pi,
      ctx,
      wake(TOKEN_CAP),
      ch,
      deps,
    );
    expect(handled).toBe(true);
    expect(builds).toHaveLength(1);
    expect(builds[0].preparation.tokensBefore).toBe(520_000);
    expect(restarts).toHaveLength(1);
  });

  test("the real restart op opens after the manual onError belt", async () => {
    setSystemdRestartHookForTest(() => {});
    const result = await recoverCompactFailure(
      pi,
      ctx,
      { reason: "manual", errorMessage: TOKEN_CAP, aborted: false },
      ch,
      attempt(),
      { buildHandover: async () => "handover" },
    );
    expect(result.action).toBe("restart");
    expect(opWindowLabel("ch1")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(opWindowLabel("ch1")).toBe("handing-off");
  });

  test("normal wakes and a normal failed-settle no-op do not recover", async () => {
    const handled = await recoverCompactFailureWake(
      pi,
      ctx,
      wake("restart-wake · unplanned"),
      ch,
      deps,
    );
    expect(handled).toBe(false);
    let beforeFlushCalled = false;
    clearCompactAttempt();
    await handleCompactFailure(
      pi,
      ctx,
      {
        reason: "manual",
        errorMessage: "Compaction failed: Already compacted",
      },
      ch,
      async (_ctx, beforeFlush) => {
        beforeFlushCalled = true;
        expect(await beforeFlush()).toBe(false);
      },
      deps,
    );
    expect(beforeFlushCalled).toBe(true);
    expect(builds).toHaveLength(0);
    expect(restarts).toHaveLength(0);
  });
});
