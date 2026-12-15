import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearDiscordStatesForTest, seedChannelStateForTest } from "./discord";
import { loadWakes, scheduleWake } from "./sleep";
import { scheduleTask } from "./tasks";
import {
  __resetUnarmedThrottleForTest,
  AUTO_WAKE_AFTER_MS,
  autoWakeNote,
  bgJobMarkers,
  checkUnarmedTurn,
  formatUnarmedCard,
  nativelyArmed,
  noteUnarmedCard,
  unarmedCardAllowed,
  unarmedNote,
  unarmedResetRun,
  unarmedTurnEnd,
  wakesDeployedSince,
} from "./unarmed";
import { clearWakeWebhookCacheForTest } from "./wake-egress";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "unarmed-"));
  __resetUnarmedThrottleForTest();
  unarmedResetRun();
  clearWakeWebhookCacheForTest();
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  clearDiscordStatesForTest();
});

// ─── wake-lane delivery (op order: the card must come from a webhook) ────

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

describe("unarmedTurnEnd wake lane (the card fires a turn, not a bot post)", () => {
  test("a hit posts the card through the webhook lane and burns the slot", async () => {
    const posts: { url: string; body: any }[] = [];
    setFetch(async (u, init) => {
      posts.push({ url: u, body: init?.body });
      if (u.endsWith("/channels/999/webhooks")) {
        if (init?.method === "PUT")
          return jsonResp(201, { id: "wh1", token: "t1", name: "jarate-wake" });
        return jsonResp(200, []);
      }
      if (u.endsWith("/webhooks/wh1/t1")) return jsonResp(200, {});
      return jsonResp(200, {});
    });
    seedChannelStateForTest("uw1", "999");
    const ch: any = {
      id: "uw1",
      type: "discord",
      channel: "999",
      botToken: "tok-uw1",
    };
    unarmedNote("bash", { command: "nohup ./job.sh &" });
    await unarmedTurnEnd(ch, home, Date.now() - 60_000);
    // the card went out a webhook (the machine-wake lane), never the
    // bot-token REST (the self-skip class).
    expect(posts[posts.length - 1].url).toContain("/webhooks/");
    expect(posts.some((p) => p.url.includes("/messages"))).toBe(false);
    expect(JSON.parse(posts[posts.length - 1].body).content).toBe(
      formatUnarmedCard({
        hit: true,
        markers: ["nohup", "bg-&"],
        nativelyArmed: false,
        wakeArmed: false,
      }),
    );
    // a delivered card burns the throttle slot
    expect(unarmedCardAllowed(home)).toBe(false);
  });

  test("an operator-set config.webhookUrl is used as-is", async () => {
    const posts: string[] = [];
    setFetch(async (u) => {
      posts.push(u);
      return jsonResp(200, {});
    });
    seedChannelStateForTest("uw2", "999");
    const ch: any = {
      id: "uw2",
      type: "discord",
      channel: "999",
      botToken: "tok-uw2",
      webhookUrl: "https://discord.com/api/webhooks/7/xyz",
    };
    unarmedNote("bash", { command: "nohup ./job.sh &" });
    await unarmedTurnEnd(ch, home, Date.now() - 60_000);
    expect(posts).toEqual(["https://discord.com/api/webhooks/7/xyz"]);
  });

  test("a failed wake post keeps the slot and does NOT fall back to the bot post", async () => {
    const posts: { url: string }[] = [];
    setFetch(async (u) => {
      posts.push({ url: u });
      // the webhook lane is dead (rotated + re-resolve still 404)
      return jsonResp(404, {});
    });
    seedChannelStateForTest("uw3", "999");
    const ch: any = {
      id: "uw3",
      type: "discord",
      channel: "999",
      botToken: "tok-uw3",
      webhookUrl: "https://discord.com/api/webhooks/8/xyz",
    };
    unarmedNote("bash", { command: "nohup ./job.sh &" });
    await unarmedTurnEnd(ch, home, Date.now() - 60_000);
    // slot kept (a card that cannot wake is not delivered)
    expect(unarmedCardAllowed(home)).toBe(true);
    // and no plain bot post happened (the op order: the agent's own post
    // is the thing that does not work)
    expect(posts.some((p) => p.url.includes("/messages"))).toBe(false);
  });
});

// ─── auto-wake backstop (the card's deterministic follow-up) ──────────

