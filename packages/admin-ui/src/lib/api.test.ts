import { describe, expect, it } from "vitest";
import { AdminApi, ApiError, type FetchLike } from "./api";

function jsonResp(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fetchSpy(responder: (url: string, init?: RequestInit) => Response): FetchLike & { calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  };
  return Object.assign(fn, { calls });
}

const opts = { baseUrl: "http://gw.test/", adminToken: "secret" };

describe("AdminApi", () => {
  it("sends the admin token and hits the expected paths", async () => {
    const fetcher = fetchSpy(() => jsonResp(200, []));
    const api = new AdminApi({ ...opts, fetcher });
    await api.listProviders();
    const call = fetcher.calls[0]!;
    expect(call.url).toBe("http://gw.test/admin/providers");
    expect(new Headers(call.init?.headers).get("x-admin-token")).toBe("secret");
  });

  it("returns parsed rows", async () => {
    const provider = { id: "p1", name: "a", base_url: "https://a.test", enabled: 1, weight: 1, created_at: 1, updated_at: 1 };
    const fetcher = fetchSpy(() => jsonResp(200, [provider]));
    await expect(new AdminApi({ ...opts, fetcher }).listProviders()).resolves.toEqual([provider]);
  });

  it("throws ApiError with the unified error structure on failure", async () => {
    const fetcher = fetchSpy(() => jsonResp(401, { error: { code: "UNAUTHORIZED", message: "missing or invalid admin token" } }));
    const api = new AdminApi({ ...opts, fetcher });
    const err = await api.listKeys().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(err.code).toBe("UNAUTHORIZED");
    expect(err.message).toContain("admin token");
  });

  it("falls back to HTTP status when the error body is not JSON", async () => {
    const fetcher = fetchSpy(
      () => new Response("bad gateway", { status: 502, headers: { "content-type": "text/plain" } }),
    );
    const err = await new AdminApi({ ...opts, fetcher }).listMappings().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toBe("HTTP 502");
  });

  it("serializes create/update bodies", async () => {
    const fetcher = fetchSpy(() => jsonResp(201, {}));
    await new AdminApi({ ...opts, fetcher }).createKey({ provider_id: "p1", api_key: "sk-1" });
    expect(fetcher.calls[0]!.url).toBe("http://gw.test/admin/keys");
    expect(fetcher.calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(fetcher.calls[0]!.init!.body as string)).toEqual({ provider_id: "p1", api_key: "sk-1" });
  });

  it("serializes the gateway-defined today window and returns window_start", async () => {
    const windowStart = 1_731_024_000_000;
    const fetcher = fetchSpy(() => jsonResp(200, { group_by: "key", usage: [], window_start: windowStart }));
    const result = await new AdminApi({ ...opts, fetcher }).getUsage({ group_by: "key", today: true });
    expect(fetcher.calls[0]!.url).toBe("http://gw.test/admin/usage?group_by=key&today=1");
    expect(result.window_start).toBe(windowStart);
  });

  // ---- subscribeKeyEvents（冷却推送 01）------------------------------------------

  /** SSE 响应（流式 body）。 */
  function sseResp(frames: string): Response {
    const encoded = new TextEncoder().encode(frames);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoded);
        c.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  }

  it("subscribeKeyEvents sends the token + accept header and yields only cooldown frames", async () => {
    const frames =
      ": connected\n\n" +
      ": ping\n\n" +
      'event: key.cooldown\ndata: {"type":"key.cooldown","key_id":"k1"}\n\n' +
      'event: other.thing\ndata: {"x":1}\n\n' +
      'event: key.cooldown\ndata: {"type":"key.cooldown","key_id":"k2"}\n\n';
    const fetcher = fetchSpy(() => sseResp(frames));
    const api = new AdminApi({ ...opts, fetcher });
    const events: Array<{ key_id: string }> = [];
    for await (const event of api.subscribeKeyEvents()) events.push(event as { key_id: string });
    expect(events.map((e) => e.key_id)).toEqual(["k1", "k2"]);
    const headers = new Headers(fetcher.calls[0]!.init?.headers);
    expect(headers.get("x-admin-token")).toBe("secret");
    expect(headers.get("accept")).toBe("text/event-stream");
    expect(fetcher.calls[0]!.url).toBe("http://gw.test/admin/events");
  });

  it("subscribeKeyEvents skips malformed JSON frames instead of throwing", async () => {
    const frames =
      "event: key.cooldown\ndata: {broken\n\n" +
      'event: key.cooldown\ndata: {"type":"key.cooldown","key_id":"ok"}\n\n';
    const fetcher = fetchSpy(() => sseResp(frames));
    const events: unknown[] = [];
    for await (const event of new AdminApi({ ...opts, fetcher }).subscribeKeyEvents()) events.push(event);
    expect(events).toEqual([{ type: "key.cooldown", key_id: "ok" }]);
  });

  it("subscribeKeyEvents maps error responses to ApiError with the server code", async () => {
    const fetcher = fetchSpy(() => jsonResp(404, { error: { code: "NOT_FOUND", message: "no admin route" } }));
    const api = new AdminApi({ ...opts, fetcher });
    const err = await api.subscribeKeyEvents().next().then((r) => r).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(404);
    expect(err.code).toBe("NOT_FOUND");
  });

  it("subscribeKeyEvents flags a non-stream 200 as EVENTS_UNSUPPORTED (501)", async () => {
    // 旧 server / 静态回退：200 但 JSON 体——防止订阅器无限重连的信号。
    const fetcher = fetchSpy(() => jsonResp(200, []));
    const api = new AdminApi({ ...opts, fetcher });
    const err = await api.subscribeKeyEvents().next().then((r) => r).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(501);
    expect(err.code).toBe("EVENTS_UNSUPPORTED");
  });

  it("subscribeKeyEvents aborts cleanly: generator finishes after signal abort", async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('event: key.cooldown\ndata: {"type":"key.cooldown"}\n\n'));
        // 永不 close。
      },
    });
    const fetcher = fetchSpy(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const iterator = new AdminApi({ ...opts, fetcher }).subscribeKeyEvents(controller.signal)[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    const second = await iterator.next();
    expect(second.done).toBe(true);
  });
});
