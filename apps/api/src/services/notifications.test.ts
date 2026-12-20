import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  sendPushToUser: vi.fn(),
  sendWebPush: vi.fn(),
  isWebPushConfigured: vi.fn(),
}));

vi.mock("../db", () => ({ query: mocks.query, pool: {} }));

vi.mock("../lib/web-push", () => ({
  sendWebPush: mocks.sendWebPush,
  isWebPushConfigured: mocks.isWebPushConfigured,
}));

vi.mock("./push", () => ({
  sendPushToUser: mocks.sendPushToUser,
  removePushSubscription: vi.fn(),
}));

import {
  PUSH_NOTIFICATION_TYPES,
  buildPushMessage,
  dispatchNotification,
  type NotificationType,
} from "./notifications";
import {
  getNotificationPreferences,
  isNotificationCategoryEnabled,
  updateNotificationPreference,
} from "../db/queries/users";

describe("dispatchNotification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockResolvedValue({ rows: [{ id: "notification-1" }] });
    mocks.sendPushToUser.mockResolvedValue({ sent: 1, failed: 0, pruned: 0 });
  });

  it("persists the in-app notification and sends push for payout events", async () => {
    const id = await dispatchNotification({
      userId: "user-1",
      type: "payout_received",
      payload: { amount_usdc: "12.5000000", tx_hash: "abc", challenge_id: "challenge-1" },
    });

    expect(id).toBe("notification-1");
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notifications"), [
      "user-1",
      "payout_received",
      expect.stringContaining('"amount_usdc":"12.5000000"'),
    ]);
    expect(mocks.sendPushToUser).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        title: "Payout received",
        body: "You received 12.5000000 USDC",
        url: "/profile",
        notificationId: "notification-1",
      })
    );
  });

  it("sends push for challenge reminders with a deep link", async () => {
    await dispatchNotification({
      userId: "user-1",
      type: "challenge_reminder",
      payload: {
        challenge_id: "challenge-42",
        brand_name: "Acme",
        lead_time_minutes: 15,
      },
    });

    expect(mocks.sendPushToUser).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        title: "Challenge starting soon",
        body: "Acme starts in 15 minutes — jump in now.",
        url: "/challenge/challenge-42",
        tag: "challenge_reminder:challenge-42",
      })
    );
  });

  it("keeps non-key events in-app only", async () => {
    await dispatchNotification({
      userId: "user-1",
      type: "streak_milestone",
      payload: { milestone: 30 },
    });

    expect(mocks.query).toHaveBeenCalled();
    expect(mocks.sendPushToUser).not.toHaveBeenCalled();
  });

  it("does not send push when the in-app insert fails", async () => {
    mocks.query.mockRejectedValue(new Error("db down"));

    await expect(
      dispatchNotification({
        userId: "user-1",
        type: "payout_received",
        payload: { amount_usdc: "1.0000000" },
      })
    ).resolves.toBeNull();

    expect(mocks.sendPushToUser).not.toHaveBeenCalled();
  });
});

describe("buildPushMessage", () => {
  it("returns null for event types that should not push", () => {
    expect(buildPushMessage("badge_earned", { badge_name: "First win" })).toBeNull();
    expect(buildPushMessage("rank_overtaken", { new_rank: 3 })).toBeNull();
  });

  it("falls back gracefully when payload fields are missing", () => {
    expect(buildPushMessage("payout_received", {})).toMatchObject({
      title: "Payout received",
      body: "You received a USDC payout",
    });
    expect(
      buildPushMessage("challenge_reminder", { challenge_id: "challenge-9", brand_name: "Acme" })
    ).toMatchObject({
      body: "Acme starts soon — jump in now.",
    });
  });
});

