/** HTTP + WebSocket front end: static files, a small JSON API, metrics and the sync socket. */

import { createServer } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer } from "ws";
import type { RawData, WebSocket } from "ws";
import { ProtocolError } from "../core/validate.ts";
import { PROTOCOL_VERSION } from "../protocol.ts";
import type { ClientMessage, Role, ServerMessage } from "../protocol.ts";
import { mintToken, parseTtl, verifyToken } from "./auth.ts";
import { Metrics } from "./metrics.ts";
import { DEFAULT_CONFIG, Room, validateIdentity } from "./room.ts";
import type { Peer, RoomConfig } from "./room.ts";

export interface ServerOptions {
  dataDir: string;
  publicDir?: string;
  /** If set, joining a room requires a token signed with this secret. */
  secret?: string;
  config?: Partial<RoomConfig>;
  /** Unload a room this long after its last peer leaves (after flushing and keyframing it). */
  idleMs?: number;
  maxConnectionsPerRoom?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

export class Server {
  readonly metrics = new Metrics();
  private readonly opts: ServerOptions;
  private readonly cfg: RoomConfig;
  private readonly rooms = new Map<string, Promise<Room>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private http!: HttpServer;
  private wss!: WebSocketServer;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private connections = 0;

  constructor(opts: ServerOptions) {
    this.opts = opts;
    this.cfg = {
      ...DEFAULT_CONFIG,
      ...opts.config,
      store: { ...DEFAULT_CONFIG.store, ...opts.config?.store },
    };
    this.metrics.gauge("connections", () => this.connections);
    this.metrics.gauge("rooms_loaded", () => this.rooms.size);
  }

  private log(event: string, data?: Record<string, unknown>): void {
    this.opts.log?.(event, data);
  }

  // ---- lifecycle -----------------------------------------------------------------------------

