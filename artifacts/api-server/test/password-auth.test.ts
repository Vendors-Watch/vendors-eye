import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import pino from "pino";
import pinoHttp from "pino-http";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mailMock = vi.hoisted(() => ({
  sent: [] as Array<Record<string, unknown>>,
}));

vi.mock("@clerk/express", () => ({
  clerkClient: {
    users: {
      getUserList: vi.fn(async () => ({ data: [] })),
    },
  },
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    async proxy(_provider: string, _path: string, request: { body: string }) {
      mailMock.sent.push(JSON.parse(request.body) as Record<string, unknown>);
      return { ok: true, status: 200 };
    }
  },
}));

import {
  db,
  vendorWatchAuthEmailTokensTable,
  vendorWatchPasswordCredentialsTable,
} from "@workspace/db";
import passwordAuthRouter from "../src/routes/password-auth";
import {
  VENDOR_WATCH_SESSION_COOKIE,
  verifyVendorWatchSessionToken,
} from "../src/lib/vendor-watch-auth";

const runId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const email = `password-${runId}@example.test`;
const regularSignupEmail = `password-no-attribution-${runId}@example.test`;
const invalidCampaignEmail = `password-invalid-campaign-${runId}@example.test`;
const originalSessionSecret = process.env.SESSION_SECRET;
const originalAllowedOrigins = process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
let server: Server;
let baseUrl: string;

function responseCookie(response: Response, name: string): string | null {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""];
  return cookies
    .map((cookie) => cookie.split(";", 1)[0]!)
    .find((cookie) => cookie.startsWith(`${name}=`)) ?? null;
}

