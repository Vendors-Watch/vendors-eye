import { createServer, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import pinoHttp from "pino-http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const connectorMocks = vi.hoisted(() => ({
  proxy: vi.fn(async () => new Response(JSON.stringify({ id: "resend-message" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })),
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = connectorMocks.proxy;
  },
}));

import enterpriseInquiriesRouter from "../src/routes/enterprise-inquiries";
import { logger } from "../src/lib/logger";

let server: Server;
let baseUrl: string;
let contactUrl: string;
let testClientIp = 0;

beforeAll(async () => {
  const app = express();
  app.set("trust proxy", 1);
  app.use(pinoHttp({ logger }));
  app.use(express.json());
  app.use("/api", enterpriseInquiriesRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/api/enterprise-inquiries`;
  contactUrl = `http://127.0.0.1:${address.port}/api/contact-messages`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  vi.unstubAllEnvs();
});

beforeEach(() => {
  testClientIp += 1;
  vi.stubEnv("VENDOR_EYE_OPERATOR_EMAIL", "abdelaziz-slimani@outlook.com");
  connectorMocks.proxy.mockClear();
  connectorMocks.proxy.mockImplementation(async () => new Response(
    JSON.stringify({ id: "resend-message" }),
    { status: 200, headers: { "content-type": "application/json" } },
  ));
});

function requestHeaders(): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-forwarded-for": `198.51.100.${testClientIp}`,
  };
}

const validInquiry = (email: string) => ({
  name: "Jordan Lee",
  email,
  organization: "Example Labs",
  teamSize: "51-200",
  providerInterests: "OpenAI, Anthropic",
  timeline: "This quarter",
  requirements: "We need a shared view of provider changes and an enterprise security review.",
});

describe("public enterprise inquiry submission", () => {
  it("validates, emails, and accepts an inquiry without storing payment or lead data", async () => {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify(validInquiry(`jordan-${Date.now()}@example.com`)),
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true });
    expect(connectorMocks.proxy).toHaveBeenCalledOnce();
    const [, , options] = connectorMocks.proxy.mock.calls[0]!;
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      to: ["abdelaziz-slimani@outlook.com"],
      subject: "Enterprise inquiry from Example Labs",
      reply_to: expect.stringMatching(/^jordan-.*@example\.com$/),
    });
    expect(payload.text).toContain("OpenAI, Anthropic");
    expect(payload.text).toContain("security review");
  });

  it("sends public contact messages to the SaaS operator and sets the sender as reply-to", async () => {
    const email = `contact-${Date.now()}@example.com`;
    const response = await fetch(contactUrl, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({
        name: "Jordan Lee",
        email,
        subject: "Question about workspace access",
        message: "Could you help me understand how to set up a workspace?",
      }),
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true });
    expect(connectorMocks.proxy).toHaveBeenCalledOnce();
    const [, , options] = connectorMocks.proxy.mock.calls[0]!;
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      to: ["abdelaziz-slimani@outlook.com"],
      subject: "Vendors Eye contact: Question about workspace access",
      reply_to: email,
    });
    expect(payload.text).toContain("Could you help me understand");
  });

  it("rejects invalid contact messages without sending email", async () => {
    const response = await fetch(contactUrl, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({
        name: "Jordan",
        email: "not-an-email",
        subject: "",
        message: "short",
      }),
    });

    expect(response.status).toBe(400);
    expect(connectorMocks.proxy).not.toHaveBeenCalled();
  });

  it("rejects incomplete input without sending email", async () => {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ ...validInquiry("missing@example.com"), requirements: "short" }),
    });

    expect(response.status).toBe(400);
    expect(connectorMocks.proxy).not.toHaveBeenCalled();
  });

  it("silently accepts honeypot submissions without forwarding them", async () => {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({
        ...validInquiry(`bot-${Date.now()}@example.com`),
        website: "spam link",
      }),
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true });
    expect(connectorMocks.proxy).not.toHaveBeenCalled();
  });

  it("returns a helpful delivery error if Resend rejects the inquiry", async () => {
    connectorMocks.proxy.mockResolvedValueOnce(new Response("sender not verified", { status: 403 }));

    const response = await fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validInquiry(`failed-${Date.now()}@example.com`)),
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("contact@vendorseye.com"),
    });
  });

  it("limits repeated inquiries from the same email", async () => {
    const email = `limited-${Date.now()}@example.com`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await fetch(baseUrl, {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify(validInquiry(email)),
      });
      statuses.push(response.status);
    }

    expect(statuses).toEqual([202, 202, 202, 429]);
    expect(connectorMocks.proxy).toHaveBeenCalledTimes(3);
  });

  it("limits rotating sender addresses across both public forms by client IP", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await fetch(contactUrl, {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify({
          name: "Jordan Lee",
          email: `rotating-${testClientIp}-${attempt}@example.com`,
          subject: "Question about workspace access",
          message: "Could you help me understand how to set up a workspace?",
        }),
      });
      statuses.push(response.status);
    }

    const sixthResponse = await fetch(baseUrl, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify(validInquiry(`rotating-${testClientIp}-sixth@example.com`)),
    });
    statuses.push(sixthResponse.status);

    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
    expect(connectorMocks.proxy).toHaveBeenCalledTimes(5);
  });
});
