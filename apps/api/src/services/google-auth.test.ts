import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  redisSet: vi.fn(),
  redisGet: vi.fn(),
  redisDel: vi.fn(),
  poolConnect: vi.fn(),
  query: vi.fn(),
  config: {
    GOOGLE_CLIENT_ID: "test-google-client-id",
    GOOGLE_CLIENT_SECRET: "test-google-client-secret",
    GOOGLE_REDIRECT_URI: undefined as string | undefined,
    GOOGLE_OAUTH_PKCE_TTL_SECONDS: 300,
    WEB_URL: "https://app.brandblitz.test/",
    E2E_MOCK_GOOGLE_OAUTH: "false",
    NODE_ENV: "test",
  },
}));

vi.mock("../lib/redis", () => ({
  redis: {
    set: mocks.redisSet,
    get: mocks.redisGet,
    del: mocks.redisDel,
  },
}));

vi.mock("../lib/config", () => ({ config: mocks.config }));

vi.mock("../db", () => ({
  query: mocks.query,
  pool: { connect: mocks.poolConnect },
}));

import {
  createCodeChallenge,
  createGooglePkceAuthorizationUrl,
  exchangeGoogleAuthorizationCode,
  verifyGoogleIdToken,
} from "./google-auth";
import { upsertUser } from "../db/queries/users";

const VERIFIER = "a".repeat(43);

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 400) {
  return { ok, status, json: async () => body };
}

function validTokenInfo(overrides: Record<string, unknown> = {}) {
  return {
    sub: "google-123",
    email: "player@example.com",
    aud: "test-google-client-id",
    email_verified: "true",
    name: "Player One",
    picture: "https://lh3.googleusercontent.com/a/photo.jpg",
    ...overrides,
  };
}

function storeVerifier(): void {
  mocks.redisGet.mockResolvedValue(JSON.stringify({ codeVerifier: VERIFIER }));
  mocks.redisDel.mockResolvedValue(1);
}

