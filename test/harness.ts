import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncClient } from "../src/client/sync.ts";
import type { SyncOptions } from "../src/client/sync.ts";
import { Server } from "../src/server/server.ts";
import type { ServerOptions } from "../src/server/server.ts";

export async function until(fn: () => boolean | Promise<boolean>, what = "condition", ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export interface Harness {
  server: Server;
  dir: string;
  port: number;
  url(room: string): string;
  client(room: string, opts?: Partial<SyncOptions>): SyncClient;
  /** Stop the server (flushing) and start a fresh one on the same data directory and port. */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

/** An in-process server on an ephemeral port with a throwaway data directory. */
export async function harness(opts: Partial<ServerOptions> = {}, dir?: string): Promise<Harness> {
  const data = dir ?? (await mkdtemp(join(tmpdir(), "mergeroom-")));
  const clients: SyncClient[] = [];
  let server = new Server({ dataDir: data, idleMs: 50, ...opts, config: { store: { fsync: false, keyframeEvery: 2000, commitDelayMs: 0 }, ...opts.config } });
  let port = await server.listen(0);
  const h: Harness = {
    get server() {
      return server;
    },
    dir: data,
    get port() {
      return port;
    },
    url: (room) => `ws://127.0.0.1:${port}/ws/${room}`,
    client(room, o = {}) {
      const c = new SyncClient({ url: h.url(room), name: "t", color: "#2563eb", flushDelayMs: 1, reconnectMinMs: 20, reconnectMaxMs: 100, ...o });
      clients.push(c);
      return c;
    },
    async restart() {
      await server.close();
      server = new Server({ dataDir: data, idleMs: 50, ...opts, config: { store: { fsync: false, keyframeEvery: 2000, commitDelayMs: 0 }, ...opts.config } });
      port = await server.listen(port);
    },
    async stop() {
      for (const c of clients) c.destroy();
      await server.close();
      if (!dir) await rm(data, { recursive: true, force: true });
    },
  };
  return h;
}

export async function online(...cs: SyncClient[]): Promise<void> {
  await until(() => cs.every((c) => c.online), "clients online");
}
