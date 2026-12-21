import { beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { authenticate, authenticateOptional, tokenRevocationKey } from "./authenticate";

const SECRET = "test_secret_test_secret_test_secret_123";

const mocks = vi.hoisted(() => ({
  redisGet: vi.fn(),
  loggerWarn: vi.fn(),
  loggerDebug: vi.fn(),
}));

vi.mock("../lib/logger", () => ({ logger: { warn: mocks.loggerWarn, debug: mocks.loggerDebug } }));

vi.mock("../lib/config", () => ({
  config: {
    JWT_SECRET: "test_secret_test_secret_test_secret_123",
    JWT_ISSUER: "brandblitz-api",
    JWT_AUDIENCE: "brandblitz-client",
  },
}));

vi.mock("../lib/redis", () => ({
  redis: {
    get: mocks.redisGet,
  },
}));

function mockReq(token?: string) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    user: undefined as any,
  };
}

function mockRes() {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

const next = vi.fn();

function signToken(payload: any, options = {}) {
  return jwt.sign({ iss: "brandblitz-api", aud: "brandblitz-client", ...payload }, SECRET, options);
}

describe("authenticate middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
  });

  it("accepts a valid bearer token", async () => {
    const token = signToken({ sub: "user1", email: "user@example.com" }, { expiresIn: "1h" });
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(req.user.sub).toBe("user1");
    expect(mocks.redisGet).toHaveBeenCalledWith(tokenRevocationKey(token));
    expect(next).toHaveBeenCalled();
  });

  it("does not embed the raw token in the revocation key", () => {
    const token = signToken({ sub: "user1" }, { expiresIn: "1h" });
    const key = tokenRevocationKey(token);
    expect(key).not.toContain(token);
    expect(key).toMatch(/^auth:revoked:[0-9a-f]{64}$/);
  });

  it("fails open and logs a warning when Redis is unavailable", async () => {
    const token = signToken({ sub: "user1", email: "user@example.com" }, { expiresIn: "1h" });
    const req = mockReq(token);
    mocks.redisGet.mockRejectedValue(new Error("redis down"));

    await authenticate(req as any, mockRes(), next);

    expect(req.user.sub).toBe("user1");
    expect(next).toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalled();
  });

  it("rejects a missing token", async () => {
    const req = mockReq();
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
  });

  it("rejects a revoked token", async () => {
    const token = signToken({ sub: "user1", email: "user@example.com" }, { expiresIn: "1h" });
    const req = mockReq(token);
    const res = mockRes();
    mocks.redisGet.mockResolvedValue("1");

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects an invalid token", async () => {
    const req = mockReq("invalid_token");
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
  });

  it("rejects a token with mismatched iss claim", async () => {
    const token = jwt.sign(
      { sub: "user1", email: "user@example.com", iss: "evil-service", aud: "brandblitz-client" },
      SECRET,
      { expiresIn: "1h" }
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a token with mismatched aud claim", async () => {
    const token = jwt.sign(
      { sub: "user1", email: "user@example.com", iss: "brandblitz-api", aud: "evil-client" },
      SECRET,
      { expiresIn: "1h" }
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a token with missing iss and aud claims", async () => {
    const token = jwt.sign({ sub: "user1", email: "user@example.com" }, SECRET, {
      expiresIn: "1h",
    });
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("authenticateOptional middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
  });

  it("sets req.user for a valid non-revoked token", async () => {
    const token = signToken({ sub: "user1", email: "user@example.com" }, { expiresIn: "1h" });
    const req = mockReq(token);
    const res = mockRes();

    await authenticateOptional(req as any, res, next);

    expect(req.user.sub).toBe("user1");
    expect(next).toHaveBeenCalled();
  });

  it("continues without user for a revoked optional token", async () => {
    const token = signToken({ sub: "user1", email: "user@example.com" }, { expiresIn: "1h" });
    const req = mockReq(token);
    const res = mockRes();
    mocks.redisGet.mockResolvedValue("1");

    await authenticateOptional(req as any, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalled();
  });

  it("continues without user for optional token with mismatched iss", async () => {
    const token = jwt.sign(
      { sub: "user1", email: "user@example.com", iss: "wrong", aud: "brandblitz-client" },
      SECRET,
      { expiresIn: "1h" }
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticateOptional(req as any, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalled();
  });

  it("continues without user for optional token with mismatched aud", async () => {
    const token = jwt.sign(
      { sub: "user1", email: "user@example.com", iss: "brandblitz-api", aud: "wrong" },
      SECRET,
      { expiresIn: "1h" }
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticateOptional(req as any, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalled();
  });
});

describe("authenticate middleware - additional edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
  });

  it("rejects an expired JWT (past exp) with 401", async () => {
    const token = signToken(
      { sub: "user1", email: "user@example.com" },
      { expiresIn: "-1h" } // Already expired
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it("rejects JWT signed with wrong secret with 401", async () => {
    const token = jwt.sign(
      { sub: "user1", email: "user@example.com", iss: "brandblitz-api", aud: "brandblitz-client" },
      "wrong_secret_entirely",
      { expiresIn: "1h" }
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it("rejects structurally malformed token (not three Base64 segments) with 401", async () => {
    const malformedToken = "not.two.segments";
    const req = mockReq(malformedToken);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects completely malformed token string with 401", async () => {
    const req = mockReq("completely-invalid-token-string");
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects empty Bearer value with 401", async () => {
    const req = {
      headers: { authorization: "Bearer " },
      user: undefined as any,
    };
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("does not populate req.user when expired JWT error fires", async () => {
    const token = signToken(
      { sub: "user1", email: "user@example.com" },
      { expiresIn: "-1h" } // Already expired
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(req.user).toBeUndefined();
  });

  it("does not populate req.user when wrong secret error fires", async () => {
    const token = jwt.sign(
      { sub: "user1", email: "user@example.com", iss: "brandblitz-api", aud: "brandblitz-client" },
      "wrong_secret",
      { expiresIn: "1h" }
    );
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(req.user).toBeUndefined();
  });

  it("does not populate req.user when malformed token error fires", async () => {
    const req = mockReq("definitely-not-a-valid-jwt");
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(req.user).toBeUndefined();
  });

  it("sets req.user.id from sub claim for valid token", async () => {
    const token = signToken({ sub: "user-id-123", email: "user@example.com" }, { expiresIn: "1h" });
    const req = mockReq(token);
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(req.user).toBeDefined();
    expect(req.user.sub).toBe("user-id-123");
    expect(next).toHaveBeenCalled();
  });

  it("returns proper JSON error response for all rejection cases", async () => {
    const req = mockReq("invalid-token");
    const res = mockRes();

    await authenticate(req as any, res, next);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }));
  });
});

describe("authenticate middleware - JWT coverage gaps (#1514)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
  });

  function reqWith(token: string, overrides: Record<string, unknown> = {}) {
    return { ...mockReq(token), method: "GET", path: "/me", ...overrides };
  }

  describe("valid tokens", () => {
    it("passes a valid token through with the full payload and no error response", async () => {
      const token = signToken(
        { sub: "user1", email: "user@example.com", role: "player" },
        { expiresIn: "15m" }
      );
      const req = reqWith(token);
      const res = mockRes();

      await authenticate(req as any, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.user).toMatchObject({
        sub: "user1",
        email: "user@example.com",
        role: "player",
        iss: "brandblitz-api",
        aud: "brandblitz-client",
      });
    });
  });

  describe("expiration", () => {
    it("rejects a token that expired one second ago", async () => {
      const now = Math.floor(Date.now() / 1000);
      const token = signToken({ sub: "user1", iat: now - 60, exp: now - 1 });
      const req = reqWith(token);
      const res = mockRes();

      await authenticate(req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: "Invalid or expired token" });
      expect(next).not.toHaveBeenCalled();
    });

    it("logs the expiry and does not check revocation for an expired token", async () => {
      const token = signToken({ sub: "user1" }, { expiresIn: "-1m" });

      await authenticate(reqWith(token) as any, mockRes(), next);

      expect(mocks.loggerWarn).toHaveBeenCalledWith("JWT verification failed in authenticate()", {
        error: "jwt expired",
      });
      expect(mocks.redisGet).not.toHaveBeenCalled();
    });

    it("rejects a token that is not valid yet (nbf in the future)", async () => {
      const token = signToken({ sub: "user1" }, { expiresIn: "1h", notBefore: "10m" });
      const req = reqWith(token);
      const res = mockRes();

      await authenticate(req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
      expect(req.user).toBeUndefined();
    });

    it("leaves an expired token unauthenticated in optional auth", async () => {
      const token = signToken({ sub: "user1" }, { expiresIn: "-1h" });
      const req = reqWith(token);
      const res = mockRes();

      await authenticateOptional(req as any, res, next);

      expect(req.user).toBeUndefined();
      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe("issuer and audience", () => {
    it("rejects a token with both a wrong issuer and a wrong audience", async () => {
      const token = jwt.sign({ sub: "user1", iss: "evil-service", aud: "evil-client" }, SECRET, {
        expiresIn: "1h",
      });
      const req = reqWith(token);
      const res = mockRes();

      await authenticate(req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: "Invalid or expired token" });
      expect(next).not.toHaveBeenCalled();
      expect(req.user).toBeUndefined();
    });

    it("rejects an audience given as an array, even if it contains the expected value", async () => {
      const token = jwt.sign(
        { sub: "user1", iss: "brandblitz-api", aud: ["brandblitz-client", "other"] },
        SECRET,
        { expiresIn: "1h" }
      );
      const res = mockRes();

      await authenticate(reqWith(token) as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects an issuer that only differs in case", async () => {
      const token = jwt.sign(
        { sub: "user1", iss: "BrandBlitz-API", aud: "brandblitz-client" },
        SECRET,
        { expiresIn: "1h" }
      );
      const res = mockRes();

      await authenticate(reqWith(token) as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("rejects a wrong issuer before checking revocation in Redis", async () => {
      const token = jwt.sign({ sub: "user1", iss: "evil", aud: "brandblitz-client" }, SECRET, {
        expiresIn: "1h",
      });

      await authenticate(reqWith(token) as any, mockRes(), next);

      expect(mocks.redisGet).not.toHaveBeenCalled();
    });
  });

  describe("malformed and tampered tokens", () => {
    it("rejects an unsigned token (alg: none)", async () => {
      const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      const body = Buffer.from(
        JSON.stringify({
          sub: "attacker",
          iss: "brandblitz-api",
          aud: "brandblitz-client",
          exp: Math.floor(Date.now() / 1000) + 3600,
        })
      ).toString("base64url");
      const req = reqWith(`${header}.${body}.`);
      const res = mockRes();

      await authenticate(req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
      expect(req.user).toBeUndefined();
    });

    it("rejects a token signed with the right secret but a different algorithm (HS512)", async () => {
      const token = jwt.sign(
        { sub: "user1", iss: "brandblitz-api", aud: "brandblitz-client" },
        SECRET,
        {
          algorithm: "HS512",
          expiresIn: "1h",
        }
      );
      const res = mockRes();

      await authenticate(reqWith(token) as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects a token whose payload was altered after signing", async () => {
      const token = signToken({ sub: "user1", role: "player" }, { expiresIn: "1h" });
      const [header, , signature] = token.split(".");
      const forgedBody = Buffer.from(
        JSON.stringify({
          sub: "user1",
          role: "admin",
          iss: "brandblitz-api",
          aud: "brandblitz-client",
          exp: Math.floor(Date.now() / 1000) + 3600,
        })
      ).toString("base64url");
      const req = reqWith(`${header}.${forgedBody}.${signature}`);
      const res = mockRes();

      await authenticate(req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(req.user).toBeUndefined();
    });

    it.each([
      ["a header that is not JSON", "bm90LWpzb24.e30.c2ln"],
      ["only two segments", "eyJhbGciOiJIUzI1NiJ9.e30"],
      ["four segments", "a.b.c.d"],
    ])("rejects a token with %s", async (_label, token) => {
      const res = mockRes();

      await authenticate(reqWith(token) as any, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: "Invalid or expired token" });
      expect(next).not.toHaveBeenCalled();
    });

    it.each([
      ["a lowercase bearer scheme", "bearer abc.def.ghi"],
      ["a Basic scheme", "Basic dXNlcjpwYXNz"],
      ["a raw token with no scheme", "abc.def.ghi"],
    ])("returns 401 No token provided for %s", async (_label, authorization) => {
      const res = mockRes();

      await authenticate(
        { headers: { authorization }, method: "GET", path: "/me" } as any,
        res,
        next
      );

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: "No token provided" });
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe("impersonated sessions", () => {
    function impersonationToken() {
      return signToken(
        { sub: "user1", isImpersonated: true, impersonatedBy: "admin1" },
        { expiresIn: "1h" }
      );
    }

    it("allows read-only requests", async () => {
      const req = reqWith(impersonationToken(), { method: "GET" });

      await authenticate(req as any, mockRes(), next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.user).toMatchObject({ sub: "user1", isImpersonated: true });
    });

    it("blocks mutating requests with 403", async () => {
      const req = reqWith(impersonationToken(), { method: "POST", path: "/sessions" });
      const res = mockRes();

      await authenticate(req as any, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: "IMPERSONATION_READ_ONLY" })
      );
      expect(next).not.toHaveBeenCalled();
      expect(req.user).toBeUndefined();
    });

    it("still allows the impersonation exit endpoint", async () => {
      const req = reqWith(impersonationToken(), {
        method: "POST",
        path: "/admin/impersonate-exit",
      });

      await authenticate(req as any, mockRes(), next);

      expect(next).toHaveBeenCalledTimes(1);
    });
  });
});