  async listen(port: number, host = "127.0.0.1"): Promise<number> {
    this.http = createServer((req, res) => void this.handleHttp(req, res));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 4 << 20,
      perMessageDeflate: { threshold: 1024 },
    });
    this.http.on("upgrade", (req, socket, head) => {
      const m = /^\/ws\/([^/?]+)/.exec(req.url ?? "");
      if (!m || !ROOM_ID.test(m[1]!)) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        return socket.destroy();
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, m[1]!));
    });
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        const alive = (ws as WebSocket & { alive?: boolean }).alive;
        if (alive === false) {
          ws.terminate();
          continue;
        }
        (ws as WebSocket & { alive?: boolean }).alive = false;
        ws.ping();
      }
    }, 25_000);
    this.heartbeat.unref();
    await new Promise<void>((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(port, host, resolve);
    });
    const addr = this.http.address();
    return typeof addr === "object" && addr ? addr.port : port;
  }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.wss?.close();
    for (const ws of this.wss?.clients ?? []) ws.close(1001, "server shutting down");
    this.http?.closeAllConnections();
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
    await Promise.all([...this.rooms.values()].map((p) => p.then((r) => r.close(), () => undefined)));
    this.rooms.clear();
  }

  // ---- rooms ---------------------------------------------------------------------------------

  async room(id: string): Promise<Room> {
    for (;;) {
      await this.closing.get(id); // never open a room whose files are still being flushed
      clearTimeout(this.idleTimers.get(id));
      let p = this.rooms.get(id);
      if (!p) {
        p = Room.open(id, join(this.opts.dataDir, "rooms", id), this.cfg, this.metrics);
        this.rooms.set(id, p);
        p.then(
          (room) => {
            room.onEmpty = () => this.scheduleUnload(id, room);
            this.log("room_loaded", { id, ops: room.store.n, recoveredTail: room.store.recoveredTail });
          },
          () => this.rooms.delete(id),
        );
      }
      const room = await p;
      if (!room.closed) return room;
      await this.unload(id, room);
    }
  }

  private scheduleUnload(id: string, room: Room): void {
    clearTimeout(this.idleTimers.get(id));
    const t = setTimeout(() => void this.unload(id, room), this.opts.idleMs ?? 30_000);
    t.unref();
    this.idleTimers.set(id, t);
  }

  private async unload(id: string, room: Room): Promise<void> {
    if (room.peers.size > 0 && !room.closed) return;
    if (this.closing.has(id)) return;
    const current = this.rooms.get(id);
    if (current && (await current) !== room) return;
    this.rooms.delete(id);
    const done = room.close().finally(() => this.closing.delete(id));
    this.closing.set(id, done);
    await done;
    this.log("room_unloaded", { id });
  }

  // ---- websocket -----------------------------------------------------------------------------

  private onConnection(ws: WebSocket, roomId: string): void {
    const max = this.opts.maxConnectionsPerRoom ?? 200;
    this.connections++;
    this.metrics.inc("connections_total");
    (ws as WebSocket & { alive?: boolean }).alive = true;
    ws.on("pong", () => ((ws as WebSocket & { alive?: boolean }).alive = true));

    let peer: Peer | null = null;
    let room: Room | null = null;
    let chain: Promise<void> = Promise.resolve(); // messages are handled strictly in order
    const helloTimer = setTimeout(() => ws.close(4408, "hello timeout"), 10_000);

    const send = (msg: ServerMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    };
    const fail = (err: unknown) => {
      if (err instanceof ProtocolError) {
        this.metrics.inc("protocol_errors_total");
        send({ type: "error", code: err.code, message: err.message, fatal: true });
        ws.close(4400, err.code);
      } else {
        this.log("internal_error", { room: roomId, error: String(err) });
        send({ type: "error", code: "internal", message: "internal error", fatal: true });
        ws.close(1011, "internal error");
      }
    };

    const onMessage = async (data: RawData) => {
      this.metrics.inc("bytes_in_total", (data as Buffer).length ?? 0);
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString()) as ClientMessage;
        if (typeof msg !== "object" || msg === null || typeof msg.type !== "string") throw new Error();
      } catch {
        throw new ProtocolError("invalid JSON message", "bad_message");
      }
      if (!peer) {
        if (msg.type !== "hello") throw new ProtocolError("first message must be hello", "bad_message");
        clearTimeout(helloTimer);
        if (msg.v !== PROTOCOL_VERSION) throw new ProtocolError("unsupported protocol version", "bad_version");
        if (typeof msg.replica !== "string" || !ROOM_ID.test(msg.replica)) throw new ProtocolError("bad replica id");
        let role: Role = "write";
        if (this.opts.secret) {
          const claims = verifyToken(this.opts.secret, msg.token, roomId);
          if (!claims) throw new ProtocolError("missing, invalid or expired token", "unauthorized");
          role = claims.role;
        }
        if (this.connections > (this.opts.maxConnectionsPerRoom ?? 200) * 50) throw new ProtocolError("server is full", "busy");
        const identity = validateIdentity(msg.name, msg.color);
        room = await this.room(roomId);
        if (room.peers.size >= max) throw new ProtocolError("room is full", "room_full");
        const me: Peer = {
          id: msg.replica,
          ...identity,
          role,
          sel: null,
          send,
          close: (code, reason) => ws.close(code, reason),
          buffered: () => ws.bufferedAmount,
        };
        if (ws.readyState !== ws.OPEN) return;
        await room.join(me, msg);
        peer = me;
        return;
      }
      room!.receive(peer, msg);
    };

    ws.on("message", (data) => {
      chain = chain.then(() => onMessage(data)).catch(fail);
    });
    ws.on("close", () => {
      this.connections--;
      clearTimeout(helloTimer);
      chain = chain.then(() => {
        if (peer && room) room.leave(peer);
      });
    });
    ws.on("error", () => ws.terminate());
  }

  // ---- http ----------------------------------------------------------------------------------

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");

      if (path === "/healthz") return json(res, 200, { ok: true });
      if (path === "/metrics") {
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" });
        return void res.end(this.metrics.render());
      }
      if (path === "/api/config") return json(res, 200, { secure: Boolean(this.opts.secret), protocol: PROTOCOL_VERSION });

      const m = /^\/api\/rooms\/([^/]+)(?:\/(text|history|timeline|share))?$/.exec(path);
      if (m) {
        if (!ROOM_ID.test(m[1]!)) return json(res, 400, { error: "bad room id" });
        return await this.roomApi(req, res, url, m[1]!, m[2]);
      }
      if (path.startsWith("/api/")) return json(res, 404, { error: "not found" });
      return await this.serveStatic(path, res);
    } catch (err) {
      this.log("http_error", { error: String(err) });
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    }
  }

  private authorize(req: IncomingMessage, roomId: string, need: Role): boolean {
    if (!this.opts.secret) return true;
    const header = req.headers.authorization ?? "";
    const claims = verifyToken(this.opts.secret, header.replace(/^Bearer\s+/i, ""), roomId);
    return claims !== null && (need === "read" || claims.role === "write");
  }

  private async roomApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    sub: string | undefined,
  ): Promise<void> {
    if (!this.authorize(req, id, sub === "share" ? "write" : "read")) return json(res, 401, { error: "unauthorized" });
    if (sub === "share") {
      if (req.method !== "POST" || !this.opts.secret) return json(res, 400, { error: "share links need a server secret" });
      const body = JSON.parse((await readBody(req)) || "{}") as { role?: Role; ttl?: string };
      const role: Role = body.role === "read" ? "read" : "write";
      const ttl = parseTtl(body.ttl ?? "7d");
      return json(res, 200, { token: mintToken(this.opts.secret, { room: id, role, exp: Math.floor(Date.now() / 1000) + ttl }) });
    }
    const room = await this.room(id);
    if (room.peers.size === 0) room.onEmpty?.();
    if (!sub) return json(res, 200, room.stats());
    if (sub === "text") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return void res.end(room.doc.text);
    }
    if (sub === "timeline") return json(res, 200, { ops: room.store.synced });
    // history
    const at = Number(url.searchParams.get("at") ?? room.store.synced);
    if (!Number.isInteger(at) || at < 0) return json(res, 400, { error: "bad 'at'" });
    const h = await room.store.at(at);
    const title = h.doc.get("title");
    return json(res, 200, { n: h.n, ops: room.store.synced, ts: h.ts, text: h.doc.text, title: typeof title === "string" ? title : null });
  }

  private async serveStatic(path: string, res: ServerResponse): Promise<void> {
    const root = this.opts.publicDir ? resolve(this.opts.publicDir) : undefined;
    if (!root) return json(res, 404, { error: "no web client configured" });
    const spa = path === "/" || path.startsWith("/r/");
    const rel = spa ? "index.html" : normalize(decodeURIComponent(path)).replace(/^[/\\]+/, "");
    const file = join(root, rel);
    if (!file.startsWith(root + sep) && file !== root) return json(res, 403, { error: "forbidden" });
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
        "Cache-Control": spa ? "no-cache" : "public, max-age=300",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:",
      });
      res.end(body);
    } catch {
      json(res, 404, { error: "not found" });
    }
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c: Buffer) => {
      data += c;
      if (data.length > limit) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}
