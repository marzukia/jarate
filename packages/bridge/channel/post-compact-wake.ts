// post-compact-wake.ts — session_compact wiring kept out of the god file.
// A managed handoff restart suppresses this card; its respawn owns the wake.

import { runPostCompactWake } from "./restart-wake";
import { sanitizeUnknownValue } from "./sanitize";
import type { ChannelConfig } from "./types";

export function schedulePostCompactWake(opts: {
  ch: ChannelConfig | null | undefined;
  stateDir: string;
  handoverStoreDir: string;
}): void {
  if (!opts.ch) return;
  void runPostCompactWake({
    stateDir: opts.stateDir,
    handoverStoreDir: opts.handoverStoreDir,
    durableRecord: true,
  }).catch((e) =>
    console.error(
      "[wake] post-compaction wake failed:",
      sanitizeUnknownValue(e),
    ),
  );
}
