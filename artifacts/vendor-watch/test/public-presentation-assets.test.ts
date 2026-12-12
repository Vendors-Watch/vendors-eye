import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appRoot = resolve(import.meta.dirname, "..");
const read = (root: string, path: string) =>
  readFileSync(resolve(root, path), "utf8");
const parse = (html: string) =>
  new DOMParser().parseFromString(html, "text/html");

describe("public presentation assets", () => {
  it("loads only used application fonts without blocking rendering", () => {
    const html = read(appRoot, "index.html");
    const document = parse(html);
    const fontLinks = [...document.querySelectorAll<HTMLLinkElement>(
      'link[rel="stylesheet"][href*="fonts.googleapis.com"]',
    )].filter((link) => !link.closest("noscript"));
    expect(fontLinks).toHaveLength(1);
    const fontLink = fontLinks[0];
    expect(fontLink.media).toBe("print");
    expect(fontLink.getAttribute("onload")).toBe("this.media='all'");
    expect(fontLink.href).not.toContain("family=Inter");
    for (const family of ["Bricolage+Grotesque", "DM+Sans", "Space+Mono"]) {
      expect(fontLink.href).toContain(family);
    }
    expect(fontLink.href).toContain("display=swap");
    expect(document.querySelector("noscript link")?.getAttribute("href"))
      .toBe(fontLink.getAttribute("href"));
    expect(read(appRoot, "src/index.css")).not.toMatch(
      /@import\s+(?:url\()?['"]https:\/\/fonts\./,
    );
    expect(read(appRoot, "src/index.css")).toContain("'DM Sans', sans-serif");
  });

  it("uses the shipped Vendors Eye social card for both sharing formats", () => {
    const html = read(appRoot, "index.html");
    const document = parse(html);
    const image = document.querySelector('meta[property="og:image"]')
      ?.getAttribute("content");
    expect(image).toBe("https://vendorseye.com/social-preview.jpg");
    expect(document.querySelector('meta[name="twitter:image"]')
      ?.getAttribute("content")).toBe(image);
    expect(document.querySelector('meta[property="og:image:alt"]')
      ?.getAttribute("content")).toContain("Vendors Eye");
    expect(document.querySelector('meta[name="twitter:image:alt"]')
      ?.getAttribute("content")).toContain("Vendors Eye");
    expect(document.querySelector('meta[property="og:image:width"]')
      ?.getAttribute("content")).toBe("1200");
    expect(document.querySelector('meta[property="og:image:height"]')
      ?.getAttribute("content")).toBe("630");
    expect(html).not.toContain("replit.com/public/images/opengraph.png");
    const asset = resolve(appRoot, "public/social-preview.jpg");
    expect(statSync(asset).size).toBeGreaterThan(1000);
    expect(readFileSync(asset).subarray(0, 3)).toEqual(
      Buffer.from([0xff, 0xd8, 0xff]),
    );
  });
});
