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
  wakesDeployedSince,
} from "./unarmed";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "unarmed-"));
  __resetUnarmedThrottleForTest();
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("bgJobMarkers", () => {
  test("detects nohup / disown / screen -dm / tmux -d / systemd-run", () => {
    expect(bgJobMarkers("nohup ./job.sh &").map((m) => m.name)).toContain(
      "nohup",
    );
    expect(bgJobMarkers("disown $!").map((m) => m.name)).toContain("disown");
    expect(
      bgJobMarkers("screen -dmS pin bash job.sh").map((m) => m.name),
    ).toContain("screen-dm");
    expect(
      bgJobMarkers("tmux new-session -d -s pin").map((m) => m.name),
    ).toContain("tmux-d");
    expect(
      bgJobMarkers("systemd-run --unit=x ./job").map((m) => m.name),
    ).toContain("systemd-run");
  });

  test("detects bare background &", () => {
    expect(bgJobMarkers("ssh host 'nohup x &'").map((m) => m.name)).toContain(
      "bg-&",
    );
    expect(
      bgJobMarkers("ssh host 'nohup x' && sleep 1").map((m) => m.name),
    ).toEqual(["nohup"]);
    expect(bgJobMarkers("cmd &").map((m) => m.name)).toContain("bg-&");
    expect(bgJobMarkers("a; b & c").map((m) => m.name)).toContain("bg-&");
    expect(bgJobMarkers("(job &)").map((m) => m.name)).toContain("bg-&");
  });

  test("does not flag &&, &>, fd refs, or no-space ampersands", () => {
    expect(bgJobMarkers("a && b").map((m) => m.name)).toEqual([]);
    expect(bgJobMarkers("cmd &> /dev/null").map((m) => m.name)).toEqual([]);
    expect(bgJobMarkers("cmd 2>&1").map((m) => m.name)).toEqual([]);
    expect(bgJobMarkers('echo "a&b"').map((m) => m.name)).toEqual([]);
  });
});

describe("nativelyArmed", () => {
  test("hall-monitor dispatch/plan URLs justify the turn", () => {
    expect(
      nativelyArmed(
        'curl -s -X POST -H "X-Agent-Key: x" -d @b http://100.95.144.25:8001/api/fleet/dispatch',
      ),
    ).toBe(true);
    expect(
      nativelyArmed(
        "curl -s -X POST http://100.95.144.25:8001/api/vault/plans",
      ),
    ).toBe(true);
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

  test("no hit: marker justified by a native callback in the run", () => {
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
    // simulate: a turn that called sleep but the store is empty (e.g. error
    // before the write) -> still a hit
    const v = checkUnarmedTurn({
      cmds: ["nohup ./job.sh &"],
      home,
      runStartMs: runStart(),
    });
    expect(v.hit).toBe(true);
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
