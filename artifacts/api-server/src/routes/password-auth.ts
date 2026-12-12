import crypto from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { clerkClient } from "@clerk/express";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { and, eq, gt, isNull } from "drizzle-orm";
import {
  AuthActionResponse,
  AuthSession,
  ResetPasswordBody,
  RequestPasswordResetBody,
  SignInWithPasswordBody,
  SignUpWithPasswordBody,
  VerifyPasswordEmailBody,
} from "@workspace/api-zod";
import {
  db,
  vendorWatchAuthEmailTokensTable,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchPasswordCredentialsTable,
} from "@workspace/db";
import {
  createVendorWatchSessionToken,
  getVendorWatchAllowedOrigins,
  isVendorWatchOriginAllowed,
  VENDOR_WATCH_SESSION_COOKIE,
} from "../lib/vendor-watch-auth";
import { renderVendorWatchTransactionalEmail } from "../lib/vendor-watch-transactional-email-templates";

const router: IRouter = Router();
const connectors = new ReplitConnectors();
const PASSWORD_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
const PASSWORD_RESET_HOURLY_LIMIT = 5;

function safeSameOriginReturnPath(value: unknown, origin: string): string | null {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\")
  ) return null;
  try {
    const url = new URL(value, origin);
    return url.origin === origin ? `${url.pathname}${url.search}${url.hash}` : null;
  } catch {
    return null;
  }
}
const PASSWORD_SCRYPT_N = 1 << 15;
const PASSWORD_SCRYPT_R = 8;
const PASSWORD_SCRYPT_P = 1;
const PASSWORD_SCRYPT_KEY_BYTES = 64;
const PASSWORD_SCRYPT_MAXMEM = 64 * 1024 * 1024;
const DEFAULT_EMAIL_FROM = "Vendors Eye <onboarding@resend.dev>";
const signInLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
const signUpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
const resetRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

function requireAllowedOrigin(request: Request, response: Response): boolean {
  if (isVendorWatchOriginAllowed(request)) return true;
  response.status(403).json({ error: "This request origin is not authorized." });
  return false;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function getCurrentAllowedOrigin(request: Request): string | null {
  const host = request.get("host");
  if (!host) return null;
  const origin = `${request.protocol}://${host}`;
  return getVendorWatchAllowedOrigins().has(origin) ? origin : null;
}

function sessionCookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: request.secure,
    path: "/api",
    maxAge: PASSWORD_SESSION_TTL_MS,
  };
}

function setNoStore(response: Response): void {
  response.set("Cache-Control", "no-store");
}

async function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      PASSWORD_SCRYPT_KEY_BYTES,
      {
        N: PASSWORD_SCRYPT_N,
        r: PASSWORD_SCRYPT_R,
        p: PASSWORD_SCRYPT_P,
        maxmem: PASSWORD_SCRYPT_MAXMEM,
      },
      (error, derived) => {
        if (error) reject(error);
        else resolve(derived);
      },
    );
  });
}

export async function hashVendorWatchPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await derivePassword(password, salt);
  return [
    "scrypt",
    PASSWORD_SCRYPT_N,
    PASSWORD_SCRYPT_R,
    PASSWORD_SCRYPT_P,
    salt.toString("base64url"),
    hash.toString("base64url"),
  ].join("$");
}

const DUMMY_PASSWORD_HASH = hashVendorWatchPassword(
  crypto.randomBytes(32).toString("hex"),
);

