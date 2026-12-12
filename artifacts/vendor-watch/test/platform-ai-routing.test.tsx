import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  platformOperator: true,
  updatePlatformSource: vi.fn(),
  updatePlatformFeedback: vi.fn(),
  aiSettings: {
    id: 1,
    analysisPrimaryProvider: "replicate" as const,
    analysisFallbackProvider: null,
    availableProviders: [
      { id: "replicate" as const, label: "Replicate", enabled: true, detail: "Connected." },
      { id: "openai" as const, label: "OpenAI", enabled: false, detail: "Not connected." },
    ],
    updatedAt: "2026-11-11T00:00:00.000Z",
  },
}));

vi.mock("@workspace/api-client-react", () => ({
  getGetPlatformAiProviderSettingsQueryKey: () => ["/api/platform/ai/settings"],
  getListPlatformProvidersQueryKey: () => ["/api/platform/providers"],
  getListPlatformAuditQueryKey: () => ["/api/platform/audit"],
  getListPlatformFeedbackQueryKey: () => ["/api/platform/feedback"],
  useGetPlatformSourceHealth: () => ({
    data: {
      generatedAt: "2026-11-13T12:00:00.000Z",
      freshnessWindowHours: 24 as const,
      customerWorkspaceCount: 1,
      currentWorkspaceCount: 0,
      incompleteWorkspaceCount: 1,
      workspaces: [{
        id: "customer-workspace-1",
        name: "Customer workspace",
        createdAt: "2026-11-01T00:00:00.000Z",
        completeness: "partial" as const,
        monitoredSourceCount: 1,
        healthySourceCount: 0,
        failedSourceCount: 1,
        staleSourceCount: 0,
        pausedSourceCount: 0,
        latestScan: {
          id: 9,
          workspaceId: "customer-workspace-1",
          status: "failed" as const,
          actorUserId: null,
          sourcesChecked: 1,
          changesDetected: 0,
          unchanged: 0,
          failed: 1,
          scannedProviders: null,
          excludedProviders: null,
          startedAt: "2026-11-13T11:00:00.000Z",
          completedAt: "2026-11-13T11:01:00.000Z",
          error: "Provider request failed",
        },
        recentScans: [{
          id: 8,
          workspaceId: "customer-workspace-1",
          status: "completed" as const,
          actorUserId: null,
          sourcesChecked: 7,
          changesDetected: 1,
          unchanged: 6,
          failed: 0,
          scannedProviders: [{ id: 1, name: "Acme AI" }],
          excludedProviders: [{ id: 2, name: "Google Cloud" }],
          startedAt: "2026-11-12T11:00:00.000Z",
          completedAt: "2026-11-12T11:01:00.000Z",
          error: null,
        }],
        sources: [{
          id: 55,
          vendorName: "Acme AI",
          vendorSlug: "acme-ai",
          name: "Official policies",
          enabled: true,
          monitored: true,
          status: "failed" as const,
          lastChecked: "2026-11-13T11:00:00.000Z",
          lastSuccessfulSnapshotAt: null,
          lastError: "Provider request failed",
        }],
      }],
    },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useGetAuthSession: () => ({
    data: {
      authenticated: true,
      user: {
        id: "platform-user",
        email: "operator@example.com",
        platformOperator: state.platformOperator,
        workspaceId: null,
      },
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useGetPlatformAiProviderSettings: () => ({
    data: state.aiSettings,
    isLoading: false,
    isError: false,
  }),
  useUpdatePlatformAiProviderSettings: () => ({
    isPending: false,
    isError: false,
    mutate: vi.fn(),
  }),
  useListPlatformProviders: () => ({
    data: [{
      id: 42,
      vendorName: "Acme AI",
      vendorSlug: "acme-ai",
      name: "Official policies",
      url: "https://example.com/policies",
      sourceType: "policy",
      enabled: true,
    }],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useUpdatePlatformSource: () => ({
    isPending: false,
    mutate: state.updatePlatformSource,
    reset: vi.fn(),
    error: null,
  }),
  useListPlatformAudit: () => ({
    data: [],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useListPlatformFeedback: () => ({
    data: [],
    isLoading: false,
    isError: false,
  }),
  useUpdatePlatformFeedback: () => ({
    isPending: false,
    isError: false,
    mutate: state.updatePlatformFeedback,
  }),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "platform-user" }),
  useAuthActions: () => ({ signOut: vi.fn() }),
}));

vi.mock("@/components/SessionAccessGate", () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/hooks/useSignOutFlow", () => ({
  useSignOutFlow: () => ({
    signOutPending: false,
    signOutError: null,
    runSignOut: vi.fn(),
  }),
}));

import PlatformOperatorPage from "../src/pages/PlatformOperatorPage";

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PlatformOperatorPage />
    </QueryClientProvider>,
  );
}

describe("platform AI routing access", () => {
  beforeEach(() => {
    state.platformOperator = true;
    state.updatePlatformSource.mockClear();
    window.history.pushState({}, "", "/platform/ai-routing");
  });

  afterEach(() => {
    cleanup();
    window.history.pushState({}, "", "/");
  });

  it("shows global AI routing to a configured platform operator", () => {
    renderPage();

    expect(screen.getByTestId("link-platform-ai-routing")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("link-platform-providers")).toBeInTheDocument();
    expect(screen.getByTestId("link-platform-feedback")).toBeInTheDocument();
    expect(screen.getByTestId("link-platform-audit")).toBeInTheDocument();
    expect(screen.getByTestId("panel-ai-routing")).toBeInTheDocument();
    expect(screen.getByText(/across customer workspaces/i)).toBeInTheDocument();
  });

  it("keeps the customer feedback review inbox inside the operator console", () => {
    window.history.pushState({}, "", "/platform/feedback");
    renderPage();

    expect(screen.getByTestId("link-platform-feedback")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("platform-feedback-inbox")).toBeInTheDocument();
    expect(screen.getByText(/visible only to Vendors Eye operators/i)).toBeInTheDocument();
  });

  it("requires confirmation before changing source availability for all workspaces", () => {
    window.history.pushState({}, "", "/platform/providers");
    renderPage();

    expect(screen.getByTestId("heading-platform-providers")).toHaveTextContent("Global source catalog");
    expect(screen.getByTestId("row-platform-source-42")).toHaveTextContent("Official policies");
    fireEvent.click(screen.getByTestId("button-toggle-platform-source-42"));
    expect(screen.getByRole("heading", { name: "Pause this source globally?" })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Pause globally" })[1]!);
    expect(state.updatePlatformSource).toHaveBeenCalledWith({
      sourceId: 42,
      data: { enabled: false, confirmed: true },
    }, expect.objectContaining({ onSuccess: expect.any(Function) }));
  });

  it("shows customer collection health and calls out incomplete workspace data", () => {
    window.history.pushState({}, "", "/platform/providers");
    renderPage();

    expect(screen.getByTestId("section-platform-source-health")).toBeInTheDocument();
    expect(screen.getByTestId("text-source-health-workspace-count")).toHaveTextContent("1");
    expect(screen.getByTestId("notice-platform-source-health-incomplete")).toHaveTextContent(/not counted as current/i);
    expect(screen.getByTestId("row-platform-workspace-health-customer-workspace-1")).toHaveTextContent("Customer workspace");
    expect(screen.getByTestId("row-platform-workspace-health-customer-workspace-1")).toHaveTextContent("1 failed");
    expect(screen.queryByText(/internal default workspace is intentionally excluded/i)).not.toBeInTheDocument();
  });

  it("shows the provider coverage saved on each historical scan", () => {
    window.history.pushState({}, "", "/platform/providers");
    renderPage();

    fireEvent.click(screen.getByTestId("details-platform-workspace-health-customer-workspace-1"));

    expect(screen.getByTestId("row-platform-scan-8")).toHaveTextContent("Included: Acme AI");
    expect(screen.getByTestId("row-platform-scan-8")).toHaveTextContent("Excluded by plan limit: Google Cloud");
  });

  it("does not render routing controls for an ordinary workspace administrator", () => {
    state.platformOperator = false;
    renderPage();

    expect(screen.getByTestId("state-platform-access-denied")).toBeInTheDocument();
    expect(screen.queryByTestId("panel-ai-routing")).not.toBeInTheDocument();
    expect(screen.queryByTestId("link-platform-ai-routing")).not.toBeInTheDocument();
  });
});
