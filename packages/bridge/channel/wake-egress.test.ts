import { afterEach, describe, expect, test } from "bun:test";
import { egressText } from "./discord";
import {
  clearWakeWebhookCacheForTest,
  sendDiscordWakeMessage,
  WAKE_WEBHOOK_NAME,
} from "./wake-egress";

function jsonResp(status: number, data: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => (data ? JSON.stringify(data) : ""),
  };
}

function setFetch(handler: (url: string, init?: any) => Promise<any>) {
  globalThis.fetch = (async (input: any, init?: any) =>
    handler(String(input), init)) as any;
}

const cfg = (id: string, extra: Record<string, unknown> = {}): any => ({
  id,
  name: id,
  type: "discord",
  enabled: true,
  channel: "999",
  botToken: `tok-${id}`,
  ...extra,
});

afterEach(() => {
  clearWakeWebhookCacheForTest();
});

describe("sendDiscordWakeMessage (the machine-wake lane egress)", () => {
  test("config.webhookUrl wins: the line goes out that webhook, never the bot REST", async () => {
    const posts: { url: string; body: any }[] = [];
    setFetch(async (u, init) => {
      posts.push({ url: u, body: init?.body });
      return jsonResp(200, {});
    });
    const r = await sendDiscordWakeMessage(
      cfg("w1", { webhookUrl: "https://discord.com/api/webhooks/1/abc" }),
      "[unarmed-turn] hi",
    );
    expect(r.success).toBe(true);
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe("https://discord.com/api/webhooks/1/abc");
    const body = JSON.parse(posts[0].body);
    expect(body.content).toBe("[unarmed-turn] hi");
    // no bot-token REST call at all (the self-skip class)
    expect(posts.some((p) => p.url.includes("/messages"))).toBe(false);
  });

  test("the egress choke point: content is censored (egressText) + allowed_mentions", async () => {
    const posts: any[] = [];
    setFetch(async (_u, init) => {
      posts.push(JSON.parse(init.body));
      return jsonResp(200, {});
    });
    const text = "[unarmed-turn] the line";
    await sendDiscordWakeMessage(
      cfg("w2", { webhookUrl: "https://discord.com/api/webhooks/2/abc" }),
      text,
    );
    expect(posts[0].content).toBe(egressText(text));
    expect(posts[0].allowed_mentions).toBeDefined();
  });

  test("bot token: creates the jarate-wake webhook once, then reuses it (no second create)", async () => {
    const calls: string[] = [];
    let created = false;
    setFetch(async (u, init) => {
      const m = init?.method || "GET";
      if (u.endsWith("/channels/999/webhooks")) {
        calls.push(m);
        if (m === "PUT") {
          created = true;
          return jsonResp(201, {
            id: "wh1",
            token: "t1",
            name: WAKE_WEBHOOK_NAME,
          });
        }
        return jsonResp(
          200,
          created ? [{ id: "wh1", token: "t1", name: WAKE_WEBHOOK_NAME }] : [],
        );
      }
      if (u.endsWith("/webhooks/wh1/t1")) return jsonResp(200, {});
      return jsonResp(404, {});
    });
    const c = cfg("w3");
    expect((await sendDiscordWakeMessage(c, "x")).success).toBe(true);
    expect(created).toBe(true);
    created = false;
    // Second card: the cached URL is used, no list/create round-trip.
    expect((await sendDiscordWakeMessage(c, "y")).success).toBe(true);
    expect(created).toBe(false);
    expect(calls).toEqual(["GET", "PUT"]);
  });

  test("an existing channel webhook with the name is reused (no create)", async () => {
    let put = false;
    setFetch(async (u, init) => {
      if (u.endsWith("/channels/999/webhooks")) {
        if (init?.method === "PUT") put = true;
        return jsonResp(200, [
          { id: "wh9", token: "t9", name: WAKE_WEBHOOK_NAME },
        ]);
      }
      if (u.endsWith("/webhooks/wh9/t9")) return jsonResp(200, {});
      return jsonResp(404, {});
    });
    const r = await sendDiscordWakeMessage(cfg("w4"), "x");
    expect(r.success).toBe(true);
    expect(put).toBe(false);
  });

  test("a dead cached URL is dropped so the next post re-resolves (webhook rotation)", async () => {
    let postCount = 0;
    setFetch(async (u, _init) => {
      if (u.endsWith("/channels/999/webhooks"))
        return jsonResp(200, [
          { id: "wh1", token: "t1", name: WAKE_WEBHOOK_NAME },
        ]);
      if (u.endsWith("/webhooks/wh1/t1")) {
        postCount += 1;
        return jsonResp(postCount === 1 ? 404 : 200, {});
      }
      return jsonResp(200, {});
    });
    const c = cfg("w5");
    // First post: URL resolved + cached, then 404 (the webhook died) -> failure.
    expect((await sendDiscordWakeMessage(c, "x")).success).toBe(false);
    // Cache must be dropped: the next post re-resolves (a fresh list GET).
    expect((await sendDiscordWakeMessage(c, "y")).success).toBe(true);
  });

  test("no lane: no webhookUrl + no bot token -> failure, no fetch at all", async () => {
    let fetched = false;
    setFetch(async () => {
      fetched = true;
      return jsonResp(200, {});
    });
    const r = await sendDiscordWakeMessage(
      cfg("w6", { botToken: undefined }),
      "x",
    );
    expect(r.success).toBe(false);
    expect(fetched).toBe(false);
  });

  test("non-discord channel: rejected before any I/O", async () => {
    const r = await sendDiscordWakeMessage(
      { id: "x", type: "other" } as any,
      "x",
    );
    expect(r.success).toBe(false);
  });
});
