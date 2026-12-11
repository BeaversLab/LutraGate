import { describe, expect, it } from "vitest";
import { parseSseStream } from "./sse";

/** 从字符串造字节流。 */
function streamOf(text: string): ReadableStream<Uint8Array> {
  const encoded = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      // 逐小块推送模拟网络分片。
      const chunk = encoded.slice(offset, offset + 7);
      offset += 7;
      if (chunk.length === 0) controller.close();
      else controller.enqueue(chunk);
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  for await (const msg of parseSseStream(stream, signal)) {
    out.push(`${msg.event}|${msg.data}`);
  }
  return out;
}

describe("parseSseStream", () => {
  it("dispatches event+data on blank lines and ignores comment frames", async () => {
    const text = ": connected\n\n: ping\n\nevent: key.cooldown\ndata: {\"a\":1}\n\n";
    expect(await collect(streamOf(text))).toEqual(["key.cooldown|{\"a\":1}"]);
  });

  it("supports CRLF line endings", async () => {
    const text = "event: key.cooldown\r\ndata: {\"a\":1}\r\n\r\n";
    expect(await collect(streamOf(text))).toEqual(["key.cooldown|{\"a\":1}"]);
  });

  it("joins multi-line data with \\n and defaults the event to message", async () => {
    const text = "data: line1\ndata:line2\n\n";
    expect(await collect(streamOf(text))).toEqual(["message|line1\nline2"]);
  });

  it("ignores id/retry fields and a comment-only block never dispatches", async () => {
    const text = "id: 42\nretry: 5000\n: keep-alive\n\nevent: x\ndata: 1\n\n";
    expect(await collect(streamOf(text))).toEqual(["x|1"]);
  });

  it("buffers partial lines across chunk boundaries", async () => {
    // 7 字节分片会把 "event: key.cooldown" 切在中间。
    const text = "event: key.cooldown\ndata: {\"k\":1}\n\n";
    expect(await collect(streamOf(text))).toEqual(["key.cooldown|{\"k\":1}"]);
  });

  it("stops promptly when the signal aborts (reader cancelled, lock released)", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("data: 1\n\n"));
        // 永不 close：只有 abort 能退出。
      },
    });
    const iterator = parseSseStream(stream, controller.signal)[Symbol.asyncIterator]();
    // 读到第一条后 abort，再 next 应当结束而非挂死。
    const first = await iterator.next();
    expect(first.value).toEqual({ event: "message", data: "1" });
    controller.abort();
    const second = await iterator.next();
    expect(second.done).toBe(true);
  });
});
