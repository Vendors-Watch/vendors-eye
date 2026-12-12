import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { ClerkE2ERole } from "./clerk";

const roles: Exclude<ClerkE2ERole, "invitation" | "invitation-mismatch">[] = [
  "allowed",
  "rejected",
  "onboarding",
  "expired",
  "admin",
  "member",
];
const emails = {
  allowed: "allowed@vendor-watch.test",
  rejected: "rejected@vendor-watch.test",
  onboarding: "onboarding@vendor-watch.test",
  expired: "expired@vendor-watch.test",
  admin: "admin@vendor-watch.test",
  member: "member@vendor-watch.test",
} satisfies Record<Exclude<ClerkE2ERole, "invitation">, string>;

const completedProfile = {
  companyName: "Vendor Watch E2E",
  environment: "production",
  dataTypes: ["customer data"],
  trafficTier: "medium",
  fallbackProvider: "anthropic",
  onboardingComplete: true,
};

const originalWorkspaceProfile = {
  workspaceId: "vendor-watch-default",
  companyName: "Original workspace",
  environment: "staging",
  dataTypes: ["internal data"],
  trafficTier: "high",
  fallbackProvider: "openai",
  onboardingComplete: true,
};

type UserFixture = {
  id: string;
  email: string;
  email_addresses: Array<{
    email_address: string;
    verification?: { status?: string | null } | null;
  }>;
  role: ClerkE2ERole | "non-test";
  public_metadata?: Record<string, unknown>;
  sessions: Array<{ id: string; status: string }>;
};

const databaseState = vi.hoisted(() => ({
  profiles: new Map<string, Record<string, unknown>>(),
  memberships: new Map<string, Record<string, unknown>>(),
  workspaceProfile: undefined as Record<string, unknown> | undefined,
  queryLog: [] as Array<{ text: string; values?: unknown[] }>,
  connectCalls: 0,
  endCalls: 0,
}));

vi.mock("@workspace/db", () => ({
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID: "vendor-watch-default",
  pool: {
    connect: vi.fn(async () => {
      databaseState.connectCalls += 1;
      return {
        query: vi.fn(async (text: string, values?: unknown[]) => {
          databaseState.queryLog.push({ text, values });
          const userId = values?.[0];

          if (text.startsWith('DELETE FROM "vendor_watch_members"')) {
            databaseState.memberships.delete(String(values?.[1]));
          } else if (text.startsWith('DELETE FROM "exposure_profiles"')) {
            databaseState.profiles.delete(String(userId));
          } else if (text.startsWith('INSERT INTO "exposure_profiles"')) {
            databaseState.profiles.set(String(userId), {
              userId,
              companyName: values?.[1],
              environment: values?.[2],
              dataTypes: values?.[3],
              trafficTier: values?.[4],
              fallbackProvider: values?.[5],
              onboardingComplete: values?.[6],
            });
          } else if (text.startsWith('INSERT INTO "vendor_watch_members"')) {
            for (const memberId of values?.slice(1) ?? []) {
              databaseState.memberships.set(String(memberId), {
                workspaceId: values?.[0],
                userId: memberId,
                role: "member",
                status: "active",
              });
            }
          } else if (
            text.startsWith('SELECT "company_name"') &&
            text.includes('FROM "workspace_exposure_profiles"')
          ) {
            return {
              rows: databaseState.workspaceProfile
                ? [
                    structuredClone({
                      companyName: databaseState.workspaceProfile.companyName,
                      environment: databaseState.workspaceProfile.environment,
                      dataTypes: databaseState.workspaceProfile.dataTypes,
                      trafficTier: databaseState.workspaceProfile.trafficTier,
                      fallbackProvider:
                        databaseState.workspaceProfile.fallbackProvider,
                      onboardingComplete:
                        databaseState.workspaceProfile.onboardingComplete,
                    }),
                  ]
                : [],
            };
          } else if (
            text.startsWith('INSERT INTO "workspace_exposure_profiles"')
          ) {
            databaseState.workspaceProfile =
              values?.length === 1
                ? {
                    workspaceId: values[0],
                    companyName: "",
                    environment: "production",
                    dataTypes: [],
                    trafficTier: "medium",
                    fallbackProvider: null,
                    onboardingComplete: false,
                  }
                : {
                    workspaceId: values?.[0],
                    companyName: values?.[1],
                    environment: values?.[2],
                    dataTypes: values?.[3],
                    trafficTier: values?.[4],
                    fallbackProvider: values?.[5],
                    onboardingComplete: values?.[6],
                  };
          } else if (
            text.startsWith('DELETE FROM "workspace_exposure_profiles"')
          ) {
            databaseState.workspaceProfile = undefined;
          }
          return { rows: [] };
        }),
        release: vi.fn(),
      };
    }),
    end: vi.fn(async () => {
      databaseState.endCalls += 1;
    }),
  },
}));

