import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import pino from "pino";
import pinoHttp from "pino-http";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const googleMock = vi.hoisted(() => ({
  state: "",
  nonce: "",
  claims: {} as Record<string, unknown>,
  clerkUsers: [] as Array<{ id: string; emailAddresses: Array<{ emailAddress: string }> }>,
  generateOptions: null as Record<string, unknown> | null,
}));

vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    generateAuthUrl(options: Record<string, unknown>) {
      googleMock.generateOptions = options;
      googleMock.state = String(options.state);
      googleMock.nonce = String(options.nonce);
      const query = new URLSearchParams({
        state: googleMock.state,
        nonce: googleMock.nonce,
      });
      return `https://accounts.google.test/o/oauth2/v2/auth?${query}`;
    }
    async getToken() {
      return { tokens: { id_token: "test-google-id-token" } };
    }
    async verifyIdToken() {
      return { getPayload: () => ({ ...googleMock.claims, nonce: googleMock.nonce }) };
    }
  },
}));

vi.mock("@clerk/express", () => ({
  clerkClient: {
    users: {
      getUserList: vi.fn(async () => ({ data: googleMock.clerkUsers })),
      getUser: vi.fn(async (id: string) => ({ id, emailAddresses: [] })),
    },
  },
}));

import {
  db,
  vendorWatchGoogleIdentitiesTable,
} from "@workspace/db";
import googleAuthRouter from "../src/routes/google-auth";
import { verifyVendorWatchSessionToken } from "../src/lib/vendor-watch-auth";

const runId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const email = `google-${runId}@example.test`;
const linkedEmail = `linked-${runId}@example.test`;
const linkedSubject = `google-sub-${runId}`;
const linkedUserId = `legacy-user-${runId}`;
const originalGoogleClientId = process.env.GOOGLE_CLIENT_ID;
const originalGoogleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
const originalSessionSecret = process.env.SESSION_SECRET;
const originalAllowedOrigins = process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
let server: Server;
let baseUrl: string;

function sessionStateCookie(response: Response): string {
  const setCookie = response.headers.get("set-cookie");
  if (!setCookie) throw new Error("OAuth start did not set its state cookie.");
  return setCookie.split(";", 1)[0]!;
}

async function beginOAuth(returnTo: string) {
  const response = await fetch(
    `${baseUrl}/api/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`,
    { redirect: "manual" },
  );
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toContain("https://accounts.google.test/");
  return { response, stateCookie: sessionStateCookie(response) };
}

async function completeOAuth(
  stateCookie: string,
  claims: Record<string, unknown>,
) {
  googleMock.claims = claims;
  return fetch(
    `${baseUrl}/api/auth/google/callback?code=authorization-code&state=${encodeURIComponent(googleMock.state)}`,
    {
      headers: { cookie: stateCookie },
      redirect: "manual",
    },
  );
}

function responseCookie(response: Response, name: string): string | null {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""];
  return cookies
    .map((cookie) => cookie.split(";", 1)[0]!)
    .find((cookie) => cookie.startsWith(`${name}=`)) ?? null;
}

beforeAll(async () => {
  process.env.GOOGLE_CLIENT_ID = "google-client-id.test";
  process.env.GOOGLE_CLIENT_SECRET = "google-client-secret.test";
  process.env.SESSION_SECRET = "google-auth-test-session-secret-at-least-32-characters";

  const app = express();
  app.set("trust proxy", 1);
  app.use(pinoHttp({ logger: pino({ level: "silent" }) }));
  app.use("/api", googleAuthRouter);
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
  await db.delete(vendorWatchGoogleIdentitiesTable).where(
    and(
      eq(vendorWatchGoogleIdentitiesTable.googleSubject, linkedSubject),
    ),
  );
  await db.delete(vendorWatchGoogleIdentitiesTable).where(
    eq(vendorWatchGoogleIdentitiesTable.verifiedEmail, email),
  );
  if (originalGoogleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
  else process.env.GOOGLE_CLIENT_ID = originalGoogleClientId;
  if (originalGoogleClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
  else process.env.GOOGLE_CLIENT_SECRET = originalGoogleClientSecret;
  if (originalSessionSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSessionSecret;
  if (originalAllowedOrigins === undefined) delete process.env.VENDOR_WATCH_ALLOWED_ORIGINS;
  else process.env.VENDOR_WATCH_ALLOWED_ORIGINS = originalAllowedOrigins;
});

describe("app-managed Google OAuth", () => {
  it("starts Google authorization with an origin-bound callback and state cookie", async () => {
    const { response } = await beginOAuth("/app");
    const location = new URL(response.headers.get("location")!);
    const cookie = response.headers.get("set-cookie") ?? "";

    expect(googleMock.generateOptions).toMatchObject({
      scope: ["openid", "email", "profile"],
      response_type: "code",
      prompt: "select_account",
    });
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/api/auth/google");
    expect(cookie).not.toContain("google-client-secret.test");
  });

  it("links a verified Google identity to the matching legacy account and restores the invite route", async () => {
    googleMock.clerkUsers = [{
      id: linkedUserId,
      emailAddresses: [{ emailAddress: linkedEmail }],
    }];
    const { stateCookie } = await beginOAuth(`/invite#token=${encodeURIComponent(`invite-${runId}`)}`);
    const response = await completeOAuth(stateCookie, {
      sub: linkedSubject,
      email: linkedEmail.toUpperCase(),
      email_verified: true,
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `${baseUrl}/invite#token=invite-${runId}`,
    );
    const sessionCookie = responseCookie(response, "vendor_watch_session");
    expect(sessionCookie).toBeTruthy();
    const token = decodeURIComponent(sessionCookie.slice(sessionCookie.indexOf("=") + 1));
    expect(verifyVendorWatchSessionToken(token)).toMatchObject({
      id: linkedUserId,
      email: linkedEmail,
      authProvider: "google",
    });
    const [identity] = await db.select()
      .from(vendorWatchGoogleIdentitiesTable)
      .where(eq(vendorWatchGoogleIdentitiesTable.googleSubject, linkedSubject))
      .limit(1);
    expect(identity).toMatchObject({ userId: linkedUserId, verifiedEmail: linkedEmail });
  });

  it("rejects an unverified Google address and returns to the same app sign-in route", async () => {
    googleMock.clerkUsers = [];
    const invitationToken = `retry-${runId}`;
    const { stateCookie } = await beginOAuth(`/invite#token=${invitationToken}`);
    const response = await completeOAuth(stateCookie, {
      sub: `unverified-${runId}`,
      email,
      email_verified: false,
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `${baseUrl}/sign-in?error=google_auth_failed#token=${invitationToken}`,
    );
    expect(responseCookie(response, "vendor_watch_session")).toBeNull();
  });
});