describe("google-auth", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.config.E2E_MOCK_GOOGLE_OAUTH = "false";
    mocks.config.GOOGLE_CLIENT_ID = "test-google-client-id";
    mocks.config.GOOGLE_REDIRECT_URI = undefined;
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("PKCE authorization URL", () => {
    it("creates an S256 authorization URL and stores a short-lived verifier in Redis", async () => {
      mocks.redisSet.mockResolvedValue("OK");

      const challenge = await createGooglePkceAuthorizationUrl("/dashboard");
      const url = new URL(challenge.authorizationUrl);
      const stored = JSON.parse(mocks.redisSet.mock.calls[0][1]);

      expect(challenge.codeChallengeMethod).toBe("S256");
      expect(challenge.expiresIn).toBe(300);
      expect(stored.codeVerifier).toHaveLength(43);
      expect(stored.callbackUrl).toBe("/dashboard");
      expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
      expect(url.searchParams.get("client_id")).toBe("test-google-client-id");
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("scope")).toBe("openid email profile");
      expect(url.searchParams.get("redirect_uri")).toBe(
        "https://app.brandblitz.test/api/auth/callback/google"
      );
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")).toBe(createCodeChallenge(stored.codeVerifier));
      expect(url.searchParams.get("state")).toBe(challenge.state);
      expect(mocks.redisSet).toHaveBeenCalledWith(
        `oauth:google:pkce:${challenge.state}`,
        expect.any(String),
        "EX",
        300,
        "NX"
      );
    });

    it("prefers GOOGLE_REDIRECT_URI when configured", async () => {
      mocks.redisSet.mockResolvedValue("OK");
      mocks.config.GOOGLE_REDIRECT_URI = "https://auth.brandblitz.test/callback";

      const { authorizationUrl } = await createGooglePkceAuthorizationUrl();

      expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toBe(
        "https://auth.brandblitz.test/callback"
      );
    });

    it("fails when the state cannot be stored in Redis", async () => {
      mocks.redisSet.mockResolvedValue(null);

      await expect(createGooglePkceAuthorizationUrl()).rejects.toMatchObject({
        statusCode: 500,
        code: "OAUTH_STATE_STORE_FAILED",
      });
    });

    it("derives the RFC 7636 S256 code challenge", () => {
      // Test vector from RFC 7636 Appendix B.
      expect(createCodeChallenge("dBjftJeZ4CVP-mJ92K9OCl9SCLDLm4Ffo_oLJWgjk")).toBe(
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
      );
    });
  });

  describe("authorization code exchange", () => {
    it("retrieves the verifier by state and sends it during token exchange", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ id_token: "google-id-token" }))
        .mockResolvedValueOnce(jsonResponse(validTokenInfo()));
      storeVerifier();

      const profile = await exchangeGoogleAuthorizationCode({
        code: "auth-code",
        state: "state-123",
      });

      const [tokenUrl, init] = fetchMock.mock.calls[0];
      const body = init.body as URLSearchParams;
      expect(tokenUrl).toBe("https://oauth2.googleapis.com/token");
      expect(init.method).toBe("POST");
      expect(body.get("code")).toBe("auth-code");
      expect(body.get("grant_type")).toBe("authorization_code");
      expect(body.get("client_id")).toBe("test-google-client-id");
      expect(body.get("client_secret")).toBe("test-google-client-secret");
      expect(body.get("code_verifier")).toBe(VERIFIER);
      expect(mocks.redisGet).toHaveBeenCalledWith("oauth:google:pkce:state-123");
      expect(mocks.redisDel).toHaveBeenCalledWith("oauth:google:pkce:state-123");
      expect(fetchMock.mock.calls[1][0]).toBe(
        "https://oauth2.googleapis.com/tokeninfo?id_token=google-id-token"
      );
      expect(profile.googleId).toBe("google-123");
    });

    it("rejects an invalid authorization code", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "invalid_grant" }, false, 400));
      storeVerifier();

      await expect(
        exchangeGoogleAuthorizationCode({ code: "bad-code", state: "state-123" })
      ).rejects.toMatchObject({ statusCode: 401, code: "INVALID_GOOGLE_CODE" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejects an unknown or expired state without calling Google", async () => {
      mocks.redisGet.mockResolvedValue(null);

      await expect(
        exchangeGoogleAuthorizationCode({ code: "auth-code", state: "expired" })
      ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_OAUTH_STATE" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("consumes the state so the same code cannot be replayed", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ id_token: "google-id-token" }))
        .mockResolvedValueOnce(jsonResponse(validTokenInfo()));
      mocks.redisGet
        .mockResolvedValueOnce(JSON.stringify({ codeVerifier: VERIFIER }))
        .mockResolvedValueOnce(null);
      mocks.redisDel.mockResolvedValue(1);

      await exchangeGoogleAuthorizationCode({ code: "auth-code", state: "state-123" });
      await expect(
        exchangeGoogleAuthorizationCode({ code: "auth-code", state: "state-123" })
      ).rejects.toMatchObject({ code: "INVALID_OAUTH_STATE" });
    });

    it("rejects a token response without an id_token", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: "only-access" }));
      storeVerifier();

      await expect(
        exchangeGoogleAuthorizationCode({ code: "auth-code", state: "state-123" })
      ).rejects.toThrow();
    });
  });

  describe("user profile fetching", () => {
    it("maps the Google profile to a verified user", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(validTokenInfo()));

      await expect(verifyGoogleIdToken("id-token")).resolves.toEqual({
        googleId: "google-123",
        email: "player@example.com",
        name: "Player One",
        avatarUrl: "https://lh3.googleusercontent.com/a/photo.jpg",
      });
    });

    it("leaves optional name and picture undefined when Google omits them", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(validTokenInfo({ name: undefined, picture: undefined }))
      );

      const profile = await verifyGoogleIdToken("id-token");

      expect(profile.name).toBeUndefined();
      expect(profile.avatarUrl).toBeUndefined();
    });

    it("URL-encodes the id token in the tokeninfo request", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(validTokenInfo()));

      await verifyGoogleIdToken("a+b/c=");

      expect(fetchMock.mock.calls[0][0]).toBe(
        "https://oauth2.googleapis.com/tokeninfo?id_token=a%2Bb%2Fc%3D"
      );
    });

    it("rejects when Google reports the token as invalid", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "invalid_token" }, false, 400));

      await expect(verifyGoogleIdToken("bad")).rejects.toMatchObject({
        statusCode: 401,
        code: "INVALID_GOOGLE_TOKEN",
      });
    });

    it("rejects an unverified Google email", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(validTokenInfo({ email_verified: "false" })));

      await expect(verifyGoogleIdToken("id-token")).rejects.toMatchObject({
        statusCode: 401,
        code: "UNVERIFIED_GOOGLE_EMAIL",
      });
    });

    it("rejects a token issued for a different client (audience mismatch)", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(validTokenInfo({ aud: "someone-else" })));

      await expect(verifyGoogleIdToken("id-token")).rejects.toMatchObject({
        statusCode: 401,
        code: "INVALID_GOOGLE_TOKEN",
      });
    });

    it("rejects a malformed profile payload", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(validTokenInfo({ email: "not-an-email" })));

      await expect(verifyGoogleIdToken("id-token")).rejects.toThrow();
    });

    it("short-circuits e2e tokens only when the e2e mock flag is on", async () => {
      mocks.config.E2E_MOCK_GOOGLE_OAUTH = "true";

      await expect(verifyGoogleIdToken("e2e:qa@example.com:QA Bot")).resolves.toEqual({
        googleId: "e2e-qa@example.com",
        email: "qa@example.com",
        name: "QA Bot",
      });
      expect(fetchMock).not.toHaveBeenCalled();

      mocks.config.E2E_MOCK_GOOGLE_OAUTH = "false";
      fetchMock.mockResolvedValueOnce(jsonResponse({}, false, 400));
      await expect(verifyGoogleIdToken("e2e:qa@example.com:QA Bot")).rejects.toMatchObject({
        code: "INVALID_GOOGLE_TOKEN",
      });
    });
  });

  describe("account linking", () => {
    interface FakeClient {
      query: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    }

    function fakeClient(
      insertImpl: (params: unknown[]) => Promise<{ rows: unknown[] }>,
      takenUsernames: string[] = []
    ): FakeClient {
      return {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          if (sql.includes("INSERT INTO users")) return insertImpl(params ?? []);
          if (sql.includes("username")) {
            return { rows: takenUsernames.map((username) => ({ username })) };
          }
          return { rows: [] };
        }),
        release: vi.fn(),
      };
    }

    function insertCall(client: FakeClient): [string, unknown[]] {
      const call = client.query.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO users"));
      return call as [string, unknown[]];
    }

    it("creates a new user from the Google profile", async () => {
      const client = fakeClient(async (params) => ({
        rows: [{ id: "user-new", email: params[0], google_id: params[1], username: params[3] }],
      }));
      mocks.poolConnect.mockResolvedValue(client);

      const user = await upsertUser({
        email: "player@example.com",
        googleId: "google-123",
        name: "Player One",
        avatarUrl: "https://lh3.googleusercontent.com/a/photo.jpg",
      });

      const [sql, params] = insertCall(client);
      expect(sql).toContain("ON CONFLICT (google_id) DO UPDATE");
      expect(params[0]).toBe("player@example.com");
      expect(params[1]).toBe("google-123");
      expect(params[2]).toBe("Player One");
      expect(params[4]).toBe("https://lh3.googleusercontent.com/a/photo.jpg");
      expect(user.id).toBe("user-new");
      expect(client.query).toHaveBeenCalledWith("COMMIT");
      expect(client.release).toHaveBeenCalled();
    });

    it("links to the existing account for a returning Google user instead of duplicating it", async () => {
      const existing = {
        id: "user-existing",
        email: "new-address@example.com",
        google_id: "google-123",
        username: "original-handle",
      };
      const client = fakeClient(async () => ({ rows: [existing] }));
      mocks.poolConnect.mockResolvedValue(client);

      const user = await upsertUser({
        email: "new-address@example.com",
        googleId: "google-123",
        name: "Player One",
      });

      const [sql] = insertCall(client);
      // Existing rows keep their username and avatar when Google omits one.
      expect(sql).toContain("username = COALESCE(users.username, EXCLUDED.username)");
      expect(sql).toContain("avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url)");
      expect(sql).toContain("SET email = EXCLUDED.email");
      expect(user).toBe(existing);
    });

    it("falls back to the email local-part for the display name", async () => {
      const client = fakeClient(async () => ({ rows: [{ id: "user-new" }] }));
      mocks.poolConnect.mockResolvedValue(client);

      await upsertUser({ email: "nameless@example.com", googleId: "google-456" });

      const [, params] = insertCall(client);
      expect(params[2]).toBe("nameless");
      expect(params[4]).toBeNull();
    });

    it("retries on a unique-violation race and rolls back the failed attempt", async () => {
      const uniqueViolation = Object.assign(new Error("duplicate key"), { code: "23505" });
      const first = fakeClient(async () => {
        throw uniqueViolation;
      });
      const second = fakeClient(async () => ({ rows: [{ id: "user-after-retry" }] }));
      mocks.poolConnect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

      const user = await upsertUser({ email: "race@example.com", googleId: "google-789" });

      expect(first.query).toHaveBeenCalledWith("ROLLBACK");
      expect(first.release).toHaveBeenCalled();
      expect(user.id).toBe("user-after-retry");
    });

    it("surfaces non-retryable database errors", async () => {
      const client = fakeClient(async () => {
        throw new Error("connection terminated");
      });
      mocks.poolConnect.mockResolvedValue(client);

      await expect(upsertUser({ email: "x@example.com", googleId: "google-000" })).rejects.toThrow(
        "connection terminated"
      );
      expect(client.query).toHaveBeenCalledWith("ROLLBACK");
      expect(client.release).toHaveBeenCalled();
    });
  });
});
