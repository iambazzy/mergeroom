/** The wire protocol: JSON text frames over a WebSocket. Version 1. */

import type { Op, Selection, Snapshot } from "./core/types.ts";

export const PROTOCOL_VERSION = 1;

export type Role = "read" | "write";

export interface PeerInfo {
  id: string;
  name: string;
  color: string;
  sel: Selection | null;
}

export type ClientMessage =
  | {
      type: "hello";
      v: number;
      replica: string;
      name: string;
      color: string;
      /** What this client already has, so the server sends only the difference. */
      vv: Record<string, number>;
      token?: string;
    }
  | { type: "ops"; ops: unknown[] }
  | { type: "presence"; sel: unknown }
  | { type: "ping"; t: number };

export type ServerMessage =
  | {
      type: "welcome";
      v: number;
      room: string;
      role: Role;
      /** The server's version vector. The client resends its own ops beyond serverVv[replica]. */
      serverVv: Record<string, number>;
      /** Either the missing ops, or (for new or far-behind clients) a full snapshot. */
      ops?: Op[];
      snapshot?: Snapshot;
      peers: PeerInfo[];
    }
  | { type: "ops"; ops: Op[] }
  /** Everything from this replica up to `q` is durable on the server. */
  | { type: "ack"; q: number }
  | ({ type: "presence" } & PeerInfo)
  | { type: "peer_left"; id: string }
  | { type: "pong"; t: number }
  | { type: "error"; code: string; message: string; fatal: boolean };

export const COLORS = ["#e11d48", "#2563eb", "#059669", "#d97706", "#7c3aed", "#0891b2", "#db2777", "#4d7c0f"];