describe("notification creation (#1502)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendPushToUser.mockResolvedValue({ sent: 0, failed: 0, pruned: 0 });
  });

  it.each<NotificationType>([
    "payout_received",
    "badge_earned",
    "streak_milestone",
    "rank_overtaken",
    "challenge_reminder",
  ])("persists a %s notification for the user with a JSON payload", async (type) => {
    mocks.query.mockResolvedValue({ rows: [{ id: `id-${type}` }] });
    const payload = { some: "value", nested: { count: 2 } };

    const id = await dispatchNotification({ userId: "user-7", type, payload });

    expect(id).toBe(`id-${type}`);
    const [sql, params] = mocks.query.mock.calls[0];
    expect(sql).toContain("INSERT INTO notifications (user_id, type, payload)");
    expect(sql).toContain("RETURNING id");
    expect(params[0]).toBe("user-7");
    expect(params[1]).toBe(type);
    expect(JSON.parse(params[2])).toEqual(payload);
  });

  it("returns null when the insert returns no row and still pushes without an id", async () => {
    mocks.query.mockResolvedValue({ rows: [] });

    const id = await dispatchNotification({
      userId: "user-1",
      type: "payout_received",
      payload: { amount_usdc: "3.0000000" },
    });

    expect(id).toBeNull();
    expect(mocks.sendPushToUser).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({ notificationId: undefined })
    );
  });

  it("never lets a push failure bubble up to the caller", async () => {
    mocks.query.mockResolvedValue({ rows: [{ id: "notification-1" }] });
    mocks.sendPushToUser.mockRejectedValue(new Error("push service down"));

    await expect(
      dispatchNotification({
        userId: "user-1",
        type: "challenge_reminder",
        payload: { challenge_id: "c-1" },
      })
    ).resolves.toBe("notification-1");
  });

  it("only pushes the key event types", () => {
    expect([...PUSH_NOTIFICATION_TYPES].sort()).toEqual(["challenge_reminder", "payout_received"]);
  });

  it("ignores blank or non-numeric payload values when building push text", () => {
    expect(
      buildPushMessage("challenge_reminder", {
        brand_name: "   ",
        lead_time_minutes: Number.NaN,
      })
    ).toMatchObject({
      body: "A challenge starts soon — jump in now.",
      url: "/challenges",
      tag: "challenge_reminder",
    });
    expect(buildPushMessage("payout_received", { amount_usdc: 5 })).toMatchObject({
      body: "You received a USDC payout",
    });
  });
});

describe("notification preferences (#1502)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("defaults a category to enabled when the user has no stored preference", async () => {
    mocks.query.mockResolvedValue({ rows: [] });

    await expect(isNotificationCategoryEnabled("user-1", "marketing")).resolves.toBe(true);
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("FROM notification_preferences"),
      ["user-1", "marketing"]
    );
  });

  it("respects a category the user has turned off", async () => {
    mocks.query.mockResolvedValue({ rows: [{ enabled: false }] });

    await expect(isNotificationCategoryEnabled("user-1", "marketing")).resolves.toBe(false);
  });

  it("upserts a preference so toggling twice updates the same row", async () => {
    mocks.query.mockResolvedValue({
      rows: [{ user_id: "user-1", category: "payouts", enabled: false }],
    });

    const pref = await updateNotificationPreference("user-1", "payouts", false);

    const [sql, params] = mocks.query.mock.calls[0];
    expect(sql).toContain("ON CONFLICT (user_id, category)");
    expect(sql).toContain("DO UPDATE SET enabled = $3");
    expect(params).toEqual(["user-1", "payouts", false]);
    expect(pref).toMatchObject({ category: "payouts", enabled: false });
  });

  it("lists a user's preferences ordered by category", async () => {
    const rows = [
      { category: "badges", enabled: true },
      { category: "payouts", enabled: false },
    ];
    mocks.query.mockResolvedValue({ rows });

    await expect(getNotificationPreferences("user-1")).resolves.toEqual(rows);
    expect(mocks.query.mock.calls[0][0]).toContain("ORDER BY category ASC");
  });
});

