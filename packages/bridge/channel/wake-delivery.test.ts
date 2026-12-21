import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setLivenessHttp } from "./liveness-event";
import { buildWakePayload, runPostCompactWake } from "./restart-wake";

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
      `restart-wake · planned · [handover](file://${doc})`,
    );
    expect(calls[0].body.detail.split("\n")).toHaveLength(1);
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
