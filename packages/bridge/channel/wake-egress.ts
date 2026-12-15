// wake-egress.ts -- the machine-wake lane egress (the unarmed-turn card,
// op order 2026-12-15: "this error needs to come from a fucking webhook,
// not the agent itself. ... Doesn't react to its own messages.").
//
// A line the agent posts with its own bot token is its own voice:
// deliverInboundMessage skips it as self and the agent does not react
// to its own messages - the warning is inert. The SAME line posted
// through a channel webhook arrives with a webhook_id (isBgWebhook, the
// machine-wake lane: hall-monitor cards, pi-bg dispatch callbacks,
// restart-wake) and starts a new turn.
//
// Webhook resolution (one per channel, cached in-process; the URL is
// dropped on a failed post so a rotated/deleted webhook self-heals on
// the next card - the hall-monitor callback-probe class):
//   1. config.webhookUrl (an operator-set webhook, e.g. hall-monitor's);
//   2. the bot application's own channel webhook named "jarate-wake"
//      (list + reuse; created once when absent).
// No lane (no webhookUrl, no bot token) = { success: false } - the
// caller keeps its throttle slot: a card that cannot wake is not
// delivered (a failed send keeps the slot, the unarmed posture).
// Censor + allowed_mentions apply exactly like every other egress.

import {
  allowedMentionsFor,
  discordFetch,
  egressText,
  resolveChannelId,
} from "./discord";
import type { ChannelConfig } from "./types";

const DISCORD_API = "https://discord.com/api/v10";

/** The bot-application channel webhook name (list + reuse, create once). */
export const WAKE_WEBHOOK_NAME = "jarate-wake";

/** config.id -> webhook URL (one pi process per home; the cache is the
 *  process lifetime, never on disk). */
const webhookCache = new Map<string, string>();

/** Test seam: drop the webhook URL cache. */
export function clearWakeWebhookCacheForTest(): void {
  webhookCache.clear();
}

/**
 * Post a line through the channel's webhook lane so it lands as a
 * machine wake (webhook_id set) and starts a new agent turn. Never
 * posts through the bot-token REST (the self-skip class).
 */
export async function sendDiscordWakeMessage(
  config: ChannelConfig,
  raw: string,
): Promise<{ success: boolean; error?: string }> {
  if (config.type !== "discord")
    return { success: false, error: "Not a Discord channel" };
  const text = egressText(raw); // secret censor: single egress choke point
  let url = config.webhookUrl || webhookCache.get(config.id) || null;
  if (!url && config.botToken) {
    const channelId = await resolveChannelId(config.botToken, config.channel);
    if (channelId) {
      try {
        const list: any[] = await discordFetch(
          config.botToken,
          `/channels/${channelId}/webhooks`,
        );
        let wh = list.find((w: any) => w.name === WAKE_WEBHOOK_NAME) || null;
        if (!wh)
          wh = await discordFetch(
            config.botToken,
            `/channels/${channelId}/webhooks`,
            {
              method: "PUT",
              body: { name: WAKE_WEBHOOK_NAME },
            },
          );
        if (wh?.id && wh?.token) {
          url = `${DISCORD_API}/webhooks/${wh.id}/${wh.token}`;
          webhookCache.set(config.id, url);
        }
      } catch (err) {
        return { success: false, error: (err as Error).message };
      }
    }
  }
  if (!url)
    return {
      success: false,
      error: "No webhook lane (config.webhookUrl unset, no bot token)",
    };
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: text,
        allowed_mentions: allowedMentionsFor(text),
      }),
    });
    if (resp.ok) return { success: true };
    // A dead URL (rotated/deleted webhook): drop the cache so the next
    // post re-resolves instead of posting to the dead endpoint.
    webhookCache.delete(config.id);
    return { success: false, error: `Webhook ${resp.status}` };
  } catch (err) {
    webhookCache.delete(config.id);
    return { success: false, error: (err as Error).message };
  }
}