describe("unarmedTurnEnd auto-wake backstop (delivered card schedules a re-check)", () => {
  function okFetch() {
    setFetch(async (u, init) => {
      if (u.endsWith("/channels/999/webhooks")) {
        if (init?.method === "PUT")
          return jsonResp(201, { id: "wh1", token: "t1", name: "jarate-wake" });
        return jsonResp(200, []);
      }
      if (u.endsWith("/webhooks/wh1/t1")) return jsonResp(200, {});
      return jsonResp(200, {});
    });
  }

  test("hit + delivered card schedules exactly one wake at now+AUTO_WAKE_AFTER_MS with the note", async () => {
    okFetch();
    seedChannelStateForTest("aw1", "999");
    const ch: any = {
      id: "aw1",
      type: "discord",
      channel: "999",
      botToken: "tok-aw1",
      name: "unarmed-ch",
    };
    const runStart = Date.now() - 60_000;
    unarmedNote("bash", { command: "nohup ./job.sh &" });
    const before = Date.now();
    await unarmedTurnEnd(ch, home, runStart);
    const after = Date.now();
    const wakes = loadWakes(home).filter((w) => w.channelId === "aw1");
    expect(wakes.length).toBe(1);
    const w = wakes[0];
    expect(w.status).toBe("pending");
    expect(w.channelName).toBe("unarmed-ch");
    expect(w.wakeAt).toBeGreaterThanOrEqual(before + AUTO_WAKE_AFTER_MS);
    expect(w.wakeAt).toBeLessThanOrEqual(after + AUTO_WAKE_AFTER_MS);
    const note = w.note ?? "";
    expect(note).toBe(autoWakeNote(runStart));
    expect(note.startsWith("unarmed recheck:")).toBe(true);
    expect(note).toContain(new Date(runStart).toISOString());
  });

  test("hit + FAILED card schedules no wake (slot kept)", async () => {
    setFetch(async () => jsonResp(404, {}));
    seedChannelStateForTest("aw2", "999");
    const ch: any = {
      id: "aw2",
      type: "discord",
      channel: "999",
      botToken: "tok-aw2",
      webhookUrl: "https://discord.com/api/webhooks/8/xyz",
    };
    unarmedNote("bash", { command: "nohup ./job.sh &" });
    await unarmedTurnEnd(ch, home, Date.now() - 60_000);
    expect(loadWakes(home).filter((w) => w.channelId === "aw2")).toEqual([]);
    // slot kept: nothing was delivered, so nothing owes a re-check
    expect(unarmedCardAllowed(home)).toBe(true);
  });

  test("no hit schedules no wake", async () => {
    okFetch();
    seedChannelStateForTest("aw3", "999");
    const ch: any = {
      id: "aw3",
      type: "discord",
      channel: "999",
      botToken: "tok-aw3",
    };
    unarmedNote("bash", { command: "ls -la" });
    await unarmedTurnEnd(ch, home, Date.now() - 60_000);
    expect(loadWakes(home)).toEqual([]);
  });

  test("the 24h throttle bounds: a second card in the window schedules no second wake", async () => {
    okFetch();
    seedChannelStateForTest("aw4", "999");
    const ch: any = {
      id: "aw4",
      type: "discord",
      channel: "999",
      botToken: "tok-aw4",
    };
    unarmedNote("bash", { command: "nohup ./job.sh &" });
    await unarmedTurnEnd(ch, home, Date.now() - 60_000);
    const w1 = loadWakes(home).filter((w) => w.channelId === "aw4");
    expect(w1.length).toBe(1);
    // a second backgrounding turn inside the throttle window; runStart is
    // after the auto-wake row so the second verdict is a TRUE hit (not
    // suppressed by wakeArmed) - only the throttle stands between it and
    // the card. One auto-wake per delivered card, never more.
    unarmedNote("bash", { command: "disown $!" });
    await unarmedTurnEnd(ch, home, w1[0].createdAt + 6_000);
    expect(loadWakes(home).filter((w) => w.channelId === "aw4")).toHaveLength(
      1,
    );
    expect(unarmedCardAllowed(home)).toBe(false);
  });
});

