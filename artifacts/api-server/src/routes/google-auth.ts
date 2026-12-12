import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { clerkClient } from "@clerk/express";
import { eq } from "drizzle-orm";
import { Router, type IRouter, type Request, type Response } from "express";
import {
  db,
  vendorWatchPasswordCredentialsTable,
  vendorWatchGoogleIdentitiesTable,
} from "@workspace/db";
import {
  createVendorWatchSessionToken,
  getVendorWatchAllowedOrigins,
  readVendorWatchCookie,
  VENDOR_WATCH_SESSION_COOKIE,
} from "../lib/vendor-watch-auth";

const router: IRouter = Router();
const stateCookieName = "vendors_eye_google_oauth_state";
const stateTtlMs = 10 * 60 * 1000;
const sessionTtlMs = 8 * 60 * 60 * 1000;
const googleOAuthScopes = ["openid", "email", "profile"];

type GoogleIdentity = {
  subject: string;
  email: string;
};

type OAuthState = {
  state: string;
  nonce: string;
  origin: string;
  returnTo: string;
  expiresAt: number;
};

function getGoogleCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function cookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: request.secure,
    path: "/api/auth/google",
    maxAge: stateTtlMs,
  };
}

function clearStateCookie(response: Response, request: Request): void {
  response.clearCookie(stateCookieName, {
    httpOnly: true,
    sameSite: "lax",
    secure: request.secure,
    path: "/api/auth/google",
  });
}

function sessionCookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: request.secure,
    path: "/api",
    maxAge: sessionTtlMs,
  };
}

function currentAllowedOrigin(request: Request): string | null {
  const host = request.get("host");
  if (!host) return null;
  const origin = `${request.protocol}://${host}`;
  return getVendorWatchAllowedOrigins().has(origin) ? origin : null;
}

