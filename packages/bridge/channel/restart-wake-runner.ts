// restart-wake-runner.ts — joins the durable replay snapshot to the one
// webhook wake without growing the session_start god-file wiring.

import {
  type RestartWakeDeps,
  type RestartWakeResult,
  runRestartWake,
} from "./restart-wake";
import { commitRewakeReplay, prepareRewakeReplay } from "./rewake-replay";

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
