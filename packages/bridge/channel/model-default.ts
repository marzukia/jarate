/**
 * model-default.ts - the /model pick as a per-agent persisted default
 * (issue #408: /model survives compaction/restart).
 *
 * The /model command (commands.ts case "model") switches the session's
 * model via pi.setModel, which pi documents as "Set the model for the
 * current session without changing the configured default for new
 * sessions." So the pick is lost on every compaction/restart: pi.service
 * re-runs with the startup model (the ExecStart --model flag, or the
 * first scoped model) and the /model choice resets.
 *
 * This module makes the pick persist as the agent's default:
 * - PERSIST: on a successful /model, saveModelDefault writes
 *   { provider, id } to ~/.pi/agent/model-default.json using the
 *   atomicWriteJson contract (write <target>.<pid>.<ts>.tmp then rename).
 * - APPLY: on session_start, applyPersistedModelDefault reads the file,
 *   resolves the model via ctx.modelRegistry.getAvailable() (match on
 *   provider + id, the same matching the /model list uses), and, when
 *   found, calls pi.setModel(resolved) to override the startup model.
 *   Fire-and-forget, never throws: a missing/corrupt file or an
 *   unavailable model silently keeps the startup model.
 *
 * Per-agent (per-HOME), not per-cwd: the model is an agent-level
 * preference. The file is a single JSON object (not a list) - no
 * durable-store list lifecycle needed, just the atomic-write contract.
 *
 * WHY the session_start apply (not just writing pi's native settings
 * default): pi's startup resolution reads the saved default only when the
 * --model flag is absent (main.js: if (!options.model && ...)). Several
 * agents pin --model in their pi.service ExecStart, so the native
 * default is ignored for them; the session_start pi.setModel override
 * works for all agents regardless of the flag.
 *
 * The registry is populated before session_start (ModelRuntime is
 * created and refreshed in createAgentSessionServices, before the
 * session_start event is emitted), so the apply is reliable at
 * session_start - no turn_start fallback needed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { atomicWriteJson } from "./durable-store";
import { defaultHome } from "./todos";

/** The persisted /model pick: one provider + one model id. */
export interface ModelDefault {
  provider: string;
  id: string;
}

/** The per-agent default-model file: ~/.pi/agent/model-default.json. */
export function modelDefaultPath(home: string = defaultHome()): string {
  return path.join(home, ".pi", "agent", "model-default.json");
}

/**
 * Persist a successful /model pick as the agent's default. Never throws:
 * an I/O failure returns false (the session switch already happened via
 * pi.setModel; the file write is additive).
 */
export function saveModelDefault(
  provider: string,
  id: string,
  home: string = defaultHome(),
): boolean {
  try {
    atomicWriteJson(modelDefaultPath(home), { provider, id });
    return true;
  } catch {
    return false;
  }
}

/**
 * Load the persisted /model pick. Returns null when the file is missing,
 * unreadable, corrupt, or not the expected {provider, id} shape.
 */
export function loadModelDefault(
  home: string = defaultHome(),
): ModelDefault | null {
  let raw: string;
  try {
    raw = fs.readFileSync(modelDefaultPath(home), "utf8");
  } catch {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (typeof d.provider !== "string" || d.provider.length === 0) return null;
  if (typeof d.id !== "string" || d.id.length === 0) return null;
  return { provider: d.provider, id: d.id };
}

/**
 * Apply the persisted /model pick over the startup model. Fire-and-forget,
 * never throws: a missing/corrupt file or an unavailable model silently
 * keeps the startup model. Call once per session_start.
 */
export function applyPersistedModelDefault(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  home: string = defaultHome(),
): void {
  try {
    const def = loadModelDefault(home);
    if (!def) return; // no persisted pick: keep the startup model
    let models: any[] = [];
    try {
      models = ctx.modelRegistry?.getAvailable?.() ?? [];
    } catch {
      models = [];
    }
    // Match on provider + id (case-insensitive), the same identity the
    // /model list renders as `${provider}/${id}`.
    const resolved = models.find(
      (m: any) =>
        String(m?.provider ?? "").toLowerCase() ===
          def.provider.toLowerCase() &&
        String(m?.id ?? "").toLowerCase() === def.id.toLowerCase(),
    );
    if (!resolved) return; // unavailable: keep the startup model
    // Fire-and-forget: a no-auth provider resolves false (the startup
    // model is kept), a throw is swallowed.
    void pi.setModel(resolved).catch(() => {});
  } catch {
    // Never throw: the startup model stays.
  }
}
