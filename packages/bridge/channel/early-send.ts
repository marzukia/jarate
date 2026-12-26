/**
 * message_end delivery tracking shared by the live-forward and the
 * thinking-only guard. A WeakSet keeps message identity semantics without
 * retaining completed runs; the subclass adds the no-post dimension that a
 * plain earlySent set cannot represent.
 */
export class EarlySentSet extends WeakSet<object> {
  private readonly suppressedMessages = new WeakSet<object>();

  /** Mark a message as handled and visible to the agent_end repost gate. */
  override add(message: object): this {
    super.add(message);
    this.suppressedMessages.delete(message);
    return this;
  }

  /** Mark a message handled at message_end but deliberately not posted. */
  suppress(message: object): this {
    super.add(message);
    this.suppressedMessages.add(message);
    return this;
  }

  /** True when this message took the no-post path. */
  wasSuppressed(message: object): boolean {
    return this.suppressedMessages.has(message);
  }
}

/** Messages handled by message_end; agent_end skips these on repost. */
export const earlySent = new EarlySentSet();