export async function verifyVendorWatchPassword(
  password: string,
  encodedHash: string,
): Promise<boolean> {
  const [algorithm, nText, rText, pText, saltText, hashText, ...extra] = encodedHash.split("$");
  if (
    algorithm !== "scrypt" ||
    nText !== String(PASSWORD_SCRYPT_N) ||
    rText !== String(PASSWORD_SCRYPT_R) ||
    pText !== String(PASSWORD_SCRYPT_P) ||
    !saltText ||
    !hashText ||
    extra.length > 0
  ) return false;
  try {
    const salt = Buffer.from(saltText, "base64url");
    const expected = Buffer.from(hashText, "base64url");
    if (salt.length !== 16 || expected.length !== PASSWORD_SCRYPT_KEY_BYTES) return false;
    const actual = await derivePassword(password, salt);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function hashActionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function sendAuthEmail(input: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<void> {
  const response = await connectors.proxy("resend", "/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM,
      reply_to: "contact@vendorseye.com",
      to: [input.to],
      subject: input.subject,
      text: input.text,
      html: input.html,
    }),
  });
  if (!response.ok) {
    throw new Error(`AUTH_EMAIL_DELIVERY_FAILED_${response.status}`);
  }
}

async function issueEmailToken(input: {
  userId: string;
  email: string;
  purpose: "verify_email" | "password_reset";
  ttlMs: number;
}): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashActionToken(token);
  const now = new Date();
  await db
    .update(vendorWatchAuthEmailTokensTable)
    .set({ consumedAt: now })
    .where(and(
      eq(vendorWatchAuthEmailTokensTable.userId, input.userId),
      eq(vendorWatchAuthEmailTokensTable.purpose, input.purpose),
      isNull(vendorWatchAuthEmailTokensTable.consumedAt),
    ));
  await db.insert(vendorWatchAuthEmailTokensTable).values({
    tokenHash,
    userId: input.userId,
    email: input.email,
    purpose: input.purpose,
    expiresAt: new Date(now.getTime() + input.ttlMs),
  });
  return token;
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
    throw new Error("LEGACY_ACCOUNT_LINK_AMBIGUOUS");
  }
  return matchingUsers[0]?.id ?? null;
}

function createSessionResponse(request: Request, response: Response, input: {
  userId: string;
  email: string;
  sessionVersion: number;
}) {
  const sessionToken = createVendorWatchSessionToken({
    id: input.userId,
    role: "member",
    email: input.email,
    authProvider: "password",
    sessionVersion: input.sessionVersion,
  });
  response.cookie(
    VENDOR_WATCH_SESSION_COOKIE,
    sessionToken,
    sessionCookieOptions(request),
  );
  return AuthSession.parse({
    authenticated: true,
    workspaceAccessRevoked: false,
    user: {
      id: input.userId,
      role: "member",
      status: "active",
      email: input.email,
      authProvider: "password",
    },
  });
}

async function recentEmailTokenCount(email: string, purpose: "verify_email" | "password_reset") {
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const rows = await db
    .select({ tokenHash: vendorWatchAuthEmailTokensTable.tokenHash })
    .from(vendorWatchAuthEmailTokensTable)
    .where(and(
      eq(vendorWatchAuthEmailTokensTable.email, email),
      eq(vendorWatchAuthEmailTokensTable.purpose, purpose),
      gt(vendorWatchAuthEmailTokensTable.createdAt, since),
    ))
    .limit(PASSWORD_RESET_HOURLY_LIMIT);
  return rows.length;
}

function genericResetResponse() {
  return AuthActionResponse.parse({
    message: "If an account matches that email, we’ll send a password reset link.",
  });
}

