import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ResolvedConfig } from "vite";
import { mockupPreviewPlugin } from "../mockupPreviewPlugin";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("discovers only visible TSX mockups and refreshes imports after additions and removals", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mockup-discovery-"));
  roots.push(root);
  const files = [
    "Card.tsx", "nested/Panel.tsx", "_Hidden.tsx", "_private/Internal.tsx",
    "nested/_Hidden.tsx", ".hidden.tsx", ".internal/Hidden.tsx", "notes.ts",
  ];
  const dir = path.join(root, "src/components/mockups");
  for (const file of files) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), "export default function Component() {}");
  }
  const plugin = mockupPreviewPlugin();
  // Exercise the actual discovery and generation hooks without starting a server.
  const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
  const buildStart = plugin.buildStart as () => Promise<void>;
  configResolved({ root } as ResolvedConfig);
  await buildStart();
  const generated = path.join(root, "src/.generated/mockup-components.ts");
  const source = await readFile(generated, "utf8");
  expect(source).toContain('"./components/mockups/Card.tsx"');
  expect(source).toContain('import("../components/mockups/nested/Panel.tsx")');
  expect(source).not.toMatch(/Hidden|Internal|notes|\.internal/);
  await rm(path.join(dir, "Card.tsx"));
  await writeFile(path.join(dir, "Added.tsx"), "export default function Added() {}");
  await buildStart();
  const refreshed = await readFile(generated, "utf8");
  expect(refreshed).not.toContain("Card.tsx");
  expect(refreshed).toContain("Added.tsx");
});

it("generates an empty module map when no mockup directory exists", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mockup-empty-"));
  roots.push(root);
  const plugin = mockupPreviewPlugin();
  (plugin.configResolved as (config: ResolvedConfig) => void)({ root } as ResolvedConfig);
  await (plugin.buildStart as () => Promise<void>)();
  expect(await readFile(path.join(root, "src/.generated/mockup-components.ts"), "utf8"))
    .toContain("export const modules: ModuleMap = {\n\n};");
});
