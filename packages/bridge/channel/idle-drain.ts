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
}

let inFlight = false;

/** True while any owner is draining an entry, including its async inbound
 *  preprocessing and the sendToPi commit. */
export function isIdleDrainInFlight(): boolean {
  return inFlight;
}

/** Pop and deliver at most one entry. All drain owners share this guard so
 *  a second settle cannot pop ahead of an entry still being prepared. */
export async function drainQueuedInbound<T>(
  deps: IdleDrainDeps<T>,
): Promise<void> {
  if (inFlight || !deps.isIdle()) return;
  inFlight = true;
  try {
    const entry = deps.popOldest();
    if (entry) await deps.deliver(entry);
  } finally {
    inFlight = false;
  }
}
