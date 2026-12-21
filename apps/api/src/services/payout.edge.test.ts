import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  getChallengeById: vi.fn(),
  updateChallengeStatus: vi.fn(),
  getLeaderboard: vi.fn(),
  createPayout: vi.fn(),
  updatePayoutStatus: vi.fn(),
  submitBatchPayout: vi.fn(),
  verifySessionHmac: vi.fn().mockReturnValue(true),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  metricsInc: vi.fn(),
  getLicensePayoutTerms: vi.fn(),
}));

vi.mock("../db", () => ({ query: mocks.query }));
vi.mock("../db/queries/challenges", () => ({
  getChallengeById: mocks.getChallengeById,
  updateChallengeStatus: mocks.updateChallengeStatus,
}));
vi.mock("../db/queries/sessions", () => ({
  getLeaderboard: mocks.getLeaderboard,
}));
vi.mock("../db/queries/payouts", () => ({
  createPayout: mocks.createPayout,
  updatePayoutStatus: mocks.updatePayoutStatus,
}));
vi.mock("@brandblitz/stellar", () => ({
  submitBatchPayout: mocks.submitBatchPayout,
  isRetriableStellarError: vi.fn().mockReturnValue(false),
}));
vi.mock("../lib/integrity", () => ({
  verifySessionHmac: mocks.verifySessionHmac,
}));
vi.mock("../lib/logger", () => ({ logger: mocks.logger }));
vi.mock("../lib/metrics", () => ({ metrics: { inc: mocks.metricsInc } }));
vi.mock("../lib/redis", () => ({
  stellarSequenceStore: {
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    incr: vi.fn(),
    setIfAbsent: vi.fn(),
  },
}));
vi.mock("../queues/leaderboard-refresh.queue", () => ({
  enqueueLeaderboardRefresh: vi.fn(),
}));
vi.mock("./referrals", () => ({
  queueReferralBonusForPayout: vi.fn(),
}));
vi.mock("../db/queries/users", () => ({
  incrementUserEarnings: vi.fn(),
}));
vi.mock("../db/queries/challenge-licenses", () => ({
  getLicensePayoutTerms: mocks.getLicensePayoutTerms,
}));

import { processPayout } from "./payout";

function makeSession(i: number, score = 100) {
  return {
    id: `session-${i}`,
    user_id: `user-${i}`,
    challenge_id: "challenge-1",
    total_score: score,
    completed_at: "2026-04-24T10:30:00.000Z",
    integrity_hmac: "valid",
    stellar_address: `GADDR${i}`,
    created_at: "2026-04-24T10:00:00.000Z",
    flagged: false,
    is_practice: false,
  };
}

function stroopsOf(amount: string): bigint {
  const [whole, frac = ""] = amount.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
}

describe("processPayout - batch building edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.HOT_WALLET_SECRET = "STEST";
    process.env.STELLAR_NETWORK = "testnet";

    mocks.query.mockResolvedValue({ rows: [] });
    mocks.getChallengeById.mockResolvedValue({
      id: "challenge-1",
      status: "ended",
      pool_amount_stroops: "1000000000",
      pool_amount_usdc: "100.0000000",
    });
    mocks.getLicensePayoutTerms.mockResolvedValue(null);
    mocks.createPayout.mockImplementation(async ({ userId }) => ({
      id: `payout-${userId}`,
    }));
    mocks.submitBatchPayout.mockResolvedValue([
      { txHash: "tx-test", recipients: [], success: true },
    ]);
  });

  it("builds no transaction and settles the challenge for an empty recipient list", async () => {
    mocks.getLeaderboard.mockResolvedValue([]);

    await processPayout("challenge-1");

    expect(mocks.submitBatchPayout).not.toHaveBeenCalled();
    expect(mocks.updateChallengeStatus).toHaveBeenCalledWith("challenge-1", "settled");
  });

  it("pays the whole pool to a single recipient", async () => {
    mocks.getLeaderboard.mockResolvedValue([makeSession(0)]);

    await processPayout("challenge-1");

    expect(mocks.submitBatchPayout).toHaveBeenCalledTimes(1);
    const recipients = mocks.submitBatchPayout.mock.calls[0][0];
    expect(recipients).toEqual([{ address: "GADDR0", amount: "100.0000000" }]);
  });

  it("keeps all 7 decimal places for a fractional pool amount", async () => {
    mocks.getChallengeById.mockResolvedValue({
      id: "challenge-1",
      status: "ended",
      pool_amount_stroops: "1000000001",
      pool_amount_usdc: "100.0000001",
    });
    mocks.getLeaderboard.mockResolvedValue([makeSession(0)]);

    await processPayout("challenge-1");

    const recipients = mocks.submitBatchPayout.mock.calls[0][0];
    expect(recipients).toEqual([{ address: "GADDR0", amount: "100.0000001" }]);
  });

  it("rounds shares down so a three-way split never exceeds the pool", async () => {
    mocks.getLeaderboard.mockResolvedValue([makeSession(0), makeSession(1), makeSession(2)]);

    await processPayout("challenge-1");

    const recipients = mocks.submitBatchPayout.mock.calls[0][0] as { amount: string }[];
    expect(recipients).toHaveLength(3);
    let total = 0n;
    for (const r of recipients) {
      expect(r.amount).toMatch(/^\d+\.\d{7}$/);
      total += stroopsOf(r.amount);
    }
    expect(total).toBeLessThanOrEqual(1_000_000_000n);
  });

  it("passes exactly 50 recipients to a single batch submission", async () => {
    mocks.getLeaderboard.mockResolvedValue(Array.from({ length: 50 }, (_, i) => makeSession(i)));

    await processPayout("challenge-1");

    expect(mocks.submitBatchPayout).toHaveBeenCalledTimes(1);
    expect(mocks.submitBatchPayout.mock.calls[0][0]).toHaveLength(50);
  });

  it("does not drop recipients beyond 50 (chunking is left to submitBatchPayout)", async () => {
    mocks.getLeaderboard.mockResolvedValue(Array.from({ length: 51 }, (_, i) => makeSession(i)));

    await processPayout("challenge-1");

    expect(mocks.submitBatchPayout).toHaveBeenCalledTimes(1);
    expect(mocks.submitBatchPayout.mock.calls[0][0]).toHaveLength(51);
  });

  it("marks dust payouts as skipped_dust and does not submit them", async () => {
    mocks.getChallengeById.mockResolvedValue({
      id: "challenge-1",
      status: "ended",
      pool_amount_stroops: "2",
      pool_amount_usdc: "0.0000002",
    });
    mocks.getLeaderboard.mockResolvedValue([
      makeSession(0, 100),
      makeSession(1, 1),
    ]);

    await processPayout("challenge-1");

    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("'skipped_dust'"),
      ["challenge-1", "user-1", "GADDR1", "0"]
    );
    expect(mocks.updatePayoutStatus).not.toHaveBeenCalledWith(
      "payout-user-1",
      "skipped_dust",
      undefined,
      "amount below MIN_TRANSFERABLE"
    );
    expect(mocks.submitBatchPayout).toHaveBeenCalledTimes(1);
    const recipients = mocks.submitBatchPayout.mock.calls[0][0] as { address: string }[];
    expect(recipients.map((r) => r.address)).toEqual(["GADDR0"]);
  });
});
