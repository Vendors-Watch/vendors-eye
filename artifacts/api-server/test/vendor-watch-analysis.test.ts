import { createServer } from "node:http";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  change: null as Record<string, unknown> | null,
  profilesByWorkspace: {} as Record<string, Record<string, unknown>>,
  loadedProfileWorkspaceIds: [] as string[],
  legacyProfileLoads: 0,
  updateCalls: [] as Record<string, unknown>[],
  proxy: vi.fn(),
  openAiCreate: vi.fn(),
  notifyRepeatedAnalysisFallback: vi.fn().mockResolvedValue(undefined),
  primaryProvider: "replicate" as "replicate" | "openai",
  fallbackProvider: null as "replicate" | "openai" | null,
  analysisLockHeld: false,
}));

const table = vi.hoisted(() => ({
  id: {},
  vendorId: {},
  name: {},
}));
const exposureTable = vi.hoisted(() => ({}));
const workspaceExposureTable = vi.hoisted(() => ({
  workspaceId: {},
  onboardingComplete: {},
}));
const aiSettingsTable = vi.hoisted(() => ({
  workspaceId: {},
}));

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
}));
const poolMock = vi.hoisted(() => ({
  connect: vi.fn(),
}));

dbMock.select.mockImplementation(() => {
  return {
    from: (selectedTable: unknown) => {
      if (selectedTable === exposureTable) {
        testState.legacyProfileLoads += 1;
        return { limit: async () => [] };
      }
      if (selectedTable === workspaceExposureTable) {
        return {
          where: (conditions: unknown) => ({
            limit: async () => {
              const predicates = Array.isArray(conditions) ? conditions : [conditions];
              const workspaceCondition = predicates.find(
                (condition) =>
                  typeof condition === "object" &&
                  condition !== null &&
                  "column" in condition &&
                  condition.column === workspaceExposureTable.workspaceId,
              ) as { value?: string } | undefined;
              const workspaceId = workspaceCondition?.value ?? "";
              testState.loadedProfileWorkspaceIds.push(workspaceId);
              const profile = testState.profilesByWorkspace[workspaceId];
              return profile?.onboardingComplete ? [profile] : [];
            },
          }),
        };
      }
      if (selectedTable === aiSettingsTable) {
        return {
          where: () => ({
            limit: async () => [{
              id: 1,
              workspaceId: "workspace-test",
              analysisPrimaryProvider: testState.primaryProvider,
              analysisFallbackProvider: testState.fallbackProvider,
              updatedAt: new Date(),
            }],
          }),
        };
      }
      return {
          innerJoin: () => ({
            where: async () => (testState.change
              ? [{
                  change: testState.change,
                  vendorName: "Acme AI",
                  workspaceId: String(testState.change.workspaceId ?? "workspace-test"),
                }]
              : []),
          }),
      };
    },
  };
});

dbMock.update.mockImplementation(() => ({
    set: (values: Record<string, unknown>) => {
      testState.updateCalls.push(values);
      if (testState.change) Object.assign(testState.change, values);
      return {
        where: async () => [],
      };
    },
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = testState.proxy;
    createProxyFetch = () => testState.proxy;
  },
}));

poolMock.connect.mockImplementation(async () => {
  const client = {
    query: vi.fn(async (query: string) => {
      if (query.includes("pg_try_advisory_lock")) {
        if (testState.analysisLockHeld) return { rows: [{ locked: false }] };
        testState.analysisLockHeld = true;
        return { rows: [{ locked: true }] };
      }
      testState.analysisLockHeld = false;
      return { rows: [{ locked: true }] };
    }),
    release: vi.fn(),
  };
  return client;
});

vi.mock("openai", () => {
  class APIError extends Error {
    status: number | undefined;

    constructor(status: number | undefined, message: string) {
      super(message);
      this.status = status;
    }
  }

  class APIConnectionError extends Error {}

  class OpenAI {
    static APIError = APIError;
    static APIConnectionError = APIConnectionError;
    chat = {
      completions: {
        create: testState.openAiCreate,
      },
    };
  }

  return { default: OpenAI };
});

vi.mock("drizzle-orm", () => ({
  and: vi.fn((...conditions: unknown[]) => conditions),
  eq: vi.fn((column: unknown, value: unknown) => ({ column, value })),
}));

vi.mock("@workspace/db", () => ({
  db: dbMock,
  pool: poolMock,
  aiProviderSettingsTable: aiSettingsTable,
  changesTable: table,
  exposureProfilesTable: exposureTable,
  workspaceExposureProfilesTable: workspaceExposureTable,
  vendorsTable: table,
  VENDOR_WATCH_DEFAULT_WORKSPACE_ID: "vendor-watch-default",
}));

vi.mock("../src/lib/vendor-watch-notifications", () => ({
  queueUrgentAlert: vi.fn().mockResolvedValue(undefined),
  notifyRepeatedAnalysisFallback: testState.notifyRepeatedAnalysisFallback,
}));

