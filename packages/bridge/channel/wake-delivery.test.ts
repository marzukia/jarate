import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setLivenessHttp } from "./liveness-event";
import { loadRewakeQueue, rewakeAddPending } from "./restart-queue";
import {
  buildWakePayload,
  runPostCompactWake,
  runRestartWake,
  writeCleanStop,
} from "./restart-wake";
import {
  launchRestartWakeWithReplay,
  runRestartWakeWithReplay,
} from "./restart-wake-runner";
import { rewakeReplayPath } from "./rewake-replay";
import type { ChannelMessage } from "./types";

let tmp = "";
const T0 = Date.parse("2026-12-21T10:53:00Z");

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wake-delivery-"));
  process.env.JARATE_INBOX_URL = "http://hm.example/api";
  process.env.JARATE_INBOX_KEY = "test-key";
  process.env.JARATE_INBOX_AGENT = "testagent";
  process.env.JARATE_INBOX_KEY_FILE = path.join(tmp, "missing-key");
});

afterEach(() => {
  setLivenessHttp(null);
  delete process.env.JARATE_INBOX_URL;
  delete process.env.JARATE_INBOX_KEY;
  delete process.env.JARATE_INBOX_AGENT;
  delete process.env.JARATE_INBOX_KEY_FILE;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function inbound(id: string, body: string): ChannelMessage {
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

function fakeLiveness() {
  const calls: Array<{ url: string; body: any }> = [];
  setLivenessHttp(async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return { ok: true, status: 200 };
  });
  return calls;
}

describe("jarate#395 durable wake cards", () => {
  test("the payload is one line with one durable file link", () => {
    const target = path.join(tmp, "handover.md");
    const payload = buildWakePayload({
      clean: true,
      runs: [],
      durablePath: target,
      durableLabel: "handover",
    });
    expect(payload.content).toBe(
      `*restart-wake · planned · [handover](${pathToFileURL(target).href})*`,
    );
    expect(payload.content.split("\n")).toHaveLength(1);
    expect(payload.content.match(/\]\(/g)).toHaveLength(1);
  });

  test("post-compaction sends one webhook event linked to the actual handover", async () => {
    const store = path.join(tmp, "handovers");
    fs.mkdirSync(store, { recursive: true });
    const doc = path.join(store, "20261221-1053-polly.md");
    fs.writeFileSync(doc, "# full handover\n");
    fs.writeFileSync(path.join(store, "latest.md"), `path: ${doc}\n`);
    const calls = fakeLiveness();
    const result = await runPostCompactWake({
      stateDir: path.join(tmp, ".tmp"),
      runDir: path.join(tmp, "runs"),
      handoverStoreDir: store,
      durableRecord: true,
      now: T0,
      log: () => {},
    });
    expect(result.posted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.event).toBe("online");
    expect(calls[0].body.detail).toBe(
      `*restart-wake · planned · [handover](file://${doc})*`,
    );
    expect(calls[0].body.detail.split("\n")).toHaveLength(1);
  });

  test("restart detail retains italic markup and the durable file link", async () => {
    const stateDir = path.join(tmp, "restart-markdown");
    const durablePath = path.join(tmp, "20261226-1744-002q1g0n.md");
    fs.writeFileSync(durablePath, "# durable handover\n");
    writeCleanStop(stateDir, new Date(T0 - 1_000));
    const calls = fakeLiveness();
    const result = await runRestartWake({
      reason: "startup",
      stateDir,
      runDir: path.join(tmp, "restart-runs"),
      now: T0,
      durablePath,
      durableLabel: "handover",
      log: () => {},
    });
    expect(result.posted).toBe(true);
    expect(calls).toHaveLength(1);
    const detail = calls[0].body.detail;
    expect(detail).toBe(
      `*restart-wake · planned · [handover](${pathToFileURL(durablePath).href})*`,
    );
    expect(detail.split("\n")).toHaveLength(1);
    expect(detail.match(/\]\(/g)).toHaveLength(1);
  });

  test("a restart summarizes N pending rows into one linked webhook", async () => {
    const stateDir = path.join(tmp, ".tmp");
    rewakeAddPending(stateDir, "ch1", {
      msg: inbound("100", "old operator row"),
      queuedAt: 100,
    });
    rewakeAddPending(stateDir, "ch1", {
      msg: inbound("200", "new operator row"),
      queuedAt: 200,
    });
    writeCleanStop(stateDir, new Date(T0 - 1_000));
    const calls = fakeLiveness();
    const result = await runRestartWakeWithReplay(
      {
        reason: "startup",
        stateDir,
        runDir: path.join(tmp, "runs"),
        now: T0,
        log: () => {},
      },
      ["ch1"],
    );
    expect(result.posted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.detail).toContain("[rewake](file:");
    expect(calls[0].body.detail.split("\n")).toHaveLength(1);
    expect(loadRewakeQueue(stateDir, "ch1").pending).toEqual([]);
  });

  test("a scan-completion launch includes rows recovered before the snapshot", async () => {
    const stateDir = path.join(tmp, "scan-completion");
    let finishScan!: () => void;
    const scan = new Promise<void>((resolve) => {
      finishScan = resolve;
    });
    const calls = fakeLiveness();
    const waking = launchRestartWakeWithReplay(
      {
        reason: "startup",
        stateDir,
        runDir: path.join(tmp, "scan-runs"),
        now: T0,
        log: () => {},
      },
      ["ch1"],
      { isIdle: () => true, popOldest: () => null, deliver: () => {} },
      scan,
    );
    rewakeAddPending(stateDir, "ch1", {
      msg: inbound("200", "recovered by history scan"),
      queuedAt: 200,
    });
    finishScan();
    await waking;

    expect(calls).toHaveLength(1);
    const record = JSON.parse(
      fs.readFileSync(rewakeReplayPath(stateDir), "utf8"),
    );
    expect(record.entries.map((e: any) => e.msg.messageId)).toEqual(["200"]);
    expect(loadRewakeQueue(stateDir, "ch1").pending).toEqual([]);
  });

  test("HTTP 200 posted:false responses leave the pending row for retry", async () => {
    for (const [index, response] of [
      { posted: false, dedup: false },
      { posted: false, dedup: true },
    ].entries()) {
      const stateDir = path.join(tmp, `false-post-${index}`);
      rewakeAddPending(stateDir, "ch1", {
        msg: inbound("100", "only pending row"),
        queuedAt: 100,
      });
      setLivenessHttp(async () => ({
        ok: true,
        status: 200,
        json: async () => response,
      }));
      const result = await runRestartWakeWithReplay(
        {
          reason: "startup",
          stateDir,
          runDir: path.join(tmp, `false-runs-${index}`),
          now: T0,
          log: () => {},
        },
        ["ch1"],
      );
      expect(result.posted).toBe(false);
      expect(result.reason).toBe("post-failed");
      expect(
        loadRewakeQueue(stateDir, "ch1").pending.map((p) => p.msg.messageId),
      ).toEqual(["100"]);
    }
  });

  test("a restart without a handover still links a durable record", async () => {
    const calls = fakeLiveness();
    const result = await runPostCompactWake({
      stateDir: path.join(tmp, ".tmp"),
      runDir: path.join(tmp, "runs"),
      durableRecord: true,
      now: T0,
      log: () => {},
    });
    expect(result.posted).toBe(true);
    expect(calls).toHaveLength(1);
    const match = calls[0].body.detail.match(/\]\((file:[^)]+)\)/);
    expect(match).not.toBeNull();
    const record = fileURLToPath(match![1]);
    expect(fs.existsSync(record)).toBe(true);
    expect(JSON.parse(fs.readFileSync(record, "utf8")).event).toBe(
      "post_compact",
    );
  });
});
