import type { Page } from "@playwright/test";
import { createHmac } from "node:crypto";

type ClerkUser = {
  id: string;
  email_addresses?: Array<{
    email_address: string;
    verification?: { status?: string | null } | null;
  }>;
  public_metadata?: Record<string, unknown>;
};

type ClerkSignInToken = {
  token?: string;
};

export type ClerkE2ERole =
  | "allowed"
  | "rejected"
  | "onboarding"
  | "expired"
  | "admin"
  | "member"
  | "invitation"
  | "invitation-mismatch";

const clerkApiBase = "https://api.clerk.com/v1";
const e2eMetadataKey = "vendor_watch_e2e";

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}. See test/e2e/README.md.`);
  return value;
}

function clerkHeaders(): HeadersInit {
  return {
    Authorization: `Bearer ${requiredEnv("CLERK_SECRET_KEY")}`,
    "Content-Type": "application/json",
  };
}

async function clerkRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${clerkApiBase}${path}`, {
    ...init,
    headers: {
      ...clerkHeaders(),
      ...init?.headers,
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `Clerk API ${init?.method ?? "GET"} ${path} failed (${response.status}): ${body.slice(0, 500)}`,
    );
  }
  return body ? (JSON.parse(body) as T) : (undefined as T);
}

export async function findClerkUser(email: string): Promise<ClerkUser> {
  const query = new URLSearchParams({ limit: "20" });
  query.append("email_address[]", email);
  const users = await clerkRequest<ClerkUser[]>(`/users?${query.toString()}`);
  const matches = users.filter((candidate) =>
    candidate.email_addresses?.some(
      (address) => address.email_address.toLowerCase() === email.toLowerCase(),
    ),
  );
  if (matches.length === 0) {
    throw new Error(`No Clerk test identity was found for ${email}.`);
  }
  if (matches.length > 1) {
    throw new Error(`More than one Clerk identity was found for ${email}.`);
  }
  return matches[0];
}

export function assertClerkE2EIdentity(
  user: ClerkUser,
  email: string,
  role: ClerkE2ERole,
): void {
  const metadata = user.public_metadata?.[e2eMetadataKey];
  if (metadata !== true && metadata !== role) {
    throw new Error(
      `Refusing to modify ${email}: its Clerk public metadata must include ${e2eMetadataKey}: true (or the role "${role}").`,
    );
  }
}

export function assertClerkE2EEmailIsUnverified(
  user: ClerkUser,
  email: string,
): void {
  const address = user.email_addresses?.find(
    (candidate) =>
      candidate.email_address.toLowerCase() === email.toLowerCase(),
  );
  if (!address || address.verification?.status !== "unverified") {
    throw new Error(
      `Refusing to run the invitation verification journey: ${email} must be an unverified Clerk email address. Replace this controlled identity after a successful run.`,
    );
  }
}

export async function createClerkSignInUrl(
  email: string,
  expiresInSeconds = 3600,
): Promise<string> {
  const user = await findClerkUser(email);
  const token = await clerkRequest<ClerkSignInToken>("/sign_in_tokens", {
    method: "POST",
    body: JSON.stringify({
      user_id: user.id,
      expires_in_seconds: expiresInSeconds,
    }),
  });
  if (!token.token) {
    throw new Error(
      "Clerk did not return a sign-in token for the test identity.",
    );
  }
  const signInUrl = new URL(
    "/sign-in",
    requiredEnv("VENDOR_WATCH_E2E_BASE_URL"),
  );
  signInUrl.searchParams.set("__clerk_ticket", token.token);
  return signInUrl.toString();
}

export async function signInAs(
  page: Page,
  email: string,
  identityName: string,
): Promise<void> {
  const user = await findClerkUser(email);
  assertClerkE2EIdentity(user, email, identityName.toLowerCase().replaceAll("_", "-"));
  const sessionSecret = requiredEnv("SESSION_SECRET");
  const now = Math.floor(Date.now() / 1000);
  const encodedPayload = Buffer.from(JSON.stringify({
    aud: "vendor-watch",
    iat: now,
    exp: identityName.toUpperCase() === "EXPIRED" ? now - 60 : now + 8 * 60 * 60,
    role: "member",
    sub: user.id,
  }), "utf8").toString("base64url");
  const signature = createHmac("sha256", sessionSecret)
    .update(encodedPayload)
    .digest("base64url");
  const baseUrl = new URL(requiredEnv("VENDOR_WATCH_E2E_BASE_URL"));
  await page.context().addCookies([{
    name: "vendor_watch_session",
    value: `${encodedPayload}.${signature}`,
    domain: baseUrl.hostname,
    path: "/api",
    httpOnly: true,
    secure: baseUrl.protocol === "https:",
    sameSite: "Lax",
  }]);
  await page.goto(new URL("/app", baseUrl).toString(), { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle").catch(() => undefined);
}

export async function revokeClerkUserSessions(
  identity: string | Pick<ClerkUser, "id">,
): Promise<void> {
  const userId =
    typeof identity === "string"
      ? (await findClerkUser(identity)).id
      : identity.id;
  const sessions = await clerkRequest<Array<{ id: string; status: string }>>(
    `/sessions?user_id=${encodeURIComponent(userId)}`,
  );
  const activeSessions = sessions.filter(
    (session) => session.status === "active",
  );
  await Promise.all(
    activeSessions.map((session) =>
      clerkRequest(`/sessions/${encodeURIComponent(session.id)}/revoke`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    ),
  );
}

export function previewPath(pathname: string): string {
  const base = requiredEnv("VENDOR_WATCH_E2E_BASE_URL");
  return new URL(pathname, base).toString();
}
