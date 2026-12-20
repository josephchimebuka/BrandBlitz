import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  sendWebPush: vi.fn(),
  isWebPushConfigured: vi.fn(),
}));

vi.mock("../db", () => ({ query: mocks.query }));
vi.mock("../lib/web-push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/web-push")>()),
  isWebPushConfigured: mocks.isWebPushConfigured,
  sendWebPush: mocks.sendWebPush,
}));

import { removePushSubscription, sendPushToUser } from "./push";
import * as webPush from "../lib/web-push";

const message = { title: "Payout received", body: "You received 5 USDC", url: "/profile" };

function row(id: string, failure_count = 0) {
  return {
    id,
    endpoint: `https://push.example.com/${id}`,
    p256dh: "p256dh-key",
    auth: "auth-key",
    failure_count,
  };
}

describe("push subscription storage", () => {
  beforeEach(() => vi.clearAllMocks());

  it("removes a subscription by user and endpoint and reports success", async () => {
    mocks.query.mockResolvedValue({ rows: [{ id: "sub-1" }] });

    await expect(removePushSubscription("user-1", "https://push.example.com/sub-1")).resolves.toBe(
      true
    );

    const [sql, params] = mocks.query.mock.calls[0];
    expect(String(sql)).toContain("DELETE FROM push_subscriptions");
    expect(params).toEqual(["user-1", "https://push.example.com/sub-1"]);
  });

  it("reports false when the endpoint was not subscribed", async () => {
    mocks.query.mockResolvedValue({ rows: [] });

    await expect(removePushSubscription("user-1", "https://push.example.com/none")).resolves.toBe(
      false
    );
  });
});

describe("sendPushToUser - mixed delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isWebPushConfigured.mockReturnValue(true);
    mocks.query.mockImplementation(async (sql: string) =>
      String(sql).includes("FROM push_subscriptions ps")
        ? { rows: [row("ok"), row("gone"), row("flaky")] }
        : { rows: [] }
    );
    mocks.sendWebPush.mockImplementation(async (sub: { endpoint: string }) => {
      if (sub.endpoint.endsWith("/ok")) return { ok: true, expired: false, statusCode: 201 };
      if (sub.endpoint.endsWith("/gone")) return { ok: false, expired: true, statusCode: 410 };
      return { ok: false, expired: false, error: "network_error" };
    });
  });

  it("sends to every subscribed device and summarises each outcome", async () => {
    const summary = await sendPushToUser("user-1", message);

    expect(mocks.sendWebPush).toHaveBeenCalledTimes(3);
    expect(mocks.sendWebPush.mock.calls[0][0]).toEqual({
      endpoint: "https://push.example.com/ok",
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    });
    expect(summary).toEqual({ sent: 1, failed: 1, pruned: 1 });
  });
});

describe("sendWebPush", () => {
  const realFetch = globalThis.fetch;
  let credentials: webPush.VapidCredentials;
  let keys: { p256dh: string; auth: string };

  beforeEach(() => {
    vi.clearAllMocks();
    const vapid = crypto.createECDH("prime256v1");
    vapid.generateKeys();
    credentials = {
      publicKey: webPush.base64UrlEncode(vapid.getPublicKey()),
      privateKey: webPush.base64UrlEncode(vapid.getPrivateKey()),
      subject: "mailto:push@brandblitz.app",
    };
    const subscriber = crypto.createECDH("prime256v1");
    subscriber.generateKeys();
    keys = {
      p256dh: webPush.base64UrlEncode(subscriber.getPublicKey()),
      auth: webPush.base64UrlEncode(crypto.randomBytes(16)),
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // The mocked module replaces sendWebPush, so call the real implementation.
  async function realSend(...args: Parameters<typeof webPush.sendWebPush>) {
    const actual = await vi.importActual<typeof import("../lib/web-push")>("../lib/web-push");
    return actual.sendWebPush(...args);
  }

  it("POSTs an encrypted payload with VAPID authorization and a TTL", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201 });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await realSend(
      { endpoint: "https://push.example.com/abc", keys },
      message,
      { credentials, ttlSeconds: 60 }
    );

    expect(result).toEqual({ ok: true, expired: false, statusCode: 201 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://push.example.com/abc");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(init.headers.TTL).toBe("60");
    expect(init.headers.Authorization).toMatch(/^vapid t=.+\..+\..+, k=/);
    expect(init.headers.Authorization).toContain(`k=${credentials.publicKey}`);
  });

  it("marks 410 Gone responses as expired", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 410 }) as unknown as typeof fetch;

    const result = await realSend({ endpoint: "https://push.example.com/abc", keys }, message, {
      credentials,
    });

    expect(result).toMatchObject({ ok: false, expired: true, statusCode: 410 });
  });

  it("does not call the network for an unsafe endpoint", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await realSend({ endpoint: "https://127.0.0.1/abc", keys }, message, {
      credentials,
    });

    expect(result).toMatchObject({ ok: false, error: "invalid_subscription" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects oversized payloads before encrypting", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await realSend(
      { endpoint: "https://push.example.com/abc", keys },
      { title: "t", body: "x".repeat(4000) },
      { credentials }
    );

    expect(result).toMatchObject({ ok: false, error: "payload_too_large" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports network failures without throwing", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("boom")) as unknown as typeof fetch;

    const result = await realSend({ endpoint: "https://push.example.com/abc", keys }, message, {
      credentials,
    });

    expect(result).toMatchObject({ ok: false, expired: false, error: "network_error" });
  });
});
