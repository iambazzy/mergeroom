import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SyncClient } from "../src/client/sync.ts";
import { rng } from "./helpers.ts";
import { until } from "./harness.ts";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

function launch(port: number, dir: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["src/server/main.ts", "--port", String(port), "--data", dir, "--quiet", "--idle", "1"], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (d: Buffer) => String(d).includes("listening") && resolve(child));
    child.once("exit", (code) => reject(new Error(`server exited early (${code})`)));
  });
}

async function serverText(port: number, room: string): Promise<string> {
  return (await fetch(`http://127.0.0.1:${port}/api/rooms/${room}/text`)).text();
}

describe("process crash (SIGKILL)", () => {
  it("loses no edit across repeated kill -9 while clients keep typing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mergeroom-crash-"));
    const port = await freePort();
    let child = await launch(port, dir);
    const url = `ws://127.0.0.1:${port}/ws/crash`;
    const mk = () => new SyncClient({ url, name: "c", color: "#2563eb", flushDelayMs: 1, reconnectMinMs: 30, reconnectMaxMs: 150 });
    const clients = [mk(), mk(), mk()];
    await until(() => clients.every((c) => c.online), "clients online");

    const R = rng(2024);
    const kills = 6;
    for (let round = 0; round < kills; round++) {
      if (process.env.DEBUG_CRASH) console.error("round", round, clients.map((c) => `${c.status}/${c.unacked}`).join(" "));
      // Type for a while, then kill the server at an arbitrary moment: acked, in-flight and unsent ops all exist.
      const typing = (async () => {
        for (let i = 0; i < 60; i++) {
          const c = clients[R.int(clients.length)]!;
          if (c.doc.length > 8 && R.chance(0.25)) c.delete(R.int(c.doc.length - 3), 1 + R.int(2));
          else c.insert(R.int(c.doc.length + 1), R.pick(["ab", "c", " ", "line\n", "é"]));
          await new Promise((r) => setTimeout(r, R.int(4)));
        }
      })();
      await new Promise((r) => setTimeout(r, 20 + R.int(120)));
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
      await typing; // clients keep editing while the server is down
      child = await launch(port, dir);
      await until(() => clients.every((c) => c.online), "clients to reconnect", 15000);
    }

    await Promise.all(clients.map((c) => c.settled(15000)));
    await until(() => clients.every((c) => c.doc.text === clients[0]!.doc.text), "clients to agree", 15000);
    const final = await serverText(port, "crash");
    assert.equal(final, clients[0]!.doc.text, "the server holds every edit the clients made");
    assert.ok(final.length > 100);

    // And a brand new client sees it too, after one more clean restart.
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    child = await launch(port, dir);
    assert.equal(await serverText(port, "crash"), final);

    for (const c of clients) c.destroy();
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    await rm(dir, { recursive: true, force: true });
  });
});
