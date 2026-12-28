/**
 * Shared idle re-wake drain. The queue remains the FIFO owner; this module
 * only serializes delivery and keeps newer inbounds queued until the popped
 * entry has been handed to pi (sendToPi commits it before handleInbound
 * resolves).
 */

export interface IdleDrainDeps<T> {
  isIdle: () => boolean;
  popOldest: () => T | null;
  deliver: (entry: T) => void | Promise<void>;
  /** Unheld queue non-empty predicate for the settled-drain repeat. */
  hasQueued?: () => boolean;
  /** Repeat while live idle state and the unheld queue remain non-empty. */
  repeat?: boolean;
}

let inFlight = false;

/** True while any owner is draining an entry, including its async inbound
 *  preprocessing and the sendToPi commit. */
export function isIdleDrainInFlight(): boolean {
  return inFlight;
}

export interface RewakeAdmissionContext {
  isIdle: () => boolean;
  hasPendingMessages?: () => boolean | undefined;
}

/** Decide admission at the send/queue gate. Run, drain, and queue state must
 *  be read here because attachment preprocessing can span drain completions. */
export function shouldQueueForRewake(
  held: boolean,
  forceDirect: boolean,
  hold: boolean,
  ctx: RewakeAdmissionContext,
  hasQueued: () => boolean,
): boolean {
  if (held) return true;
  // A drained entry is already owned by the drain and must not re-queue
  // behind the entries that were already waiting behind it.
  if (forceDirect) return false;
  return (
    !ctx.isIdle() ||
    Boolean(ctx.hasPendingMessages?.()) ||
    hold ||
    isIdleDrainInFlight() ||
    hasQueued()
  );
}

/** Pop and deliver at most one entry per invocation. All drain owners share
 *  this guard so a second settle cannot pop ahead of an entry still being
 *  prepared. Settled drains opt into repeating while live idle state and an
 *  unheld queue remain non-empty; agent_end keeps the one-entry override.
 *
 *  `isIdle` is re-read at the repeat point (between the delivered flag and
 *  the recursion): pi clears the run flag only in _emitAgentSettled, after
 *  the awaited agent_end handler resolves. A settled drain that starts a
 *  re-wake run while the drain's promise is still unresolved leaves the
 *  entry's continuation pending; when the run flag clears, the stale guard
 *  must not repeat into the live run. The re-read makes that continuation
 *  skip the recursion (the new run's own settled re-checks). #419/#410
 *  orphan class: the skip must never drop a queued entry.
 */
export async function drainQueuedInbound<T>(
  deps: IdleDrainDeps<T>,
): Promise<void> {
  if (inFlight || !deps.isIdle()) return;
  inFlight = true;
  let delivered = false;
  try {
    const entry = deps.popOldest();
    if (entry) {
      delivered = true;
      await deps.deliver(entry);
    }
  } finally {
    inFlight = false;
  }
  if (!delivered || !deps.repeat || !deps.isIdle() || !deps.hasQueued?.())
    return;
  // #419/#410: re-read the live idle state before recursing. pi clears the
  // run flag only in _emitAgentSettled, after the awaited agent_end handler
  // resolves. A settled drain that starts a re-wake run while the drain's
  // promise is still unresolved leaves this continuation pending; when the
  // run flag clears, the stale guard must not repeat into the live run.
  if (!deps.isIdle()) return;
  await drainQueuedInbound(deps);
}
