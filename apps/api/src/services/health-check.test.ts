import { describe, expect, it, vi } from "vitest";
import { checkDependenciesHealth } from "./health-check";

describe("checkDependenciesHealth (#392)", () => {
  it("marks a dependency as error if its check does not settle within the timeout", async () => {
    vi.useFakeTimers();

    const resultPromise = checkDependenciesHealth(
      {
        checkDb: () => new Promise(() => {}), // never settles
        checkRedis: () => Promise.resolve(),
        checkStellar: () => Promise.resolve(),
      },
      50
    );

    await vi.advanceTimersByTimeAsync(50);
    const result = await resultPromise;

    expect(result.db).toBe("error");
    expect(result.status).toBe("degraded");

    vi.useRealTimers();
  });

  it("runs all three probes concurrently rather than sequentially", async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const startedBeforeGateOpened: string[] = [];

    const track = (name: string) => async (): Promise<void> => {
      startedBeforeGateOpened.push(name); // records synchronously, before blocking
      await gate;
    };

    const resultPromise = checkDependenciesHealth({
      checkDb: track("db"),
      checkRedis: track("redis"),
      checkStellar: track("stellar"),
    });

    // Flush pending microtasks so every check has a chance to start.
    await Promise.resolve();
    await Promise.resolve();

    // If probes ran sequentially (await one, then the next), only "db"
    // could have started — checkRedis/checkStellar would still be blocked
    // waiting for checkDb's promise, which is itself stuck on the gate.
    // Seeing all three here proves Promise.all dispatched them together,
    // i.e. wall time is O(1) bounded by the slowest probe, not O(n) summed.
    expect(startedBeforeGateOpened.sort()).toEqual(["db", "redis", "stellar"]);

    openGate();
    const result = await resultPromise;
    expect(result.status).toBe("ok");
  });
});

describe("checkDependenciesHealth dependency checks (#1500)", () => {
  const ok = () => Promise.resolve();
  const fail = (message: string) => () => Promise.reject(new Error(message));

  it("reports every dependency ok and an overall ok status when all checks pass", async () => {
    const checkDb = vi.fn(ok);
    const checkRedis = vi.fn(ok);
    const checkStellar = vi.fn(ok);

    const result = await checkDependenciesHealth({ checkDb, checkRedis, checkStellar });

    expect(result).toEqual({ status: "ok", db: "ok", redis: "ok", stellar: "ok" });
    expect(checkDb).toHaveBeenCalledTimes(1);
    expect(checkRedis).toHaveBeenCalledTimes(1);
    expect(checkStellar).toHaveBeenCalledTimes(1);
  });

  it("flags Postgres as error when the connectivity check rejects", async () => {
    const result = await checkDependenciesHealth({
      checkDb: fail("ECONNREFUSED 127.0.0.1:5432"),
      checkRedis: ok,
      checkStellar: ok,
    });

    expect(result).toEqual({ status: "degraded", db: "error", redis: "ok", stellar: "ok" });
  });

  it("flags Redis as error when the ping rejects", async () => {
    const result = await checkDependenciesHealth({
      checkDb: ok,
      checkRedis: fail("Connection is closed."),
      checkStellar: ok,
    });

    expect(result).toEqual({ status: "degraded", db: "ok", redis: "error", stellar: "ok" });
  });

  it("flags Stellar as error when the Horizon/RPC root request rejects", async () => {
    const result = await checkDependenciesHealth({
      checkDb: ok,
      checkRedis: ok,
      checkStellar: fail("Request failed with status code 503"),
    });

    expect(result).toEqual({ status: "degraded", db: "ok", redis: "ok", stellar: "error" });
  });

  it("treats a synchronous throw inside a check as an error", async () => {
    const result = await checkDependenciesHealth({
      checkDb: ok,
      checkRedis: () => {
        throw new Error("client not initialised");
      },
      checkStellar: ok,
    });

    expect(result.redis).toBe("error");
    expect(result.status).toBe("degraded");
  });

  it("reports each failing dependency independently when several are down", async () => {
    const result = await checkDependenciesHealth({
      checkDb: fail("db down"),
      checkRedis: ok,
      checkStellar: fail("horizon down"),
    });

    expect(result).toEqual({ status: "degraded", db: "error", redis: "ok", stellar: "error" });
  });

  it("returns the aggregated response format with only the documented keys", async () => {
    const result = await checkDependenciesHealth({
      checkDb: ok,
      checkRedis: fail("redis down"),
      checkStellar: ok,
    });

    expect(Object.keys(result).sort()).toEqual(["db", "redis", "status", "stellar"]);
    expect(["ok", "degraded"]).toContain(result.status);
    for (const key of ["db", "redis", "stellar"] as const) {
      expect(["ok", "error"]).toContain(result[key]);
    }
  });

  it("treats a check that resolves with a value (e.g. Redis PONG) as ok", async () => {
    const result = await checkDependenciesHealth({
      checkDb: () => Promise.resolve({ rows: [{ "?column?": 1 }] }),
      checkRedis: () => Promise.resolve("PONG"),
      checkStellar: () => Promise.resolve({ horizon_version: "2.0.0" }),
    });

    expect(result.status).toBe("ok");
  });

  it("uses the default 3s timeout when none is given", async () => {
    vi.useFakeTimers();
    try {
      const resultPromise = checkDependenciesHealth({
        checkDb: ok,
        checkRedis: ok,
        checkStellar: () => new Promise(() => {}),
      });

      await vi.advanceTimersByTimeAsync(2999);
      let settled = false;
      void resultPromise.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;
      expect(result.stellar).toBe("error");
      expect(result.status).toBe("degraded");
    } finally {
      vi.useRealTimers();
    }
  });
});