function tokenFromLastEmail(): string {
  const emailRequest = mailMock.sent.at(-1);
  const text = String(emailRequest?.text ?? "");
  const match = text.match(/#token=([A-Za-z0-9_-]{32,})/);
  if (!match) throw new Error("Auth email did not contain the expected one-time token.");
  return match[1]!;
}

async function post(path: string, body: Record<string, unknown>) {
  return fetch(`${baseUrl}/api${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
    },
    body: JSON.stringify(body),
  });
}

function verificationUrlFromLastEmail(): URL {
  const emailRequest = mailMock.sent.at(-1);
  const text = String(emailRequest?.text ?? "");
  const match = text.match(/https?:\/\/\S+/);
  if (!match) throw new Error("Auth email did not contain the expected verification URL.");
  return new URL(match[0]);
}

beforeAll(async () => {
  process.env.SESSION_SECRET = "password-auth-test-session-secret-at-least-32-characters";

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use(pinoHttp({ logger: pino({ level: "silent" }) }));
  app.use("/api", passwordAuthRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.VENDOR_WATCH_ALLOWED_ORIGINS = baseUrl;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await db.delete(vendorWatchAuthEmailTokensTable).where(
    eq(vendorWatchAuthEmailTokensTable.email, email),
  );
  await db.delete(vendorWatchAuthEmailTokensTable).where(
    eq(vendorWatchAuthEmailTokensTable.email, regularSignupEmail),
  );
  await db.delete(vendorWatchPasswordCredentialsTable).where(
    eq(vendorWatchPasswordCredentialsTable.email, email),
  );
  await db.delete(vendorWatchPasswordCredentialsTable).where(
    eq(vendorWatchPasswordCredentialsTable.email, regularSignupEmail),
  );
  mailMock.sent = [];
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
  if (originalAllowedOrigins === undefined) delete process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
  else process.env.VENDOR_WATCH_ALLOWED_ORIGINS = originalAllowedOrigins;
});

describe("email and password authentication", () => {
  it("requires email verification, consumes reset tokens once, and revokes old sessions", async () => {
    const signup = await post("/auth/password/sign-up", {
      email,
      password: "Correct horse battery 7!",
      returnTo: "/checkout/start?plan=pro&cadence=yearly",
      campaignSource: "producthunt",
      campaign: "november-launch",
      organizationName: "Private Example Organization",
    });
    expect(signup.status).toBe(202);
    expect((await signup.json()).message).toContain("verification link");
    expect(mailMock.sent).toHaveLength(1);
    expect(mailMock.sent[0]?.reply_to).toBe("contact@vendorseye.com");
    expect(mailMock.sent[0]?.html).toContain("Welcome to Vendors Eye");
    expect(mailMock.sent[0]?.html).toContain("Verify email address");
    expect(mailMock.sent[0]?.html).toContain("This verification link expires in 24 hours");
    const verificationUrl = verificationUrlFromLastEmail();
    expect(verificationUrl.searchParams.get("utm_source")).toBe("producthunt");
    expect(verificationUrl.searchParams.get("utm_campaign")).toBe("november-launch");
    expect(verificationUrl.searchParams.get("returnTo")).toBe("/checkout/start?plan=pro&cadence=yearly");
    expect(verificationUrl.href).not.toContain(email);
    expect(verificationUrl.href).not.toContain("Private Example Organization");
    expect(verificationUrl.hash).toMatch(/^#token=/);

    const prematureSignIn = await post("/auth/password/sign-in", {
      email,
      password: "Correct horse battery 7!",
    });
    expect(prematureSignIn.status).toBe(401);

    const verificationToken = tokenFromLastEmail();
    const verify = await post("/auth/password/verify-email", { token: verificationToken });
    expect(verify.status).toBe(200);
    expect((await verify.json()).authenticated).toBe(true);
    const verifiedCookie = responseCookie(verify, VENDOR_WATCH_SESSION_COOKIE);
    expect(verifiedCookie).toBeTruthy();
    const verifiedSession = verifyVendorWatchSessionToken(verifiedCookie!.split("=").slice(1).join("="));
    expect(verifiedSession?.sessionVersion).toBe(0);

    const verificationReplay = await post("/auth/password/verify-email", {
      token: verificationToken,
    });
    expect(verificationReplay.status).toBe(400);

    const signIn = await post("/auth/password/sign-in", {
      email,
      password: "Correct horse battery 7!",
    });
    expect(signIn.status).toBe(200);

    const resetRequest = await post("/auth/password/forgot", { email });
    expect(resetRequest.status).toBe(200);
    expect((await resetRequest.json()).message).toContain("If an account matches");
    expect(mailMock.sent).toHaveLength(2);
    expect(mailMock.sent[1]?.reply_to).toBe("contact@vendorseye.com");
    expect(mailMock.sent[1]?.html).toContain("Reset your password");
    expect(mailMock.sent[1]?.html).toContain("This link expires in 30 minutes");
    const resetToken = tokenFromLastEmail();

    const reset = await post("/auth/password/reset", {
      token: resetToken,
      password: "A different safe password 8!",
    });
    expect(reset.status).toBe(200);
    expect((await reset.json()).message).toContain("Sign in with your new password");

    const credential = await db
      .select()
      .from(vendorWatchPasswordCredentialsTable)
      .where(eq(vendorWatchPasswordCredentialsTable.email, email))
      .limit(1);
    expect(credential[0]?.sessionVersion).toBe(1);

    const oldPassword = await post("/auth/password/sign-in", {
      email,
      password: "Correct horse battery 7!",
    });
    expect(oldPassword.status).toBe(401);
    const newPassword = await post("/auth/password/sign-in", {
      email,
      password: "A different safe password 8!",
    });
    expect(newPassword.status).toBe(200);

    const resetReplay = await post("/auth/password/reset", {
      token: resetToken,
      password: "Another safe password 9!",
    });
    expect(resetReplay.status).toBe(400);
  });

  it("returns the same reset response for an unknown email", async () => {
    const response = await post("/auth/password/forgot", {
      email: `unknown-${runId}@example.test`,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "If an account matches that email, we’ll send a password reset link.",
    });
  });

  it("continues password verification without campaign attribution", async () => {
    const signup = await post("/auth/password/sign-up", {
      email: regularSignupEmail,
      password: "Correct horse battery 7!",
      returnTo: "https://attacker.example/steal",
    });
    expect(signup.status).toBe(202);
    const verificationUrl = verificationUrlFromLastEmail();
    expect(verificationUrl.searchParams.has("utm_source")).toBe(false);
    expect(verificationUrl.searchParams.has("utm_campaign")).toBe(false);
    expect(verificationUrl.searchParams.has("returnTo")).toBe(false);

    const verify = await post("/auth/password/verify-email", {
      token: tokenFromLastEmail(),
    });
    expect(verify.status).toBe(200);
    expect((await verify.json()).authenticated).toBe(true);
  });

  it("rejects free-form campaign values before sending verification email", async () => {
    const emailCountBefore = mailMock.sent.length;
    const signup = await post("/auth/password/sign-up", {
      email: invalidCampaignEmail,
      password: "Correct horse battery 7!",
      campaignSource: "producthunt",
      campaign: "private@example.com",
    });

    expect(signup.status).toBe(400);
    expect(mailMock.sent).toHaveLength(emailCountBefore);
  });

  it("rejects requests from an untrusted origin", async () => {
    const response = await fetch(`${baseUrl}/api/auth/password/sign-in`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://attacker.example",
      },
      body: JSON.stringify({ email, password: "Correct horse battery 7!" }),
    });
    expect(response.status).toBe(403);
  });
});
