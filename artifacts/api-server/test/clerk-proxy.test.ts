import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
} from "../src/middlewares/clerkProxyMiddleware";

const upstream = vi.hoisted(() => ({ target: "" }));
vi.mock("httpxy", async (importOriginal) => {
  const original = await importOriginal<typeof import("httpxy")>();
  return {
    ...original,
    createProxyServer: (
      options: Parameters<typeof original.createProxyServer>[0],
    ) => original.createProxyServer({ ...options, target: upstream.target }),
  };
});

const servers: Server[] = [];
async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
    ),
  );
});

async function proxyApp(mounted = true) {
  const app = express();
  const middleware = clerkProxyMiddleware();
  app.use(mounted ? CLERK_PROXY_PATH : "/", middleware);
  app.use((_req, res) => res.status(418).end("skipped"));
  return listen(createServer(app));
}

function production() {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("CLERK_SECRET_KEY", "synthetic-test-key");
}

describe("Clerk proxy without glob dependencies", () => {
  it.each([true, false])(
    "preserves path, query, body, and proxy headers (mounted=%s)",
    async (mounted) => {
      production();
      let received: Record<string, unknown> = {};
      upstream.target = await listen(
        createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            received = {
              path: req.url,
              method: req.method,
              headers: req.headers,
              body: Buffer.concat(chunks).toString(),
            };
            res.writeHead(201, {
              "set-cookie": ["one=1; HttpOnly", "two=2; Secure"],
            });
            res.write("part one ");
            res.end("part two");
          });
        }),
      );
      const base = await proxyApp(mounted);
      const response = await fetch(
        `${base}${CLERK_PROXY_PATH}/v1/client?test=yes`,
        {
          method: "POST",
          headers: {
            "x-forwarded-host": "app.example.test, internal.example.test",
            "x-forwarded-proto": "https",
            "x-forwarded-for": "192.0.2.10, 192.0.2.20",
            "content-type": "application/json",
          },
          body: '{"test":true}',
        },
      );
      expect(received).toMatchObject({
        path: "/v1/client?test=yes",
        method: "POST",
        body: '{"test":true}',
        headers: {
          host: new URL(upstream.target).host,
          "clerk-proxy-url": `https://app.example.test${CLERK_PROXY_PATH}`,
          "clerk-secret-key": "synthetic-test-key",
          "x-forwarded-for": "192.0.2.10",
        },
      });
      expect(response.status).toBe(201);
      expect(await response.text()).toBe("part one part two");
      expect(response.headers.get("content-length")).toBe("17");
      expect(response.headers.get("transfer-encoding")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([
        "one=1; HttpOnly",
        "two=2; Secure",
      ]);
    },
  );

  it.each([200, 204, 304])(
    "completes bodyless HEAD responses with status %s",
    async (status) => {
      production();
      upstream.target = await listen(
        createServer((_req, res) => {
          res.writeHead(status, { "content-length": "12" });
          res.end();
        }),
      );
      const base = await proxyApp();
      const response = await fetch(`${base}${CLERK_PROXY_PATH}/v1/client`, {
        method: "HEAD",
      });
      expect(response.status).toBe(status);
      expect(await response.text()).toBe("");
      if (status === 204)
        expect(response.headers.get("content-length")).toBeNull();
    },
  );

  it("streams responses with a known length and preserves redirects", async () => {
    production();
    upstream.target = await listen(
      createServer((_req, res) => {
        res.writeHead(302, { location: "/sign-in", "content-length": "2" });
        res.end("ok");
      }),
    );
    const base = await proxyApp();
    const response = await fetch(`${base}${CLERK_PROXY_PATH}/v1/client`, {
      redirect: "manual",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/sign-in");
    expect(await response.text()).toBe("ok");
  });

  it("returns an empty 502 when the upstream connection fails", async () => {
    production();
    // A closed, dynamically allocated port avoids contacting a real service.
    const closed = createServer();
    upstream.target = await listen(closed);
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    servers.splice(servers.indexOf(closed), 1);
    const base = await proxyApp();
    const response = await fetch(`${base}${CLERK_PROXY_PATH}/v1/client`);
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("");
  });

  it.each(["development", "missing-key"])(
    "passes through in %s mode",
    async (mode) => {
      vi.stubEnv(
        "NODE_ENV",
        mode === "development" ? "development" : "production",
      );
      vi.stubEnv(
        "CLERK_SECRET_KEY",
        mode === "development" ? "synthetic-test-key" : "",
      );
      const base = await proxyApp();
      const response = await fetch(`${base}${CLERK_PROXY_PATH}/v1/client`);
      expect(response.status).toBe(418);
      expect(await response.text()).toBe("skipped");
    },
  );
});
