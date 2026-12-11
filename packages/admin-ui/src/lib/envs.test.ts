import { describe, expect, it } from "vitest";
import {
  activeEnvOf,
  defaultGatewayUrl,
  emptyEnvState,
  envTokenKey,
  loadEnvState,
  loadEnvToken,
  newEnvId,
  normalizeBaseUrl,
  removeEnv,
  saveEnvState,
  saveEnvToken,
  setActiveEnv,
  upsertEnv,
  type EnvRecord,
  type EnvStoreState,
  type StorageLike,
} from "./envs";

function memoryStorage(): StorageLike {
  const map: Record<string, string> = {};
  return {
    getItem: (k) => map[k] ?? null,
    setItem: (k, v) => {
      map[k] = v;
    },
  };
}

function env(id: string, name: string, gatewayUrl = "http://gw.test"): EnvRecord {
  return { id, name, gatewayUrl };
}

describe("env state storage", () => {
  it("round-trips the environment list and active marker through storage", () => {
    const storage = memoryStorage();
    const state: EnvStoreState = { environments: [env("e1", "家里"), env("e2", "公司")], activeEnvId: "e2" };
    saveEnvState(storage, state);
    expect(loadEnvState(storage)).toEqual(state);
  });

  it("returns an empty state when storage is empty, corrupted, or has wrong types", () => {
    expect(loadEnvState(memoryStorage())).toEqual(emptyEnvState());

    const broken = memoryStorage();
    broken.setItem("lutragate.environments", "{not json");
    expect(loadEnvState(broken)).toEqual(emptyEnvState());

    const wrongTypes = memoryStorage();
    wrongTypes.setItem("lutragate.environments", JSON.stringify({ environments: [{ id: 42 }], activeEnvId: 9 }));
    // 行形状不对 → 整行丢弃，活跃标记随之置空。
    expect(loadEnvState(wrongTypes)).toEqual(emptyEnvState());
  });

  it("self-heals a dangling activeEnvId that points at a missing environment", () => {
    const storage = memoryStorage();
    storage.setItem(
      "lutragate.environments",
      JSON.stringify({ environments: [env("e1", "家里")], activeEnvId: "gone" }),
    );
    expect(loadEnvState(storage)).toEqual({ environments: [env("e1", "家里")], activeEnvId: null });
  });
});

describe("env list operations (pure)", () => {
  it("activates the first environment created from an empty list (bootstrap)", () => {
    const created = upsertEnv(emptyEnvState(), env("e1", "家里"));
    expect(created).toEqual({ environments: [env("e1", "家里")], activeEnvId: "e1" });
    expect(activeEnvOf(created)).toEqual(env("e1", "家里"));
  });

  it("inserting a second environment keeps the current active one", () => {
    const state: EnvStoreState = { environments: [env("e1", "家里")], activeEnvId: "e1" };
    const next = upsertEnv(state, env("e2", "公司"));
    expect(next.environments.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(next.activeEnvId).toBe("e1");
  });

  it("updates name and gatewayUrl in place without disturbing the list order or active marker", () => {
    const state: EnvStoreState = { environments: [env("e1", "家里"), env("e2", "公司")], activeEnvId: "e2" };
    const next = upsertEnv(state, env("e2", "公司新名", "http://new.test"));
    expect(next.environments).toEqual([env("e1", "家里"), env("e2", "公司新名", "http://new.test")]);
    expect(next.activeEnvId).toBe("e2");
  });

  it("setActiveEnv switches within known ids and ignores unknown ones", () => {
    const state: EnvStoreState = { environments: [env("e1", "家里"), env("e2", "公司")], activeEnvId: "e1" };
    expect(setActiveEnv(state, "e2").activeEnvId).toBe("e2");
    expect(setActiveEnv(state, "nope")).toEqual(state);
  });

  it("removing the active environment falls back to the first remaining, then to none", () => {
    const state: EnvStoreState = { environments: [env("e1", "家里"), env("e2", "公司")], activeEnvId: "e1" };
    const after = removeEnv(state, "e1");
    expect(after).toEqual({ environments: [env("e2", "公司")], activeEnvId: "e2" });
    expect(removeEnv(after, "e2")).toEqual(emptyEnvState());
  });
});

describe("env identity", () => {
  it("generates stable-looking unique ids that do not derive from any URL", () => {
    const a = newEnvId();
    const b = newEnvId();
    expect(a).not.toBe(b);
    expect(a).not.toContain("http");
  });
});

describe("token slots (web plaintext)", () => {
  it("stores tokens per environment without cross-talk", () => {
    const storage = memoryStorage();
    saveEnvToken(storage, "e1", "lgm_home");
    saveEnvToken(storage, "e2", "lgm_work");
    expect(loadEnvToken(storage, "e1")).toBe("lgm_home");
    expect(loadEnvToken(storage, "e2")).toBe("lgm_work");

    saveEnvToken(storage, "e1", "");
    expect(loadEnvToken(storage, "e1")).toBe("");
    expect(loadEnvToken(storage, "e2")).toBe("lgm_work");
  });

  it("keeps tokens out of the environment list persisted to storage", () => {
    const storage = memoryStorage();
    saveEnvState(storage, upsertEnv(emptyEnvState(), env("e1", "家里")));
    saveEnvToken(storage, "e1", "lgm_secret");
    expect(storage.getItem("lutragate.environments")).not.toContain("lgm_secret");
  });
});

describe("normalizeBaseUrl", () => {
  it("trims whitespace and trailing slashes", () => {
    expect(normalizeBaseUrl("  http://x.test/  ")).toBe("http://x.test");
    expect(normalizeBaseUrl("http://x.test///")).toBe("http://x.test");
    expect(normalizeBaseUrl("http://x.test/v1/")).toBe("http://x.test/v1");
  });
});

describe("defaultGatewayUrl（builtin-web 03 同源预填）", () => {
  it("http/https origin → 原样返回（内置 server/worker 同源部署）", () => {
    expect(defaultGatewayUrl({ protocol: "http:", origin: "http://127.0.0.1:8787" } as Location)).toBe(
      "http://127.0.0.1:8787",
    );
    expect(defaultGatewayUrl({ protocol: "https:", origin: "https://gw.example.com" } as Location)).toBe(
      "https://gw.example.com",
    );
  });

  it("非 http(s)（桌面 tauri:/自定义协议、file:）→ 空串，不预填", () => {
    expect(defaultGatewayUrl({ protocol: "tauri:", origin: "http://tauri.localhost" } as Location)).toBe("");
    expect(defaultGatewayUrl({ protocol: "file:", origin: "null" } as Location)).toBe("");
  });
});
