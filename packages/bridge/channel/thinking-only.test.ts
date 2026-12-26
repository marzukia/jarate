// thinking-only.test.ts - hermetic tests for the #410 thinking-only stop
// guard: structural detection (no inference), the visible-output check,
// the loop-guard action, and the persisted counter (tmp+rename atomic).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EarlySentSet } from "./early-send";
import {
  detectThinkingOnlyStop,
  MAX_REWAKES,
  type NoFinalsLegs,
  NUDGE_TEXT,
  noFinalsLegs,
  runHadVisibleOutput,
  thinkingOnlyAction,
  thinkingOnlyBump,
  thinkingOnlyCounterPath,
  thinkingOnlyReset,
} from "./thinking-only";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "thinking-only-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const asst = (blocks: unknown[], usage?: { reasoning?: number }): any => ({
  role: "assistant",
  content: blocks,
  usage,
});

describe("detectThinkingOnlyStop (the structural gate)", () => {
  test("thinking-only last assistant (the 12-17 incident shape) -> true", () => {
    const msgs = [
      { role: "user", content: "hi" },
      asst([
        { type: "thinking", thinking: "a. ... b." }, // cut mid-sentence
      ]),
    ];
    expect(detectThinkingOnlyStop(msgs)).toBe(true);
  });

  test("thinking + text (a visible reply) -> false", () => {
    const msgs = [
      asst([
        { type: "thinking", thinking: "x" },
        { type: "text", text: "hello" },
      ]),
    ];
    expect(detectThinkingOnlyStop(msgs)).toBe(false);
  });

  test("thinking + toolCall (a mid-run step) -> false", () => {
    const msgs = [
      asst([
        { type: "thinking", thinking: "x" },
        { type: "toolCall", id: "t1" },
      ]),
    ];
    expect(detectThinkingOnlyStop(msgs)).toBe(false);
  });

  test("text-only -> false", () => {
    const msgs = [asst([{ type: "text", text: "done" }])];
    expect(detectThinkingOnlyStop(msgs)).toBe(false);
  });
  test("whitespace text block -> still thinking-only (trim) -> true", () => {
    const msgs = [
      asst([
        { type: "text", text: "  \n " },
        { type: "thinking", thinking: "x" },
      ]),
    ];
    expect(detectThinkingOnlyStop(msgs)).toBe(true);
  });

  test("usage.reasoning > 0 with no thinking block -> true", () => {
    const msgs = [asst([], { reasoning: 24742 })];
    expect(detectThinkingOnlyStop(msgs)).toBe(true);
  });

  test("no assistant message -> false", () => {
    expect(detectThinkingOnlyStop([{ role: "user", content: "x" }])).toBe(
      false,
    );
    expect(detectThinkingOnlyStop([])).toBe(false);
  });

  test("the last assistant wins (an earlier visible final does not mask it)", () => {
    const msgs = [
      asst([{ type: "text", text: "an earlier final" }]),
      asst([{ type: "thinking", thinking: "x" }]),
    ];
    expect(detectThinkingOnlyStop(msgs)).toBe(true);
  });
});

describe("runHadVisibleOutput (the live-forwarded final check)", () => {
  test("an earlySent assistant message -> true", () => {
    const m = asst([{ type: "text", text: "live" }]);
    const ws = new EarlySentSet();
    ws.add(m);
    expect(runHadVisibleOutput([m], ws)).toBe(true);
  });

  test("a suppressed earlySent assistant message -> false", () => {
    const m = asst([{ type: "text", text: "duplicate" }]);
    const handled = new EarlySentSet();
    handled.suppress(m);
    expect(runHadVisibleOutput([m], handled)).toBe(false);
  });

  test("no earlySent member -> false", () => {
    expect(
      runHadVisibleOutput(
        [asst([{ type: "thinking", thinking: "x" }])],
        new WeakSet(),
      ),
    ).toBe(false);
  });
});

describe("thinkingOnlyAction (the loop guard)", () => {
  test("counts 1..MAX_REWAKES -> rewake; beyond -> roll", () => {
    for (let n = 1; n <= MAX_REWAKES; n++)
      expect(thinkingOnlyAction(n)).toBe("rewake");
    expect(thinkingOnlyAction(MAX_REWAKES + 1)).toBe("roll");
  });
});

describe("the persisted counter (atomic tmp+rename)", () => {
  test("bump increments from a missing file", () => {
    expect(thinkingOnlyBump(tmp, "ch1")).toBe(1);
    expect(thinkingOnlyBump(tmp, "ch1")).toBe(2);
    expect(thinkingOnlyBump(tmp, "ch1")).toBe(3);
  });

  test("reset zeroes the chain", () => {
    thinkingOnlyBump(tmp, "ch1");
    thinkingOnlyBump(tmp, "ch1");
    thinkingOnlyReset(tmp, "ch1");
    expect(thinkingOnlyBump(tmp, "ch1")).toBe(1);
  });

  test("a corrupt file falls back to 0", () => {
    fs.writeFileSync(thinkingOnlyCounterPath(tmp, "ch2"), "{not json", "utf8");
    expect(thinkingOnlyBump(tmp, "ch2")).toBe(1);
  });

  test("reset on a missing file is a no-op (no throw)", () => {
    expect(() => thinkingOnlyReset(tmp, "nope")).not.toThrow();
  });

  test("channels are isolated", () => {
    thinkingOnlyBump(tmp, "a");
    thinkingOnlyBump(tmp, "a");
    expect(thinkingOnlyBump(tmp, "b")).toBe(1);
  });
});

describe("the nudge wording (deterministic, no model phrasing)", () => {
  test("names the class + the redo instruction", () => {
    expect(NUDGE_TEXT).toContain("jarate #410");
    expect(NUDGE_TEXT).toContain("thinking-only stop");
    expect(NUDGE_TEXT).toContain("Redo the turn");
  });
});

describe("noFinalsLegs (the agent_end wiring, the t4083 size-gate move)", () => {
  const sent: string[] = [];
  const nudges: { text: string; displayBody: string }[] = [];
  const deps = (over: Partial<NoFinalsLegs> = {}): NoFinalsLegs => {
    sent.length = 0;
    nudges.length = 0;
    return {
      msgs: [] as unknown[],
      stateDir: tmp,
      channelId: "ch-leg",
      earlySent: new WeakSet<object>(),
      send: async (t: string) => {
        sent.push(t);
        return { success: true };
      },
      sendToPi: (_pi, _channelId, text, _title, displayBody) => {
        nudges.push({ text, displayBody });
        return true;
      },
      pi: {} as NoFinalsLegs["pi"],
      rewakeStarted: false,
      userStoppedRun: false,
      failurePostText: () => null,
      ...over,
    };
  };
  const thinkingOnlyMsgs = () => [
    asst([{ type: "thinking", thinking: "cut mid-sentence" }]),
  ];
  const counterCount = () => {
    try {
      return (
        JSON.parse(
          fs.readFileSync(thinkingOnlyCounterPath(tmp, "ch-leg"), "utf8"),
        ) as { count: number }
      ).count;
    } catch {
      return 0;
    }
  };

  test("hasFinals: the visible-output path resets the counter, returns true (the reset decision)", async () => {
    thinkingOnlyBump(tmp, "ch-leg");
    thinkingOnlyBump(tmp, "ch-leg");
    expect(await noFinalsLegs([1], deps())).toBe(true); // the caller resets userStoppedRun
    expect(counterCount()).toBe(0); // reset to 0 (pre-bumped to 2 first)
    expect(sent.length).toBe(0);
  });

  test("a silent thinking-only run: class line + bump + nudge, returns false (no reset)", async () => {
    const ok = await noFinalsLegs([], deps({ msgs: thinkingOnlyMsgs() }));
    expect(ok).toBe(false); // the guard-fire path kept userStoppedRun (the original semantics)
    expect(sent[0]).toContain("[thinking-only stop]");
    expect(sent[0]).toContain(`re-wake 1/${MAX_REWAKES}`);
    expect(nudges.length).toBe(1);
    expect(counterCount()).toBe(1);
  });

  test("a suppressed earlier final does not hide the thinking-only guard", async () => {
    const earlier = asst([{ type: "text", text: "duplicate final" }]);
    const earlySent = new EarlySentSet();
    earlySent.suppress(earlier);
    const ok = await noFinalsLegs(
      [],
      deps({
        msgs: [earlier, ...thinkingOnlyMsgs()],
        earlySent,
      }),
    );
    expect(ok).toBe(false);
    expect(sent[0]).toContain("[thinking-only stop]");
    expect(sent[0]).toContain(`re-wake 1/${MAX_REWAKES}`);
    expect(nudges).toHaveLength(1);
    expect(counterCount()).toBe(1);
  });

  test("two inbounds: the class line and nudge name the latest dropped inbound", async () => {
    const inbound = (id: string, body: string) => ({
      customType: "channel-inbound",
      details: { messageId: id, body },
    });
    const ok = await noFinalsLegs(
      [],
      deps({
        msgs: [
          inbound("m1", "first inbound body"),
          inbound("m2", "second inbound body"),
          // A synthetic nudge has no source id and must not mask m2.
          { customType: "channel-inbound", details: { body: "nudge" } },
          ...thinkingOnlyMsgs(),
        ],
      }),
    );
    expect(ok).toBe(false);
    expect(sent[0]).toContain("dropped inbound m2");
    expect(sent[0]).toContain("second inbound body");
    expect(sent[0]).not.toContain("first inbound body");
    expect(nudges).toHaveLength(1);
    expect(nudges[0].text).toContain("dropped inbound m2");
    expect(nudges[0].text).toContain("second inbound body");
    expect(nudges[0].displayBody).toContain("dropped inbound m2");
    expect(nudges[0].displayBody).toContain("second inbound body");
  });

  test("the (MAX+1)th silent run: 'lane left for roll', no nudge, no reset", async () => {
    thinkingOnlyBump(tmp, "ch-leg");
    thinkingOnlyBump(tmp, "ch-leg");
    const ok = await noFinalsLegs([], deps({ msgs: thinkingOnlyMsgs() }));
    expect(ok).toBe(false);
    expect(sent[0]).toContain("lane left for roll");
    expect(nudges.length).toBe(0);
  });

  test("a queued re-wake suppresses the nudge (rewakeStarted)", async () => {
    const ok = await noFinalsLegs(
      [],
      deps({ msgs: thinkingOnlyMsgs(), rewakeStarted: true }),
    );
    expect(ok).toBe(false);
    expect(sent[0]).toContain("re-wake 1/2");
    expect(nudges.length).toBe(0);
  });

  test("a user-stopped thinking-only run: class line only, no bump, no nudge, no reset (the /stop scoping)", async () => {
    const ok = await noFinalsLegs(
      [],
      deps({ msgs: thinkingOnlyMsgs(), userStoppedRun: true }),
    );
    expect(ok).toBe(false);
    expect(sent[0]).toContain("user-stopped");
    expect(nudges.length).toBe(0);
    expect(counterCount()).toBe(0); // no bump: the counter file was never written
  });

  test("A2: a failure post returns true (the reset decision)", async () => {
    const ok = await noFinalsLegs(
      [],
      deps({ failurePostText: () => "model error" }),
    );
    expect(ok).toBe(true);
    expect(sent[0]).toBe("model error");
  });

  test("a visible output in the branch resets the counter, falls through to A2, returns true", async () => {
    thinkingOnlyBump(tmp, "ch-leg");
    thinkingOnlyBump(tmp, "ch-leg");
    const m = asst([{ type: "thinking", thinking: "x" }]);
    const ws = new WeakSet<object>();
    ws.add(m);
    const ok = await noFinalsLegs([], deps({ msgs: [m], earlySent: ws }));
    expect(ok).toBe(true); // the A2 path resets userStoppedRun
    expect(counterCount()).toBe(0); // reset, no bump (visibleOut)
    expect(sent.length).toBe(0);
  });

  test("a failed send does not throw", async () => {
    const ok = await noFinalsLegs(
      [],
      deps({
        msgs: thinkingOnlyMsgs(),
        send: async () => ({ success: false, error: "boom" }),
      }),
    );
    expect(ok).toBe(false);
  });
});
