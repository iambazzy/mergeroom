/** Strict validation of ops that arrive over the network. Nothing unchecked reaches the Doc. */

import type { Json, Op, Range } from "./types.ts";

export class ProtocolError extends Error {
  readonly code: string;
  constructor(message: string, code = "bad_op") {
    super(message);
    this.code = code;
  }
}

export interface OpLimits {
  /** Longest text one insert op may carry, in UTF-16 units. */
  maxInsert: number;
  /** Most id ranges one delete op may carry. */
  maxRanges: number;
  /** Most characters one delete op may remove. */
  maxDelete: number;
  /** Largest JSON size of a metadata value. */
  maxValue: number;
}

export const DEFAULT_LIMITS: OpLimits = { maxInsert: 1_000_000, maxRanges: 50_000, maxDelete: 5_000_000, maxValue: 4096 };

const REPLICA = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_INT = 2 ** 31;

const isInt = (x: unknown, min = 0): x is number => typeof x === "number" && Number.isInteger(x) && x >= min && x < MAX_INT;
const isReplica = (x: unknown): x is string => typeof x === "string" && REPLICA.test(x);

export function validateOp(x: unknown, limits: OpLimits = DEFAULT_LIMITS): Op {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new ProtocolError("op must be an object");
  const o = x as Record<string, unknown>;
  if (!isReplica(o.r)) throw new ProtocolError("bad replica id");
  if (!isInt(o.q, 1)) throw new ProtocolError("bad sequence number");
  if (!isInt(o.c, 1)) throw new ProtocolError("bad counter");
  const base = { r: o.r, q: o.q, c: o.c };
  switch (o.t) {
    case "i": {
      const a = o.a;
      if (a !== null && !(Array.isArray(a) && a.length === 2 && isReplica(a[0]) && isInt(a[1], 1)))
        throw new ProtocolError("bad anchor");
      if (typeof o.s !== "string" || o.s.length === 0 || o.s.length > limits.maxInsert)
        throw new ProtocolError("bad insert text");
      return { t: "i", ...base, a: a === null ? null : [a[0] as string, a[1] as number], s: o.s };
    }
    case "d": {
      if (!Array.isArray(o.x) || o.x.length === 0 || o.x.length > limits.maxRanges)
        throw new ProtocolError("bad delete ranges");
      let total = 0;
      const ranges: Range[] = [];
      for (const rg of o.x) {
        if (!(Array.isArray(rg) && rg.length === 3 && isReplica(rg[0]) && isInt(rg[1], 1) && isInt(rg[2], 1)))
          throw new ProtocolError("bad delete range");
        total += rg[2];
        ranges.push([rg[0], rg[1], rg[2]]);
      }
      if (total > limits.maxDelete) throw new ProtocolError("delete too large");
      return { t: "d", ...base, x: ranges };
    }
    case "s": {
      if (typeof o.k !== "string" || o.k.length === 0 || o.k.length > 128) throw new ProtocolError("bad key");
      const v = o.v as Json;
      if (v === undefined || JSON.stringify(v).length > limits.maxValue) throw new ProtocolError("bad value");
      return { t: "s", ...base, k: o.k, v };
    }
    default:
      throw new ProtocolError("unknown op type");
  }
}
