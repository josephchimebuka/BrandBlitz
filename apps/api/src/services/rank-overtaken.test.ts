import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  redisGet: vi.fn(),
  redisSet: vi.fn(),
  dispatchNotification: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock("../db", () => ({ query: mocks.query }));
vi.mock("../lib/redis", () => ({
  redis: { get: mocks.redisGet, set: mocks.redisSet },
}));
vi.mock("../lib/logger", () => ({ logger: { warn: mocks.loggerWarn } }));
vi.mock("./notifications", () => ({ dispatchNotification: mocks.dispatchNotification }));

import { notifyOvertakenParticipants } from "./rank-overtaken";

const CHALLENGE_ID = "challenge-1";
const CHALLENGE_NAME = "Brand Blitz Cup";
const NEW_USER = "user-new";

type OvertakenRow = { user_id: string; total_score: number; rank: number | null };

/** Routes the two queries the service runs: overtaken rows, then the leader count. */
function mockQueries(overtaken: OvertakenRow[], leaderCount: number | null = 1) {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes("COUNT(*)")) {
      return { rows: leaderCount === null ? [] : [{ cnt: leaderCount }] };
    }
    return { rows: overtaken };
  });
}

function overtakenSql(): [string, unknown[]] {
  const call = mocks.query.mock.calls.find(([sql]) => !String(sql).includes("COUNT(*)"));
  if (!call) throw new Error("overtaken query was not run");
  return call as [string, unknown[]];
}

