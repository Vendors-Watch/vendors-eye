import express from "express";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import health from "../src/routes/health";
import { setBackgroundWorkerAvailable } from "../src/lib/background-worker-health";

describe("worker-aware API readiness", () => {
  let server: Server;
  let origin: string;
  beforeAll(async () => {
    const app = express();
    app.use("/api", health);
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server port");
    origin = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    setBackgroundWorkerAvailable(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it("returns a non-cacheable 503 during worker downtime and recovers without an API restart", async () => {
    setBackgroundWorkerAvailable(false);
    const unavailable = await fetch(`${origin}/api/healthz`);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("cache-control")).toBe("no-store");
    expect(await unavailable.json()).toEqual({ status: "background-worker-unavailable" });
    setBackgroundWorkerAvailable(true);
    const recovered = await fetch(`${origin}/api/healthz`);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ status: "ok" });
  });
});