import globalSetup from "./global-setup";

let users: Map<string, UserFixture>;
let initialNonTestUser: UserFixture;
let initialNonTestProfile: Record<string, unknown>;
let fetchMock: ReturnType<typeof vi.fn>;
const originalEnv = new Map<string, string | undefined>();
const pendingTeardowns: Array<() => Promise<void>> = [];

function resetFixture(): void {
  users = new Map(
    roles.map((role) => [
      role,
      {
        id: `${role}-user-id`,
        email: emails[role],
        email_addresses: [
          {
            email_address: emails[role],
            verification: { status: "verified" },
          },
        ],
        role,
        public_metadata: { vendor_watch_e2e: role },
        sessions: [{ id: `${role}-active-session`, status: "active" }],
      },
    ]),
  );
  initialNonTestUser = {
    id: "real-user-id",
    email: "real.user@example.com",
    email_addresses: [
      {
        email_address: "real.user@example.com",
        verification: { status: "verified" },
      },
    ],
    role: "non-test",
    public_metadata: { vendor_watch_e2e: false, accountTier: "paid" },
    sessions: [{ id: "real-user-session", status: "active" }],
  };
  users.set("non-test", structuredClone(initialNonTestUser));
  initialNonTestProfile = {
    userId: initialNonTestUser.id,
    companyName: "Real Customer",
    environment: "staging",
    dataTypes: ["internal data"],
    trafficTier: "low",
    fallbackProvider: "openai",
    onboardingComplete: true,
  };

  databaseState.profiles.clear();
  databaseState.memberships.clear();
  databaseState.workspaceProfile = structuredClone(originalWorkspaceProfile);
  for (const role of roles) {
    databaseState.profiles.set(`${role}-user-id`, {
      userId: `${role}-user-id`,
      companyName: "Stale profile",
      environment: "development",
      dataTypes: ["old data"],
      trafficTier: "low",
      fallbackProvider: "openai",
      onboardingComplete: false,
    });
  }
  databaseState.profiles.set(
    initialNonTestUser.id,
    structuredClone(initialNonTestProfile),
  );
  databaseState.queryLog = [];
  databaseState.connectCalls = 0;
  databaseState.endCalls = 0;

  fetchMock = vi.fn(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/healthz") {
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }

    if (url.pathname === "/v1/users") {
      const email = url.searchParams.get("email_address[]")?.toLowerCase();
      const user = [...users.values()].find(
        (candidate) => candidate.email.toLowerCase() === email,
      );
      return new Response(JSON.stringify(user ? [user] : []), { status: 200 });
    }

    if (
      url.pathname === "/v1/sessions" &&
      (!init?.method || init.method === "GET")
    ) {
      const userId = url.searchParams.get("user_id");
      const user = [...users.values()].find(
        (candidate) => candidate.id === userId,
      );
      return new Response(JSON.stringify(user?.sessions ?? []), {
        status: 200,
      });
    }

    const revokeMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/revoke$/);
    if (revokeMatch && init?.method === "POST") {
      for (const user of users.values()) {
        const session = user.sessions.find(
          (candidate) => candidate.id === decodeURIComponent(revokeMatch[1]),
        );
        if (session) session.status = "revoked";
      }
      return new Response(null, { status: 200 });
    }

    throw new Error(
      `Unexpected Clerk fixture request: ${init?.method ?? "GET"} ${url}`,
    );
  });
  vi.stubGlobal("fetch", fetchMock);
}