function safeReturnTo(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.startsWith("/api/auth/google") ||
    value.includes("\\")
  ) {
    return "/";
  }
  try {
    const parsed = new URL(value, "https://vendorseye.invalid");
    if (parsed.origin !== "https://vendorseye.invalid") return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function encodeState(value: OAuthState): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeState(value: string | undefined): OAuthState | null {
  if (!value || value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const state = parsed as Record<string, unknown>;
    if (
      typeof state.state !== "string" ||
      typeof state.nonce !== "string" ||
      typeof state.origin !== "string" ||
      typeof state.returnTo !== "string" ||
      typeof state.expiresAt !== "number" ||
      !Number.isSafeInteger(state.expiresAt)
    ) return null;
    return {
      state: state.state,
      nonce: state.nonce,
      origin: state.origin,
      returnTo: safeReturnTo(state.returnTo),
      expiresAt: state.expiresAt,
    };
  } catch {
    return null;
  }
}

function getOAuthClient(clientId: string, clientSecret: string, redirectUri: string) {
  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

async function findExistingClerkUserId(email: string): Promise<string | null> {
  const response = await clerkClient.users.getUserList({
    emailAddress: [email],
    limit: 20,
  });
  const matchingUsers = response.data.filter((user) =>
    user.emailAddresses.some((address) =>
      address.emailAddress.trim().toLowerCase() === email,
    ),
  );
  if (matchingUsers.length > 1) {
    throw new Error("GOOGLE_ACCOUNT_LINK_AMBIGUOUS");
  }
  return matchingUsers[0]?.id ?? null;
}

export async function resolveGoogleAccount(identity: GoogleIdentity): Promise<string> {
  const [existing] = await db
    .select()
    .from(vendorWatchGoogleIdentitiesTable)
    .where(eq(vendorWatchGoogleIdentitiesTable.googleSubject, identity.subject))
    .limit(1);
  if (existing) {
    await db
      .update(vendorWatchGoogleIdentitiesTable)
      .set({ verifiedEmail: identity.email, updatedAt: new Date() })
      .where(eq(vendorWatchGoogleIdentitiesTable.googleSubject, identity.subject));
    return existing.userId;
  }

  const [emailOwner] = await db
    .select()
    .from(vendorWatchGoogleIdentitiesTable)
    .where(eq(vendorWatchGoogleIdentitiesTable.verifiedEmail, identity.email))
    .limit(1);
  if (emailOwner) {
    throw new Error("GOOGLE_ACCOUNT_LINK_CONFLICT");
  }

  // Google has verified this exact email, so attach it to an existing verified
  // password account before falling back to the legacy Clerk identity lookup.
  const [passwordOwner] = await db
    .select()
    .from(vendorWatchPasswordCredentialsTable)
    .where(eq(vendorWatchPasswordCredentialsTable.email, identity.email))
    .limit(1);
  if (passwordOwner) {
    await db
      .update(vendorWatchPasswordCredentialsTable)
      .set({
        emailVerifiedAt: passwordOwner.emailVerifiedAt ?? new Date(),
        updatedAt: new Date(),
      })
      .where(eq(vendorWatchPasswordCredentialsTable.userId, passwordOwner.userId));
  }

  // Matching a single legacy Clerk identity preserves existing workspace IDs
  // without trusting display names.
  const existingUserId = passwordOwner?.userId
    ?? await findExistingClerkUserId(identity.email);
  const userId = existingUserId ?? `google:${identity.subject}`;
  await db
    .insert(vendorWatchGoogleIdentitiesTable)
    .values({
      googleSubject: identity.subject,
      userId,
      verifiedEmail: identity.email,
    })
    .onConflictDoNothing({ target: vendorWatchGoogleIdentitiesTable.googleSubject });
  const [linked] = await db
    .select()
    .from(vendorWatchGoogleIdentitiesTable)
    .where(eq(vendorWatchGoogleIdentitiesTable.googleSubject, identity.subject))
    .limit(1);
  if (!linked) throw new Error("GOOGLE_ACCOUNT_LINK_FAILED");
  return linked.userId;
}

function authFailureRedirect(origin: string, returnTo?: string): string {
  const destination = new URL(safeReturnTo(returnTo), origin);
  const marker = destination.pathname.match(/\/(?:app|invite|sign-in|sign-up)(?:\/|$)/);
  const appBase = marker ? destination.pathname.slice(0, marker.index) : "";
  const signUp = /\/sign-up(?:\/|$)/.test(destination.pathname);
  const route = `${appBase}/${signUp ? "sign-up" : "sign-in"}?error=google_auth_failed`;
  const invitationToken = destination.pathname.endsWith("/invite")
    ? new URLSearchParams(destination.hash.slice(1)).get("token")
    : null;
  return `${origin}${route}${invitationToken ? `#token=${encodeURIComponent(invitationToken)}` : ""}`;
}

function fail(response: Response, request: Request, origin?: string, returnTo?: string): void {
  clearStateCookie(response, request);
  response.set("Cache-Control", "no-store");
  response.redirect(origin ? authFailureRedirect(origin, returnTo) : "/");
}

router.get("/auth/google/start", (request, response): void => {
  const credentials = getGoogleCredentials();
  const origin = currentAllowedOrigin(request);
  if (!credentials || !origin) {
    response.status(!credentials ? 503 : 403).json({
      error: !credentials
        ? "Google sign-in is not configured."
        : "This application origin is not authorized for sign-in.",
    });
    return;
  }
  const redirectUri = `${origin}/api/auth/google/callback`;
  const state: OAuthState = {
    state: crypto.randomBytes(32).toString("base64url"),
    nonce: crypto.randomBytes(32).toString("base64url"),
    origin,
    returnTo: safeReturnTo(request.query.returnTo),
    expiresAt: Date.now() + stateTtlMs,
  };
  const oauthClient = getOAuthClient(credentials.clientId, credentials.clientSecret, redirectUri);
  response.cookie(stateCookieName, encodeState(state), cookieOptions(request));
  response.set("Cache-Control", "no-store");
  response.redirect(oauthClient.generateAuthUrl({
    access_type: "online",
    prompt: "select_account",
    response_type: "code",
    scope: googleOAuthScopes,
    state: state.state,
    nonce: state.nonce,
  }));
});

router.get("/auth/google/callback", async (request, response): Promise<void> => {
  const oauthState = decodeState(readVendorWatchCookie(request, stateCookieName) ?? undefined);
  const code = typeof request.query.code === "string" ? request.query.code : "";
  const receivedState = typeof request.query.state === "string" ? request.query.state : "";
  const origin = oauthState?.origin;
  clearStateCookie(response, request);
  response.set("Cache-Control", "no-store");
  if (
    !oauthState ||
    oauthState.expiresAt <= Date.now() ||
    !receivedState ||
    Buffer.byteLength(oauthState.state) !== Buffer.byteLength(receivedState) ||
    !crypto.timingSafeEqual(Buffer.from(oauthState.state), Buffer.from(receivedState)) ||
    !getVendorWatchAllowedOrigins().has(oauthState.origin) ||
    !code
  ) {
    fail(response, request, origin, oauthState?.returnTo);
    return;
  }

  const credentials = getGoogleCredentials();
  if (!credentials) {
    fail(response, request, origin, oauthState.returnTo);
    return;
  }
  const redirectUri = `${oauthState.origin}/api/auth/google/callback`;
  try {
    const oauthClient = getOAuthClient(
      credentials.clientId,
      credentials.clientSecret,
      redirectUri,
    );
    const { tokens } = await oauthClient.getToken(code);
    if (!tokens.id_token) {
      fail(response, request, origin, oauthState.returnTo);
      return;
    }
    const ticket = await oauthClient.verifyIdToken({
      idToken: tokens.id_token,
      audience: credentials.clientId,
    });
    const payload = ticket.getPayload();
    const email = payload?.email?.trim().toLowerCase();
    if (
      !payload?.sub ||
      !email ||
      payload.email_verified !== true ||
      payload.nonce !== oauthState.nonce
    ) {
      fail(response, request, origin, oauthState.returnTo);
      return;
    }
    const userId = await resolveGoogleAccount({ subject: payload.sub, email });
    const sessionToken = createVendorWatchSessionToken({
      id: userId,
      role: "member",
      email,
      authProvider: "google",
    });
    response.cookie(
      VENDOR_WATCH_SESSION_COOKIE,
      sessionToken,
      sessionCookieOptions(request),
    );
    response.redirect(`${oauthState.origin}${oauthState.returnTo}`);
  } catch (error) {
    request.log.warn({ err: error }, "Google sign-in could not be completed");
    fail(response, request, origin, oauthState.returnTo);
  }
});

export default router;
