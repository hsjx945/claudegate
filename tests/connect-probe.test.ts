import { deferSocketClose } from "../src/socket-close.js";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import test from "node:test";
import { connectAccepted, httpsRequestViaConnectProxy } from "../src/connect-probe.js";

test("CONNECT checks the status code, including a missing reason phrase", () => {
  assert.ok(connectAccepted("HTTP/1.1 200"));
  assert.ok(connectAccepted("HTTP/1.0 200 OK"));
  assert.ok(!connectAccepted("HTTP/1.1 503 expected 200 OK"));
});

test("probes settle on clean close, incomplete headers, oversized replies and timeout",
  { timeout: 5000 }, async () => {
    const replies = ["", "HTTP/1.1 ", "x".repeat(17000), null];
    const server = net.createServer(socket => {
      deferSocketClose(socket);
      socket.on("error", () => {});
      socket.once("data", () => {
        const reply = replies.shift();
        if (reply != null) socket.end(reply);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const port = (server.address() as net.AddressInfo).port;
      for (const reason of [/closed/, /closed/, /too large/, /timeout/]) {
        await assert.rejects(httpsRequestViaConnectProxy("127.0.0.1", port, "example.invalid", "/", "GET", 500), reason);
      }
      assert.equal(replies.length, 0);
    } finally { server.close(); }
  });
