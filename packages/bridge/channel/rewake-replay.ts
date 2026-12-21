// rewake-replay.ts — jarate#395 durable summary for a restart's pending
// inbounds. The ordinary rewake file remains the delivery queue; this record
// is the immutable-enough body linked from the ONE wake card.

import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteJson } from "./durable-store";
import { dropQueuedInbound } from "./queue";
import {
  loadRewakeQueue,
  type RewakePendingEntry,
  rewakeCommitDelivered,
  saveRewakeQueue,
} from "./restart-queue";

export interface RewakeReplayEntry extends RewakePendingEntry {
  channelId: string;
}

export interface RewakeReplayRecord {
  v: 1;
  updatedAt: string;
  deliveredAt?: string;
  entries: RewakeReplayEntry[];
}

export function rewakeReplayPath(stateDir: string): string {
  return path.join(stateDir, "rewake-replay.json");
}

function older(a: string, b: string): boolean {
  if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return false;
  return BigInt(a) < BigInt(b);
}

/** A pending row is replayable only while it is still pending, not
 *  delivered, and strictly newer than the last delivered commit. */
function eligible(
  file: ReturnType<typeof loadRewakeQueue>,
  entry: RewakePendingEntry,
): boolean {
  const id = entry.msg.messageId;
  if (file.delivered.includes(id)) return false;
  if (!file.pending.some((p) => p.msg.messageId === id)) return false;
  const cursor = file.deliveredCursor;
  return !(cursor && (id === cursor || older(id, cursor)));
}

function pruneQueue(stateDir: string, channelId: string): void {
  const file = loadRewakeQueue(stateDir, channelId);
  const kept = file.pending.filter((entry) => {
    const id = entry.msg.messageId;
    // #306/#315 re-kick rows are deliberately pending although their ids
    // are already in delivered. Keep them for the existing recovery path;
    // they are not part of the #395 undelivered summary.
    if (file.delivered.includes(id)) return Boolean(file.deliveredMeta?.[id]);
    return eligible(file, entry);
  });
  if (kept.length === file.pending.length) return;
  const keptEntries = new Set(kept);
  const removed = file.pending.filter((entry) => !keptEntries.has(entry));
  file.pending = kept;
  saveRewakeQueue(stateDir, channelId, file);
  // The persisted queue and the live agent_end queue are separate copies.
  // Prune both or stale rows are re-posted individually after a summary.
  for (const entry of removed)
    dropQueuedInbound(channelId, entry.msg.messageId);
}

function readRecord(stateDir: string): RewakeReplayRecord | null {
  try {
    const value = JSON.parse(
      fs.readFileSync(rewakeReplayPath(stateDir), "utf8"),
    );
    if (value?.v !== 1 || !Array.isArray(value.entries)) return null;
    const entries = value.entries.filter(
      (e: any) =>
        e &&
        typeof e.channelId === "string" &&
        e.msg &&
        typeof e.msg.messageId === "string",
    );
    return {
      v: 1,
      updatedAt: String(value.updatedAt ?? ""),
      ...(typeof value.deliveredAt === "string"
        ? { deliveredAt: value.deliveredAt }
        : {}),
      entries,
    };
  } catch {
    return null;
  }
}

function writeRecord(stateDir: string, record: RewakeReplayRecord): boolean {
  try {
    atomicWriteJson(rewakeReplayPath(stateDir), record);
    return true;
  } catch {
    return false;
  }
}

function byAge(a: RewakeReplayEntry, b: RewakeReplayEntry): number {
  return (
    a.queuedAt - b.queuedAt || a.msg.messageId.localeCompare(b.msg.messageId)
  );
}

/** Snapshot one restart-class channel's currently replayable rows. */
export function recordRewakeReplay(
  stateDir: string,
  channelId: string,
  now = Date.now(),
): string | null {
  pruneQueue(stateDir, channelId);
  const current = loadRewakeQueue(stateDir, channelId);
  const additions = current.pending
    .filter((entry) => eligible(current, entry))
    .map((entry) => ({ ...entry, channelId }));
  const previous = readRecord(stateDir);
  for (const entry of previous?.entries ?? [])
    pruneQueue(stateDir, entry.channelId);
  const kept = (previous?.entries ?? []).filter(
    (entry) =>
      entry.channelId !== channelId &&
      eligible(loadRewakeQueue(stateDir, entry.channelId), entry),
  );
  const entries = [...kept, ...additions].sort(byAge);
  if (entries.length === 0) {
    fs.rmSync(rewakeReplayPath(stateDir), { force: true });
    return null;
  }
  const written = writeRecord(stateDir, {
    v: 1,
    updatedAt: new Date(now).toISOString(),
    entries,
  });
  return written ? rewakeReplayPath(stateDir) : null;
}

/** Revalidate the durable snapshot against the live queue at boot. This is
 *  the guard against stale school-comparison/WoW rows winning over recent
 *  operator inbounds: delivered and pre-commit-cursor rows never reach it. */
export function prepareRewakeReplay(
  stateDir: string,
  channelIds: string[],
  now = Date.now(),
): string | null {
  const ids = new Set(channelIds);
  for (const channelId of channelIds) pruneQueue(stateDir, channelId);
  const record = readRecord(stateDir);
  const previous = record?.entries ?? [];
  for (const entry of previous) pruneQueue(stateDir, entry.channelId);

  // A record from an earlier wake is only a revalidation source. Always
  // merge the live pending queues so rows committed or recovered after that
  // record (including startup history-scan rows) get a later snapshot.
  const retained = previous.filter(
    (entry) =>
      ids.has(entry.channelId) &&
      eligible(loadRewakeQueue(stateDir, entry.channelId), entry),
  );
  const additions = channelIds.flatMap((channelId) => {
    const file = loadRewakeQueue(stateDir, channelId);
    return file.pending
      .filter((entry) => eligible(file, entry))
      .map((entry) => ({ ...entry, channelId }));
  });
  const byId = new Map<string, RewakeReplayEntry>();
  for (const entry of [...retained, ...additions])
    byId.set(`${entry.channelId}\0${entry.msg.messageId}`, entry);
  const entries = [...byId.values()].sort(byAge);
  if (entries.length === 0) return null;
  const written = writeRecord(stateDir, {
    v: 1,
    updatedAt: new Date(now).toISOString(),
    entries,
  });
  return written ? rewakeReplayPath(stateDir) : null;
}

/** The webhook card was delivered: commit every summarized row and remove
 *  its in-memory queued copy, so agent_end cannot re-post the N rows. The
 *  record stays on disk as the card's durable body. */
export function commitRewakeReplay(
  stateDir: string,
  now = Date.now(),
): RewakeReplayEntry[] {
  const record = readRecord(stateDir);
  if (!record) return [];
  for (const entry of record.entries) {
    rewakeCommitDelivered(stateDir, entry.channelId, entry.msg.messageId);
    dropQueuedInbound(entry.channelId, entry.msg.messageId);
  }
  writeRecord(stateDir, {
    ...record,
    deliveredAt: new Date(now).toISOString(),
  });
  return record.entries;
}
