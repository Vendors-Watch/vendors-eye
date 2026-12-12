import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const css = read("../src/index.css");

function colorFor(selector: string) {
  const rule = css.split("}").find((block) => block.split("{")[0].trim() === selector);
  const color = rule?.split("{")[1].match(/(?:^|;)\s*color:\s*(#[\da-f]{6})/i)?.[1];
  expect(color, selector).toBeDefined();
  return color!;
}

function luminance(hex: string) {
  const channels = hex.slice(1).match(/../g)!.map((channel) => {
    const value = parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

describe("public accessibility source contracts", () => {
  it("keeps focus outlines at 3:1 across light public surfaces and the dark footer", () => {
    const ruleFor = (selector: string) => css.replace(/\/\*[\s\S]*?\*\//g, "").split("}")
      .find((block) => block.split("{")[0].trim() === selector)!.split("{")[1];
    const focusColor = (selector: string) =>
      ruleFor(selector).match(/--public-focus:\s*(#[\da-f]{6})/i)![1];
    const contrast = (a: string, b: string) =>
      (Math.max(luminance(a), luminance(b)) + 0.05)
      / (Math.min(luminance(a), luminance(b)) + 0.05);
    const focusSelector = ["a", "button", "input", "select", "textarea"]
      .map((element) => `.public-pages ${element}:focus-visible`).join(", ");
    expect(ruleFor(focusSelector)).toContain("outline: 3px solid var(--public-focus)");
    expect(ruleFor(focusSelector)).toContain("outline-offset: 3px");
    // Header/menu, hero, paper, plans, comparison, forms, and legal index.
    for (const surface of [
      "#e9eee7", "#f3f4ed", "#e6eee7", "#f6f4ec", "#fbfaf4",
      "#e9f0e8", "#eef1e8", "#f5f7f0", "#eeefe6", "#f6f4ea",
      "#fafaf3", "#fffef8", "#f1efe6", "#e7eee8", "#f1f1e9",
    ]) {
      expect(contrast(focusColor(".public-pages"), surface), surface).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(focusColor(".public-footer"), "#193e43")).toBeGreaterThanOrEqual(3);
  });

  it("allows unrestricted browser zoom in the public site shell", () => {
    const document = new DOMParser().parseFromString(read("../index.html"), "text/html");
    expect(document.querySelector('meta[name="viewport"]')?.getAttribute("content"))
      .toBe("width=device-width, initial-scale=1.0");
  });

  it.each([
    [".landing-trust-intro", "#f0eee5"],
    [".landing-trust-item span:last-child", "#f0eee5"],
    [".landing-section-heading p, .landing-coverage-heading p", "#f6f3eb"],
    [".landing-process-step p", "#f6f3eb"],
    [".landing-signal-copy > p", "#e7eeea"],
    [".landing-signal-notes span:last-child", "#e7eeea"],
    [".landing-provider-detail > p", "#eaf0e9"],
    [".landing-detail-metrics span", "#eaf0e9"],
    [".commercial-section-heading > p", "#f6f4ec"],
    [".comparison-footnote", "#f6f4ec"],
    [".legal-copy", "#f6f4ec"],
    [".legal-updated", "#e7eee8"],
    [".legal-intro", "#e7eee8"],
    // The translucent draft-note surface is lighter than the hero beneath it.
    [".legal-draft-note", "#e7eee8"],
  ])("keeps %s at AA normal-text contrast on %s", (selector, background) => {
    const foregroundLuminance = luminance(colorFor(selector));
    const backgroundLuminance = luminance(background);
    const ratio = (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
      / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
});