router.post("/auth/password/sign-up", signUpLimiter, async (request, response): Promise<void> => {
  setNoStore(response);
  if (!requireAllowedOrigin(request, response)) return;
  const parsed = SignUpWithPasswordBody.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Enter a valid email and a password with at least 12 characters." });
    return;
  }
  const email = normalizeEmail(parsed.data.email);
  const existingRows = await db
    .select()
    .from(vendorWatchPasswordCredentialsTable)
    .where(eq(vendorWatchPasswordCredentialsTable.email, email))
    .limit(1);
  let credential = existingRows[0];
  if (!credential) {
    const [googleIdentity] = await db
      .select({ userId: vendorWatchGoogleIdentitiesTable.userId })
      .from(vendorWatchGoogleIdentitiesTable)
      .where(eq(vendorWatchGoogleIdentitiesTable.verifiedEmail, email))
      .limit(1);
    let legacyUserId: string | null = null;
    if (!googleIdentity) {
      try {
        legacyUserId = await findExistingClerkUserId(email);
      } catch (error) {
        request.log.error({ err: error }, "Legacy account lookup failed during password registration");
        response.status(503).json({ error: "Account registration is temporarily unavailable." });
        return;
      }
    }
    const userId = googleIdentity?.userId
      ?? legacyUserId
      ?? `password:${crypto.randomUUID()}`;
    const passwordHash = await hashVendorWatchPassword(parsed.data.password);
    try {
      const [created] = await db
        .insert(vendorWatchPasswordCredentialsTable)
        .values({ userId, email, passwordHash })
        .onConflictDoNothing()
        .returning();
      credential = created;
    } catch (error) {
      request.log.warn({ err: error }, "Password account registration could not be completed");
      response.status(503).json({ error: "Account registration is temporarily unavailable." });
      return;
    }
    if (!credential) {
      const [raced] = await db
        .select()
        .from(vendorWatchPasswordCredentialsTable)
        .where(eq(vendorWatchPasswordCredentialsTable.email, email))
        .limit(1);
      credential = raced;
    }
  }

  if (!credential || credential.emailVerifiedAt) {
    response.status(202).json(AuthActionResponse.parse({
      message: "If this email can be registered, we’ll send a verification link.",
    }));
    return;
  }
  if (await recentEmailTokenCount(email, "verify_email") >= PASSWORD_RESET_HOURLY_LIMIT) {
    response.status(202).json(AuthActionResponse.parse({
      message: "If this email can be registered, we’ll send a verification link.",
    }));
    return;
  }
  const origin = getCurrentAllowedOrigin(request);
  if (!origin) {
    response.status(403).json({ error: "This application origin is not authorized." });
    return;
  }
  try {
    const token = await issueEmailToken({
      userId: credential.userId,
      email,
      purpose: "verify_email",
      ttlMs: EMAIL_VERIFY_TTL_MS,
    });
    const verificationParams = new URLSearchParams();
    if (parsed.data.campaignSource === "producthunt") {
      verificationParams.set("utm_source", "producthunt");
      if (parsed.data.campaign) verificationParams.set("utm_campaign", parsed.data.campaign);
    }
    const returnTo = safeSameOriginReturnPath(parsed.data.returnTo, origin);
    if (returnTo) verificationParams.set("returnTo", returnTo);
    const attributionQuery = verificationParams.size > 0 ? `?${verificationParams.toString()}` : "";
    const verifyUrl = `${origin}/verify-email${attributionQuery}#token=${encodeURIComponent(token)}`;
    const renderedEmail = renderVendorWatchTransactionalEmail({
      subject: "Verify your Vendors Eye email",
      preheader: "Confirm your email address to finish setting up your Vendors Eye account.",
      heading: "Welcome to Vendors Eye",
      introduction: "Confirm your email address to finish creating your account and start monitoring the providers your team relies on.",
      actionLabel: "Verify email address",
      actionUrl: verifyUrl,
      details: ["This verification link expires in 24 hours. If you did not create a Vendors Eye account, you can ignore this email."],
    });
    await sendAuthEmail({
      to: email,
      subject: renderedEmail.subject,
      text: renderedEmail.text,
      html: renderedEmail.html,
    });
  } catch (error) {
    request.log.error({ err: error }, "Password account verification email could not be sent");
    response.status(503).json({ error: "The verification email could not be sent. Please try again." });
    return;
  }
  response.status(202).json(AuthActionResponse.parse({
    message: "If this email can be registered, we’ll send a verification link.",
  }));
});