vi.mock("../src/lib/logger", () => ({
  logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

import OpenAI from "openai";
import {
  ANALYSIS_PROVIDER_TIMEOUT_MS,
  ANALYSIS_PRIMARY_FALLBACK_TIMEOUT_MS,
  aiProviderSettingsResponse,
  analyzeChange,
  resetAiProviderCapabilityCacheForTests,
} from "../src/lib/vendor-watch-analysis";
import { googleCloudAupEvidence } from "./fixtures/provider-policy-evidence";

const validOutput = {
  summary: "The provider changed the production pricing tier.",
  category: "pricing",
  score: 92,
  confidence: 88,
  whyItMatters: "The change may increase operating cost.",
  recommendation: "Review usage and update the cost forecast.",
  impactedAreas: ["Billing", "Platform"],
  scoreBreakdown: {
    availability: 20,
    cost: 90,
    leadTime: 40,
  },
  evidenceBasis: {
    before: "The old plan costs $1 per unit.",
    after: "The new plan costs $2 per unit.",
  },
};

const crossProcessOutput = {
  ...validOutput,
  score: 10,
};

const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const crossProcessWorker = fileURLToPath(
  new URL("./helpers/vendor-watch-analysis-cross-process-worker.ts", import.meta.url),
);

type WorkerResult = {
  ok?: boolean;
  errorName?: string;
  message?: string;
  changeId?: number;
  summary?: string | null;
  score?: number | null;
  recommendation?: string | null;
  analysisStatus?: string;
  analysisError?: string | null;
  analysisProvider?: string | null;
  analysisModel?: string | null;
  analysisStartedAt?: string | null;
  analysisRecoveryReason?: string | null;
};

function workerCommand(action: string, argument: string) {
  const tsx = execFileSync("pnpm", ["exec", "which", "tsx"], {
    cwd: workspaceRoot,
    encoding: "utf8",
  }).trim();
  return [tsx, [crossProcessWorker, action, argument] as const];
}

function spawnWorker(action: string, argument: string, env: NodeJS.ProcessEnv = {}) {
  const [tsx, args] = workerCommand(action, argument);
  return spawn(tsx, args, {
    cwd: workspaceRoot,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function waitForWorker(worker: ChildProcess): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    worker.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    worker.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      const line = stdout
        .split("\n")
        .find((entry) => entry.startsWith("WORKER_RESULT:"));
      if (!line) {
        reject(new Error(`Worker exited without a result (${code}): ${stderr || stdout}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`Worker failed (${code}): ${stderr || stdout}`));
        return;
      }
      resolve(JSON.parse(line.slice("WORKER_RESULT:".length)) as WorkerResult);
    });
  });
}

function waitForExit(worker: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    if (worker.exitCode !== null || worker.signalCode !== null) {
      resolve();
      return;
    }
    worker.once("error", reject);
    worker.once("exit", () => resolve());
  });
}

async function killWorker(worker: ChildProcess): Promise<void> {
  if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
    try {
      process.kill(-worker.pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") {
        throw error;
      }
    }
  }
  await waitForExit(worker).catch(() => undefined);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      promise.finally(() => clearTimeout(timer)).catch(() => undefined);
    }),
  ]);
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function seedChange() {
  testState.change = {
    id: 42,
    vendorId: 7,
    workspaceId: "workspace-test",
    sourceType: "pricing page",
    evidenceUrl: "https://provider.example/pricing",
    beforeText: "The old plan costs $1 per unit.",
    afterText: "The new plan costs $2 per unit.",
    effectiveDate: "2026-09-15",
    summary: "stale summary",
    category: "release",
    severity: "critical",
    score: 99,
    confidence: 99,
    whyItMatters: "stale context",
    recommendation: "stale recommendation",
    impactedAreas: ["stale"],
    scoreBreakdown: {
      availability: 99,
      cost: 99,
      leadTime: 99,
      confidence: 99,
    },
    analysisStatus: "complete",
    analysisAttempts: [],
    analysisError: null,
    analysisProvider: "replicate",
    analysisModel: "meta/llama-3-stale",
    analysisRecoveryReason: null,
    analyzedAt: new Date(),
  };
  testState.profilesByWorkspace = {
    "workspace-test": {
      companyName: "Northstar AI",
      environment: "production",
      dataTypes: ["Customer data"],
      trafficTier: "high",
      fallbackProvider: "Anthropic",
      onboardingComplete: true,
    },
  };
  testState.loadedProfileWorkspaceIds = [];
  testState.legacyProfileLoads = 0;
  testState.updateCalls = [];
  dbMock.select.mockClear();
  dbMock.update.mockClear();
  testState.proxy.mockReset();
  testState.openAiCreate.mockReset();
  testState.notifyRepeatedAnalysisFallback.mockReset().mockResolvedValue(undefined);
  testState.primaryProvider = "replicate";
  testState.fallbackProvider = null;
  testState.analysisLockHeld = false;
  delete process.env.AI_INTEGRATIONS_OPENAI_BASE_URL;
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  resetAiProviderCapabilityCacheForTests();
}

function clearAssessmentForTest() {
  Object.assign(testState.change!, {
    summary: null,
    category: null,
    severity: null,
    score: null,
    confidence: null,
    whyItMatters: null,
    recommendation: null,
    impactedAreas: null,
    scoreBreakdown: null,
    evidenceBasis: null,
    analyzedAt: null,
  });
}

beforeEach(seedChange);

describe("analyzeChange", () => {
  it("replaces a completed assessment without changing its review decision or notes", async () => {
    testState.change = {
      ...testState.change!,
      status: "resolved",
      reviewer: "Workspace reviewer",
      reviewNote: "Keep this decision context",
    };
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      summary: validOutput.summary,
      status: "resolved",
      reviewer: "Workspace reviewer",
      reviewNote: "Keep this decision context",
    });
    expect(testState.updateCalls.every((update) =>
      !("status" in update) && !("reviewer" in update) && !("reviewNote" in update),
    )).toBe(true);
  });

  it("auto-resolves an explicitly identified no-op only when normalized excerpts match", async () => {
    testState.change = {
      ...testState.change!,
      beforeText: "…Learn more here . … Learn more here . … Assistants API now supports including file search results used by the file search tool, and customizing ranking behavior . … Added support for file search customizations .…",
      afterText: "…Assistants API now supports including file search results used by the file search tool, and customizing ranking behavior. … Added support for file search customizations.…",
    };
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "The before and after excerpts are identical and show no substantive change.",
        whyItMatters: "Both captured excerpts are identical.",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({ analysisStatus: "complete", status: "resolved" });
    expect(testState.notifyRepeatedAnalysisFallback).not.toHaveBeenCalled();
    expect((await import("../src/lib/vendor-watch-notifications")).queueUrgentAlert).not.toHaveBeenCalled();
  });

  it("keeps an explicit no-op claim in review when captured evidence differs materially", async () => {
    testState.change!.status = "needs_review";
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "The before and after excerpts are identical and show no substantive change.",
        whyItMatters: "Both captured excerpts are identical.",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change?.status).toBe("needs_review");
  });

  it("sets priority to zero when every impact signal is zero", async () => {
    testState.change!.sourceType = "release";
    testState.change!.beforeText = "GPT-6.1 is available for existing integrations.";
    testState.change!.afterText = "Nov 17: OpenAI released GPT-6.2. Background completions have 30% lower token rates. A migration guide is available.";
    testState.change!.effectiveDate = null;
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        score: 60,
        scoreBreakdown: { availability: 0, cost: 30, leadTime: 20 },
        whyItMatters: "The new models offer lower token rates for some workloads, but workspace use of those workloads is not confirmed.",
        recommendation: "Evaluate the new option only if the team chooses to adopt it.",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      score: 0,
      scoreBreakdown: { availability: 0, cost: 0, leadTime: 0, confidence: 88 },
      whyItMatters: expect.stringContaining("review priority is 0/100"),
    });
  });

  it("keeps the previous assessment and review notes when a refreshed analysis fails", async () => {
    const analyzedAt = new Date("2026-08-31T10:00:00.000Z");
    testState.change = {
      ...testState.change!,
      status: "resolved",
      reviewer: "Workspace reviewer",
      reviewNote: "Keep this decision context",
      analyzedAt,
      evidenceBasis: {
        before: "The previous policy wording.",
        after: "The current policy wording.",
      },
    };
    const previousAssessment = {
      summary: testState.change.summary,
      category: testState.change.category,
      severity: testState.change.severity,
      score: testState.change.score,
      confidence: testState.change.confidence,
      whyItMatters: testState.change.whyItMatters,
      recommendation: testState.change.recommendation,
      impactedAreas: testState.change.impactedAreas,
      scoreBreakdown: testState.change.scoreBreakdown,
      evidenceBasis: testState.change.evidenceBasis,
      analyzedAt,
    };
    let finishProviderRequest!: (result: Response) => void;
    testState.proxy.mockReturnValue(new Promise<Response>((resolve) => {
      finishProviderRequest = resolve;
    }));

    const analysis = analyzeChange(42);
    await vi.waitFor(() => expect(testState.proxy).toHaveBeenCalled());

    expect(testState.change).toMatchObject({
      analysisStatus: "analyzing",
      ...previousAssessment,
      status: "resolved",
      reviewer: "Workspace reviewer",
      reviewNote: "Keep this decision context",
    });
    expect(testState.updateCalls[0]).toMatchObject({
      analysisStatus: "analyzing",
      analysisError: null,
      analysisStartedAt: expect.any(Date),
      analysisAttempts: [{
        startedAt: expect.any(String),
        outcome: "running",
        failureSummary: null,
        provider: "replicate",
        model: "openai/gpt-oss-20b",
      }],
    });

    finishProviderRequest(response({ detail: "Provider unavailable" }, 503));
    await expect(analysis).rejects.toThrow("HTTP 503");

    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      analysisError: expect.stringContaining("HTTP 503"),
      ...previousAssessment,
      status: "resolved",
      reviewer: "Workspace reviewer",
      reviewNote: "Keep this decision context",
    });
    expect(testState.change?.analysisStartedAt).toBeNull();
    expect(testState.change?.analysisAttempts).toHaveLength(1);
    expect(testState.change?.analysisAttempts).toMatchObject([{
      outcome: "failed",
      failureSummary: "Provider request failed; check provider availability and configuration.",
      provider: "replicate",
      model: "openai/gpt-oss-20b",
    }]);
    expect(JSON.stringify(testState.change?.analysisAttempts)).not.toContain("Provider unavailable");
    expect(testState.updateCalls[1]).not.toHaveProperty("analyzedAt");
    expect(testState.updateCalls[1]).not.toHaveProperty("summary");
    expect(testState.updateCalls[1]).not.toHaveProperty("evidenceBasis");
  });

  it("persists validated output and derives severity from the server-side score", async () => {
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      summary: validOutput.summary,
      category: validOutput.category,
      score: 92,
      severity: "critical",
      confidence: 88,
      recommendation: validOutput.recommendation,
      analysisStatus: "complete",
      analysisError: null,
      analysisAttempts: [{
        startedAt: expect.any(String),
        outcome: "succeeded",
        failureSummary: null,
        provider: "replicate",
        model: "openai/gpt-oss-20b",
      }],
    });
    expect(testState.change?.scoreBreakdown).toEqual({
      ...validOutput.scoreBreakdown,
      confidence: 88,
    });
    expect(testState.change?.evidenceBasis).toBeNull();
    expect(testState.updateCalls[1]).toMatchObject({
      severity: "critical",
      score: 92,
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
    });
    expect(testState.proxy.mock.calls[0][0]).toBe(
      "/v1/models/openai/gpt-oss-20b/predictions",
    );
    const replicateInput = JSON.parse(testState.proxy.mock.calls[0][1].body as string).input;
    expect(replicateInput).toMatchObject({
      max_tokens: 2048,
      temperature: 0.2,
    });
    expect(replicateInput).not.toHaveProperty("system_prompt");
    const sentPrompt = replicateInput.prompt as string;
    expect(sentPrompt).toContain(
      "You are a careful operational change analyst. Return only valid JSON.",
    );
    expect(sentPrompt).toContain('"scoreBreakdown"');
    expect(sentPrompt).toContain('"impactedAreas"');
    expect(sentPrompt).toContain("one of: pricing, limits, lifecycle, policy, availability, release, documentation, other");
    expect(sentPrompt).toContain("Captured source URL: https://provider.example/pricing");
    expect(sentPrompt).toContain("substantive policy differences are not established");
    expect(sentPrompt).toContain("90–100: an explicitly imminent restriction/removal");
    expect(sentPrompt).toContain("below 50 means announcement-only");
    expect(sentPrompt).toContain("Do not generalize a scoped clause");
    expect(sentPrompt).toContain("explicitly explain the evidence-backed reason this merits that review priority");
    expect(sentPrompt).toContain("If all three signals are zero while the score is 50 or higher");
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("classifies changed code-only SDK examples without inferring a runtime default", async () => {
    testState.change!.beforeText =
      'Code example (python):\n```python\nclient = OpenAI(max_retries=2)\n```';
    testState.change!.afterText =
      'Code example (python):\n```python\nclient = OpenAI(max_retries=0)\n```';
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "The Python client now defaults to zero retries.",
        category: "release",
        score: 90,
        recommendation: "Set production retries to zero.",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      category: "documentation",
      score: 12,
      confidence: 92,
      summary: expect.stringContaining("documentation example"),
      recommendation: expect.stringContaining("do not change production defaults"),
      scoreBreakdown: {
        availability: 0,
        cost: 0,
        leadTime: 0,
        confidence: 92,
      },
    });
    expect(testState.change?.summary).not.toContain("zero retries");
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("rejects a retry-default change claim unsupported by vendor prose", async () => {
    clearAssessmentForTest();
    testState.change!.beforeText =
      'OpenAI documentation shows the Python client constructor.\nCode example (python):\n```python\nclient = OpenAI(max_retries=2)\n```';
    testState.change!.afterText =
      'OpenAI documentation shows a revised Python client constructor.\nCode example (python):\n```python\nclient = OpenAI(max_retries=0)\n```';
    const unsupportedDefault = {
      ...validOutput,
      summary: "The OpenAI Python client now defaults to zero retries.",
      whyItMatters: "The default retry behavior changed.",
    };
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify(unsupportedDefault),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");
    expect(testState.change?.analysisAttempts.at(-1)).toMatchObject({
      outcome: "failed",
      failureSummary:
        "The response did not pass Vendors Eye's evidence or formatting checks after retry.",
    });

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const correctionPrompt = JSON.parse(
      testState.proxy.mock.calls[1][1].body as string,
    ).input.prompt as string;
    expect(correctionPrompt).toContain("retry default claims require explicit vendor prose");
    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      summary: null,
      score: null,
      recommendation: null,
    });
  });

  it("accepts a retry-default change when the vendor states both values", async () => {
    testState.change!.beforeText =
      "The SDK default is two automatic retries.";
    testState.change!.afterText =
      "The SDK retry default changed from two retries to zero retries.";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "The SDK now defaults to zero retries.",
        whyItMatters: "The documented retry default changed from two to zero attempts.",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      summary: "The SDK now defaults to zero retries.",
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("rejects an unsupported mandatory migration claim for older models", async () => {
    clearAssessmentForTest();
    testState.change!.beforeText =
      "Existing GPT-6.1 integrations use the current API interface.";
    testState.change!.afterText =
      "OpenAI introduces GPT-6.2 with API requirements for the new model.";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "Teams using GPT-6.1 or earlier must migrate to GPT-6.2.",
        recommendation: "Existing GPT-6.1 integrations will need to be updated to the new API endpoints.",
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const correctionPrompt = JSON.parse(
      testState.proxy.mock.calls[1][1].body as string,
    ).input.prompt as string;
    expect(correctionPrompt).toContain("mandatory migration claims require an explicit vendor-stated requirement");
  });

  it("accepts a migration claim when the vendor names the affected model and condition", async () => {
    testState.change!.beforeText =
      "GPT-6.1 remains supported for existing integrations.";
    testState.change!.afterText =
      "OpenAI states that teams using GPT-6.1 or earlier must migrate to GPT-6.2 before November 30, 2027.";
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI requires teams using GPT-6.1 or earlier to migrate to GPT-6.2 before November 30, 2027.",
        category: "lifecycle",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      category: "lifecycle",
      summary: expect.stringContaining("GPT-6.1 or earlier"),
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("rejects unsupported deprecation forecasts and migration deadlines", async () => {
    clearAssessmentForTest();
    testState.change!.beforeText =
      "Existing GPT-6.1 integrations use the current API interface.";
    testState.change!.afterText =
      "OpenAI introduces GPT-6.2 with API requirements for the new model.";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "GPT-6.1 may be deprecated in the future.",
        recommendation: "Plan to migrate GPT-6.1 integrations by 2027.",
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const correctionPrompt = JSON.parse(
      testState.proxy.mock.calls[1][1].body as string,
    ).input.prompt as string;
    expect(correctionPrompt).toContain(
      "deprecation claims require explicit vendor evidence for the same affected model or version",
    );
    expect(correctionPrompt).toContain(
      "future migration timing claims require vendor evidence",
    );
  });

  it("accepts a deprecation warning explicitly documented by the vendor", async () => {
    testState.change!.beforeText =
      "GPT-6.1 is available for existing integrations.";
    testState.change!.afterText =
      "OpenAI will deprecate GPT-6.1 on November 30, 2027.";
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI will deprecate GPT-6.1 on November 30, 2027.",
        category: "lifecycle",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      category: "lifecycle",
      summary: expect.stringContaining("deprecate GPT-6.1"),
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("accepts equivalent written and ISO deprecation dates", async () => {
    testState.change!.beforeText =
      "GPT-6.1 is available for existing integrations.";
    testState.change!.afterText =
      "OpenAI will deprecate GPT-6.1 on November 30, 2027.";
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI will deprecate GPT-6.1 on 2027-11-30.",
        category: "lifecycle",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      category: "lifecycle",
      summary: expect.stringContaining("2027-11-30"),
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("preserves exact model, residency, processing, alternative, and shutdown scope", async () => {
    testState.change!.sourceType = "lifecycle";
    testState.change!.effectiveDate = null;
    testState.change!.beforeText =
      "…| May 7, 2026 … Feb 26, 2027 | /v1/audio/translations | Deprecated | /v1/realtime/translations | Aug 26, 2026…";
    testState.change!.afterText =
      "Jan 11, 2027 | GPT-5.2, GPT-5.4, and GPT-5.4 mini with EU data residency and service_tier: fast or priority | Deprecated | The same models with EU data residency and Standard processing (service_tier: default), or the GPT-6.2 model family | Nov 18, 2026";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI will deprecate GPT‑5.2, GPT‑5.4, and GPT‑5.4 mini on January 11, 2027, only for EU data residency with fast or priority processing. Standard processing remains available for the same models, or teams can evaluate GPT‑6.2.",
        category: "lifecycle",
        whyItMatters: "The January 11, 2027 shutdown applies to those models only when EU data residency is used with fast or priority processing; the notice keeps Standard processing available.",
        recommendation: "If GPT‑5.2, GPT‑5.4, and GPT‑5.4 mini calls use EU data residency with fast or priority processing, consider migration to GPT‑6.2 or switch those calls to Standard processing before January 11, 2027; both are listed options.",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      category: "lifecycle",
      effectiveDate: "2027-01-11",
      summary: expect.stringContaining("January 11, 2027"),
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
    const prompt = JSON.parse(testState.proxy.mock.calls[0][1].body as string).input.prompt;
    expect(prompt).toContain("Effective date found in evidence: 2027-01-11");
  });

  it.skipIf(process.env.RUN_LIVE_ANALYSIS_CHECK !== "1")("validates the real model against captured mixed lifecycle rows without writes or alerts", async () => {
    const { ReplitConnectors } = await vi.importActual<typeof import("@replit/connectors-sdk")>("@replit/connectors-sdk");
    const realFetch = new ReplitConnectors().createProxyFetch("replicate");
    testState.proxy.mockImplementation(realFetch);
    testState.change!.sourceType = "lifecycle";
    testState.change!.effectiveDate = null;
    testState.change!.beforeText = "…| May 7, 2026 … Feb 26, 2027 | /v1/audio/translations | Deprecated | /v1/realtime/translations | Aug 26, 2026…";
    testState.change!.afterText = "…Jan 11, 2027 | GPT-5.2, GPT-5.4, and GPT-5.4 mini with EU data residency and service_tier: fast or priority | Deprecated | The same models with EU data residency and Standard processing ( service_tier: default ), or the GPT-6.2 model family . … | Nov 18, 2026…";
    await analyzeChange(42);
    expect(testState.change).toMatchObject({ analysisStatus: "complete", effectiveDate: "2027-01-11" });
    expect(testState.change!.summary).not.toContain("/v1/audio");
    expect(testState.change!.summary).not.toContain("Feb");
    expect(testState.change!.summary).toContain("Standard processing");
  }, 90_000);

  it("rejects broad-family claims and assessments that omit the shutdown date", async () => {
    testState.change!.sourceType = "lifecycle";
    testState.change!.beforeText =
      "GPT-5.2, GPT-5.4, and GPT-5.4 mini are available with EU data residency and fast or priority processing.";
    testState.change!.afterText =
      "Jan 11, 2027 | GPT-5.2, GPT-5.4, and GPT-5.4 mini with EU data residency and service_tier: fast or priority | Deprecated | The same models with EU data residency and Standard processing (service_tier: default), or the GPT-6.2 model family | Nov 18, 2026";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI deprecated GPT-5.2, GPT-5.4, and GPT-5.4 mini with EU data residency and fast or priority service tiers, replacing them with GPT-6.2 or Standard processing.",
        category: "lifecycle",
        whyItMatters: "The deprecation removes the GPT-5.x family from the API and could break all production workloads.",
        recommendation: "Inventory GPT-5.2, GPT-5.4, and GPT-5.4 mini calls. Migrate to GPT-6.2 or switch to Standard processing.",
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const correctionPrompt = JSON.parse(
      testState.proxy.mock.calls[1][1].body as string,
    ).input.prompt as string;
    expect(correctionPrompt).toContain(
      "the lifecycle summary must name only the affected model variants",
    );
  });

  it("does not treat the notice date as the lifecycle shutdown date", async () => {
    testState.change!.sourceType = "lifecycle";
    testState.change!.beforeText =
      "GPT-5.2, GPT-5.4, and GPT-5.4 mini are available with EU data residency and fast or priority processing.";
    testState.change!.afterText =
      "Jan 11, 2027 | GPT-5.2, GPT-5.4, and GPT-5.4 mini with EU data residency and service_tier: fast or priority | Deprecated | The same models with EU data residency and Standard processing (service_tier: default), or the GPT-6.2 model family | Nov 18, 2026";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI will deprecate GPT-5.2, GPT-5.4, and GPT-5.4 mini on November 18, 2026 for EU data residency with fast or priority processing; Standard processing remains available.",
        category: "lifecycle",
        whyItMatters: "The models remain available with Standard processing.",
        recommendation: "Check the affected models and processing modes.",
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
  });

  it("accepts a valid leap-day deprecation date", async () => {
    testState.change!.beforeText =
      "GPT-6.1 is available for existing integrations.";
    testState.change!.afterText =
      "OpenAI will deprecate GPT-6.1 on February 29, 2028.";
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI will deprecate GPT-6.1 on 2028-02-29.",
        category: "lifecycle",
      }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      category: "lifecycle",
      summary: expect.stringContaining("2028-02-29"),
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it.each([
    "February 30, 2028",
    "April 31, 2027",
    "2027-02-29",
  ])("rejects impossible deprecation and migration dates: %s", async (date) => {
    clearAssessmentForTest();
    testState.change!.beforeText =
      "GPT-6.1 is available for existing integrations.";
    testState.change!.afterText =
      `OpenAI will deprecate GPT-6.1 on ${date} and requires teams using GPT-6.1 to migrate to GPT-6.2 before ${date}.`;
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: `OpenAI will deprecate GPT-6.1 on ${date}.`,
        recommendation: `Teams must migrate GPT-6.1 to GPT-6.2 before ${date}.`,
        category: "lifecycle",
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
  });

  it("rejects a deprecation date that differs from the vendor notice", async () => {
    clearAssessmentForTest();
    testState.change!.beforeText =
      "GPT-6.1 is available for existing integrations.";
    testState.change!.afterText =
      "OpenAI will deprecate GPT-6.1 on November 30, 2027.";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "OpenAI will deprecate GPT-6.1 on 2027-12-31.",
        category: "lifecycle",
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const correctionPrompt = JSON.parse(
      testState.proxy.mock.calls[1][1].body as string,
    ).input.prompt as string;
    expect(correctionPrompt).toContain(
      "must preserve the vendor-stated shutdown date",
    );
  });

  it("rejects impending failure claims not stated by the provider", async () => {
    clearAssessmentForTest();
    testState.change!.beforeText = "Existing GPT-6.1 integrations use the current API.";
    testState.change!.afterText =
      "OpenAI introduces GPT-6.2 with requirements for its new API.";
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        summary: "GPT-6.1 integrations will stop working after this release.",
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const correctionPrompt = JSON.parse(
      testState.proxy.mock.calls[1][1].body as string,
    ).input.prompt as string;
    expect(correctionPrompt).toContain("impending failure claims require explicit vendor evidence");
  });

  it("retains only the most recent twenty attempts", async () => {
    testState.change!.analysisAttempts = Array.from({ length: 20 }, (_, index) => ({
      startedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
      outcome: "failed",
      failureSummary: "Provider request failed; check provider availability and configuration.",
    }));
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));

    await analyzeChange(42);

    expect(testState.change?.analysisAttempts).toHaveLength(20);
    expect(testState.change?.analysisAttempts[0]?.startedAt).toBe(
      new Date(Date.UTC(2026, 0, 2)).toISOString(),
    );
    expect(testState.change?.analysisAttempts.at(-1)).toMatchObject({
      outcome: "succeeded",
      failureSummary: null,
    });
  });

  it("persists validated policy wording anchors with the completed analysis", async () => {
    const evidenceBasis = {
      before: "to disable, interfere with or circumvent any aspect of the Services",
      after: "to alter, disable, interfere with or circumvent any aspect of the Services",
    };
    testState.change!.sourceType = "policy";
    testState.change!.evidenceUrl = googleCloudAupEvidence.sourceUrl;
    testState.change!.beforeText = googleCloudAupEvidence.beforeText;
    testState.change!.afterText = googleCloudAupEvidence.afterText;
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify({ ...validOutput, evidenceBasis }),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      evidenceBasis,
    });
    expect(testState.updateCalls[1]).toMatchObject({ evidenceBasis });
  });

  it("does not persist policy advice without verbatim before-and-after evidence anchors", async () => {
    clearAssessmentForTest();
    testState.change!.sourceType = "policy";
    testState.change!.evidenceUrl = googleCloudAupEvidence.sourceUrl;
    testState.change!.beforeText = googleCloudAupEvidence.beforeText;
    testState.change!.afterText = googleCloudAupEvidence.afterText;
    const unanchoredOutput = {
      ...validOutput,
      summary: "A policy changed and should be reviewed.",
      recommendation: "Review the policy.",
      evidenceBasis: {
        before: "An older Google Cloud policy applied",
        after: "A newer Google Cloud policy applies",
      },
    };
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify(unanchoredOutput),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const correctionPrompt = JSON.parse(
      testState.proxy.mock.calls[1][1].body as string,
    ).input.prompt as string;
    expect(correctionPrompt).toContain("exact, verbatim before and after excerpts");
    expect(correctionPrompt).toContain(googleCloudAupEvidence.beforeText);
    expect(correctionPrompt).toContain(googleCloudAupEvidence.afterText);
    expect(correctionPrompt).toContain("recommend inventorying or verifying");
    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      summary: null,
      score: null,
      recommendation: null,
      scoreBreakdown: null,
    });
  });

  it("does not treat a missing prior policy snapshot as a before-and-after comparison", async () => {
    clearAssessmentForTest();
    testState.change!.sourceType = "policy";
    testState.change!.evidenceUrl = googleCloudAupEvidence.sourceUrl;
    testState.change!.beforeText = "(No previous content was captured.)";
    testState.change!.afterText = googleCloudAupEvidence.afterText;
    const outputWithPlaceholder = {
      ...validOutput,
      evidenceBasis: {
        before: "(No previous content was captured.)",
        after: "to test or reverse-engineer the Services",
      },
    };
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify(outputWithPlaceholder),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      summary: null,
      score: null,
      recommendation: null,
      scoreBreakdown: null,
    });
  });

  it("accepts a low-confidence policy assessment when the prior snapshot is missing", async () => {
    testState.change!.sourceType = "policy";
    testState.change!.evidenceUrl = googleCloudAupEvidence.sourceUrl;
    testState.change!.beforeText = "(No previous content was captured.)";
    testState.change!.afterText = googleCloudAupEvidence.afterText;
    const limitedOutput = {
      ...validOutput,
      summary: "The current policy text is available, but no previous snapshot was captured, so the change cannot be established.",
      score: 20,
      confidence: 35,
      whyItMatters: "Without previous policy wording, the team cannot tell whether these requirements are new or changed.",
      recommendation: "Retrieve the previous official policy version or wait for a comparable snapshot before changing controls.",
      impactedAreas: ["Policy review"],
      scoreBreakdown: { availability: 0, cost: 0, leadTime: 0 },
      evidenceBasis: null,
    };
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(limitedOutput),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      summary: limitedOutput.summary,
      score: 20,
      confidence: 35,
      evidenceBasis: null,
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
    const sentPrompt = JSON.parse(
      testState.proxy.mock.calls[0][1].body as string,
    ).input.prompt as string;
    expect(sentPrompt).toContain("state that the change cannot be established");
    expect(sentPrompt).toContain("set confidence below 50");
    expect(sentPrompt).toContain("score between 0 and 24");
  });

  it("accepts a limited policy assessment when the current snapshot is empty", async () => {
    testState.change!.sourceType = "policy";
    testState.change!.evidenceUrl = googleCloudAupEvidence.sourceUrl;
    testState.change!.beforeText = googleCloudAupEvidence.beforeText;
    testState.change!.afterText = "(The source is now empty.)";
    const limitedOutput = {
      ...validOutput,
      summary: "The current source is empty, so the captured text does not establish the provider's current policy.",
      score: 10,
      confidence: 25,
      whyItMatters: "The prior wording is available, but no current policy wording was captured for comparison.",
      recommendation: "Verify the official policy page and collect a current snapshot before treating this as a policy change.",
      impactedAreas: ["Policy source coverage"],
      scoreBreakdown: { availability: 0, cost: 0, leadTime: 0 },
      evidenceBasis: null,
    };
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(limitedOutput),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      summary: limitedOutput.summary,
      score: 10,
      confidence: 25,
      evidenceBasis: null,
    });
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("rejects high-priority policy claims when either snapshot is unavailable", async () => {
    clearAssessmentForTest();
    testState.change!.sourceType = "policy";
    testState.change!.beforeText = "(No previous content was captured.)";
    testState.change!.afterText = googleCloudAupEvidence.afterText;
    testState.proxy.mockImplementation(async () => response({
      status: "succeeded",
      output: JSON.stringify({
        ...validOutput,
        score: 90,
        confidence: 90,
        evidenceBasis: null,
      }),
    }));

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      summary: null,
      score: null,
      recommendation: null,
      evidenceBasis: null,
    });
  });

  it("uses only the active exposure profile from the changed provider's workspace", async () => {
    testState.change!.workspaceId = "workspace-alpha";
    testState.profilesByWorkspace = {
      "workspace-alpha": {
        companyName: "Alpha Systems",
        environment: "production",
        dataTypes: ["Customer records"],
        trafficTier: "high",
        fallbackProvider: null,
        onboardingComplete: true,
      },
      "workspace-beta": {
        companyName: "Beta Systems",
        environment: "experimental",
        dataTypes: ["Source code"],
        trafficTier: "low",
        fallbackProvider: null,
        onboardingComplete: true,
      },
    };
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));

    await analyzeChange(42);

    const sentPrompt = JSON.parse(testState.proxy.mock.calls[0][1].body as string).input.prompt as string;
    expect(testState.loadedProfileWorkspaceIds).toEqual(["workspace-alpha"]);
    expect(sentPrompt).toContain("Alpha Systems");
    expect(sentPrompt).not.toContain("Beta Systems");
    expect(testState.legacyProfileLoads).toBe(0);
  });

  it("corrects a valid JSON response with missing fields once, without changing provider or evidence", async () => {
    testState.proxy
      .mockResolvedValueOnce(response({
        status: "succeeded",
        output: JSON.stringify({ summary: "Missing other fields", score: 92 }),
      }))
      .mockResolvedValueOnce(response({
        status: "succeeded",
        output: [JSON.stringify(validOutput)],
      }));

    await analyzeChange(42);

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    const first = JSON.parse(testState.proxy.mock.calls[0][1].body as string).input.prompt as string;
    const corrected = JSON.parse(testState.proxy.mock.calls[1][1].body as string).input.prompt as string;
    expect(corrected).toContain(first);
    expect(corrected).toContain("category: invalid_value");
    expect(corrected).toContain("The old plan costs $1 per unit.");
    expect(corrected).not.toContain("Missing other fields");
    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
      analysisAttempts: [{
        outcome: "succeeded",
        provider: "replicate",
        model: "openai/gpt-oss-20b",
      }],
      score: 92,
      analysisError: null,
    });
  });

  it("fails safely after one correction if Replicate still violates the contract", async () => {
    clearAssessmentForTest();
    testState.proxy.mockImplementation(() => Promise.resolve(response({
      status: "succeeded",
      output: JSON.stringify({ ...validOutput, score: 101 }),
    })));
    testState.fallbackProvider = "openai";

    await expect(analyzeChange(42)).rejects.toThrow("required contract");

    expect(testState.proxy).toHaveBeenCalledTimes(2);
    expect(testState.openAiCreate).not.toHaveBeenCalled();
    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      analysisProvider: "replicate",
      summary: null,
      analysisError: expect.stringContaining("score: too_big"),
    });
    expect(testState.change?.analysisError).not.toContain(JSON.stringify(validOutput));
  });

  it("enables OpenAI only after its server-side capability probe succeeds", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.openAiCreate.mockResolvedValue({
      choices: [{ message: { content: '{"ok":true}' } }],
    });

    const settings = await aiProviderSettingsResponse({
      id: 1,
      workspaceId: "workspace-test",
      analysisPrimaryProvider: "replicate",
      analysisFallbackProvider: null,
      updatedAt: new Date(),
    });

    expect(settings.availableProviders).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "openai", enabled: true }),
    ]));
    expect(testState.openAiCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: "gpt-5-mini",
      response_format: { type: "json_object" },
    }));
  });

  it("runs analysis through OpenAI and persists its provider and model", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.openAiCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify(validOutput) } }],
    });

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
      score: 92,
    });
    expect(testState.proxy).not.toHaveBeenCalled();
  });

  it("corrects schema-invalid OpenAI output once under the same provider", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.fallbackProvider = "replicate";
    testState.openAiCreate
      .mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify({ ...validOutput, impactedAreas: [] }) } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(validOutput) } }] });

    await analyzeChange(42);

    expect(testState.openAiCreate).toHaveBeenCalledTimes(2);
    expect(testState.proxy).not.toHaveBeenCalled();
    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
    });
    const retryMessages = testState.openAiCreate.mock.calls[1][0].messages as { content: string }[];
    expect(retryMessages[1].content).toContain("impactedAreas: too_small");
  });

  it("gives OpenAI an explicit length correction when recommendation is oversized", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.openAiCreate
      .mockResolvedValueOnce({
        choices: [{
          message: { content: JSON.stringify({ ...validOutput, recommendation: "r".repeat(901) }) },
        }],
      })
      .mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(validOutput) } }],
      });

    await analyzeChange(42);

    expect(testState.openAiCreate).toHaveBeenCalledTimes(2);
    const retryMessages = testState.openAiCreate.mock.calls[1][0].messages as { content: string }[];
    expect(retryMessages[1].content).toContain("fields exceeded their maximum length: recommendation");
    expect(retryMessages[1].content).toContain("no more than 400 characters");
    expect(retryMessages[1].content).toContain("refer to the summary for exact models");
    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
      recommendation: validOutput.recommendation,
    });
  });

  it("aborts a hanging OpenAI request at the provider timeout without using a fallback", async () => {
    vi.useFakeTimers();
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    let requestClosed = false;
    testState.openAiCreate.mockImplementation(
      (_request: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          const signal = options?.signal;
          if (!signal) {
            reject(new Error("OpenAI request did not receive an abort signal"));
            return;
          }
          signal.addEventListener("abort", () => {
            requestClosed = true;
            reject(new Error("OpenAI request aborted"));
          }, { once: true });
        }),
    );

    try {
      const analysis = analyzeChange(42);
      const rejection = expect(analysis).rejects.toThrow("OpenAI analysis failed");
      await vi.advanceTimersByTimeAsync(ANALYSIS_PROVIDER_TIMEOUT_MS);

      await rejection;
      expect(requestClosed).toBe(true);
      expect(testState.openAiCreate).toHaveBeenCalledTimes(1);
      expect(testState.proxy).not.toHaveBeenCalled();
      expect(testState.change).toMatchObject({
        analysisStatus: "failed",
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analyzedAt: expect.any(Date),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the configured fallback only for retryable provider failures", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.fallbackProvider = "replicate";
    testState.openAiCreate.mockRejectedValue(
      new OpenAI.APIError(503, undefined, "temporarily unavailable", undefined),
    );
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
      analysisAttempts: [{
        outcome: "succeeded",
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
    });
    expect(JSON.stringify(testState.change?.analysisAttempts)).not.toContain("temporarily unavailable");
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("uses the configured fallback after an OpenAI connection error", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.fallbackProvider = "replicate";
    testState.openAiCreate.mockRejectedValue(
      new OpenAI.APIConnectionError({
        message: "connection dropped",
        cause: new Error("socket closed"),
      }),
    );
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
      analysisError: null,
      analysisRecoveryReason: null,
    });
    expect(testState.openAiCreate).toHaveBeenCalledTimes(1);
    expect(testState.proxy).toHaveBeenCalledTimes(1);
  });

  it("records the fallback provenance when both providers fail", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.fallbackProvider = "replicate";
    testState.openAiCreate.mockRejectedValue(
      new OpenAI.APIError(503, undefined, "temporarily unavailable", undefined),
    );
    testState.proxy.mockResolvedValue(response({ error: "fallback unavailable" }, 503));

    await expect(analyzeChange(42)).rejects.toThrow("HTTP 503");

    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      analysisError: expect.stringContaining("HTTP 503"),
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
      analysisAttempts: [{
        outcome: "failed",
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
          outcome: "failed",
          failureSummary: "Provider request failed; check provider availability and configuration.",
        }],
      }],
      analysisStartedAt: null,
      analyzedAt: expect.any(Date),
    });
    expect(testState.openAiCreate).toHaveBeenCalledTimes(1);
    expect(testState.proxy).toHaveBeenCalledTimes(1);
    expect(testState.analysisLockHeld).toBe(false);
  });

  it("does not use fallback for invalid provider output", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.fallbackProvider = "replicate";
    testState.openAiCreate.mockResolvedValue({
      choices: [{ message: { content: "not json" } }],
    });

    await expect(analyzeChange(42)).rejects.toThrow("valid JSON");

    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
    });
    expect(testState.proxy).not.toHaveBeenCalled();
    expect(testState.openAiCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["provider 402", () => response({ error: "payment required" }, 402), "HTTP 402"],
    ["provider 5xx", () => response({ error: "upstream unavailable" }, 503), "HTTP 503"],
    ["malformed JSON", () => response({ status: "succeeded", output: "not json" }), "valid JSON"],
    [
      "out-of-range score",
      () => response({
        status: "succeeded",
        output: JSON.stringify({ ...validOutput, score: 101 }),
      }),
      "required contract",
    ],
  ])("records a retryable failure for %s", async (_label, makeResponse, message) => {
    clearAssessmentForTest();
    testState.proxy.mockImplementation(() => Promise.resolve(makeResponse()));

    await expect(analyzeChange(42)).rejects.toThrow(message);

    expect(testState.change).toMatchObject({
      beforeText: "The old plan costs $1 per unit.",
      afterText: "The new plan costs $2 per unit.",
      summary: null,
      category: null,
      severity: null,
      score: null,
      confidence: null,
      whyItMatters: null,
      recommendation: null,
      impactedAreas: null,
      scoreBreakdown: null,
      analysisStatus: "failed",
      analyzedAt: null,
    });
    expect(testState.change?.analysisError).toEqual(expect.stringContaining(message));
  });

  it("records a timeout without leaving generated fields behind", async () => {
    clearAssessmentForTest();
    vi.useFakeTimers();
    testState.proxy.mockReturnValue(new Promise(() => {}));

    const analysis = analyzeChange(42);
    const rejection = expect(analysis).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(70_000);

    await rejection;
    expect(testState.change).toMatchObject({
      summary: null,
      recommendation: null,
      score: null,
      analysisStatus: "failed",
      analysisError:
        "The AI analysis timed out after 70 seconds before a result was returned. Retry the analysis; if it continues, switch providers or verify provider availability.",
    });
    vi.useRealTimers();
  });

  it("starts the fallback once when Replicate is cancelled during its polling delay", async () => {
    vi.useFakeTimers();
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.fallbackProvider = "openai";
    testState.proxy
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          setTimeout(
            () => resolve(response({
              id: "delayed-polling-prediction",
              status: "processing",
            })),
            9_500,
          );
        }),
      )
      .mockResolvedValue(response({
        status: "succeeded",
        output: JSON.stringify(validOutput),
      }));
    testState.openAiCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify(validOutput) } }],
    });

    try {
      const analysis = analyzeChange(42);
      await vi.advanceTimersByTimeAsync(10_000);
      await analysis;

      expect(testState.openAiCreate).toHaveBeenCalledTimes(1);
      expect(testState.proxy).toHaveBeenCalledTimes(1);
      expect(testState.change).toMatchObject({
        analysisStatus: "complete",
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisError: null,
      });

      await vi.advanceTimersByTimeAsync(1_500);
      expect(testState.proxy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("can be retried after a provider failure", async () => {
    testState.proxy
      .mockResolvedValueOnce(response({ error: "payment required" }, 402))
      .mockResolvedValueOnce(response({ status: "succeeded", output: JSON.stringify(validOutput) }));

    await expect(analyzeChange(42)).rejects.toThrow("HTTP 402");
    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
    });

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      score: 92,
      recommendation: validOutput.recommendation,
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
    });
  });

  it("rejects an overlapping retry without allowing the losing attempt to overwrite the winner", async () => {
    let resolveFirstAttempt: ((value: Response) => void) | undefined;
    testState.proxy.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveFirstAttempt = resolve;
      }),
    );

    const firstAttempt = analyzeChange(42);
    await vi.waitFor(() => expect(testState.proxy).toHaveBeenCalledTimes(1));

    await expect(analyzeChange(42)).rejects.toThrow(
      "Analysis is already in progress for this change",
    );
    expect(testState.change).toMatchObject({
      analysisStatus: "analyzing",
      analysisProvider: "replicate",
      analysisModel: "meta/llama-3-stale",
    });

    resolveFirstAttempt?.(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));
    await firstAttempt;

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
      summary: validOutput.summary,
    });
  });

  it("records fallback provenance when a failed analysis is retried successfully", async () => {
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "https://openai.test/v1";
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "server-only-test-key";
    testState.primaryProvider = "openai";
    testState.openAiCreate.mockRejectedValue(
      new OpenAI.APIError(503, undefined, "temporarily unavailable", undefined),
    );

    await expect(analyzeChange(42)).rejects.toThrow("OpenAI analysis failed");
    expect(testState.change).toMatchObject({
      analysisStatus: "failed",
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
    });

    testState.fallbackProvider = "replicate";
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));
    testState.notifyRepeatedAnalysisFallback.mockRejectedValue(
      new Error("email delivery failed"),
    );

    await analyzeChange(42);

    await vi.waitFor(() => expect(testState.notifyRepeatedAnalysisFallback).toHaveBeenCalledWith({
      workspaceId: "workspace-test",
      affectedProvider: "openai",
    }));
    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
      analysisError: null,
    });
  });

  it("does not overwrite a recent analyzing attempt when its lock is available", async () => {
    testState.change = {
      ...testState.change,
      analysisStatus: "analyzing",
      analysisStartedAt: new Date(Date.now() - 30_000),
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
    };

    await expect(analyzeChange(42)).rejects.toThrow(
      "This analysis attempt is still active",
    );
    expect(testState.proxy).not.toHaveBeenCalled();
    expect(testState.change).toMatchObject({
      analysisStatus: "analyzing",
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
    });
  });

  it("recovers a stale analyzing attempt without losing provenance", async () => {
    testState.change = {
      ...testState.change,
      analysisStatus: "analyzing",
      analysisStartedAt: new Date(Date.now() - 10 * 60_000),
      analysisProvider: "openai",
      analysisModel: "gpt-5-mini",
      analysisAttempts: [{
        startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        outcome: "running",
        failureSummary: null,
        provider: "openai",
        model: "gpt-5-mini",
      }],
    };
    testState.proxy.mockResolvedValue(response({
      status: "succeeded",
      output: JSON.stringify(validOutput),
    }));

    await analyzeChange(42);

    expect(testState.change).toMatchObject({
      analysisStatus: "complete",
      analysisProvider: "replicate",
      analysisModel: "openai/gpt-oss-20b",
      analysisRecoveryReason: expect.stringContaining("Recovered abandoned analysis attempt"),
      analysisStartedAt: null,
      analysisAttempts: [
        {
          startedAt: expect.any(String),
          outcome: "abandoned",
          failureSummary: "The prior attempt did not finish before recovery.",
          provider: "openai",
          model: "gpt-5-mini",
        },
        {
          startedAt: expect.any(String),
          outcome: "succeeded",
          failureSummary: null,
          provider: "replicate",
          model: "openai/gpt-oss-20b",
        },
      ],
    });
    expect(testState.updateCalls[0]).toMatchObject({
      analysisRecoveryReason: expect.stringContaining("No active analysis lock remained"),
    });
  });
});

describe("cross-process analysis recovery", () => {
  it("closes a real OpenAI request after the provider timeout without using a fallback", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let providerRequestCount = 0;
      let fallbackRequestCount = 0;
      let providerRequestSeenResolve: (() => void) | undefined;
      let providerRequestClosedResolve: (() => void) | undefined;
      let providerRequestStartedAt = 0;
      let providerRequestClosedAt = 0;
      const providerRequestSeen = new Promise<void>((resolve) => {
        providerRequestSeenResolve = resolve;
      });
      const providerRequestClosed = new Promise<void>((resolve) => {
        providerRequestClosedResolve = resolve;
      });

      server = createServer((request, response) => {
        if (request.url === "/v1/chat/completions") {
          providerRequestCount += 1;
          providerRequestStartedAt = Date.now();
          providerRequestSeenResolve?.();
          request.socket.once("close", () => {
            providerRequestClosedAt = Date.now();
            providerRequestClosedResolve?.();
          });
          request.resume();
          return;
        }
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          fallbackRequestCount += 1;
          request.resume();
          response.writeHead(500).end(JSON.stringify({ error: "fallback should not run" }));
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake OpenAI server did not expose a TCP port");
      }
      const openAiEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup", token)),
        15_000,
        "OpenAI timeout fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const analysis = waitForWorker(
        spawnWorker("analyze", String(changeId), openAiEnv),
      );
      analysis.catch(() => undefined);
      await withTimeout(
        Promise.race([
          providerRequestSeen,
          analysis.then((result) => {
            throw new Error(`Analysis ended before its provider request: ${JSON.stringify(result)}`);
          }),
        ]),
        15_000,
        "OpenAI timeout provider request",
      );

      await withTimeout(
        providerRequestClosed,
        ANALYSIS_PROVIDER_TIMEOUT_MS + 10_000,
        "OpenAI timeout provider request close",
      );
      expect(providerRequestClosedAt - providerRequestStartedAt).toBeGreaterThanOrEqual(
        ANALYSIS_PROVIDER_TIMEOUT_MS - 1_000,
      );
      expect(providerRequestClosedAt - providerRequestStartedAt).toBeLessThan(
        ANALYSIS_PROVIDER_TIMEOUT_MS + 10_000,
      );

      await expect(withTimeout(
        analysis,
        15_000,
        "OpenAI timeout analysis",
      )).resolves.toMatchObject({
        ok: false,
        errorName: "ProviderAnalysisError",
        message: expect.stringContaining("timed out"),
      });
      expect(providerRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(0);

      const failedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "OpenAI timeout analysis read",
      );
      expect(failedRow).toMatchObject({
        analysisStatus: "failed",
        analysisError: expect.stringContaining("timed out"),
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 100_000);

  it("persists failed fallback provenance and releases the worker lock", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let primaryRequestCount = 0;
      let fallbackRequestCount = 0;
      server = createServer((request, response) => {
        if (request.url === "/v1/chat/completions") {
          primaryRequestCount += 1;
          response.writeHead(503, {
            "content-type": "application/json",
            "x-should-retry": "false",
          }).end(JSON.stringify({ error: "primary unavailable" }));
          return;
        }
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          fallbackRequestCount += 1;
          response.writeHead(503, {
            "content-type": "application/json",
          }).end(JSON.stringify({ error: "fallback unavailable" }));
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake provider server did not expose a TCP port");
      }
      const providerEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
        REPLIT_CONNECTORS_HOSTNAME: `http://127.0.0.1:${address.port}`,
        REPLIT_IDENTITY: "repl cross-process-test",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup-failed-fallback", token)),
        15_000,
        "failed fallback fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const failedAttempt = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), providerEnv)),
        15_000,
        "failed fallback analysis",
      );
      expect(failedAttempt).toMatchObject({
        ok: false,
        errorName: "ProviderAnalysisError",
        message: expect.stringContaining("HTTP 503"),
      });
      expect(primaryRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(1);

      const failedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "failed fallback analysis read",
      );
      expect(failedRow).toMatchObject({
        analysisStatus: "failed",
        analysisError: expect.stringContaining("HTTP 503"),
        analysisProvider: "replicate",
        analysisModel: "openai/gpt-oss-20b",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });

      const secondAttempt = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), providerEnv)),
        15_000,
        "second failed fallback analysis",
      );
      expect(secondAttempt).toMatchObject({
        ok: false,
        errorName: "ProviderAnalysisError",
      });
      expect(primaryRequestCount).toBe(2);
      expect(fallbackRequestCount).toBe(2);
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it("persists successful fallback provenance and releases the worker lock", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let primaryRequestCount = 0;
      let fallbackRequestCount = 0;
      server = createServer((request, response) => {
        if (request.url === "/v1/chat/completions") {
          primaryRequestCount += 1;
          response.writeHead(503, {
            "content-type": "application/json",
            "x-should-retry": "false",
          }).end(JSON.stringify({ error: "primary unavailable" }));
          return;
        }
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          fallbackRequestCount += 1;
          response.writeHead(200, {
            "content-type": "application/json",
          }).end(JSON.stringify({
            status: "succeeded",
            output: JSON.stringify(crossProcessOutput),
          }));
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake provider server did not expose a TCP port");
      }
      const providerEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
        REPLIT_CONNECTORS_HOSTNAME: `http://127.0.0.1:${address.port}`,
        REPLIT_IDENTITY: "repl cross-process-test",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup-successful-fallback", token)),
        15_000,
        "successful fallback fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const firstAttempt = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), providerEnv)),
        15_000,
        "successful fallback analysis",
      );
      expect(firstAttempt).toEqual({ ok: true });
      expect(primaryRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(1);

      const completedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "successful fallback analysis read",
      );
      expect(completedRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "replicate",
        analysisModel: "openai/gpt-oss-20b",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });

      const secondAttempt = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), providerEnv)),
        15_000,
        "second successful fallback analysis",
      );
      expect(secondAttempt).toEqual({ ok: true });
      expect(primaryRequestCount).toBe(2);
      expect(fallbackRequestCount).toBe(2);
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it("persists successful fallback provenance after a primary connection drop", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let primaryRequestCount = 0;
      let fallbackRequestCount = 0;
      let fallbackRequestResolve: (() => void) | undefined;
      const fallbackRequestSeen = new Promise<void>((resolve) => {
        fallbackRequestResolve = resolve;
      });
      server = createServer((request, response) => {
        if (request.url === "/v1/chat/completions") {
          primaryRequestCount += 1;
          request.socket?.destroy();
          return;
        }
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          fallbackRequestCount += 1;
          fallbackRequestResolve?.();
          response.writeHead(200, {
            "content-type": "application/json",
          }).end(JSON.stringify({
            status: "succeeded",
            output: JSON.stringify(crossProcessOutput),
          }));
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake provider server did not expose a TCP port");
      }
      const providerEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
        REPLIT_CONNECTORS_HOSTNAME: `http://127.0.0.1:${address.port}`,
        REPLIT_IDENTITY: "repl cross-process-test",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup-connection-drop-fallback", token)),
        15_000,
        "connection-drop fallback fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const firstAttemptWorker = spawnWorker("analyze", String(changeId), providerEnv);
      const firstAttempt = waitForWorker(firstAttemptWorker);
      firstAttempt.catch(() => undefined);
      await withTimeout(
        fallbackRequestSeen,
        5_000,
        "connection-drop fallback request",
      );
      await expect(withTimeout(
        firstAttempt,
        15_000,
        "connection-drop fallback analysis",
      )).resolves.toEqual({ ok: true });
      expect(primaryRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(1);

      const completedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "connection-drop fallback analysis read",
      );
      expect(completedRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "replicate",
        analysisModel: "openai/gpt-oss-20b",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });

      const primaryRequestsBeforeSecondAttempt = primaryRequestCount;
      const secondAttempt = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), providerEnv)),
        15_000,
        "second connection-drop fallback analysis",
      );
      expect(secondAttempt).toEqual({ ok: true });
      expect(primaryRequestCount).toBe(primaryRequestsBeforeSecondAttempt + 1);
      expect(fallbackRequestCount).toBe(2);

      const secondCompletedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "second connection-drop fallback analysis read",
      );
      expect(secondCompletedRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "replicate",
        analysisModel: "openai/gpt-oss-20b",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it("starts the configured fallback when the primary request hangs without hidden retries", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let primaryRequestCount = 0;
      let fallbackRequestCount = 0;
      let fallbackRequestResolve: (() => void) | undefined;
      const fallbackRequestSeen = new Promise<void>((resolve) => {
        fallbackRequestResolve = resolve;
      });
      server = createServer((request, response) => {
        if (request.url === "/v1/chat/completions") {
          primaryRequestCount += 1;
          request.resume();
          return;
        }
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          fallbackRequestCount += 1;
          fallbackRequestResolve?.();
          response.writeHead(200, {
            "content-type": "application/json",
          }).end(JSON.stringify({
            status: "succeeded",
            output: JSON.stringify(crossProcessOutput),
          }));
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake provider server did not expose a TCP port");
      }
      const providerEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
        REPLIT_CONNECTORS_HOSTNAME: `http://127.0.0.1:${address.port}`,
        REPLIT_IDENTITY: "repl cross-process-test",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup-hanging-fallback", token)),
        15_000,
        "hanging fallback fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const startedAt = Date.now();
      const analysisWorker = spawnWorker("analyze", String(changeId), providerEnv);
      const analysis = waitForWorker(analysisWorker);
      analysis.catch(() => undefined);
      await withTimeout(
        fallbackRequestSeen,
        ANALYSIS_PRIMARY_FALLBACK_TIMEOUT_MS + 5_000,
        "hanging primary fallback request",
      );
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(
        ANALYSIS_PRIMARY_FALLBACK_TIMEOUT_MS - 250,
      );
      await expect(withTimeout(
        analysis,
        15_000,
        "hanging primary fallback analysis",
      )).resolves.toEqual({ ok: true });
      expect(primaryRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(1);

      const completedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "hanging primary fallback analysis read",
      );
      expect(completedRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "replicate",
        analysisModel: "openai/gpt-oss-20b",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it("cancels a hanging Replicate primary before completing through the fallback", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let primaryRequestCount = 0;
      let fallbackRequestCount = 0;
      let fallbackRequestResolve: (() => void) | undefined;
      let primaryRequestClosedResolve: (() => void) | undefined;
      const fallbackRequestSeen = new Promise<void>((resolve) => {
        fallbackRequestResolve = resolve;
      });
      const primaryRequestClosed = new Promise<void>((resolve) => {
        primaryRequestClosedResolve = resolve;
      });
      server = createServer((request, response) => {
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          primaryRequestCount += 1;
          request.once("close", () => primaryRequestClosedResolve?.());
          request.resume();
          return;
        }
        if (request.url === "/v1/chat/completions") {
          fallbackRequestCount += 1;
          fallbackRequestResolve?.();
          request.resume();
          response.writeHead(200, {
            "content-type": "application/json",
          }).end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(crossProcessOutput) } }],
          }));
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake provider server did not expose a TCP port");
      }
      const providerEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
        REPLIT_CONNECTORS_HOSTNAME: `http://127.0.0.1:${address.port}`,
        REPLIT_IDENTITY: "repl cross-process-test",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup-hanging-replicate-fallback", token)),
        15_000,
        "hanging Replicate fallback fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const analysis = waitForWorker(
        spawnWorker("analyze", String(changeId), providerEnv),
      );
      analysis.catch(() => undefined);
      await withTimeout(
        fallbackRequestSeen,
        ANALYSIS_PRIMARY_FALLBACK_TIMEOUT_MS + 5_000,
        "hanging Replicate fallback request",
      );
      await withTimeout(
        primaryRequestClosed,
        5_000,
        "hanging Replicate primary request close",
      );
      await expect(withTimeout(
        analysis,
        15_000,
        "hanging Replicate fallback analysis",
      )).resolves.toEqual({ ok: true });
      expect(primaryRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(1);

      const completedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "hanging Replicate fallback analysis read",
      );
      expect(completedRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it("closes a timed-out OpenAI fallback request and can retry it cleanly", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let primaryRequestCount = 0;
      let fallbackRequestCount = 0;
      let fallbackRequestStartedAt = 0;
      let fallbackRequestClosedAt = 0;
      let fallbackRequestSeenResolve: (() => void) | undefined;
      let fallbackRequestClosedResolve: (() => void) | undefined;
      const fallbackRequestSeen = new Promise<void>((resolve) => {
        fallbackRequestSeenResolve = resolve;
      });
      const fallbackRequestClosed = new Promise<void>((resolve) => {
        fallbackRequestClosedResolve = resolve;
      });
      server = createServer((request, response) => {
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          primaryRequestCount += 1;
          request.resume();
          response.writeHead(503, {
            "content-type": "application/json",
          }).end(JSON.stringify({ error: "primary unavailable" }));
          return;
        }
        if (request.url === "/v1/chat/completions") {
          fallbackRequestCount += 1;
          if (fallbackRequestCount > 1) {
            request.resume();
            response.writeHead(200, {
              "content-type": "application/json",
            }).end(JSON.stringify({
              choices: [{ message: { content: JSON.stringify(crossProcessOutput) } }],
            }));
            return;
          }
          fallbackRequestStartedAt = Date.now();
          fallbackRequestSeenResolve?.();
          request.socket.once("close", () => {
            fallbackRequestClosedAt = Date.now();
            fallbackRequestClosedResolve?.();
          });
          request.resume();
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake provider server did not expose a TCP port");
      }
      const providerEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
        REPLIT_CONNECTORS_HOSTNAME: `http://127.0.0.1:${address.port}`,
        REPLIT_IDENTITY: "repl cross-process-test",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup-hanging-replicate-fallback", token)),
        15_000,
        "timed-out fallback fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const analysis = waitForWorker(
        spawnWorker("analyze", String(changeId), providerEnv),
      );
      analysis.catch(() => undefined);
      await withTimeout(
        fallbackRequestSeen,
        ANALYSIS_PRIMARY_FALLBACK_TIMEOUT_MS + 5_000,
        "timed-out fallback provider request",
      );
      await withTimeout(
        fallbackRequestClosed,
        ANALYSIS_PROVIDER_TIMEOUT_MS + 10_000,
        "timed-out fallback provider request close",
      );
      expect(fallbackRequestClosedAt - fallbackRequestStartedAt).toBeGreaterThanOrEqual(
        ANALYSIS_PROVIDER_TIMEOUT_MS - 1_000,
      );
      expect(fallbackRequestClosedAt - fallbackRequestStartedAt).toBeLessThan(
        ANALYSIS_PROVIDER_TIMEOUT_MS + 10_000,
      );

      await expect(withTimeout(
        analysis,
        15_000,
        "timed-out fallback analysis",
      )).resolves.toMatchObject({
        ok: false,
        errorName: "ProviderAnalysisError",
        message: expect.stringContaining("timed out"),
      });
      expect(primaryRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(1);

      const failedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "timed-out fallback analysis read",
      );
      expect(failedRow).toMatchObject({
        analysisStatus: "failed",
        analysisError: expect.stringContaining("timed out"),
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });

      const retry = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), providerEnv)),
        15_000,
        "timed-out fallback retry",
      );
      expect(retry).toEqual({ ok: true });
      expect(primaryRequestCount).toBe(2);
      expect(fallbackRequestCount).toBe(2);

      const retryRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "timed-out fallback retry read",
      );
      expect(retryRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
        summary: crossProcessOutput.summary,
        score: crossProcessOutput.score,
        recommendation: crossProcessOutput.recommendation,
      });
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 120_000);

  it("closes a stalled Replicate status poll before completing through the fallback", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;

    try {
      let primaryRequestCount = 0;
      let statusPollRequestCount = 0;
      let fallbackRequestCount = 0;
      let fallbackRequestResolve: (() => void) | undefined;
      let statusPollClosedResolve: (() => void) | undefined;
      const fallbackRequestSeen = new Promise<void>((resolve) => {
        fallbackRequestResolve = resolve;
      });
      const statusPollClosed = new Promise<void>((resolve) => {
        statusPollClosedResolve = resolve;
      });
      server = createServer((request, response) => {
        if (request.url?.startsWith("/api/v2/proxy/v1/models/")) {
          primaryRequestCount += 1;
          request.resume();
          response.writeHead(200, {
            "content-type": "application/json",
          }).end(JSON.stringify({
            id: "stalled-status-prediction",
            status: "processing",
          }));
          return;
        }
        if (request.url?.startsWith("/api/v2/proxy/v1/predictions/")) {
          statusPollRequestCount += 1;
          request.once("close", () => statusPollClosedResolve?.());
          request.resume();
          return;
        }
        if (request.url === "/v1/chat/completions") {
          fallbackRequestCount += 1;
          fallbackRequestResolve?.();
          request.resume();
          response.writeHead(200, {
            "content-type": "application/json",
          }).end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(crossProcessOutput) } }],
          }));
          return;
        }
        response.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake provider server did not expose a TCP port");
      }
      const providerEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
        REPLIT_CONNECTORS_HOSTNAME: `http://127.0.0.1:${address.port}`,
        REPLIT_IDENTITY: "repl cross-process-test",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup-stalled-replicate-status-fallback", token)),
        15_000,
        "stalled Replicate status fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const analysis = waitForWorker(
        spawnWorker("analyze", String(changeId), providerEnv),
      );
      analysis.catch(() => undefined);
      await withTimeout(
        fallbackRequestSeen,
        ANALYSIS_PRIMARY_FALLBACK_TIMEOUT_MS + 5_000,
        "stalled Replicate status fallback request",
      );
      await withTimeout(
        statusPollClosed,
        5_000,
        "stalled Replicate status poll close",
      );
      await expect(withTimeout(
        analysis,
        15_000,
        "stalled Replicate status fallback analysis",
      )).resolves.toEqual({ ok: true });
      expect(primaryRequestCount).toBe(1);
      expect(statusPollRequestCount).toBe(1);
      expect(fallbackRequestCount).toBe(1);

      const completedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "stalled Replicate status fallback analysis read",
      );
      expect(completedRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });
    } finally {
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it.each([
    ["non-retryable provider failure", 402, "payment required", "402", false],
    ["retryable provider failure", 503, "upstream unavailable", "503", false],
    ["connection-drop provider failure", undefined, "Connection error", "Connection error", true],
  ])("releases the lock after a %s so a retry can start immediately", async (
    _label,
    failureStatus,
    failureMessage,
    expectedFailure,
    dropConnection,
  ) => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let server: ReturnType<typeof createServer> | undefined;
    let releaseSuccessfulResponse = () => undefined;

    try {
      let providerRequestCount = 0;
      let holdSuccessfulResponse = true;
      let dropConnections = dropConnection;
      let successfulResponseResolve: (() => void) | undefined;
      const successfulResponse = new Promise<void>((resolve) => {
        successfulResponseResolve = resolve;
      });
      releaseSuccessfulResponse = () => {
        holdSuccessfulResponse = false;
        successfulResponseResolve?.();
      };

      server = createServer(async (request, response) => {
        if (request.url !== "/v1/chat/completions") {
          response.writeHead(404).end();
          return;
        }
        providerRequestCount += 1;
        if (dropConnections) {
          request.socket?.destroy();
          return;
        }
        if (providerRequestCount === 1) {
          response.writeHead(failureStatus ?? 500, {
            "content-type": "application/json",
            "x-should-retry": "false",
          }).end(
            JSON.stringify({ error: failureMessage }),
          );
          return;
        }
        if (holdSuccessfulResponse) await successfulResponse;
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(crossProcessOutput) } }],
          }),
        );
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake OpenAI server did not expose a TCP port");
      }
      const openAiEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup", token)),
        15_000,
        "fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      const failedAttempt = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), openAiEnv)),
        15_000,
        "failed analysis",
      );
      expect(failedAttempt).toMatchObject({
        ok: false,
        errorName: "ProviderAnalysisError",
        message: expect.stringContaining(expectedFailure),
      });

      const failedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "failed analysis read",
      );
      expect(failedRow).toMatchObject({
        analysisStatus: "failed",
        analysisError: expect.stringContaining(expectedFailure),
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analysisRecoveryReason: null,
      });

      const requestsBeforeRetry = providerRequestCount;
      dropConnections = false;
      const retryWorker = spawnWorker("analyze", String(changeId), openAiEnv);
      const retryCompletion = waitForWorker(retryWorker);
      retryCompletion.catch(() => undefined);
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          const check = () => {
            if (providerRequestCount === requestsBeforeRetry + 1) {
              resolve();
              return;
            }
            setTimeout(check, 25);
          };
          retryCompletion.then(
            (result) => reject(new Error(`Retry ended before its provider request: ${JSON.stringify(result)}`)),
            reject,
          );
          check();
        }),
        15_000,
        "retry provider request",
      );

      const retryStartedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "retry analysis read",
      );
      expect(retryStartedRow).toMatchObject({
        analysisStatus: "analyzing",
        analysisError: null,
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisRecoveryReason: null,
        analysisStartedAt: expect.any(String),
      });

      releaseSuccessfulResponse();
      await expect(withTimeout(retryCompletion, 15_000, "successful retry")).resolves.toMatchObject({
        ok: true,
      });
      expect(providerRequestCount).toBe(requestsBeforeRetry + 1);

      const completedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "completed retry read",
      );
      expect(completedRow).toMatchObject({
        analysisStatus: "complete",
        analysisError: null,
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
      });
    } finally {
      releaseSuccessfulResponse();
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it("does not reclaim a live lock owner whose analysis timestamp is stale", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let liveWorker: ChildProcess | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    let releaseProviderResponse = () => undefined;

    try {
      let providerRequestResolve: (() => void) | undefined;
      const providerRequestSeen = new Promise<void>((resolve) => {
        providerRequestResolve = resolve;
      });
      let providerRequestCount = 0;
      let holdProviderResponse = true;
      let responseGateResolve: (() => void) | undefined;
      const responseGate = new Promise<void>((resolve) => {
        responseGateResolve = resolve;
      });
      releaseProviderResponse = () => {
        holdProviderResponse = false;
        responseGateResolve?.();
      };

      server = createServer(async (request, response) => {
        if (request.url !== "/v1/chat/completions") {
          response.writeHead(404).end();
          return;
        }
        providerRequestCount += 1;
        providerRequestResolve?.();
        if (holdProviderResponse) await responseGate;
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(crossProcessOutput) } }],
          }),
        );
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake OpenAI server did not expose a TCP port");
      }
      const openAiEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup", token)),
        15_000,
        "fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      liveWorker = spawnWorker("analyze", String(changeId), openAiEnv);
      const liveCompletion = waitForWorker(liveWorker);
      liveCompletion.catch(() => undefined);
      await withTimeout(
        Promise.race([
          providerRequestSeen,
          liveCompletion.then((result) => {
            throw new Error(`Live analysis ended before its provider request: ${JSON.stringify(result)}`);
          }),
        ]),
        15_000,
        "live analysis provider request",
      );

      const aged = await withTimeout(
        waitForWorker(spawnWorker("age", String(changeId))),
        15_000,
        "stale analysis fixture update",
      );
      expect(aged).toEqual({ aged: true });

      const staleLiveRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "stale live analysis read",
      );
      expect(staleLiveRow).toMatchObject({
        analysisStatus: "analyzing",
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisRecoveryReason: null,
      });
      expect(staleLiveRow.analysisStartedAt).toEqual(expect.any(String));
      expect(Date.parse(staleLiveRow.analysisStartedAt as string)).toBeLessThan(
        Date.now() - 5 * 60_000,
      );

      const contender = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), openAiEnv)),
        15_000,
        "stale timestamp contender",
      );
      expect(contender).toMatchObject({
        ok: false,
        errorName: "AnalysisInProgressError",
      });
      expect(providerRequestCount).toBe(1);

      const unchangedRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "unchanged stale analysis read",
      );
      expect(unchangedRow).toEqual(staleLiveRow);

      await killWorker(liveWorker);
      liveWorker = undefined;
      releaseProviderResponse();
    } finally {
      releaseProviderResponse();
      if (liveWorker) await killWorker(liveWorker);
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);

  it("keeps a live attempt authoritative and reclaims only its stopped lock owner", async () => {
    const token = `vitest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let fixtureCreated = false;
    let liveWorker: ChildProcess | undefined;
    let recoveryWorker: ChildProcess | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    let releaseProviderResponse = () => undefined;

    try {
      let providerRequestResolve: (() => void) | undefined;
      const providerRequestSeen = new Promise<void>((resolve) => {
        providerRequestResolve = resolve;
      });
      let providerRequestCount = 0;
      let recoveryProviderRequestResolve: (() => void) | undefined;
      const recoveryProviderRequestSeen = new Promise<void>((resolve) => {
        recoveryProviderRequestResolve = resolve;
      });
      let holdProviderResponse = true;
      let responseGateResolve: (() => void) | undefined;
      const responseGate = new Promise<void>((resolve) => {
        responseGateResolve = resolve;
      });
      releaseProviderResponse = () => {
        holdProviderResponse = false;
        responseGateResolve?.();
      };

      server = createServer(async (request, response) => {
        if (request.url !== "/v1/chat/completions") {
          response.writeHead(404).end();
          return;
        }
        providerRequestCount += 1;
        providerRequestResolve?.();
        if (providerRequestCount > 1) recoveryProviderRequestResolve?.();
        if (holdProviderResponse) await responseGate;
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(crossProcessOutput) } }],
          }),
        );
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("The fake OpenAI server did not expose a TCP port");
      }
      const openAiEnv = {
        AI_INTEGRATIONS_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_INTEGRATIONS_OPENAI_API_KEY: "cross-process-test-key",
      };

      const setup = await withTimeout(
        waitForWorker(spawnWorker("setup", token)),
        15_000,
        "fixture setup",
      );
      fixtureCreated = true;
      const changeId = setup.changeId;
      if (!changeId) throw new Error("Fixture setup did not return a change id");

      liveWorker = spawnWorker("analyze", String(changeId), openAiEnv);
      const liveCompletion = waitForWorker(liveWorker);
      liveCompletion.catch(() => undefined);
      await withTimeout(
        Promise.race([
          providerRequestSeen,
          liveCompletion.then((result) => {
            throw new Error(`Live analysis ended before its provider request: ${JSON.stringify(result)}`);
          }),
        ]),
        15_000,
        "live analysis provider request",
      );

      const liveRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "live analysis read",
      );
      expect(liveRow).toMatchObject({
        analysisStatus: "analyzing",
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
      });

      const contender = await withTimeout(
        waitForWorker(spawnWorker("analyze", String(changeId), openAiEnv)),
        15_000,
        "overlapping analysis",
      );
      expect(contender).toMatchObject({
        ok: false,
        errorName: "AnalysisInProgressError",
      });

      const authoritativeRow = await withTimeout(
        waitForWorker(spawnWorker("read", String(changeId))),
        15_000,
        "authoritative analysis read",
      );
      expect(authoritativeRow).toMatchObject({
        analysisStatus: "analyzing",
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
      });

      if (!liveWorker.pid) throw new Error("The live analysis worker has no process id");
      await killWorker(liveWorker);
      liveWorker = undefined;
      releaseProviderResponse();
      await new Promise((resolve) => setTimeout(resolve, 250));

      await withTimeout(
        waitForWorker(spawnWorker("age", String(changeId))),
        15_000,
        "stale analysis fixture update",
      );
      recoveryWorker = spawnWorker("analyze", String(changeId), openAiEnv);
      const recoveryCompletion = waitForWorker(recoveryWorker);
      recoveryCompletion.catch(() => undefined);
      await withTimeout(
        Promise.race([
          recoveryProviderRequestSeen,
          recoveryCompletion.then((result) => {
            throw new Error(`Recovery ended before its provider request: ${JSON.stringify(result)}`);
          }),
        ]),
        15_000,
        "recovery provider request",
      );
      let recoveredRow: WorkerResult | undefined;
      const recoveryDeadline = Date.now() + 15_000;
      while (Date.now() < recoveryDeadline) {
        recoveredRow = await waitForWorker(spawnWorker("read", String(changeId)));
        if (recoveredRow.analysisStatus === "complete") break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (recoveredRow?.analysisStatus !== "complete") {
        throw new Error(`Stale analysis did not complete: ${JSON.stringify(recoveredRow)}`);
      }
      expect(recoveredRow).toMatchObject({
        analysisStatus: "complete",
        analysisProvider: "openai",
        analysisModel: "gpt-5-mini",
        analysisStartedAt: null,
        analysisRecoveryReason: expect.stringContaining(
          "Recovered abandoned analysis attempt",
        ),
      });
      expect(recoveredRow.analysisRecoveryReason).toEqual(
        expect.stringContaining("No active analysis lock remained"),
      );
    } finally {
      releaseProviderResponse();
      if (liveWorker) await killWorker(liveWorker);
      if (recoveryWorker) await killWorker(recoveryWorker);
      if (fixtureCreated) {
        await waitForWorker(spawnWorker("cleanup", token)).catch(() => undefined);
      }
      if (server?.listening) {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }
  }, 60_000);
});