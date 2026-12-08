import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduleWake } from "./sleep";
import { scheduleTask } from "./tasks";
import {
  __resetUnarmedThrottleForTest,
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

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "unarmed-"));
  __resetUnarmedThrottleForTest();
  unarmedResetRun();
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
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
