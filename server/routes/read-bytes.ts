import type { IncomingMessage } from "node:http";

/** A request's raw body, or null when it is larger than `max`. What comes after the limit is read and thrown away, so the answer still reaches the sender. */
export async function readBytes(req: IncomingMessage, max: number): Promise<Buffer | null> {
  if (Number(req.headers["content-length"] ?? 0) > max) {
    req.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let received = 0;
  return await new Promise<Buffer | null>((resolve, reject) => {
    req.on("data", (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received > max) {
        chunks.length = 0;
        return resolve(null);
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
