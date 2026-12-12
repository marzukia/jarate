import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  __resetChsendDedupForTest,
  chsendDedupCheck,
  chsendDedupNote,
  chsendDedupResetRun,
  chsendDedupTurnEnd,
} from "./chsend-dedup";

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
