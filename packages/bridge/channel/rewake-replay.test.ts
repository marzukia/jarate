import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { midTurnQueues } from "./queue";
import {
  loadRewakeQueue,
  rewakeAddPending,
  rewakeCommitDelivered,
  saveRewakeQueue,
  scanUndeliveredBgInbounds,
} from "./restart-queue";
import {
  commitRewakeReplay,
  prepareRewakeReplay,
  recordRewakeReplay,
  rewakeReplayPath,
} from "./rewake-replay";
import type { ChannelConfig, ChannelMessage } from "./types";

const CONFIG: ChannelConfig = {
  id: "ch1",
  name: "Polly",
  type: "discord",
  enabled: true,
  channel: "111",
  botToken: "tok",
};

let dir = "";
beforeEach(() => {
  midTurnQueues.clear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rewake-395-"));
});
afterEach(() => {
  midTurnQueues.clear();
  fs.rmSync(dir, { recursive: true, force: true });
});

function msg(id: string, body: string): ChannelMessage {
  return {
    channelId: "ch1",
    channelName: "Polly",
    channelType: "discord",
    messageId: id,
    from: "operator",
    body,
    timestamp: new Date().toISOString(),
    attachments: [],
    isRoom: false,
  };
}

function pending(id: string, body: string, queuedAt: number): void {
  rewakeAddPending(dir, "ch1", { msg: msg(id, body), queuedAt });
}

describe("jarate#395 rewake replay scope", () => {
  test("Polly shape: stale school todo + WoW transcript stay behind recent operator inbounds", () => {
    pending("100", "stale school-comparison todo", 100);
    pending("200", "stale WoW transcript", 200);
    pending("300", "recent operator: use the current roster", 300);
    pending("400", "recent operator: respond to this now", 400);
    rewakeCommitDelivered(dir, "ch1", "250");

    const path = recordRewakeReplay(dir, "ch1", 1_000);
    expect(path).toBe(rewakeReplayPath(dir));
    const record = JSON.parse(fs.readFileSync(path!, "utf8"));
    expect(record.entries.map((e: any) => e.msg.messageId)).toEqual([
      "300",
      "400",
    ]);
    expect(record.entries.map((e: any) => e.msg.body)).toEqual([
      "recent operator: use the current roster",
      "recent operator: respond to this now",
    ]);
    expect(JSON.stringify(record)).not.toContain("school-comparison");
    expect(JSON.stringify(record)).not.toContain("WoW transcript");

    const prepared = prepareRewakeReplay(dir, ["ch1"], 2_000);
    expect(prepared).toBe(path);
    const committed = commitRewakeReplay(dir, 3_000);
    expect(committed.map((e) => e.msg.messageId)).toEqual(["300", "400"]);
    expect(loadRewakeQueue(dir, "ch1").pending).toEqual([]);
    expect(fs.existsSync(path!)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path!, "utf8")).deliveredAt).toBe(
      new Date(3_000).toISOString(),
    );
  });

  test("history scan re-queues only rows newer than the last delivered commit", async () => {
    rewakeCommitDelivered(dir, "ch1", "250");
    const raws = [100, 250, 300].map((id) => ({
      id: String(id),
      webhook_id: "wh",
      timestamp: new Date().toISOString(),
      content: `wake ${id}`,
    }));
    const requeued: string[] = [];
    const result = await scanUndeliveredBgInbounds({
      stateDir: dir,
      channels: [
        { config: CONFIG, discordId: "111", cursor: "999", token: "tok" },
      ],
      fetcher: async () => raws,
      requeue: (entry) => requeued.push(entry.msg.messageId),
      seenLookup: () => null,
    });
    expect(result.requeued).toBe(1);
    expect(requeued).toEqual(["300"]);
  });

  test("existing amnesia recovery rows are not pruned as stale replay", () => {
    const recovered = msg("250", "accepted but unpersisted");
    rewakeCommitDelivered(dir, "ch1", "250", {
      prompt: recovered.body,
      msg: recovered,
      at: Date.now(),
      sf: "/tmp/session.jsonl",
    });
    rewakeAddPending(dir, "ch1", { msg: recovered, queuedAt: 250 });
    pending("300", "recent operator row", 300);
    prepareRewakeReplay(dir, ["ch1"]);
    expect(
      loadRewakeQueue(dir, "ch1").pending.map((p) => p.msg.messageId),
    ).toEqual(["250", "300"]);
  });

  test("the delivered commit cursor never moves backwards", () => {
    rewakeCommitDelivered(dir, "ch1", "300");
    rewakeCommitDelivered(dir, "ch1", "200");
    expect(loadRewakeQueue(dir, "ch1").deliveredCursor).toBe("300");
  });

  test("a later wake merges rows added after an earlier committed record", () => {
    pending("100", "first wake row", 100);
    recordRewakeReplay(dir, "ch1", 1_000);
    commitRewakeReplay(dir, 2_000);
    pending("200", "second wake row", 200);

    const prepared = prepareRewakeReplay(dir, ["ch1"], 3_000);
    expect(prepared).toBe(rewakeReplayPath(dir));
    const record = JSON.parse(fs.readFileSync(prepared!, "utf8"));
    expect(record.entries.map((e: any) => e.msg.messageId)).toEqual(["200"]);
    expect(record.deliveredAt).toBeUndefined();
    expect(
      loadRewakeQueue(dir, "ch1").pending.map((p) => p.msg.messageId),
    ).toEqual(["200"]);
  });

  test("summary pruning drains both persisted and in-memory queues", () => {
    rewakeCommitDelivered(dir, "ch1", "250");
    const ids = ["100", "200", "300", "400"];
    for (const id of ids) pending(id, `row ${id}`, Number(id));
    midTurnQueues.set(
      "ch1",
      ids.map((id) => ({ msg: msg(id, `row ${id}`), queuedAt: Number(id) })),
    );

    const path = recordRewakeReplay(dir, "ch1", 1_000);
    expect(path).not.toBeNull();
    expect(
      midTurnQueues.get("ch1")?.map((entry) => entry.msg.messageId),
    ).toEqual(["300", "400"]);
    commitRewakeReplay(dir, 2_000);

    expect(loadRewakeQueue(dir, "ch1").pending).toEqual([]);
    expect(midTurnQueues.get("ch1")).toBeUndefined();
  });

  test("legacy delivered ids initialize the replay cursor", () => {
    saveRewakeQueue(dir, "ch1", {
      v: 1,
      pending: [
        { msg: msg("100", "stale legacy row"), queuedAt: 100 },
        { msg: msg("300", "new legacy row"), queuedAt: 300 },
      ],
      delivered: ["250"],
    });

    const path = recordRewakeReplay(dir, "ch1", 1_000);
    expect(path).not.toBeNull();
    const record = JSON.parse(fs.readFileSync(path!, "utf8"));
    expect(record.entries.map((e: any) => e.msg.messageId)).toEqual(["300"]);
    expect(
      loadRewakeQueue(dir, "ch1").pending.map((p) => p.msg.messageId),
    ).toEqual(["300"]);
  });
});
