import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_KEY_SCOPES,
  DEFAULT_API_KEY_SCOPES,
  knownScopes,
  requiredScopeFor,
  scopesAllowPath,
} from "./api-key-scopes";
import { authenticateApiKey } from "./api-key-auth";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  redisGet: vi.fn(),
  redisSet: vi.fn(),
  findUserById: vi.fn(),
}));

// Only the I/O around the middleware is mocked: the scope rules run for real.
vi.mock("../db", () => ({ query: mocks.query }));
vi.mock("../lib/redis", () => ({ redis: { get: mocks.redisGet, set: mocks.redisSet } }));
vi.mock("../db/queries/users", () => ({ findUserById: mocks.findUserById }));
vi.mock("../lib/config", () => ({
  config: { JWT_ISSUER: "brandblitz-api", JWT_AUDIENCE: "brandblitz-client" },
}));

describe("API key scopes (#1480)", () => {
  it("defines read:stats", () => {
    expect(API_KEY_SCOPES).toContain("read:stats");
  });

  it.each([
    "/api/v1/challenges/abc/stats",
    "/challenges/abc/stats/",
    "/brands/b1/analytics",
    "/users/me/referrals/stats",
  ])("maps %s to read:stats", (path) => {
    expect(requiredScopeFor(path)).toBe("read:stats");
    expect(scopesAllowPath(["read:stats"], path)).toBe(true);
  });

  it.each([
    "/users/me",
    "/users/me/api-keys",
    "/challenges/abc",
    "/challenges/abc/stats/extra",
    "/admin/stats",
    "/wallet/balance",
  ])("does not let a read:stats key reach %s", (path) => {
    expect(requiredScopeFor(path)).toBeNull();
    expect(scopesAllowPath(["read:stats"], path)).toBe(false);
  });

  it("grants nothing for missing, empty or unknown scopes", () => {
    const path = "/users/me/referrals/stats";
    expect(scopesAllowPath([], path)).toBe(false);
    expect(scopesAllowPath(null, path)).toBe(false);
    expect(scopesAllowPath(undefined, path)).toBe(false);
    expect(scopesAllowPath(["write:everything", "admin"], path)).toBe(false);
    expect(knownScopes(["read:stats", "admin"])).toEqual(["read:stats"]);
  });
});

describe("API key scope enforcement in authenticateApiKey (#1513)", () => {
  const STATS_PATH = "/challenges/abc/stats";

  function keyRow(scopes: string[] | null) {
    return {
      id: `key-${JSON.stringify(scopes)}`,
      user_id: "user-1",
      name: "scoped key",
      key_prefix: "bb_scoped",
      scopes,
      revoked_at: null,
      last_used_at: new Date().toISOString(),
    };
  }

  function mockReq(path: string) {
    return {
      method: "GET",
      headers: { "x-api-key": "bb_scoped_key" },
      baseUrl: "/api/v1",
      path,
      user: undefined as any,
    };
  }

  function mockRes() {
    const res: any = {};
    res.status = vi.fn().mockReturnValue(res);
    res.json = vi.fn().mockReturnValue(res);
    return res;
  }

  async function callWithScopes(scopes: string[] | null, path: string, optional = false) {
    mocks.redisGet.mockResolvedValue(JSON.stringify(keyRow(scopes)));
    const req = mockReq(path);
    const res = mockRes();
    const next = vi.fn();
    const handled = await authenticateApiKey("bb_scoped_key", req as any, res, next, { optional });
    return { req, res, next, handled };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisSet.mockResolvedValue("OK");
    mocks.findUserById.mockResolvedValue({ id: "user-1", status: "active" });
  });

  it.each(["/challenges/abc/stats", "/brands/b1/analytics", "/users/me/referrals/stats"])(
    "lets a key with sufficient scope (read:stats) reach %s",
    async (path) => {
      const { req, res, next } = await callWithScopes(["read:stats"], path);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.user).toMatchObject({ sub: "user-1", isApiKey: true });
    }
  );

  it("returns 403 INSUFFICIENT_SCOPE when the key lacks the route's scope", async () => {
    const { req, res, next } = await callWithScopes(["write:stats"], STATS_PATH);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "API key scope does not allow this endpoint",
      code: "INSUFFICIENT_SCOPE",
      requiredScope: "read:stats",
    });
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it("returns 403 with requiredScope null for a route no scope covers", async () => {
    const { res, next } = await callWithScopes(["read:stats"], "/users/me/api-keys");

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "INSUFFICIENT_SCOPE", requiredScope: null })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty scope list", []],
    ["a null scope list", null],
  ])("returns 403 for a key with %s", async (_label, scopes) => {
    const { res, next } = await callWithScopes(scopes, STATS_PATH);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "INSUFFICIENT_SCOPE", requiredScope: "read:stats" })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("treats an insufficient scope as anonymous in optional mode instead of 403", async () => {
    const { res, next, handled, req } = await callWithScopes([], STATS_PATH, true);

    expect(handled).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it("gives new keys the default read:stats scope", () => {
    expect(DEFAULT_API_KEY_SCOPES).toEqual(["read:stats"]);
  });

  describe("wildcard scope", () => {
    // "*" is not a scope this API defines. Granting all access through it would
    // break the guarantee that keys only reach the read-only routes in
    // SCOPE_ROUTES, so it is deliberately treated like any unknown string.
    it("is not a known scope", () => {
      expect(API_KEY_SCOPES).not.toContain("*");
      expect(knownScopes(["*"])).toEqual([]);
    });

    it.each(["/challenges/abc/stats", "/users/me", "/admin/stats"])(
      "does not grant access to %s",
      async (path) => {
        expect(scopesAllowPath(["*"], path)).toBe(false);

        const { res, next } = await callWithScopes(["*"], path);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
      }
    );

    it("does not stop a real scope listed alongside it from working", async () => {
      const { next } = await callWithScopes(["*", "read:stats"], STATS_PATH);
      expect(next).toHaveBeenCalledTimes(1);
    });
  });
});
