// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");

// Resolve the last explicit color for an exact selector, including grouped rules.
// All audited foreground rules are outside media queries, so they apply at both
// desktop and mobile sizes. Backgrounds include their selected/hover variants.
function foreground(selector: string) {
  let result: string | undefined;
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].replace(/\/\*[\s\S]*?\*\//g, "").trim().split(/\s*,\s*/);
    if (selectors.includes(selector)) {
      const color = match[2].match(/(?:^|;)\s*color:\s*(#[\da-f]{6})/i);
      if (color) result = color[1];
    }
  }
  if (!result) throw new Error(`No explicit foreground for ${selector}`);
  return result;
}

function luminance(hex: string) {
  const channels = hex.replace("#", "").match(/../g)!.map((channel) => {
    const value = parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(text: string, background: string) {
  const a = luminance(text);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const pairs: [string, string[]][] = [
  [".landing-provider-tab small", ["#f6f3eb", "#eeeee5"]],
  [".enterprise-fields input::placeholder", ["#fffef8"]],
  [".enterprise-fields textarea::placeholder", ["#fffef8"]],
  [".commercial-note p", ["#f1efe6"]],
  [".landing-nav-links a", ["#e9eee7"]],
  [".landing-sign-in", ["#e9eee7"]],
  [".landing-hero-description", ["#e9eee7"]],
  [".landing-text-cta:hover", ["#e9eee7"]],
  [".landing-inline-cta:hover", ["#e9eee7", "#f6f3eb"]],
  [".landing-proof-line", ["#e9eee7"]],
  [".landing-kicker", ["#f7f8ef", "#f8f7f0"]],
  [".landing-change-meta", ["#fbfbf4"]],
  [".landing-change-footer", ["#fbfbf4"]],
  [".landing-change-node p", ["#fbfbf4"]],
  [".landing-signal-footer", ["#f7f8ef", "#e9eee7"]],
  [".landing-footer-action span", ["#f7f8ef", "#e9eee7"]],
  [".landing-visual-caption", ["#e9eee7"]],
  [".landing-scroll-cue", ["#e9eee7"]],
  [".landing-trust-number", ["#f0eee5"]],
  [".landing-section-label", ["#f6f3eb", "#e7eeea"]],
  [".landing-section-label span", ["#f6f3eb", "#e7eeea"]],
  [".landing-step-number", ["#f6f3eb"]],
  [".landing-preview-bar", ["#f8f7f0"]],
  [".landing-preview-date", ["#f8f7f0"]],
  [".landing-preview-row-copy p", ["#f8f7f0", "#faf3df"]],
  [".landing-preview-row-copy small", ["#f8f7f0", "#faf3df"]],
  [".landing-preview-bottom", ["#f8f7f0"]],
  [".landing-detail-top", ["#eaf0e9"]],
  [".landing-source-status", ["#eaf0e9"]],
  [".landing-risk-pill", ["#f3dfc0"]],
  [".landing-risk-pill-med", ["#e1eadd"]],
  [".landing-risk-pill-low", ["#e0e8ea"]],
  [".landing-preview-provider", ["#e0ede5"]],
  [".provider-azure", ["#e1eaeb"]],
  [".provider-anthropic", ["#f5e7d5"]],
  [".commercial-principles", ["#e6eee7"]],
  [".commercial-overline", ["#e6eee7"]],
  [".commercial-hero-inner > p", ["#e6eee7"]],
  [".commercial-hero-side", ["#e6eee7"]],
  [".commercial-kicker", ["#f6f4ec", "#e6eee7", "#eeefe6"]],
  [".commercial-comparison-heading > p", ["#f6f4ec"]],
  [".comparison-scroll-hint", ["#f6f4ec"]],
  [".comparison-table thead th:first-child", ["#eef1e8"]],
  [".comparison-table thead th small", ["#eef1e8", "#e9f0e8"]],
  [".comparison-table tbody td", ["#fbfaf4", "#e9f0e8"]],
  [".commercial-plan li", ["#fbfaf4", "#e9f0e8"]],
  [".enterprise-band-link:hover", ["#eeefe6"]],
  ...[
    ".plan-index", ".plan-status", ".plan-description", ".plan-price span",
    ".plan-billing-options legend", ".plan-billing-option-price span",
    ".plan-billing-option-copy > small", ".plan-unit", ".plan-footnote",
  ].map((selector): [string, string[]] => [selector, ["#fbfaf4", "#e9f0e8", "#f5f7f0"]]),
  [".commercial-enterprise-band p", ["#eeefe6"]],
  [".commercial-enterprise-copy > p", ["#e6eee7"]],
  [".enterprise-assurance p", ["#e6eee7"]],
  ...[
    ".enterprise-form-heading p", ".field-optional", ".enterprise-submit-row > span",
    ".enterprise-privacy-note",
  ].map((selector): [string, string[]] => [selector, ["#fafaf3", "#e6eee7"]]),
  [".note-marker", ["#f1efe6"]],
  [".legal-index > span", ["#f6f4ec", "#f1f1e9"]],
  [".legal-index > a", ["#f6f4ec", "#f1f1e9"]],
  [".legal-index > a b", ["#f6f4ec", "#f1f1e9"]],
  [".legal-section-number", ["#f6f4ec"]],
  [".legal-email > span", ["#f6f4ec"]],
  [".landing-cta-footnote", ["#1b4148"]],
  [".public-footer-note", ["#193e43"]],
  [".landing-cta-section .landing-section-label span", ["#1b4148"]],
  [".pricing-close .pricing-kicker", ["#1b4148"]],
];

describe("public supporting text WCAG AA contrast", () => {
  it.each(pairs)("%s meets 4.5:1 on every audited surface", (selector, backgrounds) => {
    for (const background of backgrounds) {
      expect(contrast(foreground(selector), background), `${selector} on ${background}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps placeholders opaque across browsers", () => {
    expect(css).toMatch(/\.enterprise-fields input::placeholder,\s*\.enterprise-fields textarea::placeholder\s*\{[^}]*opacity:\s*1\s*;/);
  });
});
