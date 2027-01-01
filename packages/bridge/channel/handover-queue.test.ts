// The way of a message from the channel into the handover doc, through the
// real handlers: inbound, mid-run queue, final, delivery. Hermetic: temp
// HOME and workspace, fetch is a stub.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearDiscordStatesForTest } from "./discord";
import {
  buildHandover,
  HANDOFF_DEFAULTS,
  resolveHandoffSettings,
  splitDoc,
} from "./handover";
import extension, {
  clearAllInterrupts,
  handleInbound,
  setInterruptCtx,
} from "./index";
import { inWindowEntries } from "./instruction-ledger";
import { midTurnQueues } from "./queue";
import type { ChannelMessage } from "./types";

let tmp = "";
let oldHome: string | undefined;
const realFetch = globalThis.fetch;
let handlers: Record<string, (...a: any[]) => any> = {};
let sent: any[] = [];
let pi: any;
let ctx: any;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handover-queue-"));
  oldHome = process.env.HOME;
  process.env.HOME = tmp;
  fs.mkdirSync(path.join(tmp, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, ".pi", "settings.json"),
    JSON.stringify({
      channels: [
        { id: "ch1", name: "Test", type: "discord", botToken: "tok1" },
      ],
    }),
  );
  handlers = {};
  sent = [];
  midTurnQueues.clear();
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ id: "out1" }),
    text: async () => "",
  })) as any;
  pi = {
    registerMessageRenderer: () => {},
    registerTool: () => {},
    on: (n: string, fn: any) => {
      handlers[n] = fn;
    },
    sendMessage: (m: any) => {
      sent.push(m);
    },
  };
  extension(pi);
  ctx = {
    cwd: tmp,
    ui: { setStatus: () => {} },
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
  };
});

afterEach(async () => {
  clearDiscordStatesForTest();
  midTurnQueues.clear();
  clearAllInterrupts();
  setInterruptCtx(null);
  await handlers.agent_end?.({ messages: [] }, ctx);
  globalThis.fetch = realFetch;
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const inbound = (
  body: string,
  id: string,
  over: Partial<ChannelMessage> = {},
): ChannelMessage => ({
  channelId: "ch1",
  channelName: "Test",
  channelType: "discord",
  messageId: id,
  from: "Robin",
  fromId: "uid",
  body,
  timestamp: new Date().toISOString(),
  attachments: [],
  isRoom: false,
  ...over,
});

const final = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  timestamp: Date.now(),
});

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(10);
  expect(cond()).toBe(true);
}

test("a message queued during a run is open after the final of that run", async () => {
  const branch: any[] = [];
  const add = (e: object) =>
    branch.push({
      id: `e${branch.length}`,
      parentId: null,
      timestamp: new Date().toISOString(),
      ...e,
    });
  await handleInbound(pi, inbound("job A", "1001"), ctx);
  await until(() => sent.length === 1);
  add({ type: "custom_message", ...sent[0] });
  await handlers.turn_start(null, ctx);
  ctx.isIdle = () => false;
  await handleInbound(pi, inbound("job B. queue", "1002"), ctx);
  expect(midTurnQueues.get("ch1")?.length).toBe(1);
  await Bun.sleep(5); // the ack covers what is strictly older
  const done = final("A is done");
  await handlers.message_end({ message: done }, ctx);
  add({ type: "message", message: done });
  ctx.isIdle = () => true;
  await handlers.agent_end({ messages: [] }, ctx);
  await until(() => sent.length === 2);
  add({ type: "custom_message", ...sent[1] });
  add({
    type: "message",
    message: {
      ...final("starting B"),
      content: [
        { type: "text", text: "starting B" },
        {
          type: "toolCall",
          id: "c",
          name: "bash",
          arguments: { command: "x" },
        },
      ],
    },
  });

  const settings = { ...HANDOFF_DEFAULTS, ...resolveHandoffSettings(tmp) };
  const ledger = inWindowEntries(0, Date.now(), settings.storeDir);
  // both acked by time: the ledger cannot tell that B still waited
  expect(ledger.map((e) => [e.msgId, e.ackedTs != null])).toEqual([
    ["1001", true],
    ["1002", true],
  ]);
  const doc = await buildHandover({
    preparation: {
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 1,
      firstKeptEntryId: "e0",
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    } as any,
    branchEntries: branch,
    ctx: {
      ...ctx,
      sessionManager: {
        getSessionFile: () => "/s.jsonl",
        getSessionId: () => "s",
        getEntries: () => branch,
      },
      getContextUsage: () => ({
        tokens: 1,
        contextWindow: 262_144,
        percent: 80,
      }),
    } as any,
    settings,
  });
  const requests =
    splitDoc(doc).sections.find((s) => s.title.startsWith("Requests and"))
      ?.body ?? "";
  expect(requests).toMatch(/msg 1001 · .* · replied\]\n {2}job A$/m);
  expect(requests).toMatch(/msg 1002 · .* · no reply recorded\]\n {2}job B$/m);
});

test("the delivered message says whether a person wrote it", async () => {
  await handleInbound(pi, inbound("by a person", "2001"), ctx);
  await until(() => sent.length === 1);
  expect(sent[0].details).toMatchObject({ messageId: "2001", person: true });
  await handleInbound(
    pi,
    inbound("by a webhook", "2002", { fromWebhook: true }),
    ctx,
  );
  await Bun.sleep(50);
  for (const m of sent.slice(1)) expect(m.details.person).toBeUndefined();
});
