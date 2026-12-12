import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { parse as parseCsv } from "csv-parse/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pendingInvitationReturnUrl } from "../src/components/workspace/WorkspaceFlow";

const uiState = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: false },
  sessionError: null as string | null,
  activeWorkspaceId: "vendor-watch-default",
  sessionRefetch: vi.fn(async () => ({ isError: false })),
  sessionRole: "member" as "member" | "admin",
  profile: {
    companyName: "",
    environment: "production",
    dataTypes: [] as string[],
    trafficTier: "medium",
    fallbackProvider: null as string | null,
    onboardingComplete: false,
    canImportLegacyProfile: false,
  },
  legacyProfile: {
    companyName: "Saved Northstar profile",
    environment: "staging",
    dataTypes: ["Customer data"],
    trafficTier: "high",
    onboardingComplete: true,
    canImportLegacyProfile: false,
  },
  dashboard: {
    monitoredVendors: 0,
    totalVendors: 0,
    needsReview: 0,
    highImpact: 0,
    upcoming: 0,
    lastScan: "2026-08-31T00:00:00.000Z",
    riskDistribution: { critical: 0, high: 0, medium: 0, low: 0 },
    recentChanges: [],
    coverage: { sources: 0, documents: 0, reliability: 100 },
  },
  signOut: vi.fn(),
  signUpWithPassword: vi.fn(async (_variables: { data: Record<string, unknown> }) => ({
    message: "If this email can be registered, we’ll send a verification link.",
  })),
  verifyPasswordEmail: vi.fn(async (_variables: { data: { token: string } }) => ({
    authenticated: true,
    workspaceAccessRevoked: false,
    user: { id: "browser-test-user", role: "member", status: "active", email: "browser@example.com", authProvider: "password" },
  })),
  captureCampaignAttribution: vi.fn(),
  rememberAuthIntent: vi.fn(),
  trackEvent: vi.fn(),
  trackCampaignEvent: vi.fn(),
  sendTestEmail: vi.fn(),
  createBillingPortal: vi.fn(),
  createPaddleCheckout: vi.fn(async (_variables: { data: { plan: "pro" | "team"; cadence: "monthly" | "yearly" } }) => ({
    checkoutUrl: "https://checkout.paddle.test/example",
  })),
  cancelPendingCheckout: vi.fn(),
  cancelPendingCheckoutWorkspaces: [] as string[],
  cancelPendingCheckoutReservations: [] as string[],
  cancelPendingCheckoutError: null as unknown,
  billingPendingCheckout: null as {
    reservationId: string;
    plan: "pro" | "team";
    cadence: "monthly" | "yearly";
    environment: "sandbox" | "production";
  } | null,
  billingInherited: false,
  billingPlan: "team" as "starter" | "pro" | "team",
  billingStatus: "active" as string | null,
  billingCancelAtPeriodEnd: false,
  billingCanceledAt: null as string | null,
  providerWatchLimit: {
    workspaceId: "vendor-watch-default",
    plan: "starter" as "starter" | "pro" | "team",
    maxMonitoredProviders: 2,
    monitoredProviders: 0,
    overLimit: false,
    scannedProviders: [] as Array<{ id: number; name: string }>,
    excludedProviders: [] as Array<{ id: number; name: string }>,
  },
  providerWatchLimitQueries: [] as Array<{ query?: { queryKey?: unknown[]; enabled?: boolean; staleTime?: number } }>,
  billingCanManageSubscription: true,
  billingSummaryQueries: [] as Array<{
    query?: {
      queryKey?: unknown[];
      enabled?: boolean;
      staleTime?: number;
      refetchOnMount?: "always" | boolean;
      refetchInterval?: number;
      refetchIntervalInBackground?: boolean;
    };
  }>,
  useLiveBillingSummaryQuery: false,
  billingSummaryRefetch: null as (() => Promise<unknown>) | null,
  billingSummaryQueryError: null as Error | null,
  billingSummaryQueryDelay: null as Promise<void> | null,
  billingSummaryWorkspaceIdOverride: null as string | null,
  vendors: [] as Array<{
    id: number;
    name: string;
    slug: string;
    category: string;
    description: string;
    accent: string;
    monitored: boolean;
    sourceCount: number;
    lastChecked: string;
    changeCount: number;
  }>,
  updateVendorMonitoring: vi.fn(),
  updateProviderScanCoverage: vi.fn(),
  checkoutEnabled: false,
  checkoutHistory: [] as Array<{
    id: number;
    transactionId: string;
    plan: "pro" | "team";
    cadence: "monthly" | "yearly";
    environment: "sandbox" | "production";
    outcome: "canceled" | "expired" | "missing_transaction" | "cleanup_failed" | "reconciled";
    terminalState: "canceled" | "expired" | "missing_transaction" | null;
    createdAt: string;
  }>,
  checkoutHistoryIsLoading: false,
  checkoutHistoryIsFetching: false,
  checkoutHistoryIsError: false,
  checkoutHistoryIsSuccess: true,
  checkoutHistoryIsPlaceholderData: false,
  updateAiSettings: vi.fn(),
  updateProfile: vi.fn(),
  importLegacyProfile: vi.fn(),
  updateProfileError: null as unknown,
  importLegacyProfileError: null as unknown,
  profileAfterConflict: null as {
    companyName: string;
    environment: string;
    dataTypes: string[];
    trafficTier: string;
    fallbackProvider: string | null;
    onboardingComplete: boolean;
    canImportLegacyProfile: boolean;
  } | null,
  refetchProfile: vi.fn(),
  notificationCenter: {
    preferences: {
      id: 1,
      notificationEmail: "alerts@example.com",
      urgentAlertsEnabled: true,
      weeklyDigestEnabled: true,
      analysisFallbackAlertsEnabled: false,
      urgentThreshold: 75,
      updatedAt: "2026-09-18T12:00:00.000Z",
    },
    digest: {
      generatedAt: "2026-09-18T12:00:00.000Z",
      unresolvedCount: 2,
      upcomingCount: 1,
      unresolvedChanges: [],
      upcomingChanges: [],
    },
    deliveries: [],
  },
  aiSettings: {
    id: 1,
    analysisPrimaryProvider: "replicate" as "replicate" | "openai",
    analysisFallbackProvider: null as "replicate" | "openai" | null,
    availableProviders: [
      {
        id: "replicate" as const,
        label: "Replicate",
        enabled: true,
        detail: "Connected and currently used for provider-change analysis.",
      },
      {
        id: "openai" as const,
        label: "OpenAI",
        enabled: false,
        detail: "Unavailable until the Replit-managed OpenAI integration is connected.",
      },
    ],
    updatedAt: "2026-09-18T12:00:00.000Z",
  },
}));

vi.mock("@workspace/api-client-react", async () => {
  const { useQuery } = await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query");
  const billingSummary = () => ({
    workspaceId: uiState.billingSummaryWorkspaceIdOverride ?? uiState.activeWorkspaceId,
    billingWorkspaceName: "Billing Workspace",
    plan: uiState.billingPlan,
    status: uiState.billingStatus,
    currentPeriodEndsAt: "2099-01-01T00:00:00.000Z",
    canceledAt: uiState.billingCanceledAt,
    cancelAtPeriodEnd: uiState.billingCancelAtPeriodEnd,
    inherited: uiState.billingInherited,
    canManageSubscription: uiState.billingCanManageSubscription,
    pendingCheckout: uiState.billingPendingCheckout,
  });
  return ({
  getGetChangeQueryKey: (id: number) => ["change", id],
  getGetPlatformAiProviderSettingsQueryKey: () => ["platform-ai-settings"],
  getGetDashboardQueryKey: () => ["dashboard"],
  getGetExposureProfileQueryKey: () => ["profile"],
  getGetNotificationCenterQueryKey: () => ["notifications"],
  getGetNotificationInboxQueryKey: () => ["/api/notifications/inbox"],
  useGetNotificationInbox: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useUpdateNotificationInboxState: () => ({ isPending: false, mutate: vi.fn() }),
  useDismissProductAnnouncement: () => ({ isPending: false, mutate: vi.fn() }),
  getGetSlackIntegrationStatusQueryKey: () => ["slack-status"],
  getGetSlackIntegrationUpdatesQueryKey: () => ["slack-updates"],
  getGetPaddleBillingSummaryQueryKey: () => ["paddle-billing-summary"],
  getGetProviderWatchLimitQueryKey: () => ["provider-watch-limit"],
  getListPaddleCheckoutHistoryQueryKey: (params?: { workspaceId?: string }) => ["/api/billing/paddle/checkout-history", ...(params ? [params] : [])],
  getGetPaddleCheckoutConfigQueryKey: () => ["paddle-checkout-config"],
  getGetAuthSessionQueryKey: () => ["auth-session"],
  getListMyWorkspacesQueryKey: () => ["workspaces"],
  getListChangesQueryKey: () => ["changes"],
  getListVendorsQueryKey: () => ["vendors"],
  getListModelLifecycleReviewsQueryKey: () => ["model-lifecycle-reviews"],
  useAnalyzeChange: () => ({ isPending: false, mutate: vi.fn() }),
  useGetChange: () => ({ data: undefined, error: null, isError: false, isLoading: false, refetch: vi.fn() }),
  useGetPlatformAiProviderSettings: () => ({ data: uiState.aiSettings, error: null, isError: false, isLoading: false, refetch: vi.fn() }),
  useListModelLifecycleReviews: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
  useListAssignableMembers: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
  useSaveModelLifecycleReview: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useGetAuthSession: () => uiState.sessionError
    ? { data: undefined, error: new Error(uiState.sessionError), isError: true, isLoading: false, refetch: uiState.sessionRefetch }
    : { data: { authenticated: true, user: { id: "browser-test-user", role: uiState.sessionRole, status: 'active', workspaceId: uiState.activeWorkspaceId } }, error: null, isError: false, isLoading: false, refetch: uiState.sessionRefetch },
  useSignInWithPassword: () => ({
    mutateAsync: vi.fn(async () => ({
      authenticated: true,
      workspaceAccessRevoked: false,
      user: { id: "browser-test-user", role: "member", status: "active", email: "browser@example.com", authProvider: "password" },
    })),
  }),
  useSignUpWithPassword: () => ({
    mutateAsync: (variables: { data: Record<string, unknown> }) => uiState.signUpWithPassword(variables),
  }),
  useRequestPasswordReset: () => ({
    mutateAsync: vi.fn(async () => ({ message: "If an account matches that email, we’ll send a password reset link." })),
  }),
  useResetPassword: () => ({
    mutateAsync: vi.fn(async () => ({ message: "Your password has been updated. Sign in with your new password." })),
  }),
  useVerifyPasswordEmail: () => ({
    mutateAsync: (variables: { data: { token: string } }) => uiState.verifyPasswordEmail(variables),
  }),
  useGetPaddleBillingSummary: (options?: { query?: {
    queryKey?: unknown[];
    enabled?: boolean;
    staleTime?: number;
    refetchOnMount?: "always" | boolean;
    refetchInterval?: number;
    refetchIntervalInBackground?: boolean;
  } }) => {
    uiState.billingSummaryQueries.push(options ?? {});
    if (uiState.useLiveBillingSummaryQuery) {
      const queryKey = options?.query?.queryKey ?? ["paddle-billing-summary"];
      const query = useQuery({
        queryKey,
        queryFn: async () => {
          if (uiState.billingSummaryQueryError) throw uiState.billingSummaryQueryError;
          if (uiState.billingSummaryQueryDelay) await uiState.billingSummaryQueryDelay;
          return billingSummary();
        },
        ...options?.query,
        retry: false,
      });
      uiState.billingSummaryRefetch = () => query.refetch();
      return { ...query, queryKey };
    }
    return ({
      data: options?.query?.enabled === false ? undefined : {
        ...billingSummary(),
      },
      error: null,
      isError: false,
      isLoading: false,
      isFetching: false,
      isSuccess: true,
      refetch: vi.fn(),
    });
  },
  useGetProviderWatchLimit: (options?: { query?: { queryKey?: unknown[]; enabled?: boolean; staleTime?: number; refetchInterval?: number; refetchIntervalInBackground?: boolean } }) => {
    uiState.providerWatchLimitQueries.push(options ?? {});
    return ({
    data: uiState.providerWatchLimit,
    error: null,
    isError: false,
    isLoading: false,
    isFetching: false,
    });
  },
  useUpdateProviderScanCoverage: () => ({
    isPending: false,
    isError: false,
    mutate: (variables: unknown, callbacks: unknown) => uiState.updateProviderScanCoverage(variables, callbacks),
  }),
  useListPaddleCheckoutHistory: (params?: { workspaceId?: string }) => ({
    data: uiState.checkoutHistory,
    queryKey: ["/api/billing/paddle/checkout-history", ...(params ? [params] : [])],
    error: null,
    isError: uiState.checkoutHistoryIsError,
    isLoading: uiState.checkoutHistoryIsLoading,
    isFetching: uiState.checkoutHistoryIsFetching,
    isSuccess: uiState.checkoutHistoryIsSuccess,
    isPlaceholderData: uiState.checkoutHistoryIsPlaceholderData,
    refetch: vi.fn(),
  }),
  useGetPaddleCheckoutConfig: () => ({
    data: { enabled: uiState.checkoutEnabled, environment: "sandbox", clientToken: null },
    isError: false,
  }),
  useCreatePaddleCheckout: () => ({
    isPending: false,
    mutateAsync: (variables: { data: { plan: "pro" | "team"; cadence: "monthly" | "yearly" } }) =>
      uiState.createPaddleCheckout(variables),
  }),
  useSubmitEnterpriseInquiry: () => ({
    isPending: false,
    isError: false,
    mutate: vi.fn(),
  }),
  useCreatePaddlePortalSession: () => ({
    isPending: false,
    isError: false,
    error: null,
    reset: vi.fn(),
    mutate: (_variables: undefined, _callbacks: {
      onSuccess?: (result: { portalUrl: string }) => void;
      onError?: (error: unknown) => void;
    }) => uiState.createBillingPortal(),
  }),
  useCancelPaddlePendingCheckout: () => ({
    isPending: false,
    reset: vi.fn(),
    mutate: (variables: { data: { reservationId: string } }, callbacks: {
      onSuccess?: (result: { cancelled: true }) => void;
      onError?: (error: unknown) => void;
      onSettled?: () => void;
    }) => {
      uiState.cancelPendingCheckout();
      uiState.cancelPendingCheckoutWorkspaces.push(uiState.activeWorkspaceId);
      uiState.cancelPendingCheckoutReservations.push(variables.data.reservationId);
      if (uiState.cancelPendingCheckoutError) {
        callbacks.onError?.(uiState.cancelPendingCheckoutError);
        callbacks.onSettled?.();
        return;
      }
      callbacks.onSuccess?.({ cancelled: true });
      callbacks.onSettled?.();
    },
  }),
  useListMyWorkspaces: () => ({ data: [], error: null, isError: false, isLoading: false, refetch: vi.fn() }),
  useSelectActiveWorkspace: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useGetDashboard: () => ({ data: uiState.dashboard, error: null, isError: false, isLoading: false }),
  useListVendors: () => ({
    data: uiState.vendors,
    error: null,
    isError: false,
    isLoading: false,
    refetch: vi.fn(),
  }),
  useGetExposureProfile: () => ({
    data: uiState.profile,
    error: null,
    isError: false,
    isLoading: false,
    refetch: uiState.refetchProfile,
  }),
  useImportLegacyExposureProfile: () => ({
    isPending: false,
    isError: false,
    mutate: (_variables: undefined, callbacks: {
      onSuccess?: (profile: typeof uiState.profile) => void;
      onError?: (error: unknown) => void;
    }) => {
      uiState.importLegacyProfile();
      if (uiState.importLegacyProfileError) {
        if (uiState.profileAfterConflict) uiState.profile = uiState.profileAfterConflict;
        callbacks.onError?.(uiState.importLegacyProfileError);
        return;
      }
      uiState.profile = { ...uiState.legacyProfile, canImportLegacyProfile: false };
      callbacks.onSuccess?.(uiState.profile);
    },
  }),
  useGetNotificationCenter: () => ({ data: uiState.notificationCenter, error: null, isError: false, isLoading: false, refetch: vi.fn() }),
  useGetSlackIntegrationStatus: () => ({
    data: { enabled: false, configured: false, status: "disconnected", channelId: null, channelName: null },
    isError: false,
    isLoading: false,
    refetch: vi.fn(),
  }),
  useGetSlackIntegrationUpdates: () => ({
    data: { updatedAt: null },
    isError: false,
    isLoading: false,
  }),
  useHealthCheck: () => ({ data: { status: "ok" }, isError: false, isLoading: false }),
  useListChanges: () => ({ data: [], error: null, isError: false, isLoading: false }),
  useReviewChange: () => ({ isPending: false, isError: false, isSuccess: false, mutate: vi.fn() }),
  useSendWeeklyDigest: () => ({ isPending: false, isError: false, isSuccess: false, mutate: vi.fn() }),
  useSendNotificationTestEmail: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    isSuccess: false,
    mutate: (_options: undefined, callbacks: { onSuccess?: (result: { delivery: Record<string, unknown> }) => void }) => {
      const result = {
        delivery: {
          id: 99,
          workspaceId: "vendor-watch-default",
          type: "settings_test",
          status: "accepted",
          recipientEmail: uiState.notificationCenter.preferences.notificationEmail,
          changeId: null,
          subject: "Vendors Eye email delivery test",
          score: null,
          evidenceUrl: null,
          effectiveDate: null,
          recommendation: null,
          summary: { kind: "settings_test" },
          providerMessageId: "test-message-id",
          attemptCount: 1,
          sentAt: "2026-09-18T12:00:00.000Z",
          failureReason: null,
          quarantineReason: null,
          quarantinedAt: null,
        },
      };
      uiState.sendTestEmail(result);
      callbacks.onSuccess?.(result);
    },
  }),
  useUpdateExposureProfile: () => ({
    isPending: false,
    isError: false,
    mutate: (options: { data: typeof uiState.profile }, callbacks: {
      onSuccess?: (profile: typeof uiState.profile) => void;
      onError?: (error: unknown) => void;
    }) => {
      uiState.updateProfile(options.data);
      if (uiState.updateProfileError) {
        if (uiState.profileAfterConflict) uiState.profile = uiState.profileAfterConflict;
        callbacks.onError?.(uiState.updateProfileError);
        return;
      }
      uiState.profile = { ...options.data, onboardingComplete: true, canImportLegacyProfile: false };
      callbacks.onSuccess?.(uiState.profile);
    },
  }),
  useUpdatePlatformAiProviderSettings: () => ({
    isPending: false,
    isError: false,
    mutate: (
      options: {
        data: {
          analysisPrimaryProvider: "replicate" | "openai";
          analysisFallbackProvider: "replicate" | "openai" | null;
        };
      },
      callbacks: { onSuccess?: (settings: typeof uiState.aiSettings) => void },
    ) => {
      uiState.updateAiSettings(options.data);
      uiState.aiSettings = { ...uiState.aiSettings, ...options.data };
      callbacks.onSuccess?.(uiState.aiSettings);
    },
  }),
  useUpdateNotificationPreferences: () => ({ isPending: false, isError: false, mutate: vi.fn() }),
  useUpdateVendorMonitoring: () => ({
    isPending: false,
    isError: false,
    isSuccess: false,
    mutate: (
      variables: { vendorId: number; data: { monitored: boolean } },
      callbacks?: { onSuccess?: (vendor: (typeof uiState.vendors)[number]) => void },
    ) => {
      const vendor = uiState.vendors.find((item) => item.id === variables.vendorId);
      if (!vendor) return;
      const updated = { ...vendor, monitored: variables.data.monitored };
      uiState.vendors = uiState.vendors.map((item) => item.id === updated.id ? updated : item);
      uiState.updateVendorMonitoring(variables);
      callbacks?.onSuccess?.(updated);
    },
    mutateAsync: async (variables: { vendorId: number; data: { monitored: boolean } }) => {
      const vendor = uiState.vendors.find((item) => item.id === variables.vendorId);
      if (!vendor) throw new Error("Vendor not found");
      const updated = { ...vendor, monitored: variables.data.monitored };
      uiState.vendors = uiState.vendors.map((item) => item.id === updated.id ? updated : item);
      uiState.updateVendorMonitoring(variables);
      return updated;
    },
  }),
  });
});

vi.mock("@/lib/auth-context", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({ ...uiState.auth, userId: uiState.auth.isSignedIn ? "browser-test-user" : null }),
  useAuthActions: () => ({
    signOut: uiState.signOut,
  }),
  useUser: () => ({
    user: {
      firstName: "Browser",
      lastName: "Tester",
      primaryEmailAddress: { emailAddress: "browser@example.com" },
    },
  }),
}));

vi.mock("../src/lib/analytics", () => ({
  captureCampaignAttribution: uiState.captureCampaignAttribution,
  consumeAuthIntent: () => null,
  getCampaignAttribution: () => ({ campaign_source: "producthunt", campaign: "november-launch" }),
  rememberAuthIntent: uiState.rememberAuthIntent,
  trackCampaignEvent: uiState.trackCampaignEvent,
  trackEvent: uiState.trackEvent,
}));

vi.mock("../src/components/admin/AdminConsole", () => ({
  default: () => <div data-testid="page-admin-console">Administration</div>,
}));

vi.mock("../src/components/WorkspaceAlertsSetupGuide", () => ({
  default: () => null,
}));

let App: React.ComponentType;

async function loadAppAtBase(baseUrl: string) {
  vi.stubEnv("BASE_URL", baseUrl);
  vi.resetModules();
  App = (await import("../src/App")).default;
}

beforeEach(async () => {
  await loadAppAtBase("/");
  uiState.auth = { isLoaded: true, isSignedIn: false };
  uiState.sessionError = null;
  uiState.activeWorkspaceId = "vendor-watch-default";
  uiState.sessionRefetch.mockReset();
  uiState.sessionRefetch.mockResolvedValue({ isError: false });
  uiState.sessionRole = "member";
  uiState.profile = {
    companyName: "",
    environment: "production",
    dataTypes: [],
    trafficTier: "medium",
    fallbackProvider: null,
    onboardingComplete: false,
    canImportLegacyProfile: false,
  };
  uiState.legacyProfile = {
    companyName: "Saved Northstar profile",
    environment: "staging",
    dataTypes: ["Customer data"],
    trafficTier: "high",
    onboardingComplete: true,
    canImportLegacyProfile: false,
  };
  uiState.signOut.mockReset();
  uiState.signUpWithPassword.mockReset();
  uiState.verifyPasswordEmail.mockReset();
  uiState.verifyPasswordEmail.mockResolvedValue({
    authenticated: true,
    workspaceAccessRevoked: false,
    user: { id: "browser-test-user", role: "member", status: "active", email: "browser@example.com", authProvider: "password" },
  });
  uiState.captureCampaignAttribution.mockReset();
  uiState.rememberAuthIntent.mockReset();
  uiState.trackEvent.mockReset();
  uiState.trackCampaignEvent.mockReset();
  uiState.sendTestEmail.mockReset();
  uiState.createBillingPortal.mockReset();
  uiState.createPaddleCheckout.mockReset();
  uiState.createPaddleCheckout.mockResolvedValue({
    checkoutUrl: "https://checkout.paddle.test/example",
  });
  uiState.cancelPendingCheckout.mockReset();
  uiState.cancelPendingCheckoutWorkspaces = [];
  uiState.cancelPendingCheckoutReservations = [];
  uiState.cancelPendingCheckoutError = null;
  uiState.billingPendingCheckout = null;
  uiState.billingInherited = false;
  uiState.billingPlan = "team";
  uiState.billingStatus = "active";
  uiState.billingCancelAtPeriodEnd = false;
  uiState.billingCanceledAt = null;
  uiState.providerWatchLimit = {
    workspaceId: uiState.activeWorkspaceId,
    plan: "starter",
    maxMonitoredProviders: 2,
    monitoredProviders: 0,
    overLimit: false,
    scannedProviders: [],
    excludedProviders: [],
  };
  uiState.providerWatchLimitQueries = [];
  uiState.vendors = [
    { id: 1, name: "Anthropic", slug: "anthropic", category: "ai platform", description: "Model and API changes", accent: "#397c70", monitored: false, sourceCount: 4, lastChecked: "2026-11-01T00:00:00.000Z", changeCount: 0 },
    { id: 2, name: "OpenAI", slug: "openai", category: "ai platform", description: "Model and API changes", accent: "#397c70", monitored: false, sourceCount: 4, lastChecked: "2026-11-01T00:00:00.000Z", changeCount: 0 },
    { id: 3, name: "AWS", slug: "aws", category: "cloud", description: "Cloud AI updates", accent: "#397c70", monitored: false, sourceCount: 4, lastChecked: "2026-11-01T00:00:00.000Z", changeCount: 0 },
    { id: 4, name: "Google Cloud", slug: "google-cloud", category: "cloud", description: "Cloud AI updates", accent: "#397c70", monitored: false, sourceCount: 4, lastChecked: "2026-11-01T00:00:00.000Z", changeCount: 0 },
    { id: 5, name: "Azure OpenAI", slug: "azure-openai", category: "cloud", description: "Cloud AI updates", accent: "#397c70", monitored: false, sourceCount: 4, lastChecked: "2026-11-01T00:00:00.000Z", changeCount: 0 },
  ];
  uiState.updateVendorMonitoring.mockReset();
  uiState.updateProviderScanCoverage.mockReset();
  uiState.billingCanManageSubscription = true;
  uiState.billingSummaryQueries = [];
  uiState.useLiveBillingSummaryQuery = false;
  uiState.billingSummaryRefetch = null;
  uiState.billingSummaryQueryError = null;
  uiState.billingSummaryQueryDelay = null;
  uiState.billingSummaryWorkspaceIdOverride = null;
  uiState.checkoutEnabled = false;
  uiState.checkoutHistory = [];
  uiState.checkoutHistoryIsLoading = false;
  uiState.checkoutHistoryIsFetching = false;
  uiState.checkoutHistoryIsError = false;
  uiState.checkoutHistoryIsSuccess = true;
  uiState.checkoutHistoryIsPlaceholderData = false;
  uiState.updateAiSettings.mockReset();
  uiState.updateProfile.mockReset();
  uiState.importLegacyProfile.mockReset();
  uiState.updateProfileError = null;
  uiState.importLegacyProfileError = null;
  uiState.profileAfterConflict = null;
  uiState.refetchProfile.mockReset();
  window.history.pushState({}, "", "/");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ authenticated: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("account access routes", () => {
  it("shows the active workspace watch count and limit on the admin overview", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Monitoring Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.providerWatchLimit = {
      workspaceId: uiState.activeWorkspaceId,
      plan: "starter",
      maxMonitoredProviders: 2,
      monitoredProviders: 3,
      overLimit: true,
      scannedProviders: [
        { id: 1, name: "Anthropic" },
        { id: 2, name: "OpenAI" },
      ],
      excludedProviders: [{ id: 3, name: "AWS" }],
    };
    window.history.pushState({}, "", "/app");

    const view = render(<App />);

    expect(await screen.findByTestId("notice-overview-provider-watch-limit")).toHaveTextContent(
      "3 active watches; the Starter plan allows 2.",
    );
    expect(screen.getByTestId("notice-overview-provider-watch-limit")).toHaveTextContent(
      "Scans include Anthropic, OpenAI. Excluded from scans: AWS.",
    );
    expect(screen.getByTestId("link-overview-provider-watches")).toHaveAttribute("href", "/app/vendors");
    expect(uiState.providerWatchLimitQueries.at(-1)?.query).toMatchObject({
      queryKey: ["provider-watch-limit", uiState.activeWorkspaceId],
      enabled: true,
      staleTime: 0,
      refetchInterval: 60_000,
      refetchIntervalInBackground: false,
    });

    uiState.activeWorkspaceId = "another-workspace";
    view.rerender(<App />);
    expect(screen.queryByTestId("notice-overview-provider-watch-limit")).not.toBeInTheDocument();
    expect(uiState.providerWatchLimitQueries.at(-1)?.query?.queryKey).toEqual([
      "provider-watch-limit",
      "another-workspace",
    ]);
    expect(uiState.providerWatchLimitQueries.at(-1)?.query).toMatchObject({
      enabled: true,
      refetchInterval: 60_000,
      refetchIntervalInBackground: false,
    });

    uiState.providerWatchLimit = {
      workspaceId: "another-workspace",
      plan: "pro",
      maxMonitoredProviders: 8,
      monitoredProviders: 9,
      overLimit: true,
      scannedProviders: [{ id: 1, name: "Anthropic" }],
      excludedProviders: [{ id: 2, name: "OpenAI" }],
    };
    view.rerender(<App />);
    expect(screen.getByTestId("notice-overview-provider-watch-limit")).toHaveTextContent(
      "9 active watches; the Pro plan allows 8.",
    );
  });

  it("does not show the provider watch warning to workspace members", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "member";
    uiState.profile = {
      companyName: "Monitoring Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.providerWatchLimit = {
      workspaceId: uiState.activeWorkspaceId,
      plan: "starter",
      maxMonitoredProviders: 2,
      monitoredProviders: 3,
      overLimit: true,
      scannedProviders: [
        { id: 1, name: "Anthropic" },
        { id: 2, name: "OpenAI" },
      ],
      excludedProviders: [{ id: 3, name: "AWS" }],
    };
    window.history.pushState({}, "", "/app");

    render(<App />);

    await screen.findByTestId("page-overview");
    expect(screen.queryByTestId("notice-overview-provider-watch-limit")).not.toBeInTheDocument();
  });

  it("alerts admins about excess Starter watches and lets them pause one without removing its history", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Monitoring Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.vendors = uiState.vendors.map((vendor, index) => ({
      ...vendor,
      monitored: index < 3,
    }));
    uiState.providerWatchLimit = {
      workspaceId: uiState.activeWorkspaceId,
      plan: "starter",
      maxMonitoredProviders: 2,
      monitoredProviders: 3,
      overLimit: true,
      scannedProviders: [
        { id: 1, name: "Anthropic" },
        { id: 2, name: "OpenAI" },
      ],
      excludedProviders: [{ id: 3, name: "AWS" }],
    };
    window.history.pushState({}, "", "/app/vendors");

    render(<App />);

    const notice = await screen.findByTestId("notice-provider-watch-limit");
    expect(notice).toHaveTextContent("This workspace has 3 active watches");
    expect(notice).toHaveTextContent("Choose exactly 2 providers for scan coverage");
    expect(notice).toHaveTextContent("Other active watches remain on your watchlist but are excluded from scans");
    expect(notice).toHaveTextContent("keeps its existing provider history");

    fireEvent.click(screen.getByTestId("button-toggle-vendor-1"));
    expect(uiState.updateVendorMonitoring).toHaveBeenCalledWith({
      vendorId: 1,
      data: { monitored: false },
    });
    expect(uiState.vendors.find((vendor) => vendor.id === 1)?.monitored).toBe(false);
  });

  it("lets admins save a new selection of providers for scan coverage", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Monitoring Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.vendors = uiState.vendors.map((vendor) => ({
      ...vendor,
      monitored: vendor.id <= 3,
    }));
    uiState.providerWatchLimit = {
      workspaceId: uiState.activeWorkspaceId,
      plan: "starter",
      maxMonitoredProviders: 2,
      monitoredProviders: 3,
      overLimit: true,
      scannedProviders: [
        { id: 1, name: "Anthropic" },
        { id: 2, name: "OpenAI" },
      ],
      excludedProviders: [{ id: 3, name: "AWS" }],
    };
    window.history.pushState({}, "", "/app/vendors");

    render(<App />);

    await screen.findByTestId("notice-provider-watch-limit");
    expect(screen.getByTestId("checkbox-scan-provider-1")).toBeChecked();
    expect(screen.getByTestId("checkbox-scan-provider-3")).not.toBeChecked();

    fireEvent.click(screen.getByTestId("checkbox-scan-provider-1"));
    fireEvent.click(screen.getByTestId("checkbox-scan-provider-3"));
    fireEvent.click(screen.getByTestId("button-save-scan-coverage"));

    expect(uiState.updateProviderScanCoverage).toHaveBeenCalledWith(
      { data: { providerIds: [2, 3] } },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  it("keeps a saved invitation when calculating the post-verification return path", () => {
    window.sessionStorage.setItem("vendors-eye-pending-invitation", "saved-invitation-token");
    window.history.pushState({}, "", "/verify-email#token=email-verification-token");

    try {
      expect(pendingInvitationReturnUrl("", "email-verification-token"))
        .toBe("/invite#token=saved-invitation-token");
    } finally {
      window.sessionStorage.removeItem("vendors-eye-pending-invitation");
    }
  });

  it("resumes the selected checkout after email verification", async () => {
    window.history.pushState(
      {},
      "",
      "/verify-email?returnTo=%2Fcheckout%2Fstart%3Fplan%3Dteam%26cadence%3Dmonthly#token=email-verification-token",
    );
    render(<App />);

    await waitFor(() => expect(uiState.verifyPasswordEmail).toHaveBeenCalledWith({
      data: { token: "email-verification-token" },
    }));
    await waitFor(() => expect(
      `${window.location.pathname}${window.location.search}`,
    ).toBe("/checkout/start?plan=team&cadence=monthly"));
  });

  it("lets active workspace admins open billing management and hides the control from members", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    window.history.pushState({}, "", "/app/settings");
    const view = render(<App />);

    const manageButton = await screen.findByTestId("button-settings-manage-billing");
    fireEvent.click(manageButton);
    expect(uiState.createBillingPortal).toHaveBeenCalledTimes(1);

    uiState.sessionRole = "member";
    view.rerender(<App />);
    expect(screen.queryByTestId("panel-settings-billing")).not.toBeInTheDocument();
  });

  it("shows a provider-confirmed completion date and omits it when none was recorded", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingCancelAtPeriodEnd = true;
    uiState.billingStatus = "active";
    window.history.pushState({}, "", "/app/settings");

    const view = render(<App />);
    const expectedCancellationDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
      .format(new Date("2099-01-01T00:00:00.000Z"));
    expect(await screen.findByText(`Scheduled for ${expectedCancellationDate}`)).toBeInTheDocument();

    uiState.billingStatus = "canceled";
    uiState.billingCanceledAt = "2098-12-31T00:00:00.000Z";
    view.rerender(<App />);
    const expectedCompletedDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
      .format(new Date(uiState.billingCanceledAt));
    expect(await screen.findByText(`Canceled on ${expectedCompletedDate}`)).toBeInTheDocument();
    expect(screen.queryByText(/Scheduled for/)).not.toBeInTheDocument();

    uiState.billingCanceledAt = null;
    view.rerender(<App />);
    expect(await screen.findByText("Canceled")).toBeInTheDocument();
    expect(screen.queryByText(/Canceled on/)).not.toBeInTheDocument();

    uiState.billingPlan = "pro";
    uiState.billingStatus = "active";
    uiState.billingCancelAtPeriodEnd = false;
    view.rerender(<App />);
    const expectedPeriodEnd = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
      .format(new Date("2099-01-01T00:00:00.000Z"));
    expect(await screen.findByText("pro", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText("active", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText("Current period ends", { selector: "dt" })).toBeInTheDocument();
    expect(screen.getByText(expectedPeriodEnd)).toBeInTheDocument();
    expect(screen.queryByText(/Scheduled for/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Canceled$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Canceled on/)).not.toBeInTheDocument();
  });

  it("refreshes externally changed cancellation details while Settings stays open", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingPlan = "team";
    uiState.billingStatus = "active";
    uiState.billingCancelAtPeriodEnd = true;
    uiState.billingCanceledAt = null;
    uiState.useLiveBillingSummaryQuery = true;
    window.history.pushState({}, "", "/app/settings");

    const view = render(<App />);
    const scheduledDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
      .format(new Date("2099-01-01T00:00:00.000Z"));
    expect(await screen.findByText(`Scheduled for ${scheduledDate}`)).toBeInTheDocument();
    expect(uiState.billingSummaryQueries.at(-1)?.query).toMatchObject({
      queryKey: ["paddle-billing-summary", uiState.activeWorkspaceId],
      enabled: true,
      staleTime: 0,
      refetchOnMount: "always",
      refetchInterval: 60_000,
      refetchIntervalInBackground: false,
    });

    // Simulate a Paddle webhook changing the subscription while this tab remains open.
    uiState.billingPlan = "pro";
    uiState.billingStatus = "active";
    uiState.billingCancelAtPeriodEnd = false;
    uiState.billingCanceledAt = null;
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    expect(await screen.findByText("pro", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText("active", { selector: "dd" })).toBeInTheDocument();
    expect(screen.queryByText(/Scheduled for/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Canceled$/)).not.toBeInTheDocument();

    uiState.activeWorkspaceId = "second-workspace";
    view.rerender(<App />);
    expect(await screen.findByText("pro", { selector: "dd" })).toBeInTheDocument();
    expect(uiState.billingSummaryQueries.at(-1)?.query?.queryKey).toEqual([
      "paddle-billing-summary",
      "second-workspace",
    ]);
    expect(screen.queryByText(/Scheduled for/)).not.toBeInTheDocument();
  });

  it("keeps cached billing details and plan actions available after a refresh fails, then recovers", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingPlan = "team";
    uiState.billingStatus = "active";
    uiState.billingCancelAtPeriodEnd = true;
    uiState.billingCanManageSubscription = false;
    uiState.checkoutEnabled = true;
    uiState.useLiveBillingSummaryQuery = true;
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    const scheduledDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
      .format(new Date("2099-01-01T00:00:00.000Z"));
    expect(await screen.findByText(`Scheduled for ${scheduledDate}`)).toBeInTheDocument();
    expect(screen.getByTestId("button-settings-buy-pro")).toBeEnabled();

    uiState.billingSummaryQueryError = new Error("temporary billing refresh failure");
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    expect(await screen.findByTestId("status-settings-billing-summary-error")).toHaveTextContent(
      "The latest billing refresh failed. Showing the last available details.",
    );
    expect(screen.getByText("team", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText(`Scheduled for ${scheduledDate}`)).toBeInTheDocument();
    expect(screen.getByTestId("button-settings-buy-pro")).toBeEnabled();

    uiState.billingSummaryQueryError = null;
    uiState.billingPlan = "pro";
    uiState.billingCancelAtPeriodEnd = false;
    uiState.billingStatus = "canceled";
    uiState.billingCanceledAt = "2098-12-31T00:00:00.000Z";
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    expect(await screen.findByText("pro", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText("Canceled on " + new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
      .format(new Date("2098-12-31T00:00:00.000Z")))).toBeInTheDocument();
    expect(screen.queryByTestId("status-settings-billing-summary-error")).not.toBeInTheDocument();
    expect(screen.queryByText("team", { selector: "dd" })).not.toBeInTheDocument();
  });

  it("hides a previous workspace's cached billing details and actions after a switched refresh fails", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingPlan = "team";
    uiState.billingStatus = "active";
    uiState.billingCancelAtPeriodEnd = true;
    uiState.billingPendingCheckout = {
      reservationId: "cancel-test-reservation",
      plan: "team",
      cadence: "yearly",
      environment: "production",
    };
    uiState.billingCanManageSubscription = true;
    uiState.useLiveBillingSummaryQuery = true;
    window.history.pushState({}, "", "/app/settings");

    const view = render(<App />);
    const scheduledDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
      .format(new Date("2099-01-01T00:00:00.000Z"));
    expect(await screen.findByText(`Scheduled for ${scheduledDate}`)).toBeInTheDocument();
    expect(screen.getByText("team", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByTestId("panel-settings-pending-checkout")).toBeInTheDocument();
    expect(screen.getByTestId("button-settings-cancel-and-switch")).toBeInTheDocument();
    expect(screen.getByTestId("button-settings-manage-billing")).toBeInTheDocument();

    const firstWorkspaceId = uiState.activeWorkspaceId;
    uiState.billingSummaryWorkspaceIdOverride = firstWorkspaceId;
    uiState.activeWorkspaceId = "second-billing-workspace";
    view.rerender(<App />);
    expect(await screen.findByText("Current billing details are not available.")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("team", { selector: "dd" })).not.toBeInTheDocument();
      expect(screen.queryByTestId("panel-settings-pending-checkout")).not.toBeInTheDocument();
      expect(screen.queryByTestId("button-settings-manage-billing")).not.toBeInTheDocument();
      expect(screen.queryByTestId("panel-settings-checkout-history")).not.toBeInTheDocument();
    });

    uiState.billingSummaryQueryError = new Error("temporary billing refresh failure");
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    expect(await screen.findByTestId("status-settings-billing-summary-error")).toHaveTextContent(
      "Billing details could not be loaded.",
    );
    expect(screen.queryByText("team", { selector: "dd" })).not.toBeInTheDocument();
    expect(screen.queryByText(`Scheduled for ${scheduledDate}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId("panel-settings-pending-checkout")).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-settings-cancel-and-switch")).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-settings-manage-billing")).not.toBeInTheDocument();
    expect(screen.queryByTestId("panel-settings-plan-options")).not.toBeInTheDocument();
    expect(screen.queryByTestId("panel-settings-checkout-history")).not.toBeInTheDocument();

    uiState.billingSummaryWorkspaceIdOverride = null;
    uiState.billingSummaryQueryError = null;
    uiState.billingPlan = "starter";
    uiState.billingStatus = null;
    uiState.billingCancelAtPeriodEnd = false;
    uiState.billingPendingCheckout = null;
    uiState.billingCanManageSubscription = false;
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    expect(await screen.findByText("starter", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByTestId("panel-settings-plan-options")).toBeInTheDocument();
    expect(screen.getByTestId("button-settings-buy-pro")).toBeInTheDocument();
    expect(screen.queryByText("team", { selector: "dd" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Scheduled for/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-settings-manage-billing")).not.toBeInTheDocument();
    expect(screen.queryByTestId("status-settings-billing-summary-error")).not.toBeInTheDocument();
  });

  it("lets workspace admins choose a paid plan and billing interval from Settings", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.billingPlan = "starter";
    uiState.billingStatus = null;
    uiState.billingCanManageSubscription = false;
    uiState.checkoutEnabled = true;
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-settings-plan-options")).toBeInTheDocument();
    expect(screen.getByTestId("text-settings-plan-price-pro")).toHaveTextContent("$19 / month");
    fireEvent.click(screen.getByTestId("button-settings-billing-cadence-yearly"));
    expect(screen.getByTestId("text-settings-plan-price-pro")).toHaveTextContent("$199 / year");
    fireEvent.click(screen.getByTestId("button-settings-buy-pro"));

    await waitFor(() => expect(uiState.createPaddleCheckout).toHaveBeenCalledWith({
      data: { plan: "pro", cadence: "yearly" },
    }));
  });

  it("explains a pending checkout and confirms cancellation before switching plans", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingPendingCheckout = {
      reservationId: "confirmed-pro-yearly-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "yearly checkout is still open in Sandbox",
    );
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    expect(uiState.cancelPendingCheckout).not.toHaveBeenCalled();
    expect(screen.getByTestId("button-settings-confirm-cancel-checkout")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-settings-confirm-cancel-checkout"));

    expect(uiState.cancelPendingCheckout).toHaveBeenCalledTimes(1);
    expect(uiState.cancelPendingCheckoutWorkspaces).toEqual([uiState.activeWorkspaceId]);
    expect(uiState.cancelPendingCheckoutReservations).toEqual(["confirmed-pro-yearly-reservation"]);
    expect(window.location.pathname).toBe("/app/settings");
  });

  it("keeps a checkout cancellation confirmation tied to the active workspace checkout", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingPendingCheckout = {
      reservationId: "first-workspace-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    window.history.pushState({}, "", "/app/settings");

    const view = render(<App />);
    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "Pending pro checkout",
    );
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    expect(screen.getByTestId("button-settings-confirm-cancel-checkout")).toBeInTheDocument();

    uiState.activeWorkspaceId = "second-checkout-workspace";
    uiState.billingPendingCheckout = {
      reservationId: "second-workspace-reservation",
      plan: "team",
      cadence: "monthly",
      environment: "production",
    };
    view.rerender(<App />);

    const secondWorkspaceCheckout = await screen.findByTestId("panel-settings-pending-checkout");
    expect(secondWorkspaceCheckout).toHaveTextContent("Pending team checkout");
    expect(secondWorkspaceCheckout).toHaveTextContent("monthly checkout is still open in Live");
    expect(screen.getByTestId("button-settings-cancel-and-switch")).toBeInTheDocument();
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    expect(screen.getByTestId("button-settings-confirm-cancel-checkout")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-settings-confirm-cancel-checkout"));

    expect(uiState.cancelPendingCheckoutWorkspaces).toEqual(["second-checkout-workspace"]);
    expect(uiState.cancelPendingCheckoutReservations).toEqual(["second-workspace-reservation"]);
  });

  it("refreshes a stale checkout cancellation confirmation after another tab switches workspaces", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingPendingCheckout = {
      reservationId: "first-tab-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "Pending pro checkout",
    );
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    const staleConfirmation = screen.getByTestId("button-settings-confirm-cancel-checkout");

    uiState.activeWorkspaceId = "second-tab-selected-workspace";
    uiState.billingPendingCheckout = {
      reservationId: "second-tab-reservation",
      plan: "team",
      cadence: "monthly",
      environment: "production",
    };
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: "vendors-eye-workspace-change",
        newValue: JSON.stringify({
          eventId: "checkout-cancel-other-tab-switch",
          sourceId: "another-tab",
        }),
      }));
    });

    const secondWorkspaceCheckout = await screen.findByTestId("panel-settings-pending-checkout");
    expect(secondWorkspaceCheckout).toHaveTextContent("Pending team checkout");
    expect(await screen.findByTestId("button-settings-cancel-and-switch")).toBeInTheDocument();
    await waitFor(() => expect(uiState.sessionRefetch).toHaveBeenCalled());
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(uiState.cancelPendingCheckout).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    fireEvent.click(screen.getByTestId("button-settings-confirm-cancel-checkout"));
    expect(uiState.cancelPendingCheckoutWorkspaces).toEqual(["second-tab-selected-workspace"]);
    expect(staleConfirmation).not.toBeInTheDocument();
  });

  it("clears checkout cancellation confirmation when refreshed billing expires the checkout", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.useLiveBillingSummaryQuery = true;
    uiState.billingPendingCheckout = {
      reservationId: "expired-workspace-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "Pending pro checkout",
    );
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    const staleConfirmation = screen.getByTestId("button-settings-confirm-cancel-checkout");

    uiState.billingPendingCheckout = null;
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    });
    expect(staleConfirmation).not.toBeInTheDocument();
    expect(uiState.cancelPendingCheckout).not.toHaveBeenCalled();

    uiState.billingPendingCheckout = {
      reservationId: "replacement-workspace-reservation",
      plan: "team",
      cadence: "monthly",
      environment: "production",
    };
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    const replacementCheckout = await screen.findByTestId("panel-settings-pending-checkout");
    expect(replacementCheckout).toHaveTextContent("Pending team checkout");
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(uiState.cancelPendingCheckout).not.toHaveBeenCalled();
  });

  it("refreshes a stale checkout confirmation after a reservation conflict", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.useLiveBillingSummaryQuery = true;
    uiState.billingPlan = "pro";
    uiState.billingPendingCheckout = {
      reservationId: "stale-workspace-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "Pending pro checkout",
    );
    expect(screen.getByText("pro", { selector: "dd" })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    const staleConfirmation = screen.getByTestId("button-settings-confirm-cancel-checkout");

    uiState.billingPlan = "team";
    uiState.billingPendingCheckout = {
      reservationId: "replacement-workspace-reservation",
      plan: "team",
      cadence: "monthly",
      environment: "production",
    };
    uiState.cancelPendingCheckoutError = {
      status: 409,
      data: { error: "The checkout reservation changed. Review the latest billing details." },
    };
    fireEvent.click(staleConfirmation);

    const replacementCheckout = await screen.findByTestId("panel-settings-pending-checkout");
    expect(replacementCheckout).toHaveTextContent("Pending team checkout");
    expect(screen.getByText("team", { selector: "dd" })).toBeInTheDocument();
    expect(screen.queryByText("pro", { selector: "dd" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId("status-settings-cancel-checkout-error")).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(staleConfirmation).not.toBeInTheDocument();

    uiState.cancelPendingCheckoutError = null;
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    const replacementConfirmation = screen.getByTestId("button-settings-confirm-cancel-checkout");
    expect(replacementConfirmation).not.toBe(staleConfirmation);
    fireEvent.click(replacementConfirmation);

    expect(uiState.cancelPendingCheckoutReservations).toEqual([
      "stale-workspace-reservation",
      "replacement-workspace-reservation",
    ]);
    expect(uiState.cancelPendingCheckoutWorkspaces).toEqual([
      uiState.activeWorkspaceId,
      uiState.activeWorkspaceId,
    ]);
  });

  it("requires a fresh cancellation decision when a conflict refresh confirms the same reservation", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.useLiveBillingSummaryQuery = true;
    uiState.billingPendingCheckout = {
      reservationId: "unchanged-workspace-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "Pending pro checkout",
    );
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    const originalConfirmation = screen.getByTestId("button-settings-confirm-cancel-checkout");

    let finishRefresh!: () => void;
    uiState.billingSummaryQueryDelay = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    uiState.cancelPendingCheckoutError = {
      status: 409,
      data: { error: "The checkout reservation changed. Review the latest billing details." },
    };
    fireEvent.click(originalConfirmation);

    const blockedCancellation = await screen.findByTestId("button-settings-cancel-and-switch");
    await waitFor(() => expect(blockedCancellation).toBeDisabled());
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(originalConfirmation).not.toBeInTheDocument();
    fireEvent.click(blockedCancellation);
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(uiState.cancelPendingCheckoutReservations).toEqual([
      "unchanged-workspace-reservation",
    ]);

    await act(async () => {
      finishRefresh();
    });

    const refreshedCancellation = await screen.findByTestId("button-settings-cancel-and-switch");
    await waitFor(() => expect(refreshedCancellation).toBeEnabled());
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(uiState.cancelPendingCheckoutReservations).toEqual([
      "unchanged-workspace-reservation",
    ]);

    fireEvent.click(refreshedCancellation);
    const newConfirmation = screen.getByTestId("button-settings-confirm-cancel-checkout");
    expect(newConfirmation).not.toBe(originalConfirmation);
    fireEvent.click(newConfirmation);

    expect(uiState.cancelPendingCheckoutReservations).toEqual([
      "unchanged-workspace-reservation",
      "unchanged-workspace-reservation",
    ]);
  });

  it("keeps checkout cancellation disabled when a reservation conflict refresh fails", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.useLiveBillingSummaryQuery = true;
    uiState.billingPendingCheckout = {
      reservationId: "stale-workspace-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "Pending pro checkout",
    );
    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    const staleConfirmation = screen.getByTestId("button-settings-confirm-cancel-checkout");

    uiState.billingPendingCheckout = {
      reservationId: "replacement-workspace-reservation",
      plan: "team",
      cadence: "monthly",
      environment: "production",
    };
    uiState.billingSummaryQueryError = new Error("temporary billing refresh failure");
    uiState.cancelPendingCheckoutError = {
      status: 409,
      data: { error: "The checkout reservation changed. Review the latest billing details." },
    };
    fireEvent.click(staleConfirmation);

    expect(await screen.findByTestId("status-settings-billing-summary-error")).toHaveTextContent(
      "The latest billing refresh failed. Showing the last available details.",
    );
    expect(screen.getByTestId("status-settings-cancel-checkout-error")).toHaveTextContent(
      "The checkout reservation changed. Review the latest billing details.",
    );
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(staleConfirmation).not.toBeInTheDocument();
    expect(uiState.cancelPendingCheckoutReservations).toEqual(["stale-workspace-reservation"]);
    expect(screen.getByTestId("button-settings-cancel-and-switch")).toBeDisabled();

    fireEvent.click(screen.getByTestId("button-settings-cancel-and-switch"));
    expect(screen.queryByTestId("button-settings-confirm-cancel-checkout")).not.toBeInTheDocument();
    expect(uiState.cancelPendingCheckoutReservations).toEqual(["stale-workspace-reservation"]);

    uiState.billingSummaryQueryError = null;
    uiState.cancelPendingCheckoutError = null;
    await act(async () => {
      await uiState.billingSummaryRefetch?.();
    });

    expect(await screen.findByTestId("panel-settings-pending-checkout")).toHaveTextContent(
      "Pending team checkout",
    );
    expect(screen.queryByTestId("status-settings-billing-summary-error")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId("status-settings-cancel-checkout-error")).not.toBeInTheDocument();
    });
    const retryCancellation = screen.getByTestId("button-settings-cancel-and-switch");
    expect(retryCancellation).toBeEnabled();
    fireEvent.click(retryCancellation);
    expect(screen.getByTestId("button-settings-confirm-cancel-checkout")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-settings-confirm-cancel-checkout"));

    expect(uiState.cancelPendingCheckoutReservations).toEqual([
      "stale-workspace-reservation",
      "replacement-workspace-reservation",
    ]);
  });

  it("shows checkout recovery history only to an active billing administrator", async () => {
    const multilineTransactionId = " txn-multiline,  \ncontinued ";
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.checkoutHistory = [
      {
        id: 22,
        transactionId: "txn-reconciled-history",
        plan: "pro",
        cadence: "yearly",
        environment: "sandbox",
        outcome: "reconciled",
        terminalState: "canceled",
        createdAt: "2026-11-07T12:00:00.000Z",
      },
      {
        id: 21,
        transactionId: "txn-failed-history",
        plan: "pro",
        cadence: "yearly",
        environment: "sandbox",
        outcome: "cleanup_failed",
        terminalState: "canceled",
        createdAt: "2026-11-07T11:00:00.000Z",
      },
      {
        id: 20,
        transactionId: '=HYPERLINK("https://example.invalid","Open")',
        plan: "pro",
        cadence: "yearly",
        environment: "sandbox",
        outcome: "expired",
        terminalState: "expired",
        createdAt: "2026-11-07T10:00:00.000Z",
      },
      {
        id: 19,
        transactionId: multilineTransactionId,
        plan: "team",
        cadence: "monthly",
        environment: "sandbox",
        outcome: "expired",
        terminalState: "expired",
        createdAt: "2026-11-07T09:00:00.000Z",
      },
    ];
    window.history.pushState({}, "", "/app/settings");

    const view = render(<App />);
    expect(await screen.findByTestId("panel-settings-checkout-history")).toHaveTextContent(
      "Retry resolved the local reservation",
    );
    expect(screen.getByTestId("panel-settings-checkout-history")).toHaveTextContent(
      "Local cleanup failed · Paddle confirmed canceled",
    );
    expect(screen.getByTestId("panel-settings-checkout-history")).toHaveTextContent(
      "Sandbox · txn-reconciled-history",
    );
    expect(screen.getByTestId("panel-settings-checkout-history")).toHaveTextContent(
      'Sandbox · =HYPERLINK("https://example.invalid","Open")',
    );
    expect(screen.getByTestId("panel-settings-checkout-history").textContent).toContain(
      multilineTransactionId,
    );
    expect(screen.getByTestId("details-settings-checkout-transaction-id-19")).not.toHaveAttribute("open");

    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    const writeText = vi.fn()
      .mockRejectedValueOnce(new Error("Clipboard permission denied"))
      .mockResolvedValue(undefined);
    const previousCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const previousRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    const createObjectUrl = vi.fn(() => "blob:checkout-history");
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectUrl });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    try {
      fireEvent.click(screen.getByTestId("summary-settings-checkout-transaction-id-19"));
      expect(screen.getByTestId("text-settings-checkout-transaction-id-19").textContent).toBe(
        multilineTransactionId,
      );
      expect(screen.getByTestId("text-settings-checkout-transaction-id-19")).toHaveClass(
        "select-text",
        "whitespace-pre-wrap",
      );
      fireEvent.click(screen.getByTestId("button-settings-copy-checkout-id-19"));
      expect(await screen.findByTestId("status-settings-copy-checkout-id-19")).toHaveTextContent(
        "Could not copy the checkout ID. Select and copy the full value above.",
      );
      expect(screen.getByTestId("status-settings-copy-checkout-id-19")).toHaveAttribute("role", "alert");
      expect(screen.getByTestId("text-settings-checkout-transaction-id-19").textContent).toBe(
        multilineTransactionId,
      );

      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      fireEvent.click(screen.getByTestId("button-settings-copy-checkout-id-22"));
      expect(await screen.findByTestId("status-settings-copy-checkout-id-22")).toHaveTextContent(
        "Could not copy the checkout ID. Select and copy the full value above.",
      );
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("txn-reconciled-history"));
      fireEvent.click(screen.getByTestId("button-settings-copy-checkout-id-19"));
      await waitFor(() => expect(writeText).toHaveBeenNthCalledWith(2, multilineTransactionId));
      expect(await screen.findByTestId("status-settings-copy-checkout-id-19")).toHaveTextContent(
        "Checkout ID copied.",
      );

      fireEvent.click(screen.getByTestId("button-settings-export-checkout-history"));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(createObjectUrl).toHaveBeenCalledWith(expect.any(Blob));
      const blob = createObjectUrl.mock.calls[0][0];
      const csv = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
      });
      expect(csv).toContain('"time","outcome","plan","cadence","environment","transaction_id"');
      expect(csv).toContain('"2026-11-07T12:00:00.000Z","Retry resolved the local reservation","pro","yearly","Sandbox","txn-reconciled-history"');
      expect(csv).toContain('"2026-11-07T11:00:00.000Z","Local cleanup failed · Paddle confirmed canceled","pro","yearly","Sandbox","txn-failed-history"');
      expect(csv).toContain('"2026-11-07T10:00:00.000Z","Expired","pro","yearly","Sandbox","\'=HYPERLINK(""https://example.invalid"",""Open"")"');
      const rows = parseCsv(csv, { bom: true, columns: true }) as Array<Record<string, string>>;
      expect(rows).toHaveLength(4);
      expect(rows.find((row) => row.transaction_id === multilineTransactionId)).toEqual({
        time: "2026-11-07T09:00:00.000Z",
        outcome: "Expired",
        plan: "team",
        cadence: "monthly",
        environment: "Sandbox",
        transaction_id: multilineTransactionId,
      });
    } finally {
      if (previousCreateObjectUrl) {
        Object.defineProperty(URL, "createObjectURL", previousCreateObjectUrl);
      } else {
        delete (URL as typeof URL & { createObjectURL?: typeof URL.createObjectURL }).createObjectURL;
      }
      if (previousRevokeObjectUrl) {
        Object.defineProperty(URL, "revokeObjectURL", previousRevokeObjectUrl);
      } else {
        delete (URL as typeof URL & { revokeObjectURL?: typeof URL.revokeObjectURL }).revokeObjectURL;
      }
      if (previousClipboard) {
        Object.defineProperty(navigator, "clipboard", previousClipboard);
      } else {
        delete (navigator as Navigator & { clipboard?: Clipboard }).clipboard;
      }
      clickSpy.mockRestore();
    }

    uiState.sessionRole = "member";
    view.rerender(<App />);
    expect(screen.queryByTestId("panel-settings-checkout-history")).not.toBeInTheDocument();

    uiState.sessionRole = "admin";
    uiState.billingInherited = true;
    view.rerender(<App />);
    expect(screen.queryByTestId("button-settings-export-checkout-history")).not.toBeInTheDocument();
  });

  it("keeps checkout exports unavailable until the switched workspace history is confirmed", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.activeWorkspaceId = "checkout-history-workspace-first";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    const firstWorkspaceEntry = {
      id: 31,
      transactionId: "txn-first-workspace",
      plan: "pro" as const,
      cadence: "monthly" as const,
      environment: "sandbox" as const,
      outcome: "canceled" as const,
      terminalState: "canceled" as const,
      createdAt: "2026-11-07T09:00:00.000Z",
    };
    const secondWorkspaceEntry = {
      id: 32,
      transactionId: "txn-second-workspace",
      plan: "team" as const,
      cadence: "yearly" as const,
      environment: "production" as const,
      outcome: "reconciled" as const,
      terminalState: "expired" as const,
      createdAt: "2026-11-07T10:00:00.000Z",
    };
    uiState.checkoutHistory = [firstWorkspaceEntry];
    uiState.checkoutHistoryIsLoading = true;
    uiState.checkoutHistoryIsFetching = true;
    uiState.checkoutHistoryIsSuccess = false;
    window.history.pushState({}, "", "/app/settings");

    const view = render(<App />);
    expect(await screen.findByText("Loading checkout history…")).toBeInTheDocument();
    expect(screen.queryByTestId("button-settings-export-checkout-history")).not.toBeInTheDocument();

    uiState.activeWorkspaceId = "checkout-history-workspace-second";
    uiState.checkoutHistoryIsLoading = false;
    uiState.checkoutHistoryIsFetching = true;
    uiState.checkoutHistoryIsSuccess = true;
    uiState.checkoutHistoryIsPlaceholderData = true;
    view.rerender(<App />);

    expect(screen.getByText("Loading checkout history…")).toBeInTheDocument();
    expect(screen.queryByText("txn-first-workspace")).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-settings-export-checkout-history")).not.toBeInTheDocument();

    uiState.checkoutHistory = [secondWorkspaceEntry];
    uiState.checkoutHistoryIsFetching = false;
    uiState.checkoutHistoryIsPlaceholderData = false;
    view.rerender(<App />);

    expect(await screen.findByTestId("panel-settings-checkout-history")).toHaveTextContent(
      "txn-second-workspace",
    );
    const exportButton = screen.getByTestId("button-settings-export-checkout-history");

    const previousCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const previousRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    const createObjectUrl = vi.fn(() => "blob:checkout-history-workspace");
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectUrl });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    try {
      fireEvent.click(exportButton);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      const blob = createObjectUrl.mock.calls[0][0];
      const csv = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
      });
      expect(csv).toContain('"txn-second-workspace"');
      expect(csv).not.toContain("txn-first-workspace");
    } finally {
      if (previousCreateObjectUrl) {
        Object.defineProperty(URL, "createObjectURL", previousCreateObjectUrl);
      } else {
        delete (URL as typeof URL & { createObjectURL?: typeof URL.createObjectURL }).createObjectURL;
      }
      if (previousRevokeObjectUrl) {
        Object.defineProperty(URL, "revokeObjectURL", previousRevokeObjectUrl);
      } else {
        delete (URL as typeof URL & { revokeObjectURL?: typeof URL.revokeObjectURL }).revokeObjectURL;
      }
      clickSpy.mockRestore();
    }
  });

  it("explains that retrying reconciles a Paddle-canceled checkout after local cleanup fails", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Billing Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.billingPendingCheckout = {
      reservationId: "cleanup-retry-reservation",
      plan: "pro",
      cadence: "yearly",
      environment: "sandbox",
    };
    uiState.cancelPendingCheckoutError = {
      data: {
        error: "Paddle canceled the checkout, but its local reservation could not be cleared. The checkout is no longer payable. Try again to reconcile the local reservation before choosing another plan.",
      },
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);
    fireEvent.click(await screen.findByTestId("button-settings-cancel-and-switch"));
    expect(screen.getByText(/it can no longer be paid.*try again here to reconcile it/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-settings-confirm-cancel-checkout"));

    expect(await screen.findByTestId("status-settings-cancel-checkout-error")).toHaveTextContent(
      "Paddle canceled the checkout, but its local reservation could not be cleared.",
    );
    expect(screen.getByTestId("status-settings-cancel-checkout-error")).toHaveTextContent(
      "The checkout is no longer payable. Try again to reconcile the local reservation before choosing another plan.",
    );
    expect(window.location.pathname).toBe("/app/settings");
    expect(screen.getByTestId("button-settings-confirm-cancel-checkout")).toBeInTheDocument();

    uiState.cancelPendingCheckoutError = null;
    fireEvent.click(screen.getByTestId("button-settings-confirm-cancel-checkout"));
    expect(uiState.cancelPendingCheckout).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe("/app/settings");
  });

  it("lets a configured member verify the saved notification email", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile = {
      companyName: "Configured Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    const button = await screen.findByTestId("button-send-test-email");
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(uiState.sendTestEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        delivery: expect.objectContaining({
          type: "settings_test",
          recipientEmail: "alerts@example.com",
        }),
      }),
    );

    fireEvent.change(screen.getByTestId("input-notification-email"), {
      target: { value: "new-alerts@example.com" },
    });
    expect(screen.getByTestId("button-send-test-email")).toBeDisabled();
    expect(screen.getByTestId("status-test-email-unsaved")).toBeInTheDocument();
  });

  it("keeps AI provider routing internal to Vendors Eye", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile = {
      companyName: "Configured Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    expect(await screen.findByTestId("panel-managed-ai-analysis")).toBeInTheDocument();
    expect(screen.getByText("AI analysis is handled for you")).toBeInTheDocument();
    expect(screen.getByText(/Provider routing, fallback behavior, credentials, and availability are managed securely by Vendors Eye/)).toBeInTheDocument();
    expect(screen.queryByTestId("panel-ai-provider-settings")).not.toBeInTheDocument();
    expect(screen.queryByTestId("select-analysis-primary-provider")).not.toBeInTheDocument();
    expect(screen.queryByTestId("select-analysis-fallback-provider")).not.toBeInTheDocument();
    expect(uiState.updateAiSettings).not.toHaveBeenCalled();
  });

  it("offers Google sign-in and sign-up routes to unauthenticated users", async () => {
    render(<App />);

    expect(screen.getByTestId("link-sign-in")).toBeInTheDocument();
    expect(screen.getByTestId("link-sign-up")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("link-sign-in"));
    expect(await screen.findByTestId("page-sign-in")).toBeInTheDocument();
    const googleSignIn = screen.getByTestId("button-google-auth");
    expect(googleSignIn).toHaveAttribute("href", expect.stringContaining("/api/auth/google/start"));
    expect(new URL(googleSignIn.getAttribute("href")!, window.location.origin).searchParams.get("returnTo")).toBe("/");
    expect(googleSignIn).toHaveClass("mt-6", "inline-flex", "min-h-[48px]", "w-full");
    expect(googleSignIn.previousElementSibling).toHaveTextContent(
      "Sign in to access your signal room.",
    );
    expect(googleSignIn.nextElementSibling).toHaveTextContent("Or use email");
    expect(googleSignIn.parentElement?.lastElementChild).toHaveTextContent("Back to Vendors Eye");
    expect(screen.getByTestId("input-auth-email")).toBeInTheDocument();
    expect(screen.getByTestId("input-auth-password")).toHaveAttribute("autocomplete", "current-password");
    expect(screen.getByTestId("link-forgot-password")).toBeInTheDocument();
    expect(screen.getByText("New to Vendors Eye?")).toBeInTheDocument();
    const signInGoogleMark = within(googleSignIn).getByTestId("google-brand-mark");
    expect(signInGoogleMark.tagName.toLowerCase()).toBe("svg");
    expect(signInGoogleMark.querySelectorAll("path").length).toBeGreaterThan(0);
    expect(signInGoogleMark).toHaveClass("size-5", "shrink-0");
    expect(googleSignIn).toHaveTextContent("Continue with Google");

    fireEvent.click(screen.getByRole("link", { name: "Create an account" }));
    expect(await screen.findByTestId("page-sign-up")).toBeInTheDocument();
    const googleSignUp = screen.getByTestId("button-google-auth");
    expect(new URL(googleSignUp.getAttribute("href")!, window.location.origin).searchParams.get("returnTo")).toBe("/");
    expect(googleSignUp).toHaveClass("mt-6", "inline-flex", "min-h-[48px]", "w-full");
    expect(screen.getByText("Set up your secure signal room with Google or email.")).toBeInTheDocument();
    expect(screen.getByTestId("text-sign-up-free-offer")).toHaveTextContent(
      "Monitor up to 2 providers. No payment details required.",
    );
    expect(googleSignUp.nextElementSibling).toHaveTextContent("Or use email");
    expect(screen.getByTestId("input-auth-password-confirm")).toBeInTheDocument();
    expect(screen.getByText("Already have an account?")).toBeInTheDocument();
    const signUpGoogleMark = within(googleSignUp).getByTestId("google-brand-mark");
    expect(signUpGoogleMark.tagName.toLowerCase()).toBe("svg");
    expect(signUpGoogleMark.querySelectorAll("path").length).toBeGreaterThan(0);
    expect(signUpGoogleMark).toHaveClass("size-5", "shrink-0");
    expect(googleSignUp).toHaveTextContent("Continue with Google");
  });

  it("preserves a direct checkout link when it asks the visitor to sign in", async () => {
    window.history.pushState(
      {},
      "",
      "/checkout/start?plan=pro&cadence=yearly",
    );
    render(<App />);

    const signUpLink = screen.getByTestId("link-sign-up");
    expect(signUpLink).toHaveAttribute(
      "href",
      "/sign-up?returnTo=%2Fcheckout%2Fstart%3Fplan%3Dpro%26cadence%3Dyearly",
    );
    fireEvent.click(signUpLink);

    expect(await screen.findByTestId("page-sign-up")).toBeInTheDocument();
    const googleSignUp = screen.getByTestId("button-google-auth");
    expect(new URL(googleSignUp.getAttribute("href")!, window.location.origin).searchParams.get("returnTo"))
      .toBe("/checkout/start?plan=pro&cadence=yearly");
  });

  it("requires matching passwords before requesting a new account", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("link-sign-up"));
    expect(await screen.findByTestId("page-sign-up")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("input-auth-email"), {
      target: { value: "new-user@example.com" },
    });
    fireEvent.change(screen.getByTestId("input-auth-password"), {
      target: { value: "Correct horse battery 7!" },
    });
    fireEvent.change(screen.getByTestId("input-auth-password-confirm"), {
      target: { value: "Different password 8!" },
    });
    fireEvent.click(screen.getByTestId("button-submit-auth"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Those passwords don’t match.");
    expect(screen.queryByTestId("status-verification-sent")).not.toBeInTheDocument();
  });

  it("carries a selected checkout through email signup and the verification email", async () => {
    window.history.pushState(
      {},
      "",
      "/sign-up?returnTo=%2Fcheckout%2Fstart%3Fplan%3Dteam%26cadence%3Dmonthly",
    );
    render(<App />);

    const googleSignUp = screen.getByTestId("button-google-auth");
    expect(new URL(googleSignUp.getAttribute("href")!, window.location.origin).searchParams.get("returnTo"))
      .toBe("/checkout/start?plan=team&cadence=monthly");
    expect(screen.getByTestId("text-checkout-resume-intent")).toHaveTextContent(
      "After you verify your email and choose or create a workspace, we’ll continue with Team · monthly.",
    );

    fireEvent.change(screen.getByTestId("input-auth-email"), {
      target: { value: "checkout-user@example.com" },
    });
    fireEvent.change(screen.getByTestId("input-auth-password"), {
      target: { value: "Correct horse battery 7!" },
    });
    fireEvent.change(screen.getByTestId("input-auth-password-confirm"), {
      target: { value: "Correct horse battery 7!" },
    });
    fireEvent.click(screen.getByTestId("button-submit-auth"));

    await waitFor(() => expect(uiState.signUpWithPassword).toHaveBeenCalledWith({
      data: {
        email: "checkout-user@example.com",
        password: "Correct horse battery 7!",
        returnTo: "/checkout/start?plan=team&cadence=monthly",
        campaignSource: "producthunt",
        campaign: "november-launch",
      },
    }));
    expect(await screen.findByTestId("status-verification-sent")).toBeInTheDocument();
    expect(screen.getByTestId("link-verification-sent-sign-in")).toHaveAttribute(
      "href",
      "/sign-in?returnTo=%2Fcheckout%2Fstart%3Fplan%3Dteam%26cadence%3Dmonthly",
    );
  });

  it("sends safe campaign attribution with a password signup request", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("link-sign-up"));
    expect(await screen.findByTestId("page-sign-up")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("input-auth-email"), {
      target: { value: "signup@example.com" },
    });
    fireEvent.change(screen.getByTestId("input-auth-password"), {
      target: { value: "Correct horse battery 7!" },
    });
    fireEvent.change(screen.getByTestId("input-auth-password-confirm"), {
      target: { value: "Correct horse battery 7!" },
    });
    fireEvent.click(screen.getByTestId("button-submit-auth"));

    await waitFor(() => expect(uiState.signUpWithPassword).toHaveBeenCalledWith({
      data: {
        email: "signup@example.com",
        password: "Correct horse battery 7!",
        campaignSource: "producthunt",
        campaign: "november-launch",
      },
    }));
    expect(screen.getByTestId("status-verification-sent")).toBeInTheDocument();
  });

  it("restores signup attribution and intent when verification opens in a separate tab", async () => {
    window.history.pushState(
      {},
      "",
      "/verify-email?utm_source=producthunt&utm_campaign=november-launch#token=separate-tab-token",
    );
    render(<App />);

    await waitFor(() => expect(uiState.verifyPasswordEmail).toHaveBeenCalledWith({
      data: { token: "separate-tab-token" },
    }));
    expect(uiState.captureCampaignAttribution).toHaveBeenCalled();
    expect(uiState.rememberAuthIntent).toHaveBeenCalledWith("sign_up");
  });

  it("submits password reset requests with an account-neutral confirmation", async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId("link-sign-in"));
    expect(await screen.findByTestId("page-sign-in")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("link-forgot-password"));
    expect(await screen.findByTestId("page-forgot-password")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("input-auth-email"), {
      target: { value: "person@example.com" },
    });
    fireEvent.click(screen.getByTestId("button-submit-password-reset"));
    expect(await screen.findByTestId("status-reset-email-sent")).toHaveTextContent(
      "If an account matches that email",
    );
  });

  it("preserves the invitation token in the Google OAuth return path", async () => {
    window.history.replaceState({}, "", "/sign-in#token=invite-token");
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("page-sign-in")).toBeInTheDocument());
    expect(screen.getByTestId("button-google-auth").getAttribute("href"))
      .toContain(encodeURIComponent("/invite#token=invite-token"));
  });

  it("keeps a rejected signed-in session terminal instead of rendering protected content", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionError = "This account is not authorized for Vendors Eye";

    render(<App />);

    expect(await screen.findByTestId("button-auth-sign-out")).toBeInTheDocument();
    expect(screen.getByTestId("status-auth-error")).toHaveTextContent("Your session could not be verified");
    expect(screen.queryByTestId("page-overview")).not.toBeInTheDocument();
    expect(screen.queryByTestId("link-sign-in")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-retry-auth")).toBeInTheDocument();
  });

  it("keeps an expired session terminal and does not redirect it to sign-in", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionError = "The session token is invalid or expired";

    render(<App />);

    expect(await screen.findByTestId("status-auth-error")).toHaveTextContent("Your session could not be verified");
    expect(screen.queryByTestId("page-sign-in")).not.toBeInTheDocument();
  });

  it("restores an authorized session directly to the dashboard after a reload", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile = {
      companyName: "Restored Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: "anthropic",
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };

    const view = render(<App />);
    expect(await screen.findByTestId("page-overview")).toBeInTheDocument();
    expect(uiState.sessionError).toBeNull();

    view.rerender(<App />);
    expect(screen.getByTestId("page-overview")).toBeInTheDocument();
    expect(screen.queryByTestId("page-onboarding")).not.toBeInTheDocument();
  });

  it("lets a member explicitly copy their saved profile into the default workspace", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile = {
      companyName: "",
      environment: "production",
      dataTypes: [],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: false,
      canImportLegacyProfile: true,
    };
    const view = render(<App />);

    fireEvent.click(await screen.findByTestId("button-import-legacy-profile"));
    expect(screen.getByTestId("section-onboarding-providers")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-onboarding-provider-1"));
    fireEvent.click(screen.getByTestId("button-import-legacy-profile"));

    await waitFor(() => expect(uiState.importLegacyProfile).toHaveBeenCalledTimes(1));
    expect(uiState.profile).toMatchObject({
      companyName: "Saved Northstar profile",
      environment: "staging",
      dataTypes: ["Customer data"],
      trafficTier: "high",
      onboardingComplete: true,
      canImportLegacyProfile: false,
    });
    view.rerender(<App />);
    expect(await screen.findByTestId("page-overview")).toBeInTheDocument();
  });

  it("lets an administrator import a saved profile from workspace settings", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "",
      environment: "production",
      dataTypes: [],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: false,
      canImportLegacyProfile: true,
    };
    window.history.pushState({}, "", "/app/settings");

    render(<App />);

    fireEvent.click(await screen.findByTestId("button-settings-import-legacy-profile"));

    expect(uiState.importLegacyProfile).toHaveBeenCalledTimes(1);
    expect(uiState.profile).toMatchObject({
      companyName: "Saved Northstar profile",
      onboardingComplete: true,
      canImportLegacyProfile: false,
    });
  });

  it("shows workspace administrators the customer overview after onboarding", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile = {
      companyName: "Meridian Systems",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    window.history.pushState({}, "", "/app");

    render(<App />);

    expect(await screen.findByTestId("page-overview")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/app");
    expect(screen.queryByTestId("page-onboarding")).not.toBeInTheDocument();
  });

  it("clears protected content after sign-out and keeps the public route within the configured prefix", async () => {
    await loadAppAtBase("/vendors-eye/");
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile = {
      companyName: "Signed Out Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    uiState.signOut.mockResolvedValue(undefined);

    window.history.pushState({}, "", "/vendors-eye/app");
    const view = render(<App />);
    await screen.findByTestId("page-overview");
    fireEvent.click(screen.getByTestId("button-profile-menu"));
    fireEvent.click(screen.getByTestId("button-menu-sign-out"));
    expect(uiState.signOut).toHaveBeenCalledWith({ redirectUrl: "/vendors-eye/" });

    uiState.auth = { isLoaded: true, isSignedIn: false };
    view.rerender(<App />);
    expect(screen.getByTestId("link-sign-in")).toBeInTheDocument();
    expect(screen.queryByTestId("page-overview")).not.toBeInTheDocument();
    expect(screen.queryByTestId("page-settings")).not.toBeInTheDocument();
  });

  it("shows navigation sign-out progress, blocks duplicate requests, and allows retry after failure", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile = {
      companyName: "Sign-out Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };
    let rejectSignOut!: (reason: Error) => void;
    let resolveRetry!: () => void;
    uiState.signOut.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectSignOut = reject; }));
    uiState.signOut.mockReturnValueOnce(new Promise<void>(resolve => { resolveRetry = resolve; }));

    render(<App />);
    await screen.findByTestId("page-overview");
    fireEvent.click(screen.getByTestId("button-profile-menu"));
    const button = screen.getByTestId("button-menu-sign-out");
    fireEvent.click(button);
    fireEvent.click(button);

    expect(uiState.signOut).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("Signing out…");

    await act(async () => {
      rejectSignOut(new Error("Network unavailable"));
      await Promise.resolve();
    });

    expect(uiState.trackEvent.mock.calls.filter(([event]) => event === "account_signed_out")).toHaveLength(0);
    expect(screen.getByTestId("status-menu-sign-out-error")).toHaveTextContent("Unable to sign out");
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("Sign out");

    fireEvent.click(button);
    expect(uiState.signOut).toHaveBeenCalledTimes(2);
    expect(button).toBeDisabled();
    await act(async () => {
      resolveRetry();
      await Promise.resolve();
    });
    expect(uiState.trackEvent.mock.calls.filter(([event]) => event === "account_signed_out")).toHaveLength(1);
    expect(screen.queryByTestId("button-menu-sign-out")).not.toBeInTheDocument();
    expect(screen.queryByTestId("status-menu-sign-out-error")).not.toBeInTheDocument();
  });

  it("opens the account menu without signing out", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile = {
      companyName: "Account Menu Company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
      canImportLegacyProfile: false,
    };

    render(<App />);
    await screen.findByTestId("page-overview");

    fireEvent.click(screen.getByTestId("button-profile-menu"));

    expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();
    expect(screen.getByTestId("link-profile-settings")).toBeInTheDocument();
    expect(screen.getByTestId("button-menu-sign-out")).toBeInTheDocument();
    expect(uiState.signOut).not.toHaveBeenCalled();
  });
});

describe("five-step onboarding", () => {
  it("persists the exposure profile and reveals the dashboard after completion", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.vendors = uiState.vendors.map((vendor) => ({ ...vendor, monitored: vendor.id <= 2 }));
    const view = render(<App />);

    const company = await screen.findByTestId("input-onboarding-company");
    expect(screen.getByTestId("panel-onboarding-systems-services")).toHaveTextContent(
      "link each to its monitored vendors",
    );
    fireEvent.change(company, { target: { value: "Browser Supply Co" } });
    fireEvent.click(screen.getByTestId("button-onboarding-next"));

    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("checkbox-onboarding-data-type-customer-prompts"));
    fireEvent.click(screen.getByTestId("checkbox-onboarding-data-type-source-code"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));

    fireEvent.click(screen.getByTestId("button-onboarding-traffic-high"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    expect(screen.getByTestId("note-onboarding-provider-limit")).toHaveTextContent(
      "Starter includes monitoring for up to 2 providers",
    );
    expect(screen.getByTestId("text-onboarding-provider-count")).toHaveTextContent("2 / 2 selected");
    expect(screen.getByTestId("button-onboarding-provider-3")).toBeDisabled();
    fireEvent.click(screen.getByTestId("button-complete-onboarding"));

    view.rerender(<App />);
    await waitFor(() => expect(screen.getByTestId("page-overview")).toBeInTheDocument());
    expect(uiState.vendors.filter((vendor) => vendor.monitored).map((vendor) => vendor.id)).toEqual([1, 2]);
    expect(uiState.updateVendorMonitoring).not.toHaveBeenCalled();
    expect(uiState.updateProfile).toHaveBeenCalledWith({
      companyName: "Browser Supply Co",
      environment: "production",
      dataTypes: ["Customer prompts", "Source code"],
      trafficTier: "high",
    });
    expect(uiState.trackCampaignEvent).toHaveBeenCalledWith("onboarding_completed");
    expect(JSON.stringify(uiState.trackCampaignEvent.mock.calls)).not.toContain("Browser Supply Co");
    expect(screen.queryByTestId("page-onboarding")).not.toBeInTheDocument();
    view.rerender(<App />);
    expect(screen.getByTestId("page-overview")).toBeInTheDocument();
  });

  it("does not allow required onboarding steps to be skipped", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    render(<App />);

    await screen.findByTestId("input-onboarding-company");
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    expect(screen.getByTestId("status-onboarding-error")).toHaveTextContent(
      "Add your company name before continuing.",
    );
    expect(screen.getByTestId("input-onboarding-company")).toBeInTheDocument();
  });

  it("requires workspace administrators on a new Starter workspace to choose no more than two providers", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.billingPlan = "starter";
    uiState.billingStatus = null;
    uiState.vendors = uiState.vendors.map((vendor) => ({ ...vendor, monitored: true }));
    window.history.pushState({}, "", "/app");
    render(<App />);

    fireEvent.change(await screen.findByTestId("input-onboarding-company"), {
      target: { value: "New Starter Workspace" },
    });
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("checkbox-onboarding-data-type-customer-prompts"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-traffic-medium"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));

    expect(screen.getByText(/Starter includes monitoring for up to 2 providers/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-onboarding-provider-1"));
    fireEvent.click(screen.getByTestId("button-onboarding-provider-2"));
    expect(screen.getByTestId("button-onboarding-provider-3")).toBeDisabled();
    expect(screen.getByTestId("text-onboarding-provider-count")).toHaveTextContent("2 / 2 selected");

    fireEvent.click(screen.getByTestId("button-complete-onboarding"));
    await waitFor(() => expect(screen.getByTestId("page-overview")).toBeInTheDocument());
    expect(uiState.vendors.filter((vendor) => vendor.monitored).map((vendor) => vendor.id)).toEqual([1, 2]);
    expect(uiState.updateVendorMonitoring).toHaveBeenCalledTimes(3);
  });
});

describe("shared profile setup conflicts", () => {
  const conflict = {
    status: 409,
    data: { error: "The workspace profile was configured by another setup action" },
  };
  const sharedProfile = {
    companyName: "Teammate's saved company",
    environment: "staging",
    dataTypes: ["Customer data"],
    trafficTier: "high",
    fallbackProvider: null,
    onboardingComplete: true,
    canImportLegacyProfile: false,
  };

  it("refreshes the profile after an onboarding save conflict and keeps the member's draft", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.updateProfileError = conflict;
    uiState.profileAfterConflict = sharedProfile;
    const view = render(<App />);

    fireEvent.change(await screen.findByTestId("input-onboarding-company"), {
      target: { value: "My unfinished company" },
    });
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("checkbox-onboarding-data-type-customer-prompts"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-traffic-high"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-provider-1"));
    fireEvent.click(screen.getByTestId("button-complete-onboarding"));
    await screen.findByTestId("status-onboarding-conflict");
    view.rerender(<App />);

    expect(screen.getByTestId("page-onboarding")).toBeInTheDocument();
    expect(screen.getByTestId("status-onboarding-conflict")).toHaveTextContent(
      "Another member finished setting up this workspace first.",
    );
    expect(screen.getByTestId("status-onboarding-saved-company")).toHaveTextContent(
      "Teammate's saved company",
    );
    expect(uiState.refetchProfile).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByTestId("input-onboarding-company")).toHaveValue("My unfinished company");

    fireEvent.click(screen.getByTestId("status-onboarding-use-saved-profile"));
    expect(screen.getByTestId("input-onboarding-company")).toHaveValue("Teammate's saved company");
    fireEvent.change(screen.getByTestId("input-onboarding-company"), {
      target: { value: "Edited shared company" },
    });
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    fireEvent.click(screen.getByTestId("button-onboarding-next"));
    uiState.updateProfileError = null;
    fireEvent.click(screen.getByTestId("button-complete-onboarding"));
    await screen.findByTestId("page-overview");
    view.rerender(<App />);

    expect(uiState.updateProfile).toHaveBeenLastCalledWith({
      companyName: "Edited shared company",
      environment: "staging",
      dataTypes: ["Customer data"],
      trafficTier: "high",
    });
    expect(screen.getByTestId("page-overview")).toBeInTheDocument();
  });

  it("refreshes after an onboarding legacy-import conflict and lets the member use the shared profile", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.profile.canImportLegacyProfile = true;
    uiState.importLegacyProfileError = conflict;
    uiState.profileAfterConflict = sharedProfile;
    const view = render(<App />);

    fireEvent.click(await screen.findByTestId("button-import-legacy-profile"));
    fireEvent.click(screen.getByTestId("button-onboarding-provider-1"));
    fireEvent.click(screen.getByTestId("button-import-legacy-profile"));
    await screen.findByTestId("status-onboarding-conflict");
    view.rerender(<App />);

    expect(screen.getByTestId("page-onboarding")).toBeInTheDocument();
    expect(screen.getByTestId("status-onboarding-conflict")).toBeInTheDocument();
    expect(screen.queryByTestId("panel-import-legacy-profile")).not.toBeInTheDocument();
    expect(uiState.refetchProfile).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("status-onboarding-use-saved-profile"));
    expect(screen.getByTestId("input-onboarding-company")).toHaveValue("Teammate's saved company");
  });

  it("refreshes after a settings save conflict without replacing the unsaved form", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.updateProfileError = conflict;
    uiState.profileAfterConflict = sharedProfile;
    window.history.pushState({}, "", "/app/settings");
    const view = render(<App />);

    fireEvent.change(await screen.findByTestId("input-company-name"), {
      target: { value: "My settings draft" },
    });
    fireEvent.submit(screen.getByTestId("form-exposure-profile"));
    view.rerender(<App />);

    expect(screen.getByTestId("status-settings-conflict")).toBeInTheDocument();
    expect(screen.getByTestId("status-settings-saved-company")).toHaveTextContent(
      "Teammate's saved company",
    );
    expect(screen.getByTestId("input-company-name")).toHaveValue("My settings draft");
    expect(uiState.refetchProfile).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("status-settings-use-saved-profile"));
    expect(screen.getByTestId("input-company-name")).toHaveValue("Teammate's saved company");
  });

  it("refreshes after a settings legacy-import conflict and preserves edits in the profile form", async () => {
    uiState.auth = { isLoaded: true, isSignedIn: true };
    uiState.sessionRole = "admin";
    uiState.profile.canImportLegacyProfile = true;
    uiState.importLegacyProfileError = conflict;
    uiState.profileAfterConflict = sharedProfile;
    window.history.pushState({}, "", "/app/settings");
    const view = render(<App />);

    fireEvent.change(await screen.findByTestId("input-company-name"), {
      target: { value: "Draft before import" },
    });
    fireEvent.click(screen.getByTestId("button-settings-import-legacy-profile"));
    view.rerender(<App />);

    expect(screen.getByTestId("status-settings-conflict")).toBeInTheDocument();
    expect(screen.queryByTestId("panel-settings-import-legacy-profile")).not.toBeInTheDocument();
    expect(screen.getByTestId("input-company-name")).toHaveValue("Draft before import");
    expect(screen.getByTestId("status-settings-saved-company")).toHaveTextContent(
      "Teammate's saved company",
    );
    expect(uiState.refetchProfile).toHaveBeenCalled();
  });
});