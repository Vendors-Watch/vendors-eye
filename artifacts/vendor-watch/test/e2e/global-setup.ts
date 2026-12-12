import {
  assertClerkE2EEmailIsUnverified,
  assertClerkE2EIdentity,
  findClerkUser,
  type ClerkE2ERole,
} from "./clerk.js";
import {
  restoreWorkspaceExposureProfile,
  type WorkspaceExposureProfile,
} from "./workspace-profile-restoration.js";

type E2EIdentity = {
  email: string;
  role: ClerkE2ERole;
  userId: string;
};

const completedProfile = {
  companyName: "Vendor Watch E2E",
  environment: "production",
  dataTypes: ["customer data"],
  trafficTier: "medium",
  fallbackProvider: "anthropic",
  onboardingComplete: true,
} as const;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}. See test/e2e/README.md.`);
  return value;
}

function assertPreviewUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      `VENDOR_WATCH_E2E_BASE_URL must be an absolute URL: ${value}`,
    );
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("VENDOR_WATCH_E2E_BASE_URL must use http or https.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      "VENDOR_WATCH_E2E_BASE_URL must not include credentials, query parameters, or fragments.",
    );
  }
  const host = url.hostname.toLowerCase();
  const isReplitPreview =
    host.endsWith(".replit.dev") || host.endsWith(".repl.co");
  if (host.endsWith(".replit.app")) {
    throw new Error(
      "Refusing to run auth browser checks against a published Replit app.",
    );
  }
  if (!isReplitPreview) {
    throw new Error(
      "Refusing to run auth browser checks outside a Replit preview (*.replit.dev/*.repl.co).",
    );
  }
}

async function assertPreviewReady(baseUrl: string): Promise<void> {
  const healthUrl = new URL("/api/healthz", baseUrl);
  let response: Response;
  try {
    response = await fetch(healthUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(
      `Replit preview health check failed for ${healthUrl}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (response.status !== 200) {
    throw new Error(
      `Replit preview health check failed for ${healthUrl} with HTTP ${response.status}.`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(
      `Replit preview health check returned invalid JSON for ${healthUrl}.`,
    );
  }
  if (
    !body ||
    typeof body !== "object" ||
    (body as { status?: unknown }).status !== "ok"
  ) {
    throw new Error(
      `Replit preview health check did not return status "ok" for ${healthUrl}.`,
    );
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const googleSignInOnly =
    process.env.VENDOR_WATCH_GOOGLE_SIGN_IN_E2E === "1";
  if (
    !googleSignInOnly &&
    process.env.VENDOR_WATCH_REAL_CLERK_E2E !== "1"
  ) {
    throw new Error(
      "Browser E2E is opt-in. Set VENDOR_WATCH_GOOGLE_SIGN_IN_E2E=1 or VENDOR_WATCH_REAL_CLERK_E2E=1 before running a browser check.",
    );
  }

  const baseUrl = requiredEnv("VENDOR_WATCH_E2E_BASE_URL");
  assertPreviewUrl(baseUrl);
  await assertPreviewReady(baseUrl);
  if (googleSignInOnly) return async () => {};

  const clerkSecretKey = requiredEnv("CLERK_SECRET_KEY");
  requiredEnv("SESSION_SECRET");
  if (
    process.env.VENDOR_WATCH_EMAIL_VERIFICATION_E2E === "1" &&
    !clerkSecretKey.startsWith("sk_test_")
  ) {
    throw new Error(
      "The email-verification journey requires a Clerk Development secret key (sk_test_).",
    );
  }
  requiredEnv("DATABASE_URL");
  const emails: Array<{ email: string; role: ClerkE2ERole }> = [
    {
      email: requiredEnv("VENDOR_WATCH_E2E_ALLOWED_EMAIL"),
      role: "allowed" as const,
    },
    {
      email: requiredEnv("VENDOR_WATCH_E2E_REJECTED_EMAIL"),
      role: "rejected" as const,
    },
    {
      email: requiredEnv("VENDOR_WATCH_E2E_ONBOARDING_EMAIL"),
      role: "onboarding" as const,
    },
    {
      email: requiredEnv("VENDOR_WATCH_E2E_EXPIRED_EMAIL"),
      role: "expired" as const,
    },
    {
      email: requiredEnv("VENDOR_WATCH_E2E_ADMIN_EMAIL"),
      role: "admin" as const,
    },
    {
      email: requiredEnv("VENDOR_WATCH_E2E_MEMBER_EMAIL"),
      role: "member" as const,
    },
  ];
  if (process.env.VENDOR_WATCH_EMAIL_VERIFICATION_E2E === "1") {
    const invitationEmail = requiredEnv("VENDOR_WATCH_E2E_INVITATION_EMAIL");
    if (!/\+clerk_test@/i.test(invitationEmail)) {
      throw new Error(
        "VENDOR_WATCH_E2E_INVITATION_EMAIL must use Clerk's +clerk_test email subaddress.",
      );
    }
    emails.push({ email: invitationEmail, role: "invitation" });
    emails.push({
      email: requiredEnv("VENDOR_WATCH_E2E_INVITATION_MISMATCH_EMAIL"),
      role: "invitation-mismatch",
    });
  }
  const uniqueEmails = new Set(emails.map(({ email }) => email.toLowerCase()));
  if (uniqueEmails.size !== emails.length) {
    throw new Error(
      "Each Clerk journey needs a distinct controlled test identity.",
    );
  }

  const users = await Promise.all(
    emails.map(async ({ email, role }) => {
      const user = await findClerkUser(email);
      assertClerkE2EIdentity(user, email, role);
      if (role === "invitation") {
        assertClerkE2EEmailIsUnverified(user, email);
      }
      return user;
    }),
  );
  const configuredAllowedIds = requiredEnv(
    "VENDOR_WATCH_ALLOWED_CLERK_USER_IDS",
  )
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const approvedUsers = users.filter(
    (_user, index) => emails[index]?.role !== "rejected",
  );
  if (approvedUsers.some((user) => !configuredAllowedIds.includes(user.id))) {
    throw new Error(
      "VENDOR_WATCH_ALLOWED_CLERK_USER_IDS must include every E2E identity except rejected.",
    );
  }
  if (configuredAllowedIds.includes(users[1].id)) {
    throw new Error(
      "VENDOR_WATCH_ALLOWED_CLERK_USER_IDS must exclude the rejected E2E identity.",
    );
  }
  const configuredAdminIds = requiredEnv("VENDOR_WATCH_ADMIN_CLERK_USER_IDS")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (!configuredAdminIds.includes(users[4].id)) {
    throw new Error(
      "VENDOR_WATCH_ADMIN_CLERK_USER_IDS must include the admin E2E identity.",
    );
  }
  if (configuredAdminIds.includes(users[5].id)) {
    throw new Error(
      "VENDOR_WATCH_ADMIN_CLERK_USER_IDS must exclude the member E2E identity.",
    );
  }

  const identities: E2EIdentity[] = emails.map(({ email, role }, index) => ({
    email,
    role,
    userId: users[index].id,
  }));

  const database = await import("@workspace/db");
  const connectDatabaseClient = () => database.pool.connect();
  let client: Awaited<ReturnType<typeof connectDatabaseClient>> | undefined;
  let originalWorkspaceProfile: WorkspaceExposureProfile | undefined;
  let setupCommitted = false;
  try {
    client = await database.pool.connect();
    await client.query("BEGIN");
    const existingWorkspaceProfile = await client.query(
      `SELECT "company_name" AS "companyName",
              "environment" AS "environment",
              "data_types" AS "dataTypes",
              "traffic_tier" AS "trafficTier",
              "fallback_provider" AS "fallbackProvider",
              "onboarding_complete" AS "onboardingComplete"
       FROM "workspace_exposure_profiles"
       WHERE "workspace_id" = $1
       FOR UPDATE`,
      [database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID],
    );
    originalWorkspaceProfile = existingWorkspaceProfile.rows[0];

    for (const identity of identities) {
      if (
        identity.role === "invitation" ||
        identity.role === "invitation-mismatch"
      ) {
        await client.query(
          `DELETE FROM "vendor_watch_members"
           WHERE "workspace_id" = $1 AND "user_id" = $2`,
          [database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID, identity.userId],
        );
      }
      if (identity.role === "invitation") {
        await client.query(
          `DELETE FROM "vendor_watch_invitations"
           WHERE "workspace_id" = $1
             AND lower(trim("email")) = $2`,
          [
            database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
            identity.email.trim().toLowerCase(),
          ],
        );
      }
      if (
        identity.role === "onboarding" ||
        identity.role === "rejected" ||
        identity.role === "invitation" ||
        identity.role === "invitation-mismatch"
      ) {
        await client.query(
          'DELETE FROM "exposure_profiles" WHERE "user_id" = $1',
          [identity.userId],
        );
        continue;
      }

      await client.query(
        `INSERT INTO "exposure_profiles"
          ("user_id", "company_name", "environment", "data_types",
           "traffic_tier", "fallback_provider", "onboarding_complete")
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT ("user_id") DO UPDATE SET
           "company_name" = EXCLUDED."company_name",
           "environment" = EXCLUDED."environment",
           "data_types" = EXCLUDED."data_types",
           "traffic_tier" = EXCLUDED."traffic_tier",
           "fallback_provider" = EXCLUDED."fallback_provider",
           "onboarding_complete" = EXCLUDED."onboarding_complete"`,
        [
          identity.userId,
          completedProfile.companyName,
          completedProfile.environment,
          completedProfile.dataTypes,
          completedProfile.trafficTier,
          completedProfile.fallbackProvider,
          completedProfile.onboardingComplete,
        ],
      );
    }
    const setupMembers = identities.filter(
      ({ role }) => role === "onboarding" || role === "member",
    );
    await client.query(
      `INSERT INTO "vendor_watch_members"
        ("workspace_id", "user_id", "role", "status")
       VALUES ($1, $2, 'member', 'active'), ($1, $3, 'member', 'active')
       ON CONFLICT ("user_id", "workspace_id") DO UPDATE SET
         "role" = 'member',
         "status" = 'active'`,
      [
        database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
        setupMembers[0]!.userId,
        setupMembers[1]!.userId,
      ],
    );
    await client.query(
      `INSERT INTO "workspace_exposure_profiles"
        ("workspace_id", "company_name", "environment", "data_types",
         "traffic_tier", "fallback_provider", "onboarding_complete")
       VALUES ($1, '', 'production', ARRAY[]::text[], 'medium', NULL, false)
       ON CONFLICT ("workspace_id") DO UPDATE SET
         "company_name" = '',
         "environment" = 'production',
         "data_types" = ARRAY[]::text[],
         "traffic_tier" = 'medium',
         "fallback_provider" = NULL,
         "onboarding_complete" = false`,
      [database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID],
    );
    await client.query("COMMIT");
    setupCommitted = true;
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client?.release();
    if (!setupCommitted) await database.pool.end();
  }

  return async () => {
    await restoreWorkspaceExposureProfile(
      database.pool,
      database.VENDOR_WATCH_DEFAULT_WORKSPACE_ID,
      originalWorkspaceProfile,
    );
  };
}
