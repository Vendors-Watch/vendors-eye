import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { format } from "prettier";

const workflowsDirectory = resolve(".github/workflows");
const workflowFiles = (await readdir(workflowsDirectory))
  .filter((file) => /\.(?:yaml|yml)$/.test(file))
  .sort();

if (workflowFiles.length === 0) {
  throw new Error("No GitHub Actions workflow files were found.");
}

const failures = [];
for (const file of workflowFiles) {
  const path = resolve(workflowsDirectory, file);
  const source = await readFile(path, "utf8");
  try {
    await format(source, { filepath: path, parser: "yaml" });
    console.log(`Validated GitHub Actions workflow syntax: .github/workflows/${file}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`.github/workflows/${file}: ${message}`);
  }
}

if (failures.length > 0) {
  console.error("GitHub Actions workflow syntax validation failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
}