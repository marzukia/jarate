// thinking-only.test.ts - hermetic tests for the #410 thinking-only stop
// guard: structural detection (no inference), the visible-output check,
// the loop-guard action, and the persisted counter (tmp+rename atomic).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  detectThinkingOnlyStop,
  MAX_REWAKES,
  NUDGE_TEXT,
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
    const ws = new WeakSet<object>();
    ws.add(m);
    expect(runHadVisibleOutput([m], ws)).toBe(true);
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
