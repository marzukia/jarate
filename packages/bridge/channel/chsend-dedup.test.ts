import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  __resetChsendDedupForTest,
  chsendDedupCheck,
  chsendDedupFinalCheck,
  chsendDedupNormalize,
  chsendDedupNote,
  chsendDedupResetRun,
  chsendDedupTurnEnd,
} from "./chsend-dedup";

// A landed send long enough for the 'prefix + repost' containment arm
// (b) to apply: >= 40 normalized chars.
const LANDED =
  "the 09:00 hourly pulse landed: 12 checks green, 0 failures, queue drained";

beforeEach(() => {
  __resetChsendDedupForTest();
});
afterEach(() => {
  __resetChsendDedupForTest();
});

describe("chsendDedupCheck (byte-identical content, same turn)", () => {
  test("first send of a content: not a dup (the tool posts it)", () => {
    expect(chsendDedupCheck("status line").dup).toBe(false);
  });

  test("a landed repeat is a dup; the count is the running suppression count", () => {
    chsendDedupNote("status line"); // the tool's successful post
    expect(chsendDedupCheck("status line")).toEqual({ dup: true, count: 1 });
    expect(chsendDedupCheck("status line")).toEqual({ dup: true, count: 2 });
  });

  test("different content is NOT a dup (no inference, no similarity)", () => {
    chsendDedupNote("status line");
    expect(chsendDedupCheck("status line ").dup).toBe(false); // trailing space
    expect(chsendDedupCheck("Status line").dup).toBe(false); // case
    expect(chsendDedupCheck("status line2").dup).toBe(false); // near-miss
    expect(chsendDedupCheck("other").dup).toBe(false);
  });

  test("a FAILED send holds no slot (an identical retry may land)", () => {
    chsendDedupCheck("status line"); // checked, but the post failed: no note
    expect(chsendDedupCheck("status line").dup).toBe(false);
  });

  test("the dedup slot is per turn (the turn-end read resets)", () => {
    chsendDedupNote("status line");
    expect(chsendDedupCheck("status line").dup).toBe(true);
    expect(chsendDedupTurnEnd()).toBe(1); // the count rides out
    // fresh turn: the identical content posts again
    expect(chsendDedupCheck("status line").dup).toBe(false);
  });

  test("chsendDedupResetRun clears the state (the agent_end second reset site)", () => {
    chsendDedupNote("status line");
    chsendDedupResetRun();
    expect(chsendDedupCheck("status line").dup).toBe(false);
    expect(chsendDedupTurnEnd()).toBe(0);
  });

  test("the turn-end read returns 0 on a clean turn and resets anyway", () => {
    expect(chsendDedupTurnEnd()).toBe(0);
    expect(chsendDedupTurnEnd()).toBe(0);
  });
});

describe("chsendDedupFinalCheck (jarate#398: the final-forward dedup)", () => {
  test("final == channel-send byte-identical -> suppressed", () => {
    chsendDedupNote(LANDED);
    expect(chsendDedupFinalCheck(LANDED)).toBe(true);
  });

  test("final == channel-send with wording drift (trim + whitespace + case) -> suppressed", () => {
    chsendDedupNote(LANDED);
    // case drift
    expect(
      chsendDedupFinalCheck(
        "The 09:00 hourly pulse LANDED: 12 checks green, 0 failures, queue drained",
      ),
    ).toBe(true);
    // trim + whitespace collapse drift
    expect(chsendDedupFinalCheck(`  ${LANDED.replace(" ", "   ")}  \n`)).toBe(
      true,
    );
  });

  test("final = prefix + channel-send content -> suppressed (the 12-14 doubling shape)", () => {
    chsendDedupNote(LANDED);
    expect(chsendDedupFinalCheck(`done: ${LANDED}`)).toBe(true);
  });

  test("final contained in a landed send -> suppressed", () => {
    chsendDedupNote(LANDED);
    // the final is a strict substring of the landed send
    expect(chsendDedupFinalCheck("12 checks green, 0 failures")).toBe(true);
  });

  test("final = different content -> posted", () => {
    chsendDedupNote(LANDED);
    expect(
      chsendDedupFinalCheck(
        "the 10:00 pulse is still pending: 3 checks in flight, queue not drained",
      ),
    ).toBe(false);
  });

  test("a short landed send (< 40 normalized chars) does not containment-suppress a longer final", () => {
    chsendDedupNote("ok");
    // 'ok' is a substring of the final, but the landed form is < 40 chars:
    // arm (b) needs >= 40; arm (c) is the final contained IN the send,
    // which is not the case here. No suppression.
    expect(
      chsendDedupFinalCheck("ok the build is green and the queue is drained"),
    ).toBe(false);
  });

  test("a FAILED send holds no slot: the identical final posts (the retry face)", () => {
    // checked, but the post failed: no note
    chsendDedupCheck(LANDED);
    expect(chsendDedupFinalCheck(LANDED)).toBe(false);
  });

  test("no landed send this turn: the final posts", () => {
    expect(chsendDedupFinalCheck(LANDED)).toBe(false);
  });

  test("turn-boundary reset: a next-turn identical final posts", () => {
    chsendDedupNote(LANDED);
    expect(chsendDedupFinalCheck(LANDED)).toBe(true);
    chsendDedupTurnEnd(); // the turn-end read resets the normalized state
    expect(chsendDedupFinalCheck(LANDED)).toBe(false);
  });

  test("chsendDedupResetRun clears the normalized state (the agent_end second reset site)", () => {
    chsendDedupNote(LANDED);
    chsendDedupResetRun();
    expect(chsendDedupFinalCheck(LANDED)).toBe(false);
  });

  test("the G1 line logs exactly once per suppressed final", () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      chsendDedupNote(LANDED);
      expect(chsendDedupFinalCheck(LANDED)).toBe(true);
      expect(chsendDedupFinalCheck("other content")).toBe(false);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toBe(
        "[channel] final suppressed: reposts a landed channel-send this turn (jarate#398)",
      );
    } finally {
      log.mockRestore();
    }
  });

  test("whitespace-only final: no suppression (empty normalized form)", () => {
    chsendDedupNote(LANDED);
    expect(chsendDedupFinalCheck("   \n ")).toBe(false);
  });

  test("chsendDedupNormalize: trim + whitespace-collapse + lowercase", () => {
    expect(chsendDedupNormalize("  Hello   WORLD \n")).toBe("hello world");
    expect(chsendDedupNormalize("")).toBe("");
    expect(chsendDedupNormalize("a\t\n b")).toBe("a b");
  });
});
