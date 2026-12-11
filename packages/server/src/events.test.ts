import { describe, expect, it } from "bun:test";
import { createKeyEventResponse, KEY_EVENT_HEARTBEAT_MS, KeyEventBus } from "./events";
import type { KeyCooldownEvent } from "@lutragate/core";

const event = (overrides: Partial<KeyCooldownEvent> = {}): KeyCooldownEvent => ({
  type: "key.cooldown",
  key_id: "V1StGXR8_Z5jdHi6B-myC",
  cooldown_until: 1_731_024_060_000,
  failure_count: 3,
  provider_id: "V1StGXR8_Z5jdHi6B-myA",
  provider_name: "智谱 AI",
  key_hint: "-001",
  kind: "http",
  status: 502,
  error: "智谱 AI HTTP 502",
  ...overrides,
});

/** 读取 SSE 流的下一块文本（带超时兜底，防测试挂死）。结构类型规避 bun/DOM 流库类型漂移。 */
async function readChunk(
  reader: { read(): Promise<{ value: Uint8Array | undefined; done: boolean }> },
  timeoutMs = 2_000,
): Promise<string> {
  const timer = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("read timeout")), timeoutMs));
  const { value, done } = await Promise.race([reader.read(), timer]);
  if (done) return "";
  return new TextDecoder().decode(value ?? new Uint8Array());
}

describe("createKeyEventResponse", () => {
  // 各用例自行用 AbortController / reader.cancel 收尾；无需集中清理流。

  it("emits the connected comment first and event frames on publish", async () => {
    const bus = new KeyEventBus();
    const controller = new AbortController();
    const resp = createKeyEventResponse(bus, new Request("http://x/admin/events", { signal: controller.signal }));
    expect(resp.headers.get("content-type")).toContain("text/event-stream");
    expect(resp.headers.get("cache-control")).toContain("no-cache");
    const reader = resp.body!.getReader();
    expect(await readChunk(reader)).toBe(": connected\n\n");
    bus.publish(event());
    expect(await readChunk(reader)).toBe(`event: key.cooldown\ndata: ${JSON.stringify(event())}\n\n`);
    controller.abort();
  });

  it("mirrors published events to every subscriber", async () => {
    const bus = new KeyEventBus();
    const c1 = new AbortController();
    const c2 = new AbortController();
    const r1 = createKeyEventResponse(bus, new Request("http://x/admin/events", { signal: c1.signal }));
    const r2 = createKeyEventResponse(bus, new Request("http://x/admin/events", { signal: c2.signal }));
    const readers = [r1.body!.getReader(), r2.body!.getReader()];
    for (const r of readers) await readChunk(r); // drain ": connected"
    bus.publish(event());
    const frame = `event: key.cooldown\ndata: ${JSON.stringify(event())}\n\n`;
    expect(await readChunk(readers[0]!)).toBe(frame);
    expect(await readChunk(readers[1]!)).toBe(frame);
    c1.abort();
    c2.abort();
  });

  it("sends heartbeat comments at the configured interval", async () => {
    const bus = new KeyEventBus();
    const controller = new AbortController();
    const resp = createKeyEventResponse(bus, new Request("http://x/admin/events", { signal: controller.signal }), { heartbeatMs: 25 });
    const reader = resp.body!.getReader();
    await readChunk(reader); // ": connected"
    expect(await readChunk(reader)).toBe(": ping\n\n");
    controller.abort();
  });

  it("unsubscribes on reader.cancel and on abort (no subscriber leak)", async () => {
    const bus = new KeyEventBus();
    const controller = new AbortController();
    const resp = createKeyEventResponse(bus, new Request("http://x/admin/events", { signal: controller.signal }));
    const reader = resp.body!.getReader();
    await readChunk(reader);
    expect(bus.subscriberCount).toBe(1);
    await reader.cancel();
    expect(bus.subscriberCount).toBe(0);
    // publish after cancel must not throw.
    bus.publish(event());

    const resp2 = createKeyEventResponse(bus, new Request("http://x/admin/events", { signal: controller.signal }));
    const reader2 = resp2.body!.getReader();
    await readChunk(reader2);
    expect(bus.subscriberCount).toBe(1);
    controller.abort();
    expect(bus.subscriberCount).toBe(0);
  });

  it("defaults the heartbeat to 25s (safe under Bun.serve idleTimeout 60)", () => {
    expect(KEY_EVENT_HEARTBEAT_MS).toBe(25_000);
  });

  it("rejects new subscribers with 503 once maxSubscribers is reached", async () => {
    const bus = new KeyEventBus(1);
    const resp1 = createKeyEventResponse(bus, new Request("http://x/admin/events"));
    const reader1 = resp1.body!.getReader();
    await readChunk(reader1);
    expect(bus.subscriberCount).toBe(1);

    const resp2 = createKeyEventResponse(bus, new Request("http://x/admin/events"));
    expect(resp2.status).toBe(503);
    expect(((await resp2.json()) as { error: { code: string } }).error.code).toBe("TOO_MANY_SUBSCRIBERS");

    await reader1.cancel();
    expect(bus.subscriberCount).toBe(0);
  });
});