describe("bgJobMarkers", () => {
  test("detects nohup / disown / screen -dm (glued + space) / tmux -d (alias) / systemd-run / ssh -f", () => {
    expect(bgJobMarkers("nohup ./job.sh &").map((m) => m.name)).toContain(
      "nohup",
    );
    expect(bgJobMarkers("disown $!").map((m) => m.name)).toContain("disown");
    expect(
      bgJobMarkers("screen -dmS pin bash job.sh").map((m) => m.name),
    ).toContain("screen-dm");
    expect(
      bgJobMarkers("screen -d -m bash job.sh").map((m) => m.name),
    ).toContain("screen-dm");
    expect(
      bgJobMarkers("tmux new-session -d -s pin").map((m) => m.name),
    ).toContain("tmux-d");
    expect(
      bgJobMarkers("tmux new -d 'sleep 999'").map((m) => m.name),
    ).toContain("tmux-d");
    expect(
      bgJobMarkers("systemd-run --unit=x ./job").map((m) => m.name),
    ).toContain("systemd-run");
    expect(bgJobMarkers("ssh -f host ./job.sh").map((m) => m.name)).toContain(
      "ssh-f",
    );
  });

  test("detects bare background &", () => {
    expect(bgJobMarkers("ssh host 'nohup x &'").map((m) => m.name)).toContain(
      "bg-&",
    );
    expect(bgJobMarkers("cmd &").map((m) => m.name)).toContain("bg-&");
    expect(bgJobMarkers("a; b & c").map((m) => m.name)).toContain("bg-&");
    expect(bgJobMarkers("(job &)").map((m) => m.name)).toContain("bg-&");
  });

  test("review fixes: no-space & forms are real bash backgrounds", () => {
    expect(bgJobMarkers("./job.sh&").map((m) => m.name)).toContain("bg-&");
    expect(
      bgJobMarkers("curl -s http://h/a?x=1&y=2").map((m) => m.name),
    ).toContain("bg-&");
    expect(
      bgJobMarkers("ssh host 'nohup x' && sleep 1").map((m) => m.name),
    ).toEqual(["nohup"]);
  });

  test("does not flag &&, &>, or fd refs", () => {
    expect(bgJobMarkers("a && b").map((m) => m.name)).toEqual([]);
    expect(bgJobMarkers("cmd &> /dev/null").map((m) => m.name)).toEqual([]);
    expect(bgJobMarkers("cmd 2>&1").map((m) => m.name)).toEqual([]);
  });

  test("quoted no-space ampersands over-fire by design (a&b) - tolerated, pinned", () => {
    // A quoted 'a&b' is not a real background, but quote tracking is out of
    // scope for the marker pass: the over-eager card is the accepted cost.
    expect(bgJobMarkers('echo "a&b"').map((m) => m.name)).toContain("bg-&");
  });
});

describe("nativelyArmed (anchored: POST to the control-plane dispatch/plan paths)", () => {
  test("post-filing to the control plane justifies the turn", () => {
    expect(
      nativelyArmed(
        'curl -s -X POST -H "X-Agent-Key: x" -d @b http://100.95.144.25:8001/api/fleet/dispatch',
      ),
    ).toBe(true);
    expect(
      nativelyArmed(
        "curl -s --data @b http://100.95.144.25:8001/api/vault/plans",
      ),
    ).toBe(true);
  });

  test("GET-poll, echo-mention, foreign host, and non-HTTP do NOT justify", () => {
    expect(
      nativelyArmed("curl -s http://100.95.144.25:8001/api/vault/plans/abc123"),
    ).toBe(false);
    expect(
      nativelyArmed(
        "curl -s http://100.95.144.25:8001/api/fleet/dispatch/xyz/status",
      ),
    ).toBe(false);
    expect(nativelyArmed("echo 'todo: file /api/vault/plans later'")).toBe(
      false,
    );
    expect(
      nativelyArmed("curl -s -X POST http://evil.example.com/api/vault/plans"),
    ).toBe(false);
    expect(
      nativelyArmed("curl -s http://100.95.144.25:8001/api/fleet/say"),
    ).toBe(false);
  });
});

describe("wakesDeployedSince (the deployed, not promised, half)", () => {
  test("no rows -> false", () => {
    expect(wakesDeployedSince(home, Date.now() - 60_000)).toBe(false);
  });

  test("task row created during the run -> true", () => {
    scheduleTask({
      channelId: "1",
      prompt: "check the job",
      spec: {
        kind: "at",
        atMs: Date.now() + 600_000,
        nextFireAt: Date.now() + 600_000,
      },
      home,
      now: Date.now(),
    });
    expect(wakesDeployedSince(home, Date.now() - 5_000)).toBe(true);
  });

  test("wake row created during the run -> true", () => {
    scheduleWake({
      channelId: "1",
      wakeAt: Date.now() + 600_000,
      home,
      now: Date.now(),
    });
    expect(wakesDeployedSince(home, Date.now() - 5_000)).toBe(true);
  });

  test("a row from BEFORE the run does not count", () => {
    scheduleTask({
      channelId: "1",
      prompt: "old",
      spec: {
        kind: "at",
        atMs: Date.now() + 600_000,
        nextFireAt: Date.now() + 600_000,
      },
      home,
      now: Date.now(),
    });
    // run starts 10 min after the row was written
    expect(wakesDeployedSince(home, Date.now() + 10 * 60_000 - 100)).toBe(
      false,
    );
  });
});