function setReleaseEnvironment(
  baseUrl = "https://vendor-watch.replit.dev/",
): void {
  const values: Record<string, string> = {
    VENDOR_WATCH_REAL_CLERK_E2E: "1",
    VENDOR_WATCH_E2E_BASE_URL: baseUrl,
    CLERK_SECRET_KEY: "fixture-clerk-secret",
    SESSION_SECRET: "fixture-session-secret-at-least-32-characters",
    DATABASE_URL: "postgres://fixture",
    VENDOR_WATCH_E2E_ALLOWED_EMAIL: emails.allowed,
    VENDOR_WATCH_E2E_REJECTED_EMAIL: emails.rejected,
    VENDOR_WATCH_E2E_ONBOARDING_EMAIL: emails.onboarding,
    VENDOR_WATCH_E2E_EXPIRED_EMAIL: emails.expired,
    VENDOR_WATCH_E2E_ADMIN_EMAIL: emails.admin,
    VENDOR_WATCH_E2E_MEMBER_EMAIL: emails.member,
    VENDOR_WATCH_ALLOWED_CLERK_USER_IDS:
      "allowed-user-id,onboarding-user-id,expired-user-id,admin-user-id,member-user-id",
    VENDOR_WATCH_ADMIN_CLERK_USER_IDS: "admin-user-id",
  };
  for (const [name, value] of Object.entries(values)) {
    if (!originalEnv.has(name)) originalEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
  const invitationOptIn = "VENDOR_WATCH_EMAIL_VERIFICATION_E2E";
  if (!originalEnv.has(invitationOptIn)) {
    originalEnv.set(invitationOptIn, process.env[invitationOptIn]);
  }
  delete process.env[invitationOptIn];
}

function enableInvitationVerificationIdentity(
  email = "invitation+clerk_test@vendor-watch.test",
): UserFixture {
  const invitee: UserFixture = {
    id: "invitation-user-id",
    email,
    email_addresses: [
      {
        email_address: email,
        verification: { status: "unverified" },
      },
    ],
    role: "invitation",
    public_metadata: { vendor_watch_e2e: "invitation" },
    sessions: [{ id: "invitation-active-session", status: "active" }],
  };
  users.set("invitation", invitee);
  databaseState.profiles.set(invitee.id, {
    userId: invitee.id,
    companyName: "Stale invitation profile",
    environment: "development",
    dataTypes: ["old data"],
    trafficTier: "low",
    fallbackProvider: "openai",
    onboardingComplete: false,
  });
  databaseState.memberships.set(invitee.id, {
    workspaceId: "vendor-watch-default",
    userId: invitee.id,
    role: "member",
    status: "active",
  });
  const mismatchEmail = "invitation-mismatch@vendor-watch.test";
  const mismatchIdentity: UserFixture = {
    id: "invitation-mismatch-user-id",
    email: mismatchEmail,
    email_addresses: [
      {
        email_address: mismatchEmail,
        verification: { status: "verified" },
      },
    ],
    role: "invitation-mismatch",
    public_metadata: { vendor_watch_e2e: "invitation-mismatch" },
    sessions: [{ id: "invitation-mismatch-active-session", status: "active" }],
  };
  users.set("invitation-mismatch", mismatchIdentity);
  databaseState.profiles.set(mismatchIdentity.id, {
    userId: mismatchIdentity.id,
    companyName: "Stale mismatch profile",
    environment: "development",
    dataTypes: ["old data"],
    trafficTier: "low",
    fallbackProvider: "openai",
    onboardingComplete: false,
  });
  databaseState.memberships.set(mismatchIdentity.id, {
    workspaceId: "vendor-watch-default",
    userId: mismatchIdentity.id,
    role: "member",
    status: "active",
  });

  for (const [name, value] of [
    ["VENDOR_WATCH_EMAIL_VERIFICATION_E2E", "1"],
    ["VENDOR_WATCH_E2E_INVITATION_EMAIL", email],
    ["VENDOR_WATCH_E2E_INVITATION_MISMATCH_EMAIL", mismatchEmail],
    ["CLERK_SECRET_KEY", "sk_test_fixture_secret"],
    [
      "VENDOR_WATCH_ALLOWED_CLERK_USER_IDS",
      "allowed-user-id,onboarding-user-id,expired-user-id,admin-user-id,member-user-id,invitation-user-id,invitation-mismatch-user-id",
    ],
  ]) {
    if (!originalEnv.has(name)) originalEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
  return invitee;
}

async function runGlobalSetup(): Promise<() => Promise<void>> {
  const teardown = await globalSetup();
  pendingTeardowns.push(teardown);
  return teardown;
}

async function runTeardown(teardown: () => Promise<void>): Promise<void> {
  await teardown();
  const index = pendingTeardowns.lastIndexOf(teardown);
  if (index !== -1) pendingTeardowns.splice(index, 1);
}

type SharedProfileFixture = {
  companyName: string;
  environment: string;
  dataTypes: string[];
  trafficTier: string;
  fallbackProvider: string | null;
  onboardingComplete: boolean;
};

async function runFailedBrowserCheck(
  originalProfile: SharedProfileFixture | null,
  failureMode: "test" | "launch" = "test",
): Promise<void> {
  const fixtureDirectory = await mkdtemp(
    path.join(os.tmpdir(), "vendor-watch-profile-restoration-"),
  );
  const fixturePath = path.join(fixtureDirectory, "shared-profile.json");
  const setupMarkerPath = path.join(fixtureDirectory, "setup-marker.json");
  const originalState = {
    workspaceId: "isolated-playwright-fixture",
    profile: originalProfile,
  };

  try {
    await writeFile(fixturePath, JSON.stringify(originalState));
    const childEnvironment = {
      ...process.env,
      VENDOR_WATCH_PROFILE_RESTORE_FIXTURE: fixturePath,
      VENDOR_WATCH_PROFILE_RESTORE_SETUP_MARKER: setupMarkerPath,
    };
    for (const name of Object.keys(childEnvironment)) {
      if (
        name === "DATABASE_URL" ||
        name.startsWith("CLERK_") ||
        name.startsWith("VITE_CLERK_") ||
        name.startsWith("VENDOR_WATCH_E2E_") ||
        name === "VENDOR_WATCH_REAL_CLERK_E2E"
      ) {
        delete childEnvironment[name];
      }
    }
    childEnvironment.VENDOR_WATCH_PROFILE_RESTORE_FIXTURE = fixturePath;
    childEnvironment.VENDOR_WATCH_PROFILE_RESTORE_SETUP_MARKER =
      setupMarkerPath;
    if (failureMode === "launch") {
      childEnvironment.PLAYWRIGHT_BROWSERS_PATH = path.join(
        fixtureDirectory,
        "missing-playwright-browsers",
      );
    }

    const configPath = path.resolve(
      import.meta.dirname,
      "../../playwright.profile-restoration.config.ts",
    );
    const packageRoot = path.resolve(import.meta.dirname, "../..");
    const result = spawnSync(
      "pnpm",
      [
        "exec",
        "playwright",
        "test",
        "--config",
        configPath,
        "--project=chromium",
      ],
      {
        cwd: packageRoot,
        env: childEnvironment,
        encoding: "utf8",
        timeout: 90_000,
      },
    );
    const transcript = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(JSON.parse(await readFile(setupMarkerPath, "utf8"))).toEqual({
      workspaceId: originalState.workspaceId,
      profile: {
        companyName: "Temporary browser profile",
        environment: "production",
        dataTypes: ["test fixture"],
        trafficTier: "medium",
        fallbackProvider: "anthropic",
        onboardingComplete: false,
      },
    });
    if (failureMode === "launch") {
      expect(transcript).toContain("Executable doesn't exist at");
      expect(transcript).not.toContain(
        "Intentional browser failure after profile setup",
      );
    } else {
      expect(transcript).toContain("intentionally fails after profile setup");
      expect(transcript).toContain(
        "Intentional browser failure after profile setup",
      );
    }
    expect(JSON.parse(await readFile(fixturePath, "utf8"))).toEqual(
      originalState,
    );
  } finally {
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
}

function observeReleaseState(): Record<(typeof roles)[number], unknown> {
  return Object.fromEntries(
    roles.map((role) => {
      const user = users.get(role);
      return [
        role,
        {
          profile: databaseState.profiles.get(user?.id ?? ""),
          sessions: user?.sessions,
          metadata: user?.public_metadata,
        },
      ];
    }),
  ) as Record<(typeof roles)[number], unknown>;
}

beforeEach(() => {
  resetFixture();
  setReleaseEnvironment();
});

afterEach(async () => {
  for (const teardown of pendingTeardowns.splice(0).reverse()) {
    await teardown();
  }
  vi.unstubAllGlobals();
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  originalEnv.clear();
});

describe("release-only Clerk global setup", () => {
  it("checks Google sign-in previews without Clerk identities or database access", async () => {
    const googleE2EFlag = "VENDOR_WATCH_GOOGLE_SIGN_IN_E2E";
    if (!originalEnv.has(googleE2EFlag)) {
      originalEnv.set(googleE2EFlag, process.env[googleE2EFlag]);
    }
    process.env[googleE2EFlag] = "1";
    delete process.env.VENDOR_WATCH_REAL_CLERK_E2E;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.SESSION_SECRET;
    delete process.env.DATABASE_URL;

    const teardown = await runGlobalSetup();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).pathname).toBe(
      "/api/healthz",
    );
    expect(databaseState.queryLog).toEqual([]);
    await runTeardown(teardown);
  });

  it.skipIf(process.env.VENDOR_WATCH_PROFILE_RESTORATION_E2E !== "1")(
    "restores the shared profile when a Playwright browser test fails",
    async () =>
      runFailedBrowserCheck({
        companyName: "Original shared profile",
        environment: "staging",
        dataTypes: ["internal data"],
        trafficTier: "high",
        fallbackProvider: "openai",
        onboardingComplete: true,
      }),
    100_000,
  );

  it.skipIf(process.env.VENDOR_WATCH_PROFILE_RESTORATION_E2E !== "1")(
    "removes a temporary shared profile when a Playwright browser test fails with no original profile",
    async () => runFailedBrowserCheck(null),
    100_000,
  );

  it.skipIf(process.env.VENDOR_WATCH_PROFILE_RESTORATION_E2E !== "1")(
    "restores the shared profile when a Playwright browser test fails to launch",
    async () =>
      runFailedBrowserCheck(
        {
          companyName: "Original shared profile",
          environment: "staging",
          dataTypes: ["internal data"],
          trafficTier: "high",
          fallbackProvider: "openai",
          onboardingComplete: true,
        },
        "launch",
      ),
    100_000,
  );

  it.skipIf(process.env.VENDOR_WATCH_PROFILE_RESTORATION_E2E !== "1")(
    "removes a temporary shared profile when a Playwright browser test fails to launch with no original profile",
    async () => runFailedBrowserCheck(null, "launch"),
    100_000,
  );

  it("prepares the same safe fixture state without revoking external sessions", async () => {
    await runGlobalSetup();
    const firstState = observeReleaseState();
    const firstQueryLog = databaseState.queryLog.slice();
    const firstNonTestUser = structuredClone(users.get("non-test"));
    const firstNonTestProfile = structuredClone(
      databaseState.profiles.get(initialNonTestUser.id),
    );

    await runGlobalSetup();
    const secondState = observeReleaseState();

    expect(secondState).toEqual(firstState);
    expect(firstState).toMatchObject({
      allowed: {
        profile: { ...completedProfile, userId: "allowed-user-id" },
        sessions: [{ id: "allowed-active-session", status: "active" }],
      },
      rejected: { profile: undefined, sessions: [{ status: "active" }] },
      onboarding: { profile: undefined, sessions: [{ status: "active" }] },
      expired: {
        profile: { ...completedProfile, userId: "expired-user-id" },
        sessions: [{ id: "expired-active-session", status: "active" }],
      },
      admin: {
        profile: { ...completedProfile, userId: "admin-user-id" },
        sessions: [{ id: "admin-active-session", status: "active" }],
      },
      member: {
        profile: { ...completedProfile, userId: "member-user-id" },
        sessions: [{ id: "member-active-session", status: "active" }],
      },
    });
    expect(databaseState.workspaceProfile).toEqual({
      workspaceId: "vendor-watch-default",
      companyName: "",
      environment: "production",
      dataTypes: [],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: false,
    });
    expect(databaseState.memberships.get("onboarding-user-id")).toMatchObject({
      workspaceId: "vendor-watch-default",
      role: "member",
      status: "active",
    });
    expect(databaseState.memberships.get("member-user-id")).toMatchObject({
      workspaceId: "vendor-watch-default",
      role: "member",
      status: "active",
    });
    expect(users.get("non-test")).toEqual(firstNonTestUser);
    expect(databaseState.profiles.get(initialNonTestUser.id)).toEqual(
      firstNonTestProfile,
    );
    expect(
      databaseState.queryLog.filter(({ text }) => text.startsWith("DELETE")),
    ).toHaveLength(4);
    expect(databaseState.queryLog).toEqual([
      ...firstQueryLog,
      ...firstQueryLog,
    ]);
    expect(databaseState.connectCalls).toBe(2);
    expect(databaseState.endCalls).toBe(0);

    const requestedUserIds = fetchMock.mock.calls
      .filter(([input]) => new URL(String(input)).pathname === "/v1/users")
      .map(([input]) => {
        const url = new URL(String(input));
        const email = url.searchParams.get("email_address[]");
        return [...users.values()].find((user) => user.email === email)?.id;
      });
    expect(requestedUserIds).not.toContain(initialNonTestUser.id);
  });

  it("restores the original workspace profile after the run", async () => {
    const teardown = await runGlobalSetup();

    expect(databaseState.workspaceProfile).toEqual({
      workspaceId: "vendor-watch-default",
      companyName: "",
      environment: "production",
      dataTypes: [],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: false,
    });

    await runTeardown(teardown);

    expect(databaseState.workspaceProfile).toEqual(originalWorkspaceProfile);
    expect(databaseState.endCalls).toBe(1);
  });

  it("removes the temporary workspace profile when none existed before the run", async () => {
    databaseState.workspaceProfile = undefined;

    const teardown = await runGlobalSetup();
    expect(databaseState.workspaceProfile).toMatchObject({
      workspaceId: "vendor-watch-default",
      companyName: "",
      onboardingComplete: false,
    });

    await runTeardown(teardown);

    expect(databaseState.workspaceProfile).toBeUndefined();
    expect(databaseState.endCalls).toBe(1);
  });

  it("prepares only a marked, unverified invitation identity and removes stale invitation state", async () => {
    const invitee = enableInvitationVerificationIdentity();
    const mismatchIdentity = users.get("invitation-mismatch")!;
    const teardown = await runGlobalSetup();

    expect(invitee.sessions).toEqual([
      { id: "invitation-active-session", status: "active" },
    ]);
    expect(databaseState.profiles.has(invitee.id)).toBe(false);
    expect(databaseState.memberships.has(invitee.id)).toBe(false);
    expect(mismatchIdentity.sessions).toEqual([
      {
        id: "invitation-mismatch-active-session",
        status: "active",
      },
    ]);
    expect(databaseState.profiles.has(mismatchIdentity.id)).toBe(false);
    expect(databaseState.memberships.has(mismatchIdentity.id)).toBe(false);
    expect(
      databaseState.queryLog.some(
        ({ text, values }) =>
          text.startsWith('DELETE FROM "vendor_watch_invitations"') &&
          values?.[0] === "vendor-watch-default" &&
          values?.[1] === invitee.email.toLowerCase(),
      ),
    ).toBe(true);
    expect(
      databaseState.queryLog.some(
        ({ text, values }) =>
          text.startsWith('DELETE FROM "vendor_watch_members"') &&
          values?.[0] === "vendor-watch-default" &&
          values?.[1] === invitee.id,
      ),
    ).toBe(true);
    expect(
      databaseState.queryLog.some(
        ({ text, values }) =>
          text.startsWith('DELETE FROM "vendor_watch_members"') &&
          values?.[0] === "vendor-watch-default" &&
          values?.[1] === mismatchIdentity.id,
      ),
    ).toBe(true);

    await runTeardown(teardown);
  });

  it("refuses an unmarked invitation-mismatch identity before revoking sessions or resetting data", async () => {
    const invitee = enableInvitationVerificationIdentity();
    const mismatchIdentity = users.get("invitation-mismatch")!;
    mismatchIdentity.public_metadata = { vendor_watch_e2e: false };

    await expect(globalSetup()).rejects.toThrow(
      /public metadata must include vendor_watch_e2e/,
    );
    expect(invitee.sessions).toEqual([
      { id: "invitation-active-session", status: "active" },
    ]);
    expect(mismatchIdentity.sessions).toEqual([
      {
        id: "invitation-mismatch-active-session",
        status: "active",
      },
    ]);
    expect(
      fetchMock.mock.calls.some(([input]) =>
        new URL(String(input)).pathname.endsWith("/revoke"),
      ),
    ).toBe(false);
    expect(databaseState.queryLog).toEqual([]);
  });

  it("refuses an unmarked invitation identity before revoking sessions or resetting data", async () => {
    const invitee = enableInvitationVerificationIdentity();
    invitee.public_metadata = { vendor_watch_e2e: false };

    await expect(globalSetup()).rejects.toThrow(
      /public metadata must include vendor_watch_e2e/,
    );
    expect(invitee.sessions).toEqual([
      { id: "invitation-active-session", status: "active" },
    ]);
    expect(
      fetchMock.mock.calls.some(([input]) =>
        new URL(String(input)).pathname.endsWith("/revoke"),
      ),
    ).toBe(false);
    expect(databaseState.queryLog).toEqual([]);
  });

  it("refuses a previously verified invitation identity before resetting it", async () => {
    const invitee = enableInvitationVerificationIdentity();
    invitee.email_addresses[0]!.verification = { status: "verified" };

    await expect(globalSetup()).rejects.toThrow(
      /must be an unverified Clerk email address/,
    );
    expect(invitee.sessions).toEqual([
      { id: "invitation-active-session", status: "active" },
    ]);
    expect(databaseState.queryLog).toEqual([]);
  });

  it("refuses a production Clerk key before contacting identities or resetting data", async () => {
    const invitee = enableInvitationVerificationIdentity();
    process.env.CLERK_SECRET_KEY = "sk_live_fixture_secret";

    await expect(globalSetup()).rejects.toThrow(
      /requires a Clerk Development secret key/,
    );
    expect(invitee.sessions).toEqual([
      { id: "invitation-active-session", status: "active" },
    ]);
    expect(databaseState.queryLog).toEqual([]);
  });

  it("keeps the published-host guard active", async () => {
    process.env.VENDOR_WATCH_E2E_BASE_URL = "https://vendor-watch.replit.app/";

    await expect(globalSetup()).rejects.toThrow(
      /published Replit app|outside localhost or a Replit preview/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(databaseState.queryLog).toEqual([]);
    expect(users.get("non-test")).toEqual(initialNonTestUser);
    expect(databaseState.profiles.get(initialNonTestUser.id)).toEqual(
      initialNonTestProfile,
    );
  });

  it.each([
    "http://localhost:4173/",
    "http://127.0.0.1:4173/",
    "http://[::1]:4173/",
    "https://example.com/",
    "https://user:password@vendor-watch.replit.dev/",
    "https://vendor-watch.replit.dev/?token=unsafe",
  ])(
    "rejects unsafe preview URL %s before readiness or identity access",
    async (baseUrl) => {
      process.env.VENDOR_WATCH_E2E_BASE_URL = baseUrl;

      await expect(globalSetup()).rejects.toThrow(
        /published Replit app|outside a Replit preview|credentials, query parameters/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(databaseState.queryLog).toEqual([]);
    },
  );

  it("requires the preview health endpoint before touching Clerk or the database", async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ status: "starting" }), { status: 503 }),
    );

    await expect(globalSetup()).rejects.toThrow(/health check failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0][0])).pathname).toBe(
      "/api/healthz",
    );
    expect(databaseState.queryLog).toEqual([]);
  });

  it("requires separate administrator bootstrap and member identities", async () => {
    process.env.VENDOR_WATCH_ADMIN_CLERK_USER_IDS = "member-user-id";

    await expect(globalSetup()).rejects.toThrow(
      /must include the admin E2E identity/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(databaseState.queryLog).toEqual([]);
  });
});
