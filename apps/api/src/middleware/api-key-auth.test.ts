import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateApiKey, extractApiKey } from "./api-key-auth";
import { authenticate } from "./authenticate";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  redisGet: vi.fn(),
  redisSet: vi.fn(),
  findUserById: vi.fn(),
}));

vi.mock("../db", () => ({ query: mocks.query }));

vi.mock("../lib/redis", () => ({
  redis: {
    get: mocks.redisGet,
    set: mocks.redisSet,
  },
}));

vi.mock("../db/queries/users", () => ({ findUserById: mocks.findUserById }));

vi.mock("../lib/logger", () => ({
  logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock("../lib/config", () => ({
  config: {
    JWT_ISSUER: "brandblitz-api",
    JWT_AUDIENCE: "brandblitz-client",
  },
}));

vi.mock("./api-key-scopes", () => ({
  scopesAllowPath: () => true,
  requiredScopeFor: () => "read:stats",
}));

function mockReq(apiKey: string) {
  return {
    method: "GET",
    headers: { "x-api-key": apiKey },
    baseUrl: "",
    path: "/stats",
    user: undefined as any,
  };
}

function mockRes() {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe("authenticateApiKey last_used_at throttling (#1482)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
    mocks.redisSet.mockResolvedValue("OK");
    mocks.findUserById.mockResolvedValue({ id: "user-1", status: "active" });
  });

  it("issues one UPDATE across repeated requests within the threshold", async () => {
    const apiKey = "bb_throttle_test_key";
    const hash = crypto.createHash("sha256").update(apiKey).digest("hex");
    const keyRow = {
      id: "key-throttle-1",
      user_id: "user-1",
      name: "test",
      key_prefix: "bb_throttle",
      scopes: ["read:stats"],
      revoked_at: null,
      last_used_at: null,
    };
    const cache = new Map<string, string>();
    mocks.redisGet.mockImplementation(async (k: string) => cache.get(k) ?? null);
    mocks.redisSet.mockImplementation(async (k: string, v: string) => {
      cache.set(k, v);
      return "OK";
    });
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM api_keys")) return { rows: [keyRow] };
      return { rows: [], rowCount: 1 };
    });

    const next = vi.fn();
    for (let i = 0; i < 3; i++) {
      await authenticateApiKey(apiKey, mockReq(apiKey) as any, mockRes(), next);
    }

    expect(next).toHaveBeenCalledTimes(3);
    const updates = mocks.query.mock.calls.filter(([sql]) =>
      String(sql).includes("UPDATE api_keys SET last_used_at")
    );
    expect(updates).toHaveLength(1);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("FROM api_keys"), [hash]);
  });

  it("still authenticates when the last_used_at update fails", async () => {
    const apiKey = "bb_failure_test_key";
    const keyRow = {
      id: "key-failure-1",
      user_id: "user-1",
      name: "test",
      key_prefix: "bb_failure",
      scopes: ["read:stats"],
      revoked_at: null,
      last_used_at: null,
    };
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM api_keys")) return { rows: [keyRow] };
      throw new Error("write failed");
    });

    const req = mockReq(apiKey);
    const next = vi.fn();
    const handled = await authenticateApiKey(apiKey, req as any, mockRes(), next);

    expect(handled).toBe(true);
    expect(req.user?.sub).toBe("user-1");
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("updates again once the stored last_used_at is older than the threshold", async () => {
    const apiKey = "bb_stale_test_key";
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const keyRow = {
      id: "key-stale-1",
      user_id: "user-1",
      name: "test",
      key_prefix: "bb_stale",
      scopes: ["read:stats"],
      revoked_at: null,
      last_used_at: stale,
    };
    mocks.redisGet.mockResolvedValue(JSON.stringify(keyRow));
    mocks.query.mockResolvedValue({ rows: [], rowCount: 1 });

    await authenticateApiKey(apiKey, mockReq(apiKey) as any, mockRes(), vi.fn());

    expect(mocks.query).toHaveBeenCalledWith(
      "UPDATE api_keys SET last_used_at = NOW() WHERE id = $1",
      ["key-stale-1"]
    );
  });
});

