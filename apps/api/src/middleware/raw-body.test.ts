import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import "./authenticate";

function createRawBodyApp() {
  const app = express();
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buf) => {
        if (req.headers["x-webhook-signature"] || req.path.startsWith("/webhooks")) {
          req.rawBody = buf;
        }
      },
    })
  );
  app.post("/webhooks/deposit", (req, res) => {
    res.json({
      hasRawBody: Buffer.isBuffer(req.rawBody),
      rawBody: req.rawBody?.toString("utf8") ?? null,
    });
  });
  app.post("/health", (req, res) => {
    res.json({
      hasRawBody: Buffer.isBuffer(req.rawBody),
      rawBody: req.rawBody?.toString("utf8") ?? null,
    });
  });
  return app;
}

describe("webhook rawBody capture", () => {
  it("populates rawBody for /webhooks/* requests and leaves it undefined elsewhere", async () => {
    const app = createRawBodyApp();
    const payload = { event: "deposit", amount: 10 };

    const webhook = await request(app).post("/webhooks/deposit").send(payload);
    expect(webhook.status).toBe(200);
    expect(webhook.body.hasRawBody).toBe(true);
    expect(webhook.body.rawBody).toBe(JSON.stringify(payload));

    const other = await request(app).post("/health").send(payload);
    expect(other.status).toBe(200);
    expect(other.body.hasRawBody).toBe(false);
    expect(other.body.rawBody).toBeNull();
  });
});
