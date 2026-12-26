// restart-wake-runner.ts — joins the durable replay snapshot to the one
// webhook wake without growing the session_start god-file wiring.

import { drainQueuedInbound } from "./idle-drain";
import { resolveLivenessTarget } from "./liveness-event";
import {
  type RestartWakeDeps,
  type RestartWakeResult,
  runRestartWake,
} from "./restart-wake";
import { commitRewakeReplay, prepareRewakeReplay } from "./rewake-replay";
import { sanitizeUnknownValue } from "./sanitize";
import type { ChannelMessage } from "./types";

export function runRestartWakeWithReplay(
  deps: RestartWakeDeps,
  channelIds: string[],
): Promise<RestartWakeResult> {
  let durablePath: string | undefined;
  let durableLabel = deps.durableLabel;
  if (deps.reason === "startup") {
    try {
      durablePath = prepareRewakeReplay(deps.stateDir, channelIds) ?? undefined;
      if (durablePath) durableLabel = "rewake";
    } catch {
      // A broken replay record must not suppress the restart wake itself.
    }
  }
  return runRestartWake({
    ...deps,
    durablePath,
    durableLabel,
    onPosted: (result) => {
      deps.onPosted?.(result);
      if (result.posted) commitRewakeReplay(deps.stateDir);
    },
  });
}

/** Launch one wake and its no-card direct-delivery fallback. Callbacks keep
 *  the index's pi/queue wiring out of this sibling module (and avoid a
 *  circular import back into the extension entry point). */
export function launchRestartWakeWithReplay(
  deps: RestartWakeDeps,
  channelIds: string[],
  direct: {
    isIdle: () => boolean;
    popOldest: () => { channelId: string; msg: ChannelMessage } | null;
    deliver: (queued: {
      channelId: string;
      msg: ChannelMessage;
    }) => void | Promise<void>;
  },
  after?: Promise<unknown>,
): Promise<void> {
  const launch = (): Promise<void> => {
    try {
      return runRestartWakeWithReplay(deps, channelIds)
        .then((r) => {
          if (r.posted) {
            console.log(
              `[wake] posted back_online liveness event (${r.restartClass})`,
            );
            return;
          }
          if (r.reason === "dedup") return; // a racing start owns the post
          // No wake card: kick the survived queue through the same guarded
          // drain as the other idle owners.
          return drainQueuedInbound({
            isIdle: direct.isIdle,
            popOldest: direct.popOldest,
            deliver: (queued) => {
              console.log(
                `[channel] wake post failed: delivering queued inbound directly (${queued.channelId})`,
              );
              return direct.deliver(queued);
            },
          });
        })
        .catch((e) =>
          console.error("[wake] restart wake failed:", sanitizeUnknownValue(e)),
        );
    } catch (e) {
      console.error("[wake] restart wake failed:", sanitizeUnknownValue(e));
      return Promise.resolve();
    }
  };
  // With no hall-monitor target there is no summary card to delay. Keep the
  // original immediate fallback, including its queue/timer ordering.
  if (after && resolveLivenessTarget()) {
    let launched = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = (): Promise<void> => {
      if (launched) return Promise.resolve();
      launched = true;
      return launch();
    };
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 10_000);
      (timer as any).unref?.();
    });
    // discordFetch has retries but no hard timeout. Do not let a dead Discord
    // endpoint suppress the restart wake forever; a late scan cannot re-launch.
    return Promise.race([after.then(run, run), timeout.then(run)]).finally(
      () => {
        if (timer) clearTimeout(timer);
      },
    );
  }
  return launch();
}
