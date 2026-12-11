/**
 * Room access tokens: `mr1.<payload>.<signature>`, HMAC-SHA256 over the payload.
 * With a secret configured, joining a room needs a token for that room; "read" tokens can watch
 * but not edit. Without a secret the server is open (handy for local use and demos).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Role } from "../protocol.ts";

export interface TokenClaims {
  room: string;
  role: Role;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

const b64 = (b: Buffer) => b.toString("base64url");

function sign(secret: string, payload: string): string {
  return b64(createHmac("sha256", secret).update(payload).digest());
}

export function mintToken(secret: string, claims: TokenClaims): string {
  const payload = b64(Buffer.from(JSON.stringify(claims)));
  return `mr1.${payload}.${sign(secret, payload)}`;
}

/** Returns the claims if the token is genuine, unexpired and for this room; otherwise null. */
export function verifyToken(secret: string, token: string | undefined, room: string, now = Date.now()): TokenClaims | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "mr1") return null;
  const expected = Buffer.from(sign(secret, parts[1]!));
  const given = Buffer.from(parts[2]!);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString()) as TokenClaims;
    if (claims.room !== room || (claims.role !== "read" && claims.role !== "write")) return null;
    if (typeof claims.exp !== "number" || claims.exp * 1000 < now) return null;
    return claims;
  } catch {
    return null;
  }
}

export function parseTtl(text: string): number {
  const m = /^(\d+)([smhd])$/.exec(text);
  if (!m) throw new Error(`bad duration "${text}" (use e.g. 90m, 12h, 7d)`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "s" | "m" | "h" | "d"];
}