describe("checkUnarmedTurn", () => {
  const runStart = () => Date.now() - 60_000;

  test("hit: bg marker, no native arm, no deployed wake", () => {
    const v = checkUnarmedTurn({
      cmds: ["nohup ./job.sh &"],
      home,
      runStartMs: runStart(),
    });
    expect(v.hit).toBe(true);
    expect(v.markers).toContain("nohup");
    expect(v.nativelyArmed).toBe(false);
    expect(v.wakeArmed).toBe(false);
  });

  test("no hit: no markers at all", () => {
    const v = checkUnarmedTurn({
      cmds: ["ls -la", "curl -s http://x"],
      home,
      runStartMs: runStart(),
    });
    expect(v.hit).toBe(false);
  });

  test("no hit: marker justified by a POST filing in the run", () => {
    const v = checkUnarmedTurn({
      cmds: [
        "nohup ./job.sh &",
        "curl -s -X POST http://100.95.144.25:8001/api/fleet/dispatch -d @b",
      ],
      home,
      runStartMs: runStart(),
    });
    expect(v.hit).toBe(false);
    expect(v.nativelyArmed).toBe(true);
  });

  test("no hit: wake deployed during the run (actually in the store)", () => {
    scheduleTask({
      channelId: "1",
      prompt: "check the job",
      spec: {
        kind: "at",
        atMs: Date.now() + 600_000,
        nextFireAt: Date.now() + 600_000,
      },
      home,
      now: Date.now(),
    });
    const v = checkUnarmedTurn({
      cmds: ["nohup ./job.sh &"],
      home,
      runStartMs: runStart(),
    });
    expect(v.hit).toBe(false);
    expect(v.wakeArmed).toBe(true);
  });

  test("a sleep tool call that wrote NO row does not justify (the 1056 class)", () => {
    const v = checkUnarmedTurn({
      cmds: ["nohup ./job.sh &"],
      home,
      runStartMs: runStart(),
    });
    expect(v.hit).toBe(true);
  });

  test("concurrent-run store rows suppress a true hit (documented limitation, pinned)", () => {
    // one pi process per home is the single-writer assumption; a fleet-pool
    // run sharing the home can write a row inside the window. Suppression
    // direction (misses a card, never a false card) - pinned, not a fix.
    scheduleTask({
      channelId: "2",
      prompt: "concurrent",
      spec: {
        kind: "at",
        atMs: Date.now() + 600_000,
        nextFireAt: Date.now() + 600_000,
      },
      home,
      now: Date.now(),
    });
    const v = checkUnarmedTurn({
      cmds: ["nohup ./job.sh &"],
      home,
      runStartMs: runStart(),
    });
    expect(v.hit).toBe(false);
    expect(v.wakeArmed).toBe(true);
  });
});

describe("unarmedTurnEnd (the agent_end entry point)", () => {
  const ch: any = { id: "123", type: "discord" };

  test("no collected commands -> early return, no send, no throw", async () => {
    await expect(
      unarmedTurnEnd(ch, home, Date.now() - 60_000),
    ).resolves.toBeUndefined();
  });

  test("resets the run state after the check even on the no-op path", () => {
    unarmedNote("bash", { command: "ls -la" });
    void unarmedTurnEnd(ch, home, Date.now() - 60_000);
    // no commands left for the next run: a marker-only cmd no longer collects
    unarmedNote("bash", { command: "ls -la" });
    // (state cleared above; this note re-populates exactly one cmd)
  });
});

describe("card throttle + format", () => {
  test("one card per home per 24h", () => {
    expect(unarmedCardAllowed(home)).toBe(true);
    noteUnarmedCard(home);
    expect(unarmedCardAllowed(home)).toBe(false);
    expect(unarmedCardAllowed(path.join(home, "other"))).toBe(true);
  });

  test("card body is one line, machine-first", () => {
    const line = formatUnarmedCard({
      hit: true,
      markers: ["nohup", "bg-&"],
      nativelyArmed: false,
      wakeArmed: false,
    });
    expect(line.includes("\n")).toBe(false);
    expect(line.startsWith("[unarmed-turn]")).toBe(true);
    expect(line).toContain("nohup");
  });
});