router.post("/auth/password/sign-in", signInLimiter, async (request, response): Promise<void> => {
  setNoStore(response);
  if (!requireAllowedOrigin(request, response)) return;
  const parsed = SignInWithPasswordBody.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Enter a valid email and password." });
    return;
  }
  const email = normalizeEmail(parsed.data.email);
  const [credential] = await db
    .select()
    .from(vendorWatchPasswordCredentialsTable)
    .where(eq(vendorWatchPasswordCredentialsTable.email, email))
    .limit(1);
  const hashToCheck = credential?.passwordHash ?? await DUMMY_PASSWORD_HASH;
  const validPassword = await verifyVendorWatchPassword(parsed.data.password, hashToCheck);
  if (!credential || !validPassword || !credential.emailVerifiedAt) {
    response.status(401).json({ error: "Email or password is incorrect, or the email is not verified." });
    return;
  }
  response.status(200).json(createSessionResponse(request, response, {
    userId: credential.userId,
    email: credential.email,
    sessionVersion: credential.sessionVersion,
  }));
});

router.post("/auth/password/verify-email", async (request, response): Promise<void> => {
  setNoStore(response);
  if (!requireAllowedOrigin(request, response)) return;
  const parsed = VerifyPasswordEmailBody.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "The verification link is invalid or expired." });
    return;
  }
  const now = new Date();
  const tokenHash = hashActionToken(parsed.data.token);
  const verified = await db.transaction(async (transaction) => {
    const [tokenRow] = await transaction
      .select()
      .from(vendorWatchAuthEmailTokensTable)
      .where(and(
        eq(vendorWatchAuthEmailTokensTable.tokenHash, tokenHash),
        eq(vendorWatchAuthEmailTokensTable.purpose, "verify_email"),
        isNull(vendorWatchAuthEmailTokensTable.consumedAt),
        gt(vendorWatchAuthEmailTokensTable.expiresAt, now),
      ))
      .for("update")
      .limit(1);
    if (!tokenRow) return null;
    const [credential] = await transaction
      .select()
      .from(vendorWatchPasswordCredentialsTable)
      .where(and(
        eq(vendorWatchPasswordCredentialsTable.userId, tokenRow.userId),
        eq(vendorWatchPasswordCredentialsTable.email, tokenRow.email),
      ))
      .for("update")
      .limit(1);
    if (!credential) return null;
    await transaction
      .update(vendorWatchPasswordCredentialsTable)
      .set({ emailVerifiedAt: credential.emailVerifiedAt ?? now, updatedAt: now })
      .where(eq(vendorWatchPasswordCredentialsTable.userId, credential.userId));
    await transaction
      .update(vendorWatchAuthEmailTokensTable)
      .set({ consumedAt: now })
      .where(and(
        eq(vendorWatchAuthEmailTokensTable.userId, credential.userId),
        eq(vendorWatchAuthEmailTokensTable.purpose, "verify_email"),
        isNull(vendorWatchAuthEmailTokensTable.consumedAt),
      ));
    return credential;
  });
  if (!verified) {
    response.status(400).json({ error: "The verification link is invalid or expired." });
    return;
  }
  response.status(200).json(createSessionResponse(request, response, {
    userId: verified.userId,
    email: verified.email,
    sessionVersion: verified.sessionVersion,
  }));
});

router.post("/auth/password/forgot", resetRequestLimiter, async (request, response): Promise<void> => {
  setNoStore(response);
  if (!requireAllowedOrigin(request, response)) return;
  const parsed = RequestPasswordResetBody.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  const email = normalizeEmail(parsed.data.email);
  const [credential] = await db
    .select()
    .from(vendorWatchPasswordCredentialsTable)
    .where(eq(vendorWatchPasswordCredentialsTable.email, email))
    .limit(1);
  if (
    !credential ||
    await recentEmailTokenCount(email, "password_reset") >= PASSWORD_RESET_HOURLY_LIMIT
  ) {
    response.status(200).json(genericResetResponse());
    return;
  }
  const origin = getCurrentAllowedOrigin(request);
  if (!origin) {
    response.status(403).json({ error: "This application origin is not authorized." });
    return;
  }
  try {
    const token = await issueEmailToken({
      userId: credential.userId,
      email,
      purpose: "password_reset",
      ttlMs: PASSWORD_RESET_TTL_MS,
    });
    const resetUrl = `${origin}/forgot-password#token=${encodeURIComponent(token)}`;
    const renderedEmail = renderVendorWatchTransactionalEmail({
      subject: "Reset your Vendors Eye password",
      preheader: "Use this secure link to choose a new password.",
      heading: "Reset your password",
      introduction: "We received a request to reset the password for your Vendors Eye account.",
      actionLabel: "Choose a new password",
      actionUrl: resetUrl,
      details: ["This link expires in 30 minutes and can only be used once.", "If you did not request a password reset, you can ignore this email. Your password will stay the same."],
    });
    await sendAuthEmail({
      to: email,
      subject: renderedEmail.subject,
      text: renderedEmail.text,
      html: renderedEmail.html,
    });
  } catch (error) {
    request.log.error({ err: error }, "Password reset email could not be sent");
  }
  response.status(200).json(genericResetResponse());
});

