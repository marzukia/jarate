/**
 * channel/handover-tail.ts - jarate#396 (op order 2026-12-14, verbatim:
 * "do we include the tail of a transcript like last x hundred words etc
 * for context"): the deterministic "Transcript tail" doc section.
 *
 * The tail is the LAST N WORDS of the raw session transcript (the
 * serializeTranscript output - the kept tail in full + the older span),
 * VERBATIM: a word-bounded slice of the original text (the slice keeps
 * the original line structure inside the window; no reflow, no
 * rewording, no LLM call). Placed immediately before the transcript
 * section (jarate#395 keeps recent operator instructions ahead of both
 * transcript sections).
 *
 * Config (defaults -> settings.json -> env, the house pattern):
 *   handoff.tailWords in ~/.pi/agent/settings.json, then
 *   <cwd>/.pi/settings.json (project wins), then HANDOVER_TAIL_WORDS,
 *   default 400.
 */
import fs from "node:fs";
import path from "node:path";

import { defaultHome } from "./todos";

/** The default tail size in words (op order: "last x hundred words"). */
export const DEFAULT_TAIL_WORDS = 400;

/** Resolve the tail size: the two settings files (agent, then project -
 *  the project file wins, the same precedence as the other handoff
 *  knobs), then the env override, then the default. Invalid values fall
 *  back to the next source with a warning (the resolveHandoffSettings
 *  pattern). Never throws: an unreadable file is skipped. */
export function resolveTailWords(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const sources = [
    path.join(defaultHome(), ".pi", "agent", "settings.json"),
    path.join(cwd, ".pi", "settings.json"),
  ];
  let value: number | null = null;
  for (const file of sources) {
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue; // missing/unreadable source
    }
    const h = (data as { handoff?: unknown })?.handoff;
    if (!h || typeof h !== "object") continue;
    const o = h as Record<string, unknown>;
    if (o.tailWords === undefined) continue;
    const w = Number(o.tailWords);
    if (Number.isFinite(w) && w > 0) value = Math.floor(w);
    else
      console.warn(
        `[handover] invalid handoff.tailWords (${String(o.tailWords)}) - using the next source`,
      );
  }
  if (value !== null) return value;
  const envW = Number(env.HANDOVER_TAIL_WORDS ?? "");
  if (Number.isFinite(envW) && envW > 0) return Math.floor(envW);
  return DEFAULT_TAIL_WORDS;
}

/** The LAST N WORDS of the raw transcript, verbatim: a word-bounded
 *  slice (the original substring from the window's first token to the
 *  end - the line structure inside the window is untouched). The whole
 *  text when it has N or fewer words; "" for an empty transcript. */
export function transcriptTail(raw: string, words: number): string {
  if (words <= 0) return raw;
  const re = /\S+/g;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while (true) {
    m = re.exec(raw);
    if (m == null) break;
    starts.push(m.index);
  }
  if (starts.length <= words) return raw;
  return raw.slice(starts[starts.length - words]!);
}

/** Insert the verbatim tail section immediately before the transcript.
 *  Legacy docs without a transcript keep the old first-section anchor.
 *  No-op when the tail is empty (the section is not rendered for an empty
 *  transcript). */
export function insertTailSection(doc: string, tail: string): string {
  const t = tail.trim();
  if (!t) return doc;
  const section = `## Transcript tail (verbatim)\n${t}`;
  const transcriptAt = doc.search(/^## Transcript(?:\s|$)/m);
  const firstSection = doc.search(/^## /m);
  const at =
    transcriptAt >= 0
      ? transcriptAt
      : firstSection === -1
        ? doc.length
        : firstSection;
  const head = doc.slice(0, at).trimEnd();
  const rest = doc.slice(at);
  return `${head}\n\n${section}\n\n${rest}`;
}

/** The one-call composition for buildHandover: resolve the tail size
 *  (settings -> env -> default), slice the raw transcript, insert the
 *  section at the top of the doc. */
export function prependTailSection(
  doc: string,
  transcript: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return insertTailSection(
    doc,
    transcriptTail(transcript, resolveTailWords(cwd, env)),
  );
}
