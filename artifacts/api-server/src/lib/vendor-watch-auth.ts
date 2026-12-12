import crypto from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { clerkClient } from "@clerk/express";
import { and, eq } from "drizzle-orm";
import {
  analysisRateLimitsTable,
  db,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  vendorWatchGoogleIdentitiesTable,
  vendorWatchMembersTable,
  vendorWatchPasswordCredentialsTable,
  vendorWatchPlatformUserSuspensionsTable,
} from "@workspace/db";

export const VENDOR_WATCH_SESSION_COOKIE = "vendor_watch_session";
export const VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE = "vendor_watch_active_workspace";
const TOKEN_AUDIENCE = "vendor-watch";
const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 8;
const MAX_TOKEN_LENGTH = 4096;

export type VendorWatchRole = "member" | "admin";

export type VendorWatchUser = {
  id: string;
  role: VendorWatchRole;
  status?: "active" | "suspended";
  workspaceId?: string;
  email?: string;
  authProvider?: "google" | "password";
  platformOperator?: boolean;
  sessionVersion?: number;
};

type SessionPayload = {
  aud: typeof TOKEN_AUDIENCE;
  exp: number;
  iat: number;
  role: VendorWatchRole;
  sub: string;
  workspaceId?: string;
  email?: string;
  authProvider?: "google" | "password";
  sessionVersion?: number;
};

declare global {
  namespace Express {
    interface Request {
      vendorWatchUser?: VendorWatchUser;
    }
  }
}

function getSessionSecret(): string | null {
  const secret = process.env.SESSION_SECRET?.trim();
  return secret ? secret : null;
}

