import { describe, expect, it } from "vitest";
import type { GatewayConfig, RequestLogEntry } from "@lutragate/shared";
import { createGatewayHandler } from "./gateway";
import { sha256Hex } from "./tokens";
import { QuotaLedger } from "./quota";
import type { AdminDb } from "./admin-auth";

const T0 = 1_731_024_000_000;
const RAW_ACCESS_KEY = "lgk_test_stream_error_key";
const PID = "V1StGXR8_Z5jdHi6B-myA";
const KID = "V1StGXR8_Z5jdHi6B-myC";
const MID = "V1StGXR8_Z5jdHi6B-myM";
const UID = "V1StGXR8_Z5jdHi6B-myU";
const AKID = "V1StGXR8_Z5jdHi6B-myK";

async function makeConfig(): Promise<GatewayConfig> {
  const keyHash = await sha256Hex(RAW_ACCESS_KEY);
  return {
    providers: [
      {
        id: PID,
        name: "Provider A",
        type: "custom",
        endpoints: { openai: "https://upstream.test/v1" },
        enabled: true,
        weight: 1,
        cooldown_failure_threshold: 0,
        cooldown_ms: 0,
        created_at: T0,
        updated_at: T0,
      },
    ],
    keys: [
      {
        id: KID,
        provider_id: PID,
        encrypted_key: "dummy",
        key_hint: "1234",
        enabled: true,
        cooldown_until: 0,
        failure_count: 0,
        daily_token_limit: 0,
        daily_request_limit: 10,
        created_at: T0,
        updated_at: T0,
      },
    ],
    mappings: [
      {
        id: MID,
        client_model: "gpt-test",
        provider_id: PID,
        upstream_model: "gpt-upstream",
        enabled: true,
      },
    ],
    users: [
      {
        id: UID,
        enabled: true,
      },
    ],
    access_keys: [
      {
        id: AKID,
        user_id: UID,
        key_hash: keyHash,
        enabled: true,
        expires_at: 0,
        ip_allowlist: [],
        daily_token_limit: 0,
        daily_request_limit: 10,
        max_concurrency: 0,
      },
    ],
    grants: [
      {
        user_id: UID,
        provider_key_id: KID,
        daily_token_limit: 0,
        daily_request_limit: 10,
      },
    ],
  };
}

describe("createGatewayHandler streaming error handling", () => {
  it("records UPSTREAM_ERROR and does not charge provider_key/user_grant quota on 502 even when stream=true", async () => {
    const config = await makeConfig();
    const logs: RequestLogEntry[] = [];
    const fakeDb: AdminDb = {
      async all() { return [{ requests: 0, tokens: 0 }] as never; },
      async run() { return { changes: 0 }; },
    };
    const quota = new QuotaLedger({ db: fakeDb, clock: { now: () => T0 } });
    const handler = createGatewayHandler({
      getConfig: async () => config,
      resolveKey: () => "sk-upstream",
      logSink: { write(entry) { logs.push(entry); } },
      quota,
      fetcher: {
        async fetch() {
          return new Response("upstream down", { status: 503 });
        },
      },
      clock: { now: () => T0 },
    });

    const req = new Request("https://gw.test/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${RAW_ACCESS_KEY}`,
      },
      body: JSON.stringify({ model: "gpt-test", messages: [], stream: true }),
    });

    const res = await handler(req);
    expect(res.status).toBe(502);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.error_type).toBe("UPSTREAM_ERROR");
    expect(logs[0]!.error_message).toBeTruthy();

    // provider_key & user_grant quotas must NOT have been incremented for a 502 UPSTREAM_ERROR.
    const entries = (quota as unknown as { entries: Map<string, { requests: number }> }).entries;
    for (const [k, v] of entries) {
      if (k.startsWith("provider_key|") || k.startsWith("user_grant|")) {
        expect(v.requests).toBe(0);
      }
    }
  });
});
