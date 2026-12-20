import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  redis: {
    get: vi.fn(),
    incr: vi.fn(),
    expire: vi.fn(),
    ttl: vi.fn(),
    del: vi.fn(),
  },
  query: vi.fn(),
  createFraudFlag: vi.fn(),
  createCheck: vi.fn(),
}));

vi.mock("twilio", () => ({
  default: vi.fn(() => ({
    verify: {
      v2: {
        services: vi.fn(() => ({
          verifications: { create: vi.fn() },
          verificationChecks: { create: mocks.createCheck },
        })),
      },
    },
  })),
}));
vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(async (code: string) => `hashed:${code}`),
    compare: vi.fn(async (code: string, hash: string) => hash === `hashed:${code}`),
  },
}));
vi.mock("../lib/redis", () => ({ redis: mocks.redis }));
vi.mock("../db/index", () => ({ query: mocks.query }));
vi.mock("../db/queries/fraud-flags", () => ({ createFraudFlag: mocks.createFraudFlag }));

import {
  OTP_LENGTH,
  OTP_MAX_ATTEMPTS,
  OTP_WINDOW_SECONDS,
  generateOtpCode,
  hashPhoneNumber,
  verifyOtp,
  verifyOtpWithBruteForceProtection,
} from "./phone";

describe("phone service - OTP", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PHONE_HASH_SALT = "unit-test-phone-salt";
  });

  describe("generateOtpCode", () => {
    it("always produces a 6-digit numeric code", () => {
      expect(OTP_LENGTH).toBe(6);
      for (let i = 0; i < 200; i++) {
        expect(generateOtpCode()).toMatch(/^\d{6}$/);
      }
    });

    it("never produces a code with a leading zero at the lower bound", () => {
      const spy = vi.spyOn(Math, "random").mockReturnValue(0);
      expect(generateOtpCode()).toBe("100000");
      spy.mockRestore();
    });

    it("produces 999999 at the upper bound", () => {
      const spy = vi.spyOn(Math, "random").mockReturnValue(0.9999999999);
      expect(generateOtpCode()).toBe("999999");
      spy.mockRestore();
    });
  });

  describe("verifyOtp", () => {
    it("returns true for a matching, unexpired code and clears the stored hash", async () => {
      mocks.query
        .mockResolvedValueOnce({
          rows: [
            {
              otp_hash: "hashed:123456",
              otp_expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      await expect(verifyOtp("user-1", "123456")).resolves.toBe(true);

      const clearSql = String(mocks.query.mock.calls[1][0]);
      expect(clearSql).toContain("otp_hash = NULL");
    });

    it("returns false for an expired code without checking attempts", async () => {
      mocks.query.mockResolvedValueOnce({
        rows: [
          {
            otp_hash: "hashed:123456",
            otp_expires_at: new Date(Date.now() - 1_000).toISOString(),
          },
        ],
      });

      await expect(verifyOtp("user-1", "123456")).resolves.toBe(false);
      expect(mocks.redis.incr).not.toHaveBeenCalled();
      expect(mocks.query).toHaveBeenCalledTimes(1);
    });

    it("returns false when no OTP is stored", async () => {
      mocks.query.mockResolvedValueOnce({ rows: [{ otp_hash: null, otp_expires_at: null }] });

      await expect(verifyOtp("user-1", "123456")).resolves.toBe(false);
    });

    it("counts a wrong code and sets the TTL on the first failure", async () => {
      mocks.query.mockResolvedValueOnce({
        rows: [
          {
            otp_hash: "hashed:123456",
            otp_expires_at: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      });
      mocks.redis.incr.mockResolvedValue(1);

      await expect(verifyOtp("user-1", "000000")).resolves.toBe(false);

      expect(mocks.redis.incr).toHaveBeenCalledWith("otp_user_attempts:user-1");
      expect(mocks.redis.expire).toHaveBeenCalledWith(
        "otp_user_attempts:user-1",
        OTP_WINDOW_SECONDS
      );
      expect(mocks.createFraudFlag).not.toHaveBeenCalled();
    });

    it("flags the account after the maximum number of failed attempts", async () => {
      mocks.query.mockResolvedValueOnce({
        rows: [
          {
            otp_hash: "hashed:123456",
            otp_expires_at: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      });
      mocks.redis.incr.mockResolvedValue(OTP_MAX_ATTEMPTS);

      await expect(verifyOtp("user-1", "000000")).resolves.toBe(false);

      expect(mocks.createFraudFlag).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "user-1", flagType: "otp_brute_force" })
      );
    });
  });

  describe("verifyOtpWithBruteForceProtection", () => {
    it("rejects with 429 and a Retry-After value once the limit is reached", async () => {
      mocks.redis.get.mockResolvedValue(String(OTP_MAX_ATTEMPTS));
      mocks.redis.ttl.mockResolvedValue(1234);

      await expect(
        verifyOtpWithBruteForceProtection("+15551234567", "123456")
      ).rejects.toMatchObject({ statusCode: 429, retryAfter: 1234 });
      expect(mocks.createCheck).not.toHaveBeenCalled();
    });

    it("falls back to the full window when the lockout key has no TTL", async () => {
      mocks.redis.get.mockResolvedValue(String(OTP_MAX_ATTEMPTS));
      mocks.redis.ttl.mockResolvedValue(-1);

      await expect(
        verifyOtpWithBruteForceProtection("+15551234567", "123456")
      ).rejects.toMatchObject({ retryAfter: OTP_WINDOW_SECONDS });
    });

    it("keys the attempt counter on the normalized phone number", async () => {
      mocks.redis.get.mockResolvedValue(null);
      mocks.createCheck.mockResolvedValue({ status: "pending" });
      mocks.redis.incr.mockResolvedValue(1);

      await expect(
        verifyOtpWithBruteForceProtection("+1 (555) 123-4567", "000000")
      ).rejects.toMatchObject({ statusCode: 400 });

      expect(mocks.redis.get).toHaveBeenCalledWith("otp_attempts:+15551234567");
      expect(mocks.redis.incr).toHaveBeenCalledWith("otp_attempts:+15551234567");
      expect(mocks.redis.expire).toHaveBeenCalledWith(
        "otp_attempts:+15551234567",
        OTP_WINDOW_SECONDS
      );
    });

    it("clears the counter after a successful verification", async () => {
      mocks.redis.get.mockResolvedValue("2");
      mocks.createCheck.mockResolvedValue({ status: "approved" });

      await expect(
        verifyOtpWithBruteForceProtection("+15551234567", "123456")
      ).resolves.toBeUndefined();

      expect(mocks.redis.del).toHaveBeenCalledWith("otp_attempts:+15551234567");
    });
  });

  describe("hashPhoneNumber", () => {
    it("is a 64-char hex digest that does not contain the phone number", () => {
      const hash = hashPhoneNumber("+15551234567");
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hash).not.toContain("5551234567");
    });

    it("differs between phone numbers and between salts", () => {
      const a = hashPhoneNumber("+15551234567");
      const b = hashPhoneNumber("+15551234568");
      expect(a).not.toBe(b);

      process.env.PHONE_HASH_SALT = "another-salt";
      expect(hashPhoneNumber("+15551234567")).not.toBe(a);
    });
  });
});
