import { Router, type IRouter, type Response } from "express";
import { z } from "zod";
import {
  isVendorWatchUserAllowed,
  isVendorWatchOriginAllowed,
  isConfiguredPlatformOperator,
  resolveVendorWatchUser,
  getVendorWatchSelectedWorkspaceId,
  VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE,
  VENDOR_WATCH_SESSION_COOKIE,
  verifyVendorWatchSessionToken,
} from "../lib/vendor-watch-auth";

const router: IRouter = Router();
const sessionBody = z.object({
  token: z.string().min(1).max(4096),
});

function sendUncachedSession(response: Response, status: number, body: unknown) {
  response
    .status(status)
    .set("Cache-Control", "no-store")
    .type("application/json")
    .end(JSON.stringify(body));
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/api",
    maxAge: 8 * 60 * 60 * 1000,
  };
}

router.get("/auth/session", async (request, response) => {
  const user = await resolveVendorWatchUser(request);
  if (!user) {
    sendUncachedSession(response, 401, { error: "Authentication is required" });
    return;
  }
  if (
    user.status === "suspended" ||
    !isVendorWatchUserAllowed(user)
  ) {
    sendUncachedSession(response, 403, { error: "This account is not authorized for Vendors Eye" });
    return;
  }
  const platformOperator = await isConfiguredPlatformOperator(user);
  const selectedWorkspaceId = getVendorWatchSelectedWorkspaceId(request);
  sendUncachedSession(response, 200, {
    authenticated: true,
    workspaceAccessRevoked: Boolean(selectedWorkspaceId && user.workspaceId !== selectedWorkspaceId),
    user: {
      ...user,
      platformOperator,
      workspaceId: user.workspaceId ?? null,
      status: user.status ?? "active",
    },
  });
});

router.post("/auth/session", async (request, response) => {
  const parsed = sessionBody.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "A signed session token is required" });
    return;
  }

  const user = verifyVendorWatchSessionToken(parsed.data.token);
  if (!user) {
    response.status(401).json({ error: "The session token is invalid or expired" });
    return;
  }
  if (!isVendorWatchUserAllowed(user)) {
    response.status(403).json({ error: "This account is not authorized for Vendors Eye" });
    return;
  }

  const platformOperator = await isConfiguredPlatformOperator(user);
  response.cookie(
    VENDOR_WATCH_SESSION_COOKIE,
    parsed.data.token,
    sessionCookieOptions(),
  );
  response.json({
    authenticated: true,
    workspaceAccessRevoked: false,
    user: { ...user, status: user.status ?? "active", platformOperator },
  });
});

router.delete("/auth/session", (request, response) => {
  if (
    (request.headers.cookie?.includes(`${VENDOR_WATCH_SESSION_COOKIE}=`) ||
      request.headers.cookie?.includes(`${VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE}=`)) &&
    !isVendorWatchOriginAllowed(request)
  ) {
    response.status(403).json({ error: "This request origin is not authorized" });
    return;
  }
  response.clearCookie(VENDOR_WATCH_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api",
  });
  response.clearCookie(VENDOR_WATCH_ACTIVE_WORKSPACE_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api",
  });
  response.status(204).end();
});

export default router;