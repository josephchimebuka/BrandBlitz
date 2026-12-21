import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock("../index", () => ({
  pool: { connect: vi.fn() },
  query: mocks.query,
}));

import { recordRoundScore } from "./sessions";

describe("recordRoundScore", () => {
  it("rejects invalid round before reaching the DB", async () => {
    await expect(recordRoundScore("session-1", 999 as 1, 10, "A", 500)).rejects.toThrow(
      "Invalid round"
    );
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
