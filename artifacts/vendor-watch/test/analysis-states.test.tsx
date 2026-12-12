import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const uiState = vi.hoisted(() => ({
  change: null as Record<string, unknown> | null,
  retryResponse: null as Record<string, unknown> | null,
  retryError: null as Error | null,
  retryCalls: 0,
  retryChangeId: null as number | null,
  sessionRole: "member" as "member" | "admin",
  changes: [] as Record<string, unknown>[],
  sources: [] as Record<string, unknown>[],
  listChangesParams: null as Record<string, unknown> | null,
}));

vi.mock("@workspace/api-client-react", () => ({
  getGetChangeImpactQueryKey: (id: number) => ["impact", id],
  getGetChangeImpactHistoryQueryKey: (id: number) => ["impact-history", id],
  getChangeImpactHistory: async () => ({ entries: [], nextCursor: null, hasMore: false }),
  getListAssignableMembersQueryKey: () => ["members"],
  useGetChangeImpact: () => ({ data: { changeId: 42, candidateServices: [], affectedServiceIds: [], ownerUserId: null, decision: null, mitigation: null, updatedAt: null, updatedBy: null, version: 0 }, isLoading: false, isError: false, refetch: vi.fn() }),
  useListAssignableMembers: () => ({ data: [], isLoading: false, isError: false }),
  useSaveChangeImpact: () => ({ isPending: false, mutateAsync: vi.fn() }),
  getGetChangeQueryKey: (id: number) => ["change", id],
  getGetDashboardQueryKey: () => ["dashboard"],
  getGetExposureProfileQueryKey: () => ["profile"],
  getGetNotificationInboxQueryKey: () => ["/api/notifications/inbox"],
  getGetNotificationCenterQueryKey: () => ["notifications"],
  getGetAuthSessionQueryKey: () => ["auth-session"],
  getListMyWorkspacesQueryKey: () => ["workspaces"],
  getListChangesQueryKey: () => ["changes"],
  getListSourcesQueryKey: () => ["sources"],
  getListVendorsQueryKey: () => ["vendors"],
  useAnalyzeChange: () => ({
    isPending: false,
    mutate: (
      variables: { changeId: number },
        callbacks: {
          onSuccess?: (updated: Record<string, unknown>) => void;
          onError?: (error: Error) => void;
        },
    ) => {
      uiState.retryCalls += 1;
      uiState.retryChangeId = variables.changeId;
       if (uiState.retryError) {
         callbacks.onError?.(uiState.retryError);
       } else if (uiState.retryResponse) {
        uiState.change = uiState.retryResponse;
        callbacks.onSuccess?.(uiState.retryResponse);
      }
    },
  }),
  useGetChange: () => ({
    data: uiState.change,
    error: null,
    isError: false,
    isLoading: false,
    refetch: vi.fn(),
  }),
  useGetAuthSession: () => ({ data: { authenticated: true, user: { id: "test-user", role: uiState.sessionRole, status: 'active', workspaceId: "vendor-watch-default" } }, error: null, isError: false, isLoading: false }),
  useListMyWorkspaces: () => ({ data: [], error: null, isError: false, isLoading: false, refetch: vi.fn() }),
  useSelectActiveWorkspace: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useGetDashboard: () => ({ data: undefined, isError: false, isLoading: true }),
  useGetExposureProfile: () => ({
    data: {
      companyName: "Test company",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "medium",
      fallbackProvider: null,
      onboardingComplete: true,
    },
    isError: false,
    isLoading: false,
    refetch: vi.fn(),
  }),
  useGetNotificationCenter: () => ({ data: undefined, isError: false, isLoading: true }),
  useGetNotificationInbox: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useUpdateNotificationInboxState: () => ({ isPending: false, mutate: vi.fn() }),
  useDismissProductAnnouncement: () => ({ isPending: false, mutate: vi.fn() }),
  useHealthCheck: () => ({ data: { status: "ok" }, isError: false, isLoading: false }),
  useListChanges: (params: Record<string, unknown>) => {
    uiState.listChangesParams = params;
    return { data: uiState.changes, isError: false, isLoading: false };
  },
  useListVendors: () => ({ data: [], isError: false, isLoading: false }),
  useListSources: () => ({
    data: uiState.sources,
    isError: false,
    isLoading: false,
    isFetching: false,
  }),
  useReviewChange: () => ({ isPending: false, isError: false, isSuccess: false, mutate: vi.fn() }),
  useSendWeeklyDigest: () => ({ isPending: false, isError: false, isSuccess: false, mutate: vi.fn() }),
  useUpdateExposureProfile: () => ({ isPending: false, isError: false, mutate: vi.fn() }),
  useUpdateNotificationPreferences: () => ({ isPending: false, isError: false, mutate: vi.fn() }),
  useUpdateVendorMonitoring: () => ({ isPending: false, isError: false, isSuccess: false, mutate: vi.fn() }),
}));

vi.mock("@/lib/auth-context", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "test-user" }),
  useAuthActions: () => ({ signOut: vi.fn() }),
  useUser: () => ({
    user: {
      firstName: "Test",
      lastName: "User",
      primaryEmailAddress: { emailAddress: "test@example.com" },
    },
  }),
}));

import App from "../src/App";

function changeWithStatus(analysisStatus: "pending" | "failed" | "complete" | "analyzing") {
  return {
    id: 42,
    vendorId: 7,
    vendorName: "Acme AI",
    vendorSlug: "acme-ai",
    title: "The provider changed a production plan",
    summary: "hidden stale summary",
    category: "pricing",
    severity: "critical",
    score: 92,
    status: "needs_review",
    detectedAt: new Date("2026-08-31T10:00:00Z"),
    effectiveDate: new Date("2026-09-15T00:00:00Z"),
    confidence: 88,
    sourceType: "pricing page",
    modelId: null,
    analysisStatus,
    analysisError: analysisStatus === "failed" ? "Replicate returned invalid output" : null,
    analysisProvider: "replicate",
    analysisModel: "openai/gpt-oss-20b",
    analysisStartedAt: analysisStatus === "analyzing"
      ? new Date(Date.now() - 10 * 60_000)
      : null,
    analysisRecoveryReason: null,
    analysisAttempts: [],
    beforeText: "The old plan costs $1 per unit.",
    afterText: "The new plan costs $2 per unit.",
    whyItMatters: "hidden stale impact context",
    recommendation: "hidden stale recommendation",
    evidenceBasis: {
      before: "Previous captured policy wording.",
      after: "Updated captured policy wording.",
    },
    evidenceUrl: "https://example.com/evidence",
    impactedAreas: ["Billing"],
    scoreBreakdown: {
      availability: 20,
      cost: 90,
      leadTime: 40,
      confidence: 88,
    },
    reviewer: null,
    reviewNote: null,
    analyzedAt: analysisStatus === "complete" ? new Date("2026-08-31T10:00:00Z") : null,
  };
}

beforeEach(() => {
  uiState.retryResponse = null;
  uiState.retryError = null;
  uiState.retryCalls = 0;
  uiState.retryChangeId = null;
  uiState.sessionRole = "member";
  uiState.changes = [];
  uiState.sources = [];
  uiState.listChangesParams = null;
  window.history.pushState({}, "", "/changes/42");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    authenticated: true,
    user: { id: "test-user", role: "member" },
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })));
  vi.stubGlobal("confirm", vi.fn(() => true));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("analysis states", () => {
  it("shows compact prior attempt outcomes without replacing the assessment", async () => {
    uiState.sessionRole = "admin";
    uiState.change = {
      ...changeWithStatus("failed"),
      summary: "The last successful assessment remains available.",
      analyzedAt: new Date("2026-08-31T10:00:00Z"),
      analysisAttempts: [{
        startedAt: "2026-08-31T09:00:00Z",
        outcome: "failed",
        failureSummary: "Provider request timed out.",
        provider: "openai",
        model: "gpt-5-mini",
      }],
    };

    render(<App />);

    expect(await screen.findByTestId("panel-analysis-attempt-history")).toHaveTextContent(
      "AI refresh history",
    );
    expect(screen.getByTestId("panel-analysis-attempt-history")).toHaveTextContent(
      "Provider request timed out.",
    );
    expect(screen.getByTestId("panel-analysis-attempt-history")).toHaveTextContent(
      "openai · gpt-5-mini",
    );
    expect(screen.getByTestId("text-detail-title")).toHaveTextContent(
      "The provider changed a production plan",
    );
  });

  it("shows both provider outcomes for an administrator when fallback succeeds", async () => {
    uiState.sessionRole = "admin";
    uiState.change = {
      ...changeWithStatus("complete"),
      analysisAttempts: [{
        startedAt: "2026-08-31T09:00:00Z",
        outcome: "succeeded",
        failureSummary: null,
        provider: "replicate",
        model: "openai/gpt-oss-20b",
        providerAttempts: [{
          provider: "openai",
          model: "gpt-5-mini",
          outcome: "failed",
          failureSummary: "Provider request failed; check provider availability and configuration.",
        }, {
          provider: "replicate",
          model: "openai/gpt-oss-20b",
          outcome: "succeeded",
          failureSummary: null,
        }],
      }],
    };

    render(<App />);

    const history = await screen.findByTestId("panel-analysis-attempt-history");
    expect(history).toHaveTextContent("openai · gpt-5-mini — failed");
    expect(history).toHaveTextContent("replicate · openai/gpt-oss-20b — succeeded");
    expect(history).toHaveTextContent(
      "Provider request failed; check provider availability and configuration.",
    );
  });

  it("does not show provider/model attempt history to workspace members", async () => {
    uiState.sessionRole = "member";
    uiState.change = {
      ...changeWithStatus("complete"),
      analysisAttempts: [{
        startedAt: "2026-08-31T09:00:00Z",
        outcome: "succeeded",
        failureSummary: null,
        provider: "replicate",
        model: "openai/gpt-oss-20b",
        providerAttempts: [{
          provider: "openai",
          model: "gpt-5-mini",
          outcome: "failed",
          failureSummary: "Provider request failed; check provider availability and configuration.",
        }],
      }],
    };

    render(<App />);

    await screen.findByTestId("panel-analysis-status");
    expect(screen.queryByTestId("panel-analysis-attempt-history")).not.toBeInTheDocument();
  });

  it("asks before refreshing one completed assessment and explains the effects", async () => {
    uiState.change = {
      ...changeWithStatus("complete"),
      reviewer: "Workspace reviewer",
      reviewNote: "Keep this review context",
    };
    const confirm = vi.mocked(window.confirm);
    confirm.mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<App />);

    const refreshButton = await screen.findByTestId("button-refresh-analysis");
    fireEvent.click(refreshButton);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("will replace the current analysis"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("may queue urgent email or Slack alerts"));
    expect(uiState.retryCalls).toBe(0);

    fireEvent.click(refreshButton);
    expect(uiState.retryCalls).toBe(1);
    expect(uiState.retryChangeId).toBe(42);
  });

  it.each(["pending", "failed"] as const)("hides scores and recommendations while analysis is %s", async (status) => {
    uiState.change = changeWithStatus(status);
    uiState.change.sourceType = "policy";
    render(<App />);

    expect(await screen.findByTestId("text-detail-score")).toHaveTextContent("—");
    expect(screen.getByTestId("text-recommendation")).toHaveTextContent(
      "No recommendation is shown until a validated analysis is available.",
    );
    expect(screen.getByTestId("text-recommendation")).not.toHaveTextContent("hidden stale recommendation");
    expect(screen.queryByTestId("panel-policy-basis")).not.toBeInTheDocument();
    expect(screen.getByTestId("panel-score-breakdown")).toHaveTextContent("A score will appear only after the analysis completes successfully.");
    expect(screen.queryByTestId("badge-severity-critical")).not.toBeInTheDocument();
    expect(screen.getAllByTestId(`status-analysis-${status}`).length).toBeGreaterThan(0);
    expect(screen.getByTestId("button-retry-analysis")).toBeInTheDocument();
  });

  it("keeps the last completed assessment visible after a refresh failure", async () => {
    uiState.change = {
      ...changeWithStatus("failed"),
      analyzedAt: new Date("2026-08-31T10:00:00Z"),
      reviewer: "Workspace reviewer",
      reviewNote: "Keep this review context",
    };
    render(<App />);

    expect(await screen.findByText("hidden stale summary")).toBeInTheDocument();
    expect(screen.getByTestId("text-detail-score")).toHaveTextContent("92");
    expect(screen.getByTestId("text-recommendation")).toHaveTextContent(
      "hidden stale recommendation",
    );
    expect(screen.getByTestId("text-why-it-matters")).toHaveTextContent(
      "hidden stale impact context",
    );
    expect(screen.getByTestId("panel-analysis-status")).toHaveTextContent(
      "Your last completed assessment remains visible below.",
    );
    expect(screen.getByTestId("panel-analysis-status")).toHaveTextContent(
      "Try again; if it continues, contact your workspace administrator.",
    );
    expect(screen.getByTestId("button-refresh-analysis")).toHaveTextContent(
      "Retry assessment",
    );
    fireEvent.click(screen.getByTestId("button-refresh-analysis"));
    expect(uiState.retryCalls).toBe(1);
  });

  it("keeps the last completed assessment visible while a refresh is running", async () => {
    uiState.change = {
      ...changeWithStatus("analyzing"),
      analyzedAt: new Date("2026-08-31T10:00:00Z"),
      analysisStartedAt: new Date(),
    };
    render(<App />);

    expect(await screen.findByText("hidden stale summary")).toBeInTheDocument();
    expect(screen.getByTestId("text-detail-score")).toHaveTextContent("92");
    expect(screen.getByTestId("text-recommendation")).toHaveTextContent(
      "hidden stale recommendation",
    );
    expect(screen.getByTestId("panel-analysis-status")).toHaveTextContent(
      "A new assessment is running. Your last completed assessment remains visible below.",
    );
    expect(screen.getByTestId("button-refresh-analysis")).toBeDisabled();
  });

  it("filters the change log by vendor and an inclusive date range", async () => {
    const inRange = changeWithStatus("complete");
    inRange.detectedAt = new Date("2026-08-31T23:59:59.000Z");
    inRange.modelId = "gpt-4.1";
    const outsideDateRange = {
      ...changeWithStatus("complete"),
      id: 43,
      vendorId: 8,
      vendorName: "Northstar",
      detectedAt: new Date("2026-09-01T00:00:00.000Z"),
      title: "A change outside the selected period",
    };
    uiState.changes = [inRange, outsideDateRange];
    window.history.pushState({}, "", "/app/changes");

    render(<App />);

    expect(await screen.findByTestId("page-changes")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("select-filter-vendor"), { target: { value: "7" } });
    fireEvent.change(screen.getByTestId("input-filter-from-date"), { target: { value: "2026-08-31" } });
    fireEvent.change(screen.getByTestId("input-filter-to-date"), { target: { value: "2026-08-31" } });

    expect(screen.getByTestId("text-change-count")).toHaveTextContent("1 signals");
    expect(screen.getByTestId("text-change-title-42")).toBeInTheDocument();
    expect(screen.getByTestId("text-model-id-42")).toHaveTextContent("Vendor model IDgpt-4.1");
    expect(screen.queryByTestId("text-model-id-43")).not.toBeInTheDocument();
    expect(screen.queryByTestId("text-change-title-43")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-clear-filters"));
    expect(screen.getByTestId("text-change-count")).toHaveTextContent("2 signals");
    expect(screen.getByTestId("text-change-title-43")).toBeInTheDocument();
  });

  it("shows AWS archive history and reports archive failures separately", async () => {
    uiState.sources = [
      {
        vendorSlug: "aws-bedrock",
        sourceType: "aws_security_advisories",
        enabled: true,
        lastChecked: new Date("2026-12-09T12:00:00Z"),
        lastError: null,
      },
      {
        vendorSlug: "aws-bedrock",
        sourceType: "aws_security_advisories_archive",
        enabled: true,
        lastChecked: new Date("2026-12-09T12:00:00Z"),
        lastError: "Source returned HTTP 503",
      },
    ];
    window.history.pushState({}, "", "/app/changes");

    render(<App />);

    const awsCoverage = await screen.findByTestId("coverage-advisory-aws-bedrock");
    expect(awsCoverage).toHaveTextContent("last 30 days");
    expect(awsCoverage).toHaveTextContent("from 2009 onward");
    expect(screen.getByTestId("aws-archive-health")).toHaveTextContent("Archive Unavailable");
    expect(screen.getByTestId("aws-archive-health")).toHaveTextContent(
      "Archive failure: Source returned HTTP 503",
    );
  });

  it("filters the change log by exact model ID and retains unidentified changes when cleared", async () => {
    const matching = { ...changeWithStatus("complete"), modelId: "gpt-4.1" };
    const similarButDifferent = {
      ...changeWithStatus("complete"),
      id: 43,
      modelId: "gpt-4.1-mini",
      title: "A change for a different model",
    };
    const unidentified = {
      ...changeWithStatus("complete"),
      id: 44,
      modelId: null,
      title: "A provider-wide change",
    };
    uiState.changes = [matching, similarButDifferent, unidentified];
    window.history.pushState({}, "", "/app/changes");

    render(<App />);

    expect(await screen.findByTestId("page-changes")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("input-filter-model-id"), {
      target: { value: "gpt-4.1" },
    });

    expect(uiState.listChangesParams).toMatchObject({ modelId: "gpt-4.1" });
    expect(screen.getByTestId("text-change-count")).toHaveTextContent("1 signals");
    expect(screen.getByTestId("text-change-title-42")).toBeInTheDocument();
    expect(screen.queryByTestId("text-change-title-43")).not.toBeInTheDocument();
    expect(screen.queryByTestId("text-change-title-44")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-clear-filters"));
    expect(uiState.listChangesParams).not.toHaveProperty("modelId");
    expect(screen.getByTestId("text-change-count")).toHaveTextContent("3 signals");
    expect(screen.getByTestId("text-change-title-44")).toBeInTheDocument();
  });

  it("shows an identified model ID on change details and omits the label for generic changes", async () => {
    uiState.change = { ...changeWithStatus("complete"), modelId: "claude-3-7-sonnet-20250219" };
    const view = render(<App />);

    expect(await screen.findByTestId("text-detail-model-id")).toHaveTextContent(
      "Vendor model IDclaude-3-7-sonnet-20250219",
    );
    expect(screen.getByTestId("text-detail-model-id").querySelector("code")).toHaveTextContent(
      "claude-3-7-sonnet-20250219",
    );

    uiState.change = { ...changeWithStatus("complete"), modelId: null };
    view.rerender(<App />);
    expect(screen.queryByTestId("text-detail-model-id")).not.toBeInTheDocument();
  });

  it("shows validated before-and-after policy wording linked to captured evidence", async () => {
    const change = changeWithStatus("complete");
    change.sourceType = "policy";
    change.evidenceBasis = {
      before: "Earlier policy requires a review.",
      after: "Updated policy requires a documented review.",
    };
    uiState.change = change;
    render(<App />);

    expect(await screen.findByTestId("panel-policy-basis")).toHaveTextContent(
      "Policy wording behind this recommendation",
    );
    expect(screen.getByTestId("panel-policy-basis")).toHaveTextContent(
      "Earlier policy requires a review.",
    );
    expect(screen.getByTestId("panel-policy-basis")).toHaveTextContent(
      "Updated policy requires a documented review.",
    );
    expect(screen.getByRole("link", { name: "Open source evidence for the previous policy wording" }))
      .toHaveAttribute("href", "https://example.com/evidence");
    expect(screen.getByRole("link", { name: "Open source evidence for the updated policy wording" }))
      .toHaveAttribute("href", "https://example.com/evidence");
  });

  it.each(["complete", "failed"] as const)("hides provider and model details from workspace admins on a %s analysis", async (status) => {
    uiState.sessionRole = "admin";
    uiState.change = changeWithStatus(status);
    render(<App />);

    await screen.findByTestId("page-change-detail");
    expect(screen.queryByTestId("text-analysis-provenance")).not.toBeInTheDocument();
    expect(screen.queryByText(/Replicate|OpenAI|gpt-oss|llama/i)).not.toBeInTheDocument();
  });

  it("hides provider and model details from members", async () => {
    uiState.change = changeWithStatus("complete");
    render(<App />);

    expect(await screen.findByTestId("text-detail-score")).toHaveTextContent("92");
    expect(screen.queryByTestId("text-analysis-provenance")).not.toBeInTheDocument();
    expect(screen.queryByText(/Replicate|meta\/llama/i)).not.toBeInTheDocument();
  });

  it("shows generic retry guidance to workspace admins when an analysis timed out", async () => {
    uiState.sessionRole = "admin";
    uiState.change = {
      ...changeWithStatus("failed"),
      analysisError: "OpenAI analysis timed out after 70 seconds",
    };
    render(<App />);

    expect(await screen.findByTestId("panel-analysis-status")).toHaveTextContent(
      "The AI analysis took too long to finish. Try again; if it continues, contact your workspace administrator.",
    );
  });

  it("hides provider-specific failure messages from workspace admins", async () => {
    uiState.sessionRole = "admin";
    uiState.change = changeWithStatus("failed");
    render(<App />);

    expect(await screen.findByTestId("panel-analysis-status")).toHaveTextContent(
      "The AI analysis could not be completed. Try again; if it continues, contact your workspace administrator.",
    );
  });

  it("hides provider-specific failure messages from members", async () => {
    uiState.change = changeWithStatus("failed");
    render(<App />);

    expect(await screen.findByTestId("panel-analysis-status")).toHaveTextContent(
      "The AI analysis could not be completed. Try again; if it continues, contact your workspace administrator.",
    );
    expect(screen.queryByText(/Replicate returned invalid output/i)).not.toBeInTheDocument();
  });

  it("refreshes the completed detail without exposing provenance to members", async () => {
    uiState.change = changeWithStatus("failed");
    uiState.retryResponse = {
      ...changeWithStatus("complete"),
      summary: "Freshly analyzed summary",
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
    };
    const view = render(<App />);

    expect((await screen.findAllByTestId("status-analysis-failed")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("button-retry-analysis"));

    expect(uiState.retryCalls).toBe(1);
    view.rerender(<App />);

    expect(await screen.findByText("Freshly analyzed summary")).toBeInTheDocument();
    expect(screen.queryByTestId("status-analysis-failed")).not.toBeInTheDocument();
    expect(screen.queryByTestId("text-analysis-provenance")).not.toBeInTheDocument();
    expect(screen.getByText("Freshly analyzed summary")).toBeInTheDocument();
    expect(screen.getByTestId("text-detail-score")).toHaveTextContent("92");
    expect(screen.getByTestId("text-recommendation")).toHaveTextContent(
      "hidden stale recommendation",
    );
    expect(screen.queryByTestId("button-retry-analysis")).not.toBeInTheDocument();
  });

  it("shows a clear message when another retry is already running", async () => {
    uiState.change = changeWithStatus("failed");
    uiState.retryError = new Error(
      "HTTP 409 Conflict: Analysis is already in progress for this change. Wait for the current attempt to finish.",
    );
    render(<App />);

    fireEvent.click(await screen.findByTestId("button-retry-analysis"));

    expect(await screen.findByTestId("status-analysis-retry-error")).toHaveTextContent(
      "already in progress",
    );
  });

  it("offers recovery when an analysis has been running beyond the abandonment threshold", async () => {
    uiState.change = changeWithStatus("analyzing");
    render(<App />);

    expect(await screen.findByTestId("button-retry-analysis")).toHaveTextContent(
      "Recover analysis",
    );
  });

  it("does not require provenance on older change records", async () => {
    const change = changeWithStatus("failed");
    delete change.analysisProvider;
    delete change.analysisModel;
    uiState.change = change;
    render(<App />);

    expect(await screen.findByTestId("panel-analysis-status")).toBeInTheDocument();
    expect(screen.queryByTestId("text-analysis-provenance")).not.toBeInTheDocument();
  });
});
