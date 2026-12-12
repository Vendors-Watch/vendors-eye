import { describe, expect, it, vi } from "vitest";
import {
  changedEvidence,
  DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
  fingerprintContent,
  isMeaningfulChange,
  normalizeSourceContent,
  providerCatalog,
  retiredProviderCatalogSources,
  sourceRequestTimeoutMs,
} from "../src/lib/vendor-watch-collector";
import { assertOfficialPolicyResponse, officialPolicySources, policyDocumentHtml } from "../src/lib/vendor-watch-policy-sources";
import { googleCloudAupEvidence } from "./fixtures/provider-policy-evidence";

vi.mock("../src/lib/vendor-watch-analysis", () => ({ analyzeChange: vi.fn() }));

describe("official policy sources", () => {
  it("includes a direct policy document for every curated provider", () => {
    for (const provider of providerCatalog) {
      const policies = provider.sources.filter(source => source.sourceType === "policy");
      expect(policies.length, provider.name).toBeGreaterThanOrEqual(1);
      for (const source of policies) {
        expect(new URL(source.url).protocol).toBe("https:");
        expect(source.url).not.toContain("/news/");
      }
    }
    expect(Object.values(officialPolicySources).flat()).toHaveLength(6);
  });

  it("covers official pricing and model-lifecycle sources for every curated provider", () => {
    for (const provider of providerCatalog) {
      expect(provider.sources.some(source => source.sourceType === "pricing"), provider.name).toBe(true);
      expect(provider.sources.some(source => source.sourceType === "lifecycle"), provider.name).toBe(true);
      for (const source of provider.sources.filter(
        source => source.sourceType === "pricing" || source.sourceType === "lifecycle",
      )) {
        expect(new URL(source.url).protocol, `${provider.name}: ${source.name}`).toBe("https:");
      }
    }
  });

  it("tracks official service limits and retires the broken AWS update URL", () => {
    const bySlug = (slug: string) => providerCatalog.find(provider => provider.slug === slug)!;
    for (const slug of ["openai", "anthropic", "google-cloud", "aws-bedrock", "azure-openai"]) {
      expect(bySlug(slug).sources.some(source => source.sourceType === "limits"), slug).toBe(true);
    }
    expect(retiredProviderCatalogSources).toContainEqual({
      vendorSlug: "aws-bedrock",
      name: "AWS machine learning updates",
    });
    expect(bySlug("aws-bedrock").sources.some(source => source.name === "AWS machine learning updates")).toBe(false);
    expect(bySlug("aws-bedrock").sources).toContainEqual(expect.objectContaining({
      name: "Amazon Ergo-1.0 model card",
      url: "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html",
      sourceType: "release",
    }));
  });

  it("allows 30 seconds only for Anthropic rate limits while keeping the 15-second default", () => {
    expect(sourceRequestTimeoutMs(
      "anthropic",
      "Anthropic API rate limits",
      "https://platform.claude.com/docs/en/api/rate-limits",
    )).toBe(30_000);
    expect(sourceRequestTimeoutMs(
      "anthropic",
      "Anthropic model deprecations",
      "https://platform.claude.com/docs/en/about-claude/model-deprecations",
    )).toBe(DEFAULT_SOURCE_REQUEST_TIMEOUT_MS);
    expect(DEFAULT_SOURCE_REQUEST_TIMEOUT_MS).toBe(15_000);
  });

  it("isolates Google Cloud policy text from changing site chrome", () => {
    const page = (navigation: string) => `<html><h1>Google Cloud Acceptable Use Policy</h1>
      <div>${navigation}</div><div data-is-cws-richtext="true"><p>Users must not create deceptive content.</p>
      <div><p>High-risk applications require human review.</p></div></div><div>Footer ${navigation}</div></html>`;
    const normalize = (html: string) => normalizeSourceContent(policyDocumentHtml(html, officialPolicySources.googleCloud[0].url));
    const first = normalize(page("New product menu"));
    expect(first).toContain("High-risk applications require human review.");
    expect(first).not.toContain("Footer");
    expect(fingerprintContent(first)).toBe(fingerprintContent(normalize(page("Changed product menu"))));
  });

  it("extracts Microsoft requirements rather than editor or authorization banners", () => {
    const html = `<main><div>Access to this page requires authorization</div><div class="content"><h1>AI Code of Conduct</h1></div>
      <div class="content"><h2>Responsible AI requirements</h2><p>Implement input and output controls.</p></div>
      <div>Ask Learn</div></main>`;
    const normalized = normalizeSourceContent(policyDocumentHtml(html, officialPolicySources.azureOpenai[0].url));
    expect(normalized).toContain("Implement input and output controls.");
    expect(normalized).not.toContain("authorization");
    expect(normalized).not.toContain("Ask Learn");
    expect(() => policyDocumentHtml('<main><div class="content"><h1>AI Code of Conduct</h1></div></main>', officialPolicySources.azureOpenai[0].url)).toThrow("document body");
  });

  it("preserves Anthropic's effective-date notice outside the policy article", () => {
    const html = `<header>Global navigation</header><main><header><h1>Usage Policy</h1><p>Effective: November 12, 2026</p></header>
      <article><p>Users must verify the age of minors.</p></article></main>`;
    const normalized = normalizeSourceContent(policyDocumentHtml(html, officialPolicySources.anthropic[0].url));
    expect(normalized).toContain("Effective: November 12, 2026");
    expect(normalized).toContain("Users must verify the age of minors.");
    expect(normalized).not.toContain("Global navigation");
  });

  it("detects substantive clauses without requiring the word policy or API", () => {
    const before = "High-risk applications\nHuman review is optional.\nThis applies to automated decisions.";
    const after = "High-risk applications\nHuman review is required.\nThis applies to automated decisions.";
    expect(isMeaningfulChange(before, after)).toBe(false);
    expect(isMeaningfulChange(before, after, "policy")).toBe(true);
    const evidence = changedEvidence(before, after, "policy");
    expect(evidence.beforeText).toContain("Human review is optional.");
    expect(evidence.afterText).toContain("Human review is required.");
    expect(evidence.afterText).toContain("High-risk applications");
    expect(evidence.afterText).toContain("This applies to automated decisions.");
  });

  it("preserves the actual added Google Cloud AUP restriction in a first-party archived comparison", () => {
    expect(googleCloudAupEvidence.label).toContain("First-party");
    expect(new URL(googleCloudAupEvidence.sourceUrl).hostname).toBe("cloud.google.com");
    expect(googleCloudAupEvidence.beforeVersionUrl).toContain("/archive/terms/aup-20250701");
    expect(googleCloudAupEvidence.afterVersionUrl).toContain("/archive/terms/aup-20251013");

    expect(
      isMeaningfulChange(
        googleCloudAupEvidence.beforeText,
        googleCloudAupEvidence.afterText,
        "policy",
      ),
    ).toBe(true);
    const evidence = changedEvidence(
      googleCloudAupEvidence.beforeText,
      googleCloudAupEvidence.afterText,
      "policy",
    );
    expect(evidence.beforeText).toContain("disable, interfere with or circumvent");
    expect(evidence.afterText).toContain("alter, disable, interfere with or circumvent");
    expect(evidence.afterText).toContain(
      "test or reverse-engineer the Services in order to find limitations or vulnerabilities",
    );
    expect(evidence.afterText).toContain("except as expressly permitted in the Agreement");
    expect(evidence.beforeText).not.toContain("test or reverse-engineer");
  });

  it("refuses off-provider redirects and unreadable policy shells", () => {
    expect(() => assertOfficialPolicyResponse(officialPolicySources.anthropic[0].url, "https://unrelated.example/policy")).toThrow("official provider");
    expect(() => assertOfficialPolicyResponse(officialPolicySources.openai[0].url, "https://openai.com.attacker.example/policy")).toThrow();
    expect(() => policyDocumentHtml("<html>Please sign in</html>", officialPolicySources.openai[0].url)).toThrow("document body");
  });
});