describe("notifyOvertakenParticipants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
    mocks.redisSet.mockResolvedValue("OK");
    mocks.dispatchNotification.mockResolvedValue("notif-1");
  });

  describe("overtake detection", () => {
    it("notifies a participant whose score was surpassed", async () => {
      mockQueries([{ user_id: "user-a", total_score: 200, rank: 1 }], 1);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      expect(mocks.dispatchNotification).toHaveBeenCalledTimes(1);
      expect(mocks.dispatchNotification).toHaveBeenCalledWith({
        userId: "user-a",
        type: "rank_overtaken",
        payload: {
          challenge_id: CHALLENGE_ID,
          challenge_name: CHALLENGE_NAME,
          new_rank: 2,
        },
      });
    });

    it("looks up only completed, unflagged, non-practice sessions of other users", async () => {
      mockQueries([]);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      const [sql, params] = overtakenSql();
      expect(params).toEqual([CHALLENGE_ID, NEW_USER, 300]);
      expect(sql).toContain("gs.user_id != $2");
      expect(sql).toContain("gs.status = 'completed'");
      expect(sql).toContain("gs.flagged = FALSE");
      expect(sql).toContain("gs.is_practice = FALSE");
      expect(sql).toContain("ORDER BY gs.total_score DESC");
    });

    it("never notifies the user who just submitted", async () => {
      mockQueries([{ user_id: "user-a", total_score: 100, rank: 2 }], 1);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      const notified = mocks.dispatchNotification.mock.calls.map(([input]) => input.userId);
      expect(notified).not.toContain(NEW_USER);
    });
  });

  describe("equal scores", () => {
    it("treats only strictly lower scores as overtaken, so a tie is not an overtake", async () => {
      mockQueries([]);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      const [sql] = overtakenSql();
      expect(sql).toContain("gs.total_score < $3");
      expect(sql).not.toContain("gs.total_score <= $3");
    });

    it("sends nothing and skips the leader count when no one scored below the new score", async () => {
      // e.g. the only other participant tied at 300, which the strict `<` filter excludes
      mockQueries([]);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      expect(mocks.query).toHaveBeenCalledTimes(1);
      expect(mocks.dispatchNotification).not.toHaveBeenCalled();
      expect(mocks.redisSet).not.toHaveBeenCalled();
    });

    it("counts tied sessions among the leaders when ranking the overtaken players", async () => {
      // Two sessions at >= 300 (the new one and a tie), so the first overtaken player is 3rd.
      mockQueries([{ user_id: "user-a", total_score: 250, rank: 2 }], 2);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      const countCall = mocks.query.mock.calls.find(([sql]) => String(sql).includes("COUNT(*)"));
      expect(countCall?.[0]).toContain("total_score >= $2");
      expect(countCall?.[1]).toEqual([CHALLENGE_ID, 300]);
      expect(mocks.dispatchNotification.mock.calls[0][0].payload.new_rank).toBe(3);
    });
  });

  describe("notification generation", () => {
    it("sets a 3-minute throttle key after a notification is stored", async () => {
      mockQueries([{ user_id: "user-a", total_score: 200, rank: 1 }], 1);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      expect(mocks.redisGet).toHaveBeenCalledWith(`notif:rank_overtaken:user-a:${CHALLENGE_ID}`);
      expect(mocks.redisSet).toHaveBeenCalledWith(
        `notif:rank_overtaken:user-a:${CHALLENGE_ID}`,
        "1",
        "EX",
        180
      );
    });

    it("skips a participant who was already notified within the throttle window", async () => {
      mockQueries([{ user_id: "user-a", total_score: 200, rank: 1 }], 1);
      mocks.redisGet.mockResolvedValue("1");

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      expect(mocks.dispatchNotification).not.toHaveBeenCalled();
      expect(mocks.redisSet).not.toHaveBeenCalled();
    });

    it("does not set the throttle when the notification insert fails, so it can retry later", async () => {
      mockQueries([{ user_id: "user-a", total_score: 200, rank: 1 }], 1);
      mocks.dispatchNotification.mockResolvedValue(null);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      expect(mocks.dispatchNotification).toHaveBeenCalledTimes(1);
      expect(mocks.redisSet).not.toHaveBeenCalled();
    });

    it("falls back to a leader count of 1 when the count query returns no row", async () => {
      mockQueries([{ user_id: "user-a", total_score: 200, rank: 1 }], null);

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      expect(mocks.dispatchNotification.mock.calls[0][0].payload.new_rank).toBe(2);
    });
  });

  describe("batch detection", () => {
    it("notifies every overtaken player with their own resulting rank", async () => {
      mockQueries(
        [
          { user_id: "user-a", total_score: 250, rank: 1 },
          { user_id: "user-b", total_score: 200, rank: 2 },
          { user_id: "user-c", total_score: 150, rank: 3 },
        ],
        1
      );

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      const sent = mocks.dispatchNotification.mock.calls.map(([input]) => [
        input.userId,
        input.payload.new_rank,
      ]);
      expect(sent).toEqual([
        ["user-a", 2],
        ["user-b", 3],
        ["user-c", 4],
      ]);
      expect(mocks.redisSet).toHaveBeenCalledTimes(3);
    });

    it("throttles players individually and still notifies the rest", async () => {
      mockQueries(
        [
          { user_id: "user-a", total_score: 250, rank: 1 },
          { user_id: "user-b", total_score: 200, rank: 2 },
          { user_id: "user-c", total_score: 150, rank: 3 },
        ],
        1
      );
      mocks.redisGet.mockImplementation(async (key: string) =>
        key.includes(":user-b:") ? "1" : null
      );

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      const sent = mocks.dispatchNotification.mock.calls.map(([input]) => [
        input.userId,
        input.payload.new_rank,
      ]);
      // user-b is skipped but keeps its slot, so user-c's rank is unaffected
      expect(sent).toEqual([
        ["user-a", 2],
        ["user-c", 4],
      ]);
    });

    it("keeps notifying later players when one insert fails", async () => {
      mockQueries(
        [
          { user_id: "user-a", total_score: 250, rank: 1 },
          { user_id: "user-b", total_score: 200, rank: 2 },
        ],
        1
      );
      mocks.dispatchNotification.mockResolvedValueOnce(null).mockResolvedValueOnce("notif-2");

      await notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME);

      expect(mocks.dispatchNotification).toHaveBeenCalledTimes(2);
      expect(mocks.redisSet).toHaveBeenCalledTimes(1);
      expect(mocks.redisSet).toHaveBeenCalledWith(
        `notif:rank_overtaken:user-b:${CHALLENGE_ID}`,
        "1",
        "EX",
        180
      );
    });
  });

  describe("failure handling", () => {
    it("never throws when the database query fails, and logs a warning", async () => {
      mocks.query.mockRejectedValue(new Error("db down"));

      await expect(
        notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME)
      ).resolves.toBeUndefined();

      expect(mocks.loggerWarn).toHaveBeenCalledWith("notifyOvertakenParticipants error", {
        err: expect.any(Error),
      });
      expect(mocks.dispatchNotification).not.toHaveBeenCalled();
    });

    it("never throws when Redis fails during the throttle check", async () => {
      mockQueries([{ user_id: "user-a", total_score: 200, rank: 1 }], 1);
      mocks.redisGet.mockRejectedValue(new Error("redis down"));

      await expect(
        notifyOvertakenParticipants(NEW_USER, CHALLENGE_ID, 300, CHALLENGE_NAME)
      ).resolves.toBeUndefined();

      expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
      expect(mocks.dispatchNotification).not.toHaveBeenCalled();
    });
  });
});
