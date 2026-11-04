/**
 * Deterministic, content-derived ids. The same (kind, key, timestamp, seq)
 * always yields the same id, which is what makes the byte-stable demo and the
 * replayable journal possible.
 */

import { createHash } from "crypto";

export type IdPrefix = "p" | "e" | "g" | "l" | "u" | "r" | "s";

export function deriveId(prefix: IdPrefix, kind: string, key: unknown, ts: number, seq: number): string {
  const hash = createHash("sha256")
    .update(`${kind}|${JSON.stringify(key)}|${ts}|${seq}`)
    .digest("hex");
  return `${prefix}_${hash.slice(0, 14)}`;
}
