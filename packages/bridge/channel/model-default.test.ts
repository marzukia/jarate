/**
 * channel/model-default.test.ts - issue #408: /model persists as the
 * agent default (survives compaction/restart).
 *
 * The commands.test.ts pattern: a fake pi { setModel } + a temp HOME
 * (isolateHomeForTests). Covers the persist (a successful /model writes
 * the file), the apply (session_start resolves the persisted model and
 * calls pi.setModel), and the two silent fallbacks (unavailable model,
 * corrupt file).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolateHomeForTests } from "../test/home-isolation";
import { runChannelCommand } from "./commands";
import {
  applyPersistedModelDefault,
  loadModelDefault,
  modelDefaultPath,
  saveModelDefault,
} from "./model-default";

isolateHomeForTests();

describe("model-default (#408: /model persists as the agent default)", () => {
  let pi: any;
  let ctx: any;
  let ch: any;
  let setModelCalls: any[];

  beforeEach(() => {
    setModelCalls = [];
    pi = {
      setModel: async (m: any) => {
        setModelCalls.push(m);
        return true;
      },
    };
    ctx = {
      cwd: process.env.HOME,
      modelRegistry: { getAvailable: () => [] },
    };
    ch = {
      id: "ch1",
      name: "Test",
      type: "discord",
      ownerUserId: "owner1",
    };
  });

  afterEach(() => {
    // isolateHomeForTests restores HOME + rms the tmp tree.
  });

  test("a successful /model writes the file with the right {provider, id}", async () => {
    ctx.modelRegistry = {
      getAvailable: () => [
        { id: "qwen3.8-27b", name: "Qwen", provider: "vllm" },
        { id: "other-123", name: "Other", provider: "vllm" },
      ],
    };
    await runChannelCommand(
      pi,
      ctx,
      ch,
      "model",
      "qwen3.8-27b",
      "owner1",
      false,
    );
    // the session switch happened AND the default persisted
    expect(setModelCalls).toHaveLength(1);
    const file = modelDefaultPath();
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      provider: "vllm",
      id: "qwen3.8-27b",
    });
  });

  test("a failed /model (no auth, setModel false) does not persist", async () => {
    pi.setModel = async () => false;
    ctx.modelRegistry = {
      getAvailable: () => [{ id: "m1", name: "M1", provider: "p" }],
    };
    await runChannelCommand(pi, ctx, ch, "model", "m1", "owner1", false);
    expect(fs.existsSync(modelDefaultPath())).toBe(false);
  });

  test("the session_start apply calls pi.setModel with the persisted model when it is available", () => {
    saveModelDefault("vllm", "qwen3.8-27b");
    ctx.modelRegistry = {
      getAvailable: () => [
        { id: "qwen3.8-27b", name: "Qwen", provider: "vllm" },
      ],
    };
    applyPersistedModelDefault(pi, ctx);
    expect(setModelCalls).toHaveLength(1);
    expect(setModelCalls[0]).toEqual({
      id: "qwen3.8-27b",
      name: "Qwen",
      provider: "vllm",
    });
  });

  test("the unavailable-model fallback (file present, model not in the registry): no pi.setModel call, no throw", () => {
    saveModelDefault("vllm", "qwen3.8-27b");
    ctx.modelRegistry = {
      getAvailable: () => [
        { id: "other-123", name: "Other", provider: "vllm" },
      ],
    };
    expect(() => applyPersistedModelDefault(pi, ctx)).not.toThrow();
    expect(setModelCalls).toHaveLength(0);
  });

  test("the corrupt-file fallback: no throw, startup model kept", () => {
    const file = modelDefaultPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json ");
    ctx.modelRegistry = {
      getAvailable: () => [
        { id: "qwen3.8-27b", name: "Qwen", provider: "vllm" },
      ],
    };
    expect(() => applyPersistedModelDefault(pi, ctx)).not.toThrow();
    expect(setModelCalls).toHaveLength(0);
  });

  test("loadModelDefault: missing/corrupt/wrong-shape load as absent; a valid file round-trips", () => {
    expect(loadModelDefault()).toBeNull(); // missing
    const file = modelDefaultPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json ");
    expect(loadModelDefault()).toBeNull(); // corrupt
    fs.writeFileSync(file, JSON.stringify({ provider: "vllm" }));
    expect(loadModelDefault()).toBeNull(); // wrong shape (no id)
    fs.writeFileSync(
      file,
      JSON.stringify({ provider: "vllm", id: "qwen3.8-27b" }),
    );
    expect(loadModelDefault()).toEqual({
      provider: "vllm",
      id: "qwen3.8-27b",
    });
  });
});
