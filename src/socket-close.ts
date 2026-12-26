import fs from "node:fs";
import type { Socket } from "node:net";

// On Darwin the last close(2) of a filtered TCP socket can wait for the
// network extension. libuv normally does that close on the event loop.
// /dev/fd duplicates the existing socket without opening a new connection.
// Keep the final reference until libuv has released its handle, then close
// it on the filesystem pool. Never close libuv's own descriptor ourselves.
const concurrency = Math.min(24, Math.max(1, (Number(process.env.UV_THREADPOOL_SIZE) || 4) - 2));
const waiting: number[] = [];
let held = 0;
let running = 0;
let completed = 0;
let fallback = 0;

function release(fd: number) {
  if (running >= concurrency) {
    waiting.push(fd);
    return;
  }
  running++;
  fs.close(fd, () => {
    running--;
    held--;
    completed++;
    const next = waiting.shift();
    if (next !== undefined) release(next);
  });
}

export function closeStats() {
  return { held, pending: waiting.length + running, completed, fallback };
}

export function deferSocketClose(socket: Socket): void {
  if (process.platform !== "darwin" || socket.destroyed) return;
  if (socket.connecting) {
    socket.once("connect", () => deferSocketClose(socket));
    return;
  }
  // Node has no public socket descriptor accessor. Keep the ordinary close
  // path if a runtime changes its handle layout or descriptors run low.
  const fd = (socket as Socket & { _handle?: { fd?: number } })._handle?.fd;
  if (fd === undefined || !Number.isInteger(fd) || fd < 0 || held >= 2048) {
    fallback++;
    return;
  }
  let copy: number;
  try {
    copy = fs.openSync("/dev/fd/" + fd, "r+");
  } catch {
    fallback++;
    return;
  }
  held++;
  socket.once("close", () => release(copy));
}
