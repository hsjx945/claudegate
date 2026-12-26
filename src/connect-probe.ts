import { deferSocketClose } from "./socket-close.js";
import net from "node:net";
import tls from "node:tls";

export const connectAccepted = (line: string) => /^HTTP\/1\.[01] 200(?: |$)/.test(line);
export const maxConnectHeader = 16 * 1024;

// Both policy probes and dashboard checks need a deadline even if a peer
// sends partial data continuously or cleanly closes before replying.
export function httpsRequestViaConnectProxy(
  proxyHost: string, proxyPort: number, targetHost: string, targetPath: string,
  method = "GET", timeoutMs = 5000
): Promise<{ statusCode: number; headersRaw: string; body: string; latencyMs: number }> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, proxyHost);
    deferSocketClose(socket);
    let active: net.Socket = socket;
    let settled = false;
    const timer = setTimeout(() => fail(new Error("Probe timeout")), timeoutMs);
    function fail(err: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      active.destroy();
      reject(err);
    }
    const closed = () => fail(new Error("Probe connection closed prematurely"));
    socket.on("error", fail);
    socket.once("end", closed);
    socket.once("close", closed);
    socket.once("connect", () => {
      socket.write(`CONNECT ${targetHost}:443 HTTP/1.1\r\nHost: ${targetHost}:443\r\nConnection: keep-alive\r\n\r\n`);
    });
    let header = Buffer.alloc(0);
    socket.on("data", function handshake(chunk: Buffer) {
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf("\r\n\r\n");
      if ((end < 0 ? header.length : end) > maxConnectHeader) return fail(new Error("CONNECT header too large"));
      if (end < 0) return;
      socket.removeListener("data", handshake);
      const line = header.subarray(0, end).toString("latin1").split("\r\n")[0];
      if (!connectAccepted(line)) return fail(new Error("Upstream CONNECT failed"));
      socket.removeListener("end", closed);
      socket.removeListener("close", closed);
      const secure = tls.connect({ socket, servername: targetHost });
      active = secure;
      secure.on("error", fail);
      secure.once("close", closed);
      secure.once("secureConnect", () => {
        secure.write(`${method} ${targetPath} HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: DevDock/0.1\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      secure.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 65536) return fail(new Error("Probe response too large"));
        chunks.push(chunk);
      });
      secure.once("end", () => {
        if (settled) return;
        const full = Buffer.concat(chunks).toString("utf8");
        const split = full.indexOf("\r\n\r\n");
        const match = /^HTTP\/1\.[01] (\d{3})(?: |\r\n)/.exec(full);
        if (split < 0 || !match) return fail(new Error("Invalid HTTP response"));
        settled = true;
        clearTimeout(timer);
        resolve({ statusCode:Number(match[1]), headersRaw:full.slice(0,split),
          body:full.slice(split + 4), latencyMs:Date.now() - start });
      });
    });
  });
}
