/**
 * Log-scale latency histogram: 72 bins from 0.05 ms growing 25% each, up to
 * about 4.5 minutes. Fixed size, mergeable, and accurate to within one bin
 * (±12%) at any percentile, which is plenty for spotting a slow hop.
 */
export const BINS = 72;
const BASE = 0.05;
const GROWTH = 1.25;
const LOG_GROWTH = Math.log(GROWTH);

export function bin(ms: number): number {
  if (!(ms > BASE)) return 0;
  return Math.min(BINS - 1, Math.floor(Math.log(ms / BASE) / LOG_GROWTH) + 1);
}

/** Geometric midpoint of a bin, in ms. */
export function binValue(i: number): number {
  if (i === 0) return BASE / 2;
  return BASE * GROWTH ** (i - 0.5);
}

export function percentile(hist: Uint32Array, total: number, q: number): number {
  if (total === 0) return 0;
  const rank = Math.max(1, Math.ceil(q * total));
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i]!;
    if (seen >= rank) return binValue(i);
  }
  return binValue(hist.length - 1);
}