describe("push delivery and token management (#1502)", () => {
  // Exercise the real push service behind dispatchNotification's mock.
  let sendPushToUser: typeof import("./push").sendPushToUser;
  let removePushSubscription: typeof import("./push").removePushSubscription;
  let MAX_PUSH_FAILURES: number;

  const subscription = (overrides: Record<string, unknown> = {}) => ({
    id: "sub-1",
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: "p256dh-key",
    auth: "auth-secret",
    failure_count: 0,
    ...overrides,
  });

  const message = { title: "Payout received", body: "You received 1 USDC" };

  function sqlCalls(fragment: string): unknown[][] {
    return mocks.query.mock.calls.filter(([sql]) => String(sql).includes(fragment));
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    const actual = await vi.importActual<typeof import("./push")>("./push");
    sendPushToUser = actual.sendPushToUser;
    removePushSubscription = actual.removePushSubscription;
    MAX_PUSH_FAILURES = actual.MAX_PUSH_FAILURES;
    mocks.isWebPushConfigured.mockReturnValue(true);
  });

  function mockSubscriptions(rows: unknown[]): void {
    mocks.query.mockImplementation(async (sql: string) =>
      sql.includes("FROM push_subscriptions") ? { rows } : { rows: [] }
    );
  }

  it("only loads devices for users who have push enabled", async () => {
    mockSubscriptions([]);

    const summary = await sendPushToUser("user-1", message);

    expect(summary).toEqual({ sent: 0, failed: 0, pruned: 0 });
    const [sql, params] = sqlCalls("FROM push_subscriptions")[0];
    expect(sql).toContain("u.push_notifications_enabled = TRUE");
    expect(sql).toContain("u.deleted_at IS NULL");
    expect(params).toEqual(["user-1"]);
    expect(mocks.sendWebPush).not.toHaveBeenCalled();
  });

  it("skips delivery entirely when web push is not configured", async () => {
    mocks.isWebPushConfigured.mockReturnValue(false);

    await expect(sendPushToUser("user-1", message)).resolves.toEqual({
      sent: 0,
      failed: 0,
      pruned: 0,
    });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("delivers to each registered token and resets its failure count", async () => {
    mockSubscriptions([subscription(), subscription({ id: "sub-2", endpoint: "https://e/2" })]);
    mocks.sendWebPush.mockResolvedValue({ ok: true, expired: false });

    const summary = await sendPushToUser("user-1", message);

    expect(summary).toEqual({ sent: 2, failed: 0, pruned: 0 });
    expect(mocks.sendWebPush).toHaveBeenCalledWith(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/abc",
        keys: { p256dh: "p256dh-key", auth: "auth-secret" },
      },
      message
    );
    expect(sqlCalls("failure_count = 0")).toHaveLength(2);
  });

  it.each([
    ["expired (404/410)", { ok: false, expired: true, statusCode: 410 }],
    ["invalid keys", { ok: false, expired: false, error: "invalid_subscription" }],
  ])("invalidates a token reported as %s", async (_label, result) => {
    mockSubscriptions([subscription()]);
    mocks.sendWebPush.mockResolvedValue(result);

    const summary = await sendPushToUser("user-1", message);

    expect(summary).toEqual({ sent: 0, failed: 0, pruned: 1 });
    expect(sqlCalls("DELETE FROM push_subscriptions WHERE id = $1")[0][1]).toEqual(["sub-1"]);
  });

  it("records transient failures and prunes after too many in a row", async () => {
    mockSubscriptions([
      subscription({ id: "sub-young", failure_count: 0 }),
      subscription({ id: "sub-old", failure_count: MAX_PUSH_FAILURES - 1 }),
    ]);
    mocks.sendWebPush.mockResolvedValue({ ok: false, expired: false, statusCode: 500 });

    const summary = await sendPushToUser("user-1", message);

    expect(summary).toEqual({ sent: 0, failed: 1, pruned: 1 });
    expect(sqlCalls("SET failure_count = $2")[0][1]).toEqual(["sub-young", 1]);
    expect(sqlCalls("DELETE FROM push_subscriptions WHERE id = $1")[0][1]).toEqual(["sub-old"]);
  });

  it("never throws when the subscription lookup fails", async () => {
    mocks.query.mockRejectedValue(new Error("db down"));

    await expect(sendPushToUser("user-1", message)).resolves.toEqual({
      sent: 0,
      failed: 0,
      pruned: 0,
    });
  });

  it("removes a single device token scoped to its owner", async () => {
    mocks.query.mockResolvedValue({ rows: [{ id: "sub-1" }] });

    await expect(removePushSubscription("user-1", "https://e/1")).resolves.toBe(true);
    const [sql, params] = mocks.query.mock.calls[0];
    expect(sql).toContain("WHERE user_id = $1 AND endpoint = $2");
    expect(params).toEqual(["user-1", "https://e/1"]);
  });

  it("reports false when the token does not belong to the user", async () => {
    mocks.query.mockResolvedValue({ rows: [] });

    await expect(removePushSubscription("user-2", "https://e/1")).resolves.toBe(false);
  });
});