function encode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decode(value: string): string | null {
  try {
    return Buffer.from(value, "base64url").toString("utf8");
  } catch {
    return null;
  }
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function signatureMatches(expected: string, received: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(received);
  return (
    expectedBuffer.length === receivedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
  );
}

export function createVendorWatchSessionToken(
  user: VendorWatchUser,
  ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
  now = Math.floor(Date.now() / 1000),
): string {
  const secret = getSessionSecret();
  if (!secret) {
    throw new Error("SESSION_SECRET is required to create Vendors Eye sessions");
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error("Vendors Eye session TTL must be a positive integer");
  }

  const payload: SessionPayload = {
    aud: TOKEN_AUDIENCE,
    iat: now,
    exp: now + ttlSeconds,
    role: user.role,
    sub: user.id,
    workspaceId: user.workspaceId,
    email: user.email,
    authProvider: user.authProvider,
    sessionVersion: user.sessionVersion,
  };
  const encodedPayload = encode(JSON.stringify(payload));
  return `${encodedPayload}.${sign(encodedPayload, secret)}`;
}

export function verifyVendorWatchSessionToken(
  token: string,
  now = Math.floor(Date.now() / 1000),
): VendorWatchUser | null {
  const secret = getSessionSecret();
  if (!secret || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return null;
  }

  const [encodedPayload, receivedSignature, ...extraParts] = token.split(".");
  if (!encodedPayload || !receivedSignature || extraParts.length > 0) {
    return null;
  }
  if (!signatureMatches(sign(encodedPayload, secret), receivedSignature)) {
    return null;
  }

  const decodedPayload = decode(encodedPayload);
  if (!decodedPayload) return null;

  try {
    const payload = JSON.parse(decodedPayload) as Partial<SessionPayload>;
    if (
      payload.aud !== TOKEN_AUDIENCE ||
      typeof payload.sub !== "string" ||
      payload.sub.trim() === "" ||
      (payload.role !== "member" && payload.role !== "admin") ||
      typeof payload.iat !== "number" ||
      !Number.isInteger(payload.iat) ||
      typeof payload.exp !== "number" ||
      !Number.isInteger(payload.exp) ||
      payload.exp <= now ||
      payload.iat > now + 60 ||
      (payload.workspaceId !== undefined &&
        (typeof payload.workspaceId !== "string" || payload.workspaceId.trim() === "")) ||
      (payload.email !== undefined &&
        (typeof payload.email !== "string" || payload.email.trim() === "")) ||
      (payload.authProvider !== undefined &&
        payload.authProvider !== "google" &&
        payload.authProvider !== "password") ||
      (payload.sessionVersion !== undefined &&
        (!Number.isInteger(payload.sessionVersion) || payload.sessionVersion < 0))
    ) {
      return null;
    }
    return {
      id: payload.sub,
      role: payload.role,
      ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
      ...(payload.email ? { email: payload.email } : {}),
      ...(payload.authProvider ? { authProvider: payload.authProvider } : {}),
      ...(payload.sessionVersion !== undefined ? { sessionVersion: payload.sessionVersion } : {}),
    };
  } catch {
    return null;
  }
}

function readCookie(request: Request, name: string): string | null {
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) return null;

  for (const chunk of cookieHeader.split(";")) {
    const separator = chunk.indexOf("=");
    if (separator === -1) continue;
    const key = chunk.slice(0, separator).trim();
    if (key !== name) continue;
    const value = chunk.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  return null;
}

export function readVendorWatchCookie(request: Request, name: string): string | null {
  return readCookie(request, name);
}

function readBearerToken(request: Request): string | null {
  const authorization = request.get("authorization");
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? null;
}

function configuredClerkUserIds(): Set<string> | null {
  const configured = process.env.VENDOR_WATCH_ALLOWED_CLERK_USER_IDS
    ?.split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return configured?.length ? new Set(configured) : null;
}

function configuredAdminClerkUserIds(): Set<string> {
  return new Set(
    (process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

function configuredAdminEmails(): Set<string> {
  return new Set(
    (process.env.VENDOR_WATCH_ADMIN_EMAILS ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

function configuredPlatformAdminIds(): Set<string> {
  return new Set(
    (process.env.VENDOR_WATCH_PLATFORM_ADMIN_CLERK_USER_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

function configuredPlatformAdminEmails(): Set<string> {
  return new Set(
    (process.env.VENDOR_WATCH_PLATFORM_ADMIN_EMAILS ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

type ClerkUserEmailLookup = (userId: string) => Promise<{
  emailAddresses: Array<{
    emailAddress: string;
    verification?: { status?: string | null } | null;
  }>;
}>;

const ADMIN_EMAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const ADMIN_EMAIL_FAILURE_CACHE_TTL_MS = 15 * 1000;
const CLERK_MANAGEMENT_LOOKUP_TIMEOUT_MS = 1_200;
const adminEmailMatchCache = new Map<string, { isAdmin: boolean; expiresAt: number }>();

async function getClerkUserWithTimeout(userId: string) {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      clerkClient.users.getUser(userId),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(
            `Clerk user lookup timed out after ${CLERK_MANAGEMENT_LOOKUP_TIMEOUT_MS}ms`,
          )),
          CLERK_MANAGEMENT_LOOKUP_TIMEOUT_MS,
        );
        timeout.unref();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function getVendorWatchClerkEmailVerification(userId: string): Promise<{
  verifiedEmails: string[];
  unverifiedEmails: string[];
}> {
  const googleIdentities = await db
    .select({ verifiedEmail: vendorWatchGoogleIdentitiesTable.verifiedEmail })
    .from(vendorWatchGoogleIdentitiesTable)
    .where(eq(vendorWatchGoogleIdentitiesTable.userId, userId));
  if (googleIdentities.length > 0) {
    return {
      verifiedEmails: [...new Set(googleIdentities.map(({ verifiedEmail }) => verifiedEmail))],
      unverifiedEmails: [],
    };
  }
  const [passwordCredential] = await db
    .select({
      email: vendorWatchPasswordCredentialsTable.email,
      emailVerifiedAt: vendorWatchPasswordCredentialsTable.emailVerifiedAt,
    })
    .from(vendorWatchPasswordCredentialsTable)
    .where(eq(vendorWatchPasswordCredentialsTable.userId, userId))
    .limit(1);
  if (passwordCredential) {
    return {
      verifiedEmails: passwordCredential.emailVerifiedAt ? [passwordCredential.email] : [],
      unverifiedEmails: passwordCredential.emailVerifiedAt ? [] : [passwordCredential.email],
    };
  }
  const user = await getClerkUserWithTimeout(userId);
  const verifiedEmails: string[] = [];
  const unverifiedEmails: string[] = [];
  for (const email of user.emailAddresses) {
    const normalizedEmail = email.emailAddress.trim().toLowerCase();
    if (email.verification?.status === "verified") {
      verifiedEmails.push(normalizedEmail);
    } else {
      unverifiedEmails.push(normalizedEmail);
    }
  }
  return { verifiedEmails, unverifiedEmails };
}

export async function getVerifiedVendorWatchClerkEmails(userId: string): Promise<string[]> {
  return (await getVendorWatchClerkEmailVerification(userId)).verifiedEmails;
}

export async function isConfiguredAdminClerkUser(
  userId: string,
  lookupUser?: ClerkUserEmailLookup,
): Promise<boolean> {
  const adminEmails = configuredAdminEmails();
  if (adminEmails.size === 0) return false;

  const cacheKey = `${userId}\0${[...adminEmails].sort().join(",")}`;
  const cached = adminEmailMatchCache.get(cacheKey);
  if (!lookupUser && cached && cached.expiresAt > Date.now()) {
    return cached.isAdmin;
  }

  let user: Awaited<ReturnType<ClerkUserEmailLookup>>;
  try {
    user = await (lookupUser ?? getClerkUserWithTimeout)(userId);
  } catch (error) {
    if (!lookupUser) {
      adminEmailMatchCache.set(cacheKey, {
        isAdmin: false,
        expiresAt: Date.now() + ADMIN_EMAIL_FAILURE_CACHE_TTL_MS,
      });
    }
    throw error;
  }
  const isAdmin = user.emailAddresses.some(
    (email) =>
      email.verification?.status === "verified" &&
      adminEmails.has(email.emailAddress.trim().toLowerCase()),
  );
  if (!lookupUser) {
    adminEmailMatchCache.set(cacheKey, {
      isAdmin,
      expiresAt: Date.now() + ADMIN_EMAIL_CACHE_TTL_MS,
    });
  }
  return isAdmin;
}

export async function isConfiguredPlatformOperator(user: VendorWatchUser): Promise<boolean> {
  if (configuredPlatformAdminIds().has(user.id)) return true;

  const operatorEmails = configuredPlatformAdminEmails();
  if (operatorEmails.size === 0 || !user.email) return false;
  const normalizedEmail = user.email.trim().toLowerCase();
  if (!operatorEmails.has(normalizedEmail)) return false;

  if (user.authProvider === "google" || user.authProvider === "password") return true;

  try {
    const verification = await getVendorWatchClerkEmailVerification(user.id);
    return verification.verifiedEmails.includes(normalizedEmail);
  } catch {
    return false;
  }
}

/**
 * Return the signed workspace selection, not proof of access to that
 * workspace. Callers must still resolve active membership before authorizing.
 */
export function getVendorWatchSelectedWorkspaceId(request: Request): string | null {
  const user = getVendorWatchUser(request);
  if (!user) return null;
  const activeToken = readCookie(request, VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE);
  const active = activeToken ? verifyVendorWatchSessionToken(activeToken) : null;
  return active?.id === user.id ? active.workspaceId ?? null : null;
}

function normalizeOrigin(value: string): string | null {
  const candidate =
    value.startsWith("http://") || value.startsWith("https://")
      ? value
      : value.startsWith("/") || !value.includes(".")
        ? null
        : `https://${value}`;
  if (!candidate) return null;
  try {
    return new URL(candidate).origin;
  } catch {
    return null;
  }
}

export function getVendorWatchAllowedOrigins(): Set<string> {
  const values = [
    process.env.VENDOR_WATCH_ALLOWED_ORIGINS,
    process.env.APP_ORIGINS,
    process.env.REPLIT_DOMAINS,
    process.env.REPLIT_DEV_DOMAIN,
  ]
    .flatMap((value) => value?.split(",") ?? [])
    .map((value) => normalizeOrigin(value.trim()))
    .filter((value): value is string => value !== null);
  return new Set(values);
}

export function isVendorWatchOriginAllowed(request: Request): boolean {
  const origin = request.get("origin");
  return Boolean(origin && getVendorWatchAllowedOrigins().has(origin));
}

function isUnsafeCookieRequest(request: Request): boolean {
  return (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    request.method !== "OPTIONS" &&
    readBearerToken(request) === null
  );
}

export function getVendorWatchUser(request: Request): VendorWatchUser | null {
  const bearerToken = readBearerToken(request);
  const sessionToken = bearerToken ?? readCookie(request, VENDOR_WATCH_SESSION_COOKIE);
  if (!sessionToken) return null;

  const user = verifyVendorWatchSessionToken(sessionToken);
  if (user) return user;

  // A separate token is useful for server-to-server jobs. It is never sent
  // to the browser and still has to be explicitly configured as a secret.
  const apiToken = process.env.VENDOR_WATCH_API_TOKEN?.trim();
  if (apiToken && sessionToken === apiToken) {
    return { id: "vendor-watch-api-client", role: "admin" };
  }
  return null;
}

export function getVendorWatchUserId(request: Request): string | null {
  return getVendorWatchUser(request)?.id ?? null;
}

async function isPlatformAccountSuspended(userId: string): Promise<boolean> {
  const [suspension] = await db
    .select({ userId: vendorWatchPlatformUserSuspensionsTable.userId })
    .from(vendorWatchPlatformUserSuspensionsTable)
    .where(eq(vendorWatchPlatformUserSuspensionsTable.userId, userId))
    .limit(1);
  return Boolean(suspension);
}

export const requireVendorWatchAccountNotPlatformSuspended: RequestHandler = (
  request: Request,
  response: Response,
  next: NextFunction,
) => {
  const user = getVendorWatchUser(request);
  if (!user || user.id === "vendor-watch-api-client") {
    next();
    return;
  }
  void isPlatformAccountSuspended(user.id).then((suspended) => {
    if (suspended) {
      response.status(403).json({ error: "This account's platform access is suspended" });
      return;
    }
    next();
  }).catch((error: unknown) => {
    request.log?.error({ err: error }, "Platform account suspension check failed");
    response.status(503).json({ error: "Account access is temporarily unavailable" });
  });
};

/**
 * Resolve workspace access from persisted membership. Google identities that
 * have not joined a workspace stay unassigned; legacy signed sessions retain
 * their historical default-workspace behavior.
 */
export async function resolveVendorWatchUser(
  request: Request,
  options: { allowRemoteAdminLookup?: boolean } = {},
): Promise<VendorWatchUser | null> {
  const authenticatedUser = getVendorWatchUser(request);
  if (!authenticatedUser) return null;
  if (authenticatedUser.id === "vendor-watch-api-client") return authenticatedUser;
  if (await isPlatformAccountSuspended(authenticatedUser.id)) {
    return { ...authenticatedUser, status: "suspended" };
  }
  if (authenticatedUser.authProvider === "password") {
    const [credential] = await db
      .select({
        email: vendorWatchPasswordCredentialsTable.email,
        emailVerifiedAt: vendorWatchPasswordCredentialsTable.emailVerifiedAt,
        sessionVersion: vendorWatchPasswordCredentialsTable.sessionVersion,
      })
      .from(vendorWatchPasswordCredentialsTable)
      .where(eq(vendorWatchPasswordCredentialsTable.userId, authenticatedUser.id))
      .limit(1);
    if (
      !credential ||
      !credential.emailVerifiedAt ||
      credential.sessionVersion !== authenticatedUser.sessionVersion
    ) return null;
    authenticatedUser.email = credential.email;
  }
  const usesManagedIdentity = authenticatedUser.authProvider === "google"
    || authenticatedUser.authProvider === "password";
  if (!usesManagedIdentity) {
    const workspaceId = authenticatedUser.workspaceId ?? VENDOR_WATCH_DEFAULT_WORKSPACE_ID;
    const [member] = await db
      .select()
      .from(vendorWatchMembersTable)
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, workspaceId),
        eq(vendorWatchMembersTable.userId, authenticatedUser.id),
      ))
      .limit(1);
    if (member) {
      return {
        id: authenticatedUser.id,
        role: member.role,
        status: member.status,
        workspaceId,
      };
    }
    // Signed sessions issued before Google OAuth keep their legacy workspace
    // and role behavior until they expire.
    return { ...authenticatedUser, workspaceId };
  }
  const explicitWorkspaceId = getVendorWatchSelectedWorkspaceId(request)
    ?? authenticatedUser.workspaceId;
  const asUser = (member: typeof vendorWatchMembersTable.$inferSelect): VendorWatchUser => ({
    ...authenticatedUser,
    role: member.role,
    status: member.status,
    workspaceId: member.workspaceId,
  });
  const bootstrapDefaultAdmin = async () => {
    let isBootstrapAdmin = configuredAdminClerkUserIds().has(authenticatedUser.id)
      || Boolean(authenticatedUser.email && configuredAdminEmails().has(authenticatedUser.email.toLowerCase()));
    if (!isBootstrapAdmin && options.allowRemoteAdminLookup !== false && !authenticatedUser.authProvider) {
      try {
        isBootstrapAdmin = await isConfiguredAdminClerkUser(authenticatedUser.id);
      } catch (error) {
        request.log?.warn(
          { err: error, userId: authenticatedUser.id },
          "Administrator identity lookup failed; no admin access was granted",
        );
      }
    }
    if (!isBootstrapAdmin) return null;
    await db
      .insert(vendorWatchMembersTable)
      .values({
        workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        userId: authenticatedUser.id,
        role: "admin",
        status: "active",
      })
      .onConflictDoUpdate({
        target: [vendorWatchMembersTable.userId, vendorWatchMembersTable.workspaceId],
        set: { role: "admin" },
      });
    const [member] = await db
      .select()
      .from(vendorWatchMembersTable)
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, VENDOR_WATCH_DEFAULT_WORKSPACE_ID),
        eq(vendorWatchMembersTable.userId, authenticatedUser.id),
      ))
      .limit(1);
    return member ? asUser(member) : null;
  };

  if (explicitWorkspaceId) {
    const [member] = await db
      .select()
      .from(vendorWatchMembersTable)
      .where(and(
        eq(vendorWatchMembersTable.workspaceId, explicitWorkspaceId),
        eq(vendorWatchMembersTable.userId, authenticatedUser.id),
      ))
      .limit(1);
    if (!member || member.status !== "active") {
      return { ...authenticatedUser, role: "member" };
    }
    if (
      explicitWorkspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID &&
      member.role !== "admin"
    ) {
      const bootstrapAdmin = await bootstrapDefaultAdmin();
      if (bootstrapAdmin) return bootstrapAdmin;
    }
    return asUser(member);
  }

  const memberships = await db
    .select()
    .from(vendorWatchMembersTable)
    .where(and(
      eq(vendorWatchMembersTable.userId, authenticatedUser.id),
      eq(vendorWatchMembersTable.status, "active"),
    ));
  const existingDefault = memberships.find(
    (membership) => membership.workspaceId === VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  );

  if (
    configuredAdminClerkUserIds().has(authenticatedUser.id) ||
    Boolean(authenticatedUser.email && configuredAdminEmails().has(authenticatedUser.email.toLowerCase()))
  ) {
    const bootstrapAdmin = await bootstrapDefaultAdmin();
    if (bootstrapAdmin) return bootstrapAdmin;
  }
  if (existingDefault?.role === "admin") return asUser(existingDefault);
  if (memberships.length === 1 && memberships[0]!.workspaceId !== VENDOR_WATCH_DEFAULT_WORKSPACE_ID) {
    return asUser(memberships[0]!);
  }
  if (existingDefault) {
    return asUser(existingDefault);
  }
  if (memberships.length > 0) {
    return { ...authenticatedUser, role: "member" };
  }
  const bootstrapAdmin = await bootstrapDefaultAdmin();
  if (bootstrapAdmin) return bootstrapAdmin;
  if (usesManagedIdentity) {
    return { ...authenticatedUser, role: "member" };
  }
  return {
    ...authenticatedUser,
    role: "member",
    workspaceId: VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
  };
}

export function isVendorWatchUserAllowed(user: VendorWatchUser): boolean {
  if (user.authProvider === "google" || user.authProvider === "password") return true;
  const allowedClerkIds = configuredClerkUserIds();
  const isLegacyApiUser = user.id === "vendor-watch-api-client";
  return isLegacyApiUser || !allowedClerkIds || allowedClerkIds.has(user.id);
}

function allowedRoles(): Set<VendorWatchRole> {
  const configured = process.env.VENDOR_WATCH_ALLOWED_ROLES
    ?.split(",")
    .map((role) => role.trim())
    .filter((role): role is VendorWatchRole => role === "member" || role === "admin");
  return new Set(configured?.length ? configured : ["member", "admin"]);
}

export const requireVendorWatchAuth: RequestHandler = (
  request: Request,
  response: Response,
  next: NextFunction,
) => {
  void (async () => {
    try {
      const user = await resolveVendorWatchUser(request);
      if (!user) {
        response.status(401).json({ error: "Authentication is required" });
        return;
      }
      const platformOperator = await isConfiguredPlatformOperator(user);
      if (
        user.status === "suspended" ||
        (!allowedRoles().has(user.role) && !platformOperator) ||
        !isVendorWatchUserAllowed(user)
      ) {
        response.status(403).json({ error: "This account is not authorized for Vendors Eye" });
        return;
      }
      if (
        (user.authProvider === "google" || user.authProvider === "password") &&
        !user.workspaceId &&
        !platformOperator
      ) {
        response.status(403).json({ error: "Select or join a workspace to access Vendors Eye data" });
        return;
      }
      if (isUnsafeCookieRequest(request)) {
        const origin = request.get("origin");
        if (!origin || !getVendorWatchAllowedOrigins().has(origin)) {
          response.status(403).json({ error: "This request origin is not authorized" });
          return;
        }
      }
      request.vendorWatchUser = { ...user, platformOperator };
      next();
    } catch (error) {
      request.log?.error({ err: error }, "Vendors Eye authentication resolution failed");
      response.status(503).json({ error: "Authentication is temporarily unavailable" });
    }
  })();
};

export const requireVendorWatchPlatformOperator: RequestHandler = (
  request: Request,
  response: Response,
  next: NextFunction,
) => {
  const user = request.vendorWatchUser;
  if (!user) {
    response.status(401).json({ error: "Authentication is required" });
    return;
  }
  if (user.platformOperator !== true) {
    response.status(403).json({ error: "Vendors Eye platform operator access is required" });
    return;
  }
  next();
};

export const requireVendorWatchAdmin: RequestHandler = (request, response, next) => {
  const user = request.vendorWatchUser;
  if (!user) {
    response.status(401).json({ error: "Authentication is required" });
    return;
  }
  if (user.role !== "admin" || user.status === "suspended") {
    response.status(403).json({ error: "Administrator access is required" });
    return;
  }
  next();
};

function positiveIntegerFromEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export const rateLimitVendorWatchAnalysis: RequestHandler = (
  request: Request,
  response: Response,
  next: NextFunction,
): void => {
  const user = request.vendorWatchUser;
  if (!user) {
    response.status(401).json({ error: "Authentication is required" });
    return;
  }

  const limit = positiveIntegerFromEnv("VENDOR_WATCH_ANALYSIS_RATE_LIMIT", 3);
  const windowSeconds = positiveIntegerFromEnv(
    "VENDOR_WATCH_ANALYSIS_RATE_WINDOW_SECONDS",
    15 * 60,
  );
  const changeId = Number(request.params.changeId);
  if (!Number.isInteger(changeId) || changeId <= 0) {
    next();
    return;
  }

  void (async () => {
    try {
      const now = Date.now();
      const windowMilliseconds = windowSeconds * 1000;
      const windowStartedAt = new Date(
        Math.floor(now / windowMilliseconds) * windowMilliseconds,
      );
      const attemptCount = await db.transaction(async (transaction) => {
        await transaction
          .insert(analysisRateLimitsTable)
          .values({
            userId: user.id,
            changeId,
            windowStartedAt,
            attemptCount: 0,
          })
          .onConflictDoNothing();

        const [bucket] = await transaction
          .select()
          .from(analysisRateLimitsTable)
          .where(
            and(
              eq(analysisRateLimitsTable.userId, user.id),
              eq(analysisRateLimitsTable.changeId, changeId),
            ),
          )
          .for("update");
        if (!bucket) {
          throw new Error("Analysis rate-limit bucket could not be loaded");
        }

        const isNewWindow = bucket.windowStartedAt < windowStartedAt;
        const nextCount = isNewWindow
          ? 1
          : Math.min(limit, bucket.attemptCount + 1);
        const [updated] = await transaction
          .update(analysisRateLimitsTable)
          .set({
            attemptCount: nextCount,
            updatedAt: new Date(now),
            ...(isNewWindow ? { windowStartedAt } : {}),
          })
          .where(
            and(
              eq(analysisRateLimitsTable.userId, user.id),
              eq(analysisRateLimitsTable.changeId, changeId),
            ),
          )
          .returning({ attemptCount: analysisRateLimitsTable.attemptCount });
        if (!updated) {
          throw new Error("Analysis rate-limit bucket could not be updated");
        }
        return {
          attemptCount: updated.attemptCount,
          wasAlreadyLimited: !isNewWindow && bucket.attemptCount >= limit,
        };
      });

      response.setHeader("X-RateLimit-Limit", String(limit));
      response.setHeader(
        "X-RateLimit-Remaining",
        String(Math.max(0, limit - attemptCount.attemptCount)),
      );

      if (attemptCount.wasAlreadyLimited) {
        const retryAfter = Math.max(
          1,
          Math.ceil(
            (windowStartedAt.getTime() + windowMilliseconds - now) / 1000,
          ),
        );
        response.setHeader("Retry-After", String(retryAfter));
        response.status(429).json({
          error: "Analysis retry limit reached for this change",
          retryAfterSeconds: retryAfter,
        });
        return;
      }
      next();
    } catch (error) {
      request.log.error({ err: error }, "Analysis rate limiter failed closed");
      response.status(503).json({
        error: "Analysis is temporarily unavailable",
      });
    }
  })();
};