// hm-base.test.ts #401: the JARATE_INBOX_URL base-contract regression. The three legs (inbox, liveness, drift) read the SAME env var but the deployed confs disagree on the base shape (…/api vs …/api/fleet). This test pins the env to EACH shape and asserts all three legs hit the same existing routes: <base>/fleet/inbox/receive, <base>/fleet/liveness/event, <base>/fleet/say. Hermetic: every HTTP leg is injected (setInboxHttp / setLivenessHttp / setDriftHttp), the key-file seam is pinned (JARATE_INBOX_KEY_FILE), the drift pointer dir is a temp dir (JARATE_PINNED_DIR) - no live hall-monitor API, no real key file, no /var/tmp.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizeHmBase } from "./hm-base";
import { recordInbox, resetInboxConfigCache, setInboxHttp } from "./inbox";
import { sendLivenessEvent, setLivenessHttp } from "./liveness-event";
import {
  checkVersionDrift,
  resetDriftStateForTests,
  setDriftHttp,
} from "./version-drift";

const ENV = [
  "JARATE_INBOX_URL",
  "JARATE_INBOX_KEY",
  "JARATE_INBOX_AGENT",
  "JARATE_INBOX_KEY_FILE",
  "JARATE_PINNED_DIR",
] as const;

const savedEnv = new Map<string, string | undefined>();

function armEnv(url: string): void {
  for (const k of ENV) {
    if (!savedEnv.has(k)) savedEnv.set(k, process.env[k]);
    delete process.env[k];
  }
  process.env.JARATE_INBOX_URL = url;
  process.env.JARATE_INBOX_KEY = "test-agent-key";
  process.env.JARATE_INBOX_AGENT = "testagent";
  // pin the key-file seam: never read a real on-box file
  process.env.JARATE_INBOX_KEY_FILE = "/nonexistent/jarate-401-agent-key";
}

function disarmEnv(): void {
  for (const k of ENV) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    savedEnv.delete(k);
  }
}

// A single hermetic fetch stub: records (url, method) and answers 200 for everything.
function stubHttp(): {
  calls: Array<{ url: string; method: string }>;
  impl: (
    url: string,
    init: RequestInit,
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
} {
  const calls: Array<{ url: string; method: string }> = [];
  const impl: (
    url: string,
    init: RequestInit,
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> = (
    url,
    init,
  ) => {
    calls.push({
      url: String(url),
      method: (init.method ?? "GET").toUpperCase(),
    });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ status: "consumed", id: 1 }),
    });
  };
  return { calls, impl };
}

// Pin the drift pointer to a bogus SHA (mismatch guaranteed -> the page leg fires) in a temp dir.
function pinDrift(dir: string): void {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  fs.writeFileSync(path.join(dir, String(uid)), "0".repeat(40));
}

beforeEach(() => {
  resetInboxConfigCache();
  resetDriftStateForTests();
});

afterEach(() => {
  setInboxHttp(null);
  setLivenessHttp(null);
  setDriftHttp(null);
  disarmEnv();
  resetInboxConfigCache();
  resetDriftStateForTests();
});

describe("normalizeHmBase (#401: both conf shapes resolve to the same /api base)", () => {
  test("…/api stays; …/api/fleet loses the /fleet; trailing slashes stripped; empty stays empty", () => {
    expect(normalizeHmBase("http://hm.example/api")).toBe(
      "http://hm.example/api",
    );
    expect(normalizeHmBase("http://hm.example/api/fleet")).toBe(
      "http://hm.example/api",
    );
    expect(normalizeHmBase("http://hm.example/api/fleet/")).toBe(
      "http://hm.example/api",
    );
    expect(normalizeHmBase("http://hm.example/api/")).toBe(
      "http://hm.example/api",
    );
    expect(normalizeHmBase("http://hm.example/api/fleet///")).toBe(
      "http://hm.example/api",
    );
    expect(normalizeHmBase("")).toBe("");
    expect(normalizeHmBase("   ")).toBe("");
  });
});

describe("#401 regression: both conf shapes hit the three existing routes", () => {
  for (const [label, url] of [
    ["canonical base (ends /api)", "http://hm.example/api"],
    ["deployed base (ends /api/fleet)", "http://hm.example/api/fleet"],
  ] as const) {
    test(`all three legs hit the same existing routes (${label})`, async () => {
      armEnv(url);
      const stub = stubHttp();
      setInboxHttp(stub.impl);
      setLivenessHttp(stub.impl);
      setDriftHttp(stub.impl);
      const pinDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarate-401-"));
      pinDrift(pinDir);
      process.env.JARATE_PINNED_DIR = pinDir;

      // The inbox leg: POST <base>/fleet/inbox/receive
      recordInbox("channel_post", "op", "hi");
      await new Promise((r) => setTimeout(r, 20));
      // The liveness leg: POST <base>/fleet/liveness/event
      await sendLivenessEvent("back_online", "test");
      // The drift leg: POST <base>/fleet/say (the pinned bogus SHA mismatches the local HEAD)
      const r = await checkVersionDrift();
      expect(r?.status).toBe("drift-paged");

      const base = "http://hm.example/api";
      const receive = stub.calls.find(
        (c) => c.method === "POST" && c.url === `${base}/fleet/inbox/receive`,
      );
      expect(receive).toBeDefined();
      const liveness = stub.calls.find(
        (c) => c.method === "POST" && c.url === `${base}/fleet/liveness/event`,
      );
      expect(liveness).toBeDefined();
      const say = stub.calls.find(
        (c) => c.method === "POST" && c.url === `${base}/fleet/say`,
      );
      expect(say).toBeDefined();
      // No leg may post the double-fleet URL (the #401 404 class) or the old un-prefixed routes (…/api/inbox, …/api/liveness without the /fleet prefix).
      for (const c of stub.calls) {
        expect(c.url).not.toContain("/api/fleet/fleet/");
        expect(c.url).not.toContain("/api/inbox");
        expect(c.url).not.toContain("/api/liveness");
      }
      fs.rmSync(pinDir, { recursive: true, force: true });
    });
  }
});