describe("authenticateApiKey key validation (#1512)", () => {
  const VALID_KEY = "bb_valid_test_key";
  const validRow = {
    id: "key-1512",
    user_id: "user-1",
    name: "ci key",
    key_prefix: "bb_valid",
    scopes: ["read:stats"],
    revoked_at: null,
    // Recent enough that the throttled last_used_at write is skipped.
    last_used_at: new Date().toISOString(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
    mocks.redisSet.mockResolvedValue("OK");
    mocks.findUserById.mockResolvedValue({ id: "user-1", status: "active" });
  });

  it("authenticates a valid key, sets req.user and caches the key row", async () => {
    mocks.query.mockResolvedValue({ rows: [validRow] });
    const hash = crypto.createHash("sha256").update(VALID_KEY).digest("hex");
    const req = mockReq(VALID_KEY);
    const res = mockRes();
    const next = vi.fn();

    const handled = await authenticateApiKey(VALID_KEY, req as any, res, next);

    expect(handled).toBe(true);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toMatchObject({
      sub: "user-1",
      role: "user",
      iss: "brandblitz-api",
      aud: "brandblitz-client",
      isApiKey: true,
      apiKeyId: "key-1512",
    });
    expect(mocks.redisSet).toHaveBeenCalledWith(
      `apikey:hash:${hash}`,
      JSON.stringify(validRow),
      "EX",
      300
    );
  });

  it("looks keys up by SHA-256 hash, never by the raw key", async () => {
    mocks.query.mockResolvedValue({ rows: [validRow] });

    await authenticateApiKey(VALID_KEY, mockReq(VALID_KEY) as any, mockRes(), vi.fn());

    const [, params] = mocks.query.mock.calls[0];
    expect(params).toEqual([crypto.createHash("sha256").update(VALID_KEY).digest("hex")]);
    expect(JSON.stringify(mocks.query.mock.calls)).not.toContain(VALID_KEY);
  });

  it("authenticates from the Redis cache without hitting the database", async () => {
    mocks.redisGet.mockResolvedValue(JSON.stringify(validRow));
    const next = vi.fn();

    await authenticateApiKey(VALID_KEY, mockReq(VALID_KEY) as any, mockRes(), next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("falls back to the database when the cached row is corrupt", async () => {
    mocks.redisGet.mockResolvedValue("{not json");
    mocks.query.mockResolvedValue({ rows: [validRow] });
    const next = vi.fn();

    await authenticateApiKey(VALID_KEY, mockReq(VALID_KEY) as any, mockRes(), next);

    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("FROM api_keys"), [
      expect.any(String),
    ]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("falls back to the database when Redis is unavailable", async () => {
    mocks.redisGet.mockRejectedValue(new Error("redis down"));
    mocks.redisSet.mockRejectedValue(new Error("redis down"));
    mocks.query.mockResolvedValue({ rows: [validRow] });
    const next = vi.fn();

    await authenticateApiKey(VALID_KEY, mockReq(VALID_KEY) as any, mockRes(), next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it("rejects an unknown key with 401 INVALID_API_KEY", async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    const req = mockReq("bb_does_not_exist");
    const res = mockRes();
    const next = vi.fn();

    const handled = await authenticateApiKey("bb_does_not_exist", req as any, res, next);

    expect(handled).toBe(true);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: "Invalid or revoked API key",
      code: "INVALID_API_KEY",
    });
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
    expect(mocks.redisSet).not.toHaveBeenCalled();
  });

  it("rejects a revoked key with 401, since the lookup only matches unrevoked keys", async () => {
    // The DB filters on revoked_at IS NULL, so a revoked key returns no row.
    // Revoking a key also deletes its cache entry (routes/users.ts).
    mocks.query.mockResolvedValue({ rows: [] });
    const res = mockRes();
    const next = vi.fn();

    await authenticateApiKey("bb_revoked_key", mockReq("bb_revoked_key") as any, res, next);

    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("revoked_at IS NULL"), [
      expect.any(String),
    ]);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_API_KEY" }));
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a key whose owner no longer exists with 401", async () => {
    mocks.query.mockResolvedValue({ rows: [validRow] });
    mocks.findUserById.mockResolvedValue(null);
    const res = mockRes();
    const next = vi.fn();

    await authenticateApiKey(VALID_KEY, mockReq(VALID_KEY) as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_API_KEY" }));
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a key whose owner is suspended with 403", async () => {
    mocks.redisGet.mockResolvedValue(JSON.stringify(validRow));
    mocks.findUserById.mockResolvedValue({ id: "user-1", status: "suspended" });
    const res = mockRes();
    const next = vi.fn();

    await authenticateApiKey(VALID_KEY, mockReq(VALID_KEY) as any, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "ACCOUNT_SUSPENDED" }));
    expect(next).not.toHaveBeenCalled();
  });

  it("treats a deleted or suspended owner as anonymous in optional mode", async () => {
    mocks.redisGet.mockResolvedValue(JSON.stringify(validRow));
    mocks.findUserById.mockResolvedValue(null);
    const res = mockRes();
    const next = vi.fn();

    const handled = await authenticateApiKey(VALID_KEY, mockReq(VALID_KEY) as any, res, next, {
      optional: true,
    });

    expect(handled).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "rejects %s requests with 403 before looking the key up",
    async (method) => {
      const req = { ...mockReq(VALID_KEY), method };
      const res = mockRes();
      const next = vi.fn();

      await authenticateApiKey(VALID_KEY, req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "API_KEY_READ_ONLY" }));
      expect(mocks.redisGet).not.toHaveBeenCalled();
      expect(mocks.query).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    }
  );
});

describe("extractApiKey and missing keys (#1512)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the key from the X-API-Key header, trimmed", () => {
    expect(extractApiKey({ headers: { "x-api-key": "  bb_abc  " } } as any)).toBe("bb_abc");
  });

  it("reads a bb_ key from a Bearer Authorization header", () => {
    expect(extractApiKey({ headers: { authorization: "Bearer bb_abc" } } as any)).toBe("bb_abc");
  });

  it("prefers X-API-Key over the Authorization header", () => {
    const req = { headers: { "x-api-key": "bb_header", authorization: "Bearer bb_bearer" } };
    expect(extractApiKey(req as any)).toBe("bb_header");
  });

  it.each([
    ["no headers", {}],
    ["a blank X-API-Key header", { "x-api-key": "   " }],
    ["a JWT bearer token", { authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig" }],
    ["a non-Bearer scheme", { authorization: "Basic bb_abc" }],
  ])("returns null for %s", (_label, headers) => {
    expect(extractApiKey({ headers } as any)).toBeNull();
  });

  it("returns 401 from authenticate() when no API key or token is sent", async () => {
    const res = mockRes();
    const next = vi.fn();

    await authenticate({ method: "GET", headers: {}, path: "/stats" } as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "No token provided" });
    expect(next).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("returns 401 from authenticate() when the X-API-Key header is empty", async () => {
    const res = mockRes();
    const next = vi.fn();

    await authenticate(
      { method: "GET", headers: { "x-api-key": "" }, path: "/stats" } as any,
      res,
      next
    );

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });
});
