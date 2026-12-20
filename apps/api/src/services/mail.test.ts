import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock("../db/index", () => ({ query: mocks.query, pool: {} }));
vi.mock("../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  HttpMailTransport,
  MailDeliveryError,
  MailNotConfiguredError,
  getMailTransport,
  setMailTransport,
  type MailMessage,
  type MailTransport,
} from "./mail";
import { processBrandDigests, renderDigestText, type BrandDigestData } from "../jobs/brand-digest";

const MAIL_ENV_KEYS = ["MAIL_API_URL", "MAIL_API_KEY", "MAIL_FROM"] as const;

const message: MailMessage = {
  to: "brand@example.com",
  subject: "Welcome to BrandBlitz",
  text: "Hello there",
};

function okResponse(status = 202): Response {
  return { ok: true, status } as Response;
}

function errorResponse(status: number): Response {
  return { ok: false, status } as Response;
}

describe("mail service", () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    vi.clearAllMocks();
    savedEnv = Object.fromEntries(MAIL_ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of MAIL_ENV_KEYS) delete process.env[key];
    setMailTransport(null);
  });

  afterEach(() => {
    for (const key of MAIL_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    setMailTransport(null);
  });

  describe("template rendering", () => {
    const digest: BrandDigestData = {
      brandId: "brand-1",
      brandName: "Acme Coffee",
      email: "owner@acme.test",
      activeChallenges: 3,
      totalPlays: 120,
      completionRate: 87.5,
      totalSpendUsdc: "450.0000000",
    };

    it("interpolates every digest variable into the email body", () => {
      const text = renderDigestText(digest, "weekly");

      expect(text).toContain("Hi Acme Coffee,");
      expect(text).toContain("Here is your weekly BrandBlitz performance digest.");
      expect(text).toContain("Active challenges: 3");
      expect(text).toContain("Total plays: 120");
      expect(text).toContain("Completion rate: 87.5%");
      expect(text).toContain("Total spend (USDC): 450.0000000");
    });

    it("includes the top challenge line only when one exists", () => {
      expect(renderDigestText(digest, "daily")).not.toContain("Top challenge");

      const withTop = renderDigestText(
        { ...digest, topPerformingChallenge: { name: "Logo Sprint", plays: 64 } },
        "daily"
      );
      expect(withTop).toContain("Top challenge: Logo Sprint (64 plays)");
    });
  });

  describe("HttpMailTransport", () => {
    it("posts the message as JSON with bearer auth and the configured sender", async () => {
      const fetchMock = vi.fn().mockResolvedValue(okResponse());
      const transport = new HttpMailTransport(
        "https://mail.example.com/send",
        "secret-key",
        "no-reply@brandblitz.test",
        fetchMock as unknown as typeof fetch
      );

      await transport.send(message);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://mail.example.com/send");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer secret-key",
      });
      expect(JSON.parse(init.body)).toEqual({
        from: "no-reply@brandblitz.test",
        to: "brand@example.com",
        subject: "Welcome to BrandBlitz",
        text: "Hello there",
      });
    });

    it("resolves only when the provider accepts the message", async () => {
      const transport = new HttpMailTransport(
        "https://mail.example.com/send",
        "key",
        "from@test",
        vi.fn().mockResolvedValue(okResponse(200)) as unknown as typeof fetch
      );

      await expect(transport.send(message)).resolves.toBeUndefined();
    });

    it.each([400, 401, 429, 500, 503])(
      "rejects with MailDeliveryError carrying HTTP %i when the provider refuses",
      async (status) => {
        const transport = new HttpMailTransport(
          "https://mail.example.com/send",
          "key",
          "from@test",
          vi.fn().mockResolvedValue(errorResponse(status)) as unknown as typeof fetch
        );

        const error = await transport.send(message).catch((err: unknown) => err);

        expect(error).toBeInstanceOf(MailDeliveryError);
        expect((error as MailDeliveryError).status).toBe(status);
        expect((error as MailDeliveryError).message).toContain(`HTTP ${status}`);
      }
    );

    it("propagates network errors instead of reporting delivery", async () => {
      const transport = new HttpMailTransport(
        "https://mail.example.com/send",
        "key",
        "from@test",
        vi.fn().mockRejectedValue(new TypeError("fetch failed")) as unknown as typeof fetch
      );

      await expect(transport.send(message)).rejects.toThrow("fetch failed");
    });
  });

  describe("getMailTransport / setMailTransport", () => {
    it("throws MailNotConfiguredError when any mail env var is missing", () => {
      expect(() => getMailTransport()).toThrow(MailNotConfiguredError);

      process.env.MAIL_API_URL = "https://mail.example.com/send";
      process.env.MAIL_API_KEY = "key";
      expect(() => getMailTransport()).toThrow(MailNotConfiguredError);
    });

    it("builds an HttpMailTransport from the environment", () => {
      process.env.MAIL_API_URL = "https://mail.example.com/send";
      process.env.MAIL_API_KEY = "key";
      process.env.MAIL_FROM = "no-reply@brandblitz.test";

      expect(getMailTransport()).toBeInstanceOf(HttpMailTransport);
    });

    it("uses an injected mock transport and resets back to env config", async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      const mockTransport: MailTransport = { send };

      setMailTransport(mockTransport);
      expect(getMailTransport()).toBe(mockTransport);
      await getMailTransport().send(message);
      expect(send).toHaveBeenCalledWith(message);

      setMailTransport(null);
      expect(() => getMailTransport()).toThrow(MailNotConfiguredError);
    });
  });

  describe("delivery tracking and retry (brand digest)", () => {
    const digestRow = {
      brand_id: "brand-1",
      brand_name: "Acme Coffee",
      email: "owner@acme.test",
      active_challenges: 2,
      total_plays: 10,
      completed_plays: 5,
      total_spend_usdc: "100.0000000",
      top_challenge_name: null,
      top_challenge_plays: null,
    };

    function mockDigestQueries(): void {
      mocks.query.mockImplementation(async (sql: string) => {
        if (sql.includes("FROM brand_digest_preferences") && !sql.includes("UPDATE")) {
          return { rows: [{ brand_id: "brand-1", frequency: "weekly" }] };
        }
        if (sql.includes("UPDATE brand_digest_preferences")) {
          return { rows: [] };
        }
        return { rows: [digestRow] };
      });
    }

    function markSentCalls(): unknown[][] {
      return mocks.query.mock.calls.filter(([sql]) =>
        String(sql).includes("UPDATE brand_digest_preferences")
      );
    }

    it("records last_sent_at only after the transport accepts the message", async () => {
      mockDigestQueries();
      const send = vi.fn().mockResolvedValue(undefined);
      setMailTransport({ send });

      const result = await processBrandDigests("weekly");

      expect(result).toEqual({ processed: 1, sent: 1, errors: 0 });
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "owner@acme.test",
          subject: "Your weekly BrandBlitz Performance Digest",
        })
      );
      expect(markSentCalls()).toHaveLength(1);
      expect(markSentCalls()[0][1]).toEqual(["brand-1"]);
    });

    it("leaves the digest unsent on a transient failure and delivers it on the next run", async () => {
      mockDigestQueries();
      const send = vi
        .fn()
        .mockRejectedValueOnce(new MailDeliveryError(503))
        .mockResolvedValueOnce(undefined);
      setMailTransport({ send });

      const first = await processBrandDigests("weekly");
      expect(first).toEqual({ processed: 1, sent: 0, errors: 1 });
      expect(markSentCalls()).toHaveLength(0);

      const retry = await processBrandDigests("weekly");
      expect(retry).toEqual({ processed: 1, sent: 1, errors: 0 });
      expect(send).toHaveBeenCalledTimes(2);
      expect(markSentCalls()).toHaveLength(1);
    });

    it("does not mark as sent when mail is not configured", async () => {
      mockDigestQueries();

      const result = await processBrandDigests("weekly");

      expect(result).toEqual({ processed: 1, sent: 0, errors: 1 });
      expect(markSentCalls()).toHaveLength(0);
    });
  });
});
