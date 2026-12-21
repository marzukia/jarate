// wake-delivery.ts — durable targets for the one-line post-compaction /
// post-restart webhook card (jarate#395). Pi keeps the full handover as its
// compaction summary; the channel gets one line with a file link, never a
// transcript dump.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { atomicWriteJson } from "./durable-store";

/** Resolve the actual doc behind latest.md, not the pointer itself. */
export function latestHandoverPath(
  storeDir: string,
  home: string = os.homedir(),
): string | null {
  const dir =
    storeDir === "~" || storeDir.startsWith("~/")
      ? path.join(home, storeDir.slice(1))
      : storeDir;
  try {
    const raw = fs.readFileSync(path.join(dir, "latest.md"), "utf8");
    const match = raw.match(/^path:\s*(\S.*)$/m);
    const target = match?.[1]?.trim();
    if (!target || !fs.existsSync(target)) return null;
    return target;
  } catch {
    return null;
  }
}

/** A Discord markdown file link. The agent can read the same absolute path. */
export function durableFileLink(target: string): string {
  return pathToFileURL(target).href;
}

export interface DurableWakeRecord {
  event: "post_compact" | "back_online";
  restartClass: "planned" | "unclean";
  at: string;
}

/** Best-effort durable record used when no handover doc exists yet. */
export function writeDurableWakeRecord(
  stateDir: string,
  record: DurableWakeRecord,
): string | null {
  const file = path.join(
    stateDir,
    `wake-${record.restartClass}-${Date.parse(record.at)}.json`,
  );
  try {
    atomicWriteJson(file, record);
    return file;
  } catch {
    return null;
  }
}
