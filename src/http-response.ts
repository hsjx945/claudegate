import type { IncomingMessage } from "node:http";

// Consume the stream through its terminal event. A premature disconnect
// rejects the awaiting poll even when the request already received headers.
export async function readResponse(res: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > limit) throw new Error("HTTP response exceeds size limit");
    chunks.push(chunk);
  }
  if (!res.complete) throw new Error("Incomplete HTTP response");
  return Buffer.concat(chunks, size).toString("utf8");
}
