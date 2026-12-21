import { describe, expect, test } from "bun:test";
import { type ParsedState, renderDeterministic } from "./handover";
import { insertTailSection } from "./handover-tail";

function pollyState(): ParsedState {
  return {
    readFiles: [],
    modifiedFiles: [],
    refs: [],
    worktrees: [],
    links: [],
    todoBoard: "school-comparison todo",
    dispatchState: "",
    scheduledTasks: "",
    contextLine: "",
    modelLabel: "",
    sessionStats: "",
    lastUserAsks: [],
    lastSent: "",
    lastSentTs: 0,
    operatorInstructions: ["recent operator: respond to the current request"],
  };
}

describe("jarate#395 Polly handover ordering", () => {
  test("recent operator inbounds precede the stale todo and WoW transcript", () => {
    const doc = renderDeterministic(
      pollyState(),
      "WoW transcript",
      "# Handover - Polly",
    );
    const recent = doc.indexOf(
      "recent operator: respond to the current request",
    );
    const school = doc.indexOf("school-comparison todo");
    const wow = doc.indexOf("WoW transcript");
    expect(recent).toBeGreaterThanOrEqual(0);
    expect(school).toBeGreaterThan(recent);
    expect(wow).toBeGreaterThan(school);

    const withTail = insertTailSection(doc, "WoW transcript tail");
    expect(
      withTail.indexOf("recent operator: respond to the current request"),
    ).toBeLessThan(withTail.indexOf("WoW transcript tail"));
    expect(withTail.indexOf("WoW transcript tail")).toBeLessThan(
      withTail.indexOf("## Transcript (current state first)"),
    );
  });
});
