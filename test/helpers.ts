import { Doc } from "../src/core/doc.ts";
import type { Op } from "../src/core/types.ts";

/** Small deterministic PRNG (mulberry32) so every fuzz failure is reproducible from its seed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
  };
}

export function makeReplicas(n: number, opts = {}): Doc[] {
  return Array.from({ length: n }, (_, i) => new Doc(`r${i}`, opts));
}

/** Deliver ops from `from` to every other replica. */
export function broadcast(from: Doc, ops: Op[], to: Doc[]): void {
  for (const d of to) if (d !== from) d.applyRemote(ops);
}

export const ALPHABET = ["a", "b", "c", "d", " ", "\n", "é", "😀", "中"];