router.post("/auth/password/reset", resetRequestLimiter, async (request, response): Promise<void> => {
  setNoStore(response);
  if (!requireAllowedOrigin(request, response)) return;
  const parsed = ResetPasswordBody.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Choose a password with at least 12 characters." });
    return;
  }
  const tokenHash = hashActionToken(parsed.data.token);
  const now = new Date();
  const [validToken] = await db
    .select()
    .from(vendorWatchAuthEmailTokensTable)
    .where(and(
      eq(vendorWatchAuthEmailTokensTable.tokenHash, tokenHash),
      eq(vendorWatchAuthEmailTokensTable.purpose, "password_reset"),
      isNull(vendorWatchAuthEmailTokensTable.consumedAt),
      gt(vendorWatchAuthEmailTokensTable.expiresAt, now),
    ))
    .limit(1);
  if (!validToken) {
    response.status(400).json({ error: "The reset link is invalid or expired. Request a new one." });
    return;
  }
  const passwordHash = await hashVendorWatchPassword(parsed.data.password);
  const reset = await db.transaction(async (transaction) => {
    const [lockedToken] = await transaction
      .select()
      .from(vendorWatchAuthEmailTokensTable)
      .where(and(
        eq(vendorWatchAuthEmailTokensTable.tokenHash, tokenHash),
        eq(vendorWatchAuthEmailTokensTable.purpose, "password_reset"),
        isNull(vendorWatchAuthEmailTokensTable.consumedAt),
        gt(vendorWatchAuthEmailTokensTable.expiresAt, now),
      ))
      .for("update")
      .limit(1);
    if (!lockedToken) return false;
    const [credential] = await transaction
      .select()
      .from(vendorWatchPasswordCredentialsTable)
      .where(and(
        eq(vendorWatchPasswordCredentialsTable.userId, lockedToken.userId),
        eq(vendorWatchPasswordCredentialsTable.email, lockedToken.email),
      ))
      .for("update")
      .limit(1);
    if (!credential) return false;
    await transaction
      .update(vendorWatchPasswordCredentialsTable)
      .set({
        passwordHash,
        emailVerifiedAt: credential.emailVerifiedAt ?? now,
        sessionVersion: credential.sessionVersion + 1,
        updatedAt: now,
      })
      .where(eq(vendorWatchPasswordCredentialsTable.userId, credential.userId));
    await transaction
      .update(vendorWatchAuthEmailTokensTable)
      .set({ consumedAt: now })
      .where(and(
        eq(vendorWatchAuthEmailTokensTable.userId, credential.userId),
        eq(vendorWatchAuthEmailTokensTable.purpose, "password_reset"),
        isNull(vendorWatchAuthEmailTokensTable.consumedAt),
      ));
    return true;
  });
  if (!reset) {
    response.status(400).json({ error: "The reset link is invalid or expired. Request a new one." });
    return;
  }
  response.status(200).json(AuthActionResponse.parse({
    message: "Your password has been updated. Sign in with your new password.",
  }));
});

export default router;
