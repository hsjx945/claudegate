import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { closeStats, deferSocketClose } from "../src/socket-close.js";

test("Darwin: delayed final close leaves TCP accept and responses live and drains descriptors",
  { skip:process.platform !== "darwin", timeout:15000 }, async t => {
    const baseline = closeStats();
    const close = fs.close;
    const pending: number[] = [];
    // Hold the last reference of the first batch while accepting the next.
    let hold = true;
    t.mock.method(fs, "close", (fd:number, callback:(err:Error|null)=>void) => {
      if (hold) pending.push(fd);
      setTimeout(() => close(fd, callback), hold ? 250 : 0);
    });
    const server = net.createServer(socket => {
      deferSocketClose(socket);
      socket.resume();
      socket.end("ok");
    });
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const port = (server.address() as net.AddressInfo).port;
    const request = async () => {
      const client = net.connect(port,"127.0.0.1");
      deferSocketClose(client);
      client.setTimeout(3000, () => client.destroy(new Error("timeout")));
      let received = "";
      client.on("data", chunk => { received += chunk; });
      await once(client,"close");
      assert.equal(received,"ok");
    };
    try {
      await Promise.all(Array.from({length:8}, request));
      assert.ok(pending.length > 0);
      assert.ok(fs.fstatSync(pending[0]).isSocket());
      hold = false;
      await request();
      assert.ok(closeStats().pending > 0);
      for (let i=0; i<1100 && closeStats().held; i++) await delay(10);
      assert.equal(closeStats().held,baseline.held);
      assert.equal(closeStats().fallback,baseline.fallback);
      assert.equal(closeStats().completed - baseline.completed,18);
    } finally {
      server.close();
    }
  });
