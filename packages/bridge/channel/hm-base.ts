// hm-base.ts #401: the shared JARATE_INBOX_URL base normalization. All three legs
// (the inbox leg channel/inbox.ts, the liveness leg channel/liveness-event.ts,
// the drift leg channel/version-drift.ts) read the SAME env var, but the
// deployed drop-in confs disagree on what the base must end with: some end in
// /api (canonical), some in /api/fleet. Normalizing (strip trailing slashes and
// a single trailing /fleet) makes both shapes resolve to the same base ending
// in /api; every leg then appends its own /fleet/... route below it. The
// normalization is the safe leg: the confs are per-user drop-ins that drift
// independently, so a conf in EITHER shape works without a forced change.

// The normalized hall-monitor API base: trailing slashes stripped, then a single
// trailing /fleet stripped (so /api and /api/fleet both resolve to /api).
// Empty in = empty out (the feature is off; the resolvers gate on it).
export function normalizeHmBase(raw: string): string {
  let base = raw.trim().replace(/\/+$/, "");
  if (base.endsWith("/fleet")) base = base.slice(0, -"/fleet".length);
  return base.replace(/\/+$/, "");
}
