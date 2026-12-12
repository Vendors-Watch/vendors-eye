import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const workflowPath = resolve(
  import.meta.dirname,
  "../../../.github/workflows/vendor-watch-release-check.yml",
);
const workflowsDirectory = resolve(
  import.meta.dirname,
  "../../../.github/workflows",
);
const repositoryRoot = resolve(import.meta.dirname, "../../..");
const cleanupConfigModulePath = resolve(
  import.meta.dirname,
  "../../../.github/workflows/vendor-watch-cleanup-config.mjs",
);
const workflow = readFileSync(workflowPath, "utf8");
const cleanupConfigSource = readFileSync(cleanupConfigModulePath, "utf8");

type WorkflowJob = {
  name: string;
  source: string;
};

type ManualReleaseScenario = {
  eventName: "workflow_dispatch" | "workflow_call" | "schedule";
  releaseCommit: string;
  runLeaseAgeMonitor: boolean;
  runProvisionerContractCheck: boolean;
  runBrowserCacheHitCheck: boolean;
  runBrowserCacheRefreshCanary?: boolean;
  browserCacheRefreshCanaryPlatforms?: string;
};

type JobResult = "success" | "failure" | "skipped";

type RunnerDimensionMetadata = {
  playwright_version?: unknown;
  runner_os?: unknown;
  runner_arch?: unknown;
  runner_image_os?: unknown;
  runner_image_version?: unknown;
};

type PlaywrightCacheInputs = {
  runnerOs: string;
  runnerArch: string;
  runnerImage: string;
  playwrightVersion: string;
};

function workflowJobs(source: string): WorkflowJob[] {
  const lines = source.split("\n");
  const jobsIndex = lines.findIndex((line) => line === "jobs:");
  if (jobsIndex === -1) return [];

  const jobs: WorkflowJob[] = [];
  for (let index = jobsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^[^ \n]/.test(line)) break;

    const jobMatch = line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (!jobMatch) continue;

    const end = lines.findIndex(
      (candidate, candidateIndex) =>
        candidateIndex > index &&
        (/^  [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(candidate) ||
          /^[^ \n]/.test(candidate)),
    );
    jobs.push({
      name: jobMatch[1],
      source: lines.slice(index, end === -1 ? lines.length : end).join("\n"),
    });
  }

  return jobs;
}

function repositoryScriptWorkflowPaths(): string[] {
  return workflowFilePaths().filter((path) => {
    const source = readFileSync(path, "utf8");
    return /^\s{2}(?:schedule|workflow_call|workflow_dispatch):\s*(?:#.*)?$/m.test(
      source,
    );
  });
}

function workflowFilePaths(): string[] {
  return readdirSync(workflowsDirectory)
    .filter((entry) => /\.(?:yaml|yml)$/.test(entry))
    .map((entry) => resolve(workflowsDirectory, entry))
    .sort();
}

function hasPermissionAuditTrigger(source: string): boolean {
  return /^\s{2}(?:schedule|workflow_call|workflow_dispatch):\s*(?:#.*)?$/m.test(
    source,
  );
}

function permissionAuditedWorkflowPaths(): string[] {
  return readdirSync(workflowsDirectory)
    .filter((entry) => /\.(?:yaml|yml)$/.test(entry))
    .map((entry) => resolve(workflowsDirectory, entry))
    .filter((path) => hasPermissionAuditTrigger(readFileSync(path, "utf8")))
    .sort();
}

function importsRepositoryLocalScript(source: string): boolean {
  return (
    repositoryLocalScriptPaths(source).length > 0 ||
    /\b(?:pnpm|npm|yarn|bun)\b[^\n]*\brun\b/.test(source)
  );
}

function repositoryLocalScriptPaths(source: string): string[] {
  const paths = [
    ...source.matchAll(
      /(?:["'(=`\s]|^)(\.?\/(?:\.github\/workflows|scripts|bin|tools)\/[^\s"'`),;]+)/g,
    ),
  ].map((match) => match[1].replace(/^\.\/+/, ""));

  return [...new Set(paths)];
}

function mutableThirdPartyActionReferences(source: string): string[] {
  return source.split("\n").flatMap((line, lineIndex) => {
    const match = line.match(
      /^\s*(?:-\s*)?uses:\s*([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)@([^\s#]+)(?:\s+#.*)?\s*$/,
    );
    if (!match || /^[0-9a-f]{40}$/i.test(match[2])) return [];

    return [`${match[1]}@${match[2]} (line ${lineIndex + 1})`];
  });
}

type WorkflowSource = {
  label: string;
  source: string;
};

const sharedCommitValidationSetting = "RELEASE_COMMIT_PATTERN";

function mutableWorkflowActionReferences(
  workflows: readonly WorkflowSource[],
): string[] {
  return workflows.flatMap(({ label, source }) =>
    mutableThirdPartyActionReferences(source).map(
      (violation) => `${label}: ${violation}`,
    ),
  );
}

function repositoryWorkflowSources(): WorkflowSource[] {
  return workflowFilePaths().map((path) => ({
    label: `.github/workflows/${relative(workflowsDirectory, path)}`,
    source: readFileSync(path, "utf8"),
  }));
}

type ReleaseCheckCommitPathKind =
  | "selector"
  | "preview provisioning"
  | "opt-in provisioner contract"
  | "release-related";

type ReleaseCheckCommitPath = {
  workflowLabel: string;
  jobName: string;
  kind: ReleaseCheckCommitPathKind;
  source: string;
  scriptPath?: string;
};

type RepositoryScriptSource = {
  path: string;
  source: string;
};

function releaseCheckWorkflowSources(): WorkflowSource[] {
  return repositoryWorkflowSources().filter(({ label, source }) => {
    const workflowName = source.match(/^name:\s*(.+)$/m)?.[1] ?? "";
    return (
      /release[-_ ]check/i.test(label) ||
      /release[-_ ]check/i.test(workflowName)
    );
  });
}

function isReleaseCheckWorkflow({ label, source }: WorkflowSource): boolean {
  const workflowName = source.match(/^name:\s*(.+)$/m)?.[1] ?? "";
  return (
    /release[-_ ]check/i.test(label) ||
    /release[-_ ]check/i.test(workflowName)
  );
}

function releaseCheckCommitPaths({
  label,
  source,
}: WorkflowSource): ReleaseCheckCommitPath[] {
  return workflowJobs(source).flatMap((job) => {
    const jobSource = job.source;
    const isSelector =
      /selector/i.test(job.name) ||
      /test:release-check-contract|validate release commit target/i.test(jobSource);
    if (isSelector) {
      return [
        {
          workflowLabel: label,
          jobName: job.name,
          kind: "selector",
          source: jobSource,
        },
      ];
    }

    const isOptInProvisionerContract =
      /run_provisioner_contract_check|provisioner-contract-check/i.test(jobSource);
    if (isOptInProvisionerContract) {
      return [
        {
          workflowLabel: label,
          jobName: job.name,
          kind: "opt-in provisioner contract",
          source: jobSource,
        },
      ];
    }

    const isPreviewProvisioning =
      /\/v1\/preview-leases/i.test(jobSource) &&
      /\bcommit_sha\s*:/i.test(jobSource) &&
      /method:\s*["']POST["']|Provision[^:\n]*preview/i.test(jobSource);
    if (isPreviewProvisioning) {
      return [
        {
          workflowLabel: label,
          jobName: job.name,
          kind: "preview provisioning",
          source: jobSource,
        },
      ];
    }

    return [];
  });
}

function hardCodesCommitValidation(source: string): boolean {
  return /\^?\[(?:0-9a-f|a-f0-9)\]\{(?:39|40)\}\$?/i.test(source);
}

function consumesCommitValidation(source: string): boolean {
  return (
    /\b(?:RELEASE_COMMIT|releaseCommit|commit_sha|github\.sha)\b/i.test(
      source,
    ) || source.includes(sharedCommitValidationSetting)
  );
}

function repositoryScriptSource(
  scriptPath: string,
  fixtureSources: readonly RepositoryScriptSource[],
): string | undefined {
  const fixtureSource = fixtureSources.find(
    ({ path }) => path.replace(/^\.\/+/, "") === scriptPath,
  );
  if (fixtureSource) return fixtureSource.source;

  const absolutePath = resolve(repositoryRoot, scriptPath);
  return existsSync(absolutePath)
    ? readFileSync(absolutePath, "utf8")
    : undefined;
}

function releaseRelatedScriptCommitPaths(
  workflowLabel: string,
  job: WorkflowJob,
  fixtureSources: readonly RepositoryScriptSource[],
): ReleaseCheckCommitPath[] {
  return repositoryLocalScriptPaths(job.source).flatMap((scriptPath) => {
    const source = repositoryScriptSource(scriptPath, fixtureSources);
    if (
      !source ||
      (!consumesCommitValidation(source) && !hardCodesCommitValidation(source))
    ) {
      return [];
    }

    return [
      {
        workflowLabel,
        jobName: job.name,
        kind: "release-related",
        source,
        scriptPath,
      },
    ];
  });
}

function releaseRelatedCommitPaths({
  label,
  source,
}: WorkflowSource,
  fixtureSources: readonly RepositoryScriptSource[] = [],
): ReleaseCheckCommitPath[] {
  if (isReleaseCheckWorkflow({ label, source })) {
    return [
      ...releaseCheckCommitPaths({ label, source }),
      ...workflowJobs(source).flatMap((job) =>
        releaseRelatedScriptCommitPaths(label, job, fixtureSources),
      ),
    ];
  }

  const workflowName = source.match(/^name:\s*(.+)$/m)?.[1] ?? "";
  const releaseWorkflow =
    /release/i.test(label) || /\brelease\b/i.test(workflowName);

  return workflowJobs(source).flatMap((job) => {
    const releaseJob =
      releaseWorkflow ||
      /\brelease\b/i.test(job.name) ||
      /\brelease[-_ ]?(?:commit|check|preview)\b/i.test(job.source);
    const commitPath =
      /\b(?:RELEASE_COMMIT|release_commit|commit_sha|github\.sha)\b/i.test(
        job.source,
      ) ||
      /\b(?:commit|sha)\b[^\n]*(?:regex|pattern|selector|=~|RegExp)/i.test(
        job.source,
      );

    if (!releaseJob) return [];

    return [
      ...(commitPath
        ? [
            {
              workflowLabel: label,
              jobName: job.name,
              kind: "release-related" as const,
              source: job.source,
            },
          ]
        : []),
      ...releaseRelatedScriptCommitPaths(label, job, fixtureSources),
    ];
  });
}

function consumesSharedCommitValidationSetting(source: string): boolean {
  const readsSetting = new RegExp(
    `(?:process\\.env\\.)?${sharedCommitValidationSetting}|\\$\\{?${sharedCommitValidationSetting}\\}?|required\\(["']${sharedCommitValidationSetting}["']\\)`,
  ).test(source);
  const appliesSetting =
    /new RegExp\(\s*releaseCommitPattern\b/i.test(source) ||
    /new RegExp\(\s*(?:process\.env\.)?RELEASE_COMMIT_PATTERN\b/i.test(
      source,
    ) ||
    /new RegExp\(\s*pattern\b/i.test(source) ||
    /\b(?:grep|egrep)\b[^\n]*RELEASE_COMMIT_PATTERN/i.test(source) ||
    /\=~[^\n]*RELEASE_COMMIT_PATTERN/i.test(source);

  return readsSetting && appliesSetting;
}

function normalizeWorkflowScalar(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function workflowEnvironmentValue(
  source: string,
  setting: string,
): string | undefined {
  const line = source
    .split("\n")
    .find((candidate) => candidate.match(new RegExp(`^  ${setting}:\\s*`)));
  if (!line) return undefined;

  const value = line.match(new RegExp(`^  ${setting}:\\s*(.*)$`))?.[1];
  return value === undefined ? undefined : normalizeWorkflowScalar(value);
}

function jobEnvironmentValue(
  job: WorkflowJob,
  setting: string,
): string | undefined {
  const lines = job.source.split("\n");
  const envIndex = lines.findIndex((line) => /^    env:\s*$/.test(line));
  if (envIndex === -1) return undefined;

  for (const line of lines.slice(envIndex + 1)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^    \S/.test(line)) break;

    const value = line.match(new RegExp(`^      ${setting}:\\s*(.*)$`))?.[1];
    if (value !== undefined) return normalizeWorkflowScalar(value);
  }

  return undefined;
}

function releaseCheckCommitValidationViolations(
  workflows: readonly WorkflowSource[],
  fixtureSources: readonly RepositoryScriptSource[] = [],
): string[] {
  return workflows.flatMap(({ label, source }) => {
    const commitPaths = releaseRelatedCommitPaths(
      { label, source },
      fixtureSources,
    );
    if (commitPaths.length === 0) return [];

    const violations: string[] = [];
    const workflowPattern = workflowEnvironmentValue(
      source,
      sharedCommitValidationSetting,
    );
    if (workflowPattern === undefined) {
      violations.push(
        `${label} / workflow does not define the shared commit-validation setting ${sharedCommitValidationSetting}.`,
      );
    }

    for (const job of workflowJobs(source)) {
      const jobPattern = jobEnvironmentValue(job, sharedCommitValidationSetting);
      if (
        workflowPattern !== undefined &&
        jobPattern !== undefined &&
        jobPattern !== workflowPattern
      ) {
        violations.push(
          `${label} / job "${job.name}" overrides ${sharedCommitValidationSetting} with "${jobPattern}" (workflow value: "${workflowPattern}").`,
        );
      }
    }

    for (const path of commitPaths) {
      if (path.scriptPath && hardCodesCommitValidation(path.source)) {
        violations.push(
          `${path.workflowLabel} / job "${path.jobName}" / script "${path.scriptPath}" hard-codes a commit selector or validation regex; consume the shared commit-validation setting ${sharedCommitValidationSetting}.`,
        );
        continue;
      }
      if (consumesSharedCommitValidationSetting(path.source)) continue;
      violations.push(
        path.scriptPath
          ? `${path.workflowLabel} / job "${path.jobName}" / script "${path.scriptPath}" does not consume the shared commit-validation setting ${sharedCommitValidationSetting}.`
          : `${path.workflowLabel} / job "${path.jobName}" / ${path.kind} path does not consume the shared commit-validation setting ${sharedCommitValidationSetting}.`,
      );
    }

    return violations;
  });
}

type PermissionEntry = {
  scope: string;
  value: string;
  line: string;
  lineIndex: number;
};

type PermissionDeclaration = {
  entries: PermissionEntry[];
  lineIndex: number;
  rawValue: string;
};

type PermissionException = {
  scope: string;
  value: string;
  capability: string;
  rationale: string;
  reviewOrOwner: string;
};

const permissionExceptionPattern =
  /^#\s*permission-exception:\s*scope=([A-Za-z0-9_-]+)\s*:\s*(read|write|none)\s*;\s*capability=([^;]+?)\s*;\s*rationale=([^;]+?)\s*;\s*(?:review|owner)=([^;]+?)\s*$/;

function parseInlinePermissionEntries(
  value: string,
  line: string,
  lineIndex: number,
): PermissionEntry[] | undefined {
  const trimmedValue = value.trim();
  if (trimmedValue === "{}") return [];

  const mapping = trimmedValue.match(/^\{(.*)\}$/)?.[1];
  if (mapping === undefined) return undefined;

  const entries = mapping
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = entry.match(/^([A-Za-z0-9_-]+)\s*:\s*(read|write|none)$/);
      return match
        ? {
            scope: match[1],
            value: match[2],
            line,
            lineIndex,
          }
        : undefined;
    });

  return entries.every((entry) => entry !== undefined)
    ? (entries as PermissionEntry[])
    : undefined;
}

function permissionDeclaration(
  source: string,
  expectedIndent: number,
): PermissionDeclaration | undefined {
  const lines = source.split("\n");
  const declarationIndex = lines.findIndex((line) =>
    new RegExp(`^ {${expectedIndent}}permissions:\\s*(.*)$`).test(line),
  );
  if (declarationIndex === -1) return undefined;

  const declarationLine = lines[declarationIndex];
  const rawValue =
    declarationLine.match(
      new RegExp(`^ {${expectedIndent}}permissions:\\s*(.*)$`),
    )?.[1] ?? "";
  if (rawValue.trim()) {
    const entries = parseInlinePermissionEntries(
      rawValue,
      declarationLine,
      declarationIndex,
    );
    return {
      entries: entries ?? [
        {
          scope: "*",
          value: rawValue.trim(),
          line: declarationLine,
          lineIndex: declarationIndex,
        },
      ],
      lineIndex: declarationIndex,
      rawValue,
    };
  }

  const entries: PermissionEntry[] = [];
  for (let index = declarationIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;

    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (indent <= expectedIndent) break;

    const entryMatch = line.match(
      new RegExp(
        `^ {${expectedIndent + 2}}([A-Za-z0-9_-]+):\\s*(read|write|none)\\s*(?:#.*)?$`,
      ),
    );
    if (!entryMatch) {
      entries.push({
        scope: "?",
        value: line.trim(),
        line,
        lineIndex: index,
      });
      continue;
    }

    entries.push({
      scope: entryMatch[1],
      value: entryMatch[2],
      line,
      lineIndex: index,
    });
  }

  return {
    entries,
    lineIndex: declarationIndex,
    rawValue,
  };
}

function permissionExceptionForEntry(
  lines: string[],
  entry: PermissionEntry,
): PermissionException | undefined {
  return [
    lines[entry.lineIndex - 1],
    lines[entry.lineIndex],
    lines[entry.lineIndex + 1],
  ]
    .filter((line): line is string => Boolean(line))
    .map((line) => {
      const commentStart = line.indexOf("#");
      const comment =
        commentStart === -1 ? "" : line.slice(commentStart).trim();
      const match = comment.match(permissionExceptionPattern);
      if (!match) return undefined;

      const [, scope, value, capability, rationale, reviewOrOwner] = match;
      return {
        scope,
        value,
        capability: capability.trim(),
        rationale: rationale.trim(),
        reviewOrOwner: reviewOrOwner.trim(),
      };
    })
    .find(
      (exception): exception is PermissionException =>
        exception !== undefined &&
        exception.scope === entry.scope &&
        exception.value === entry.value,
    );
}

function permissionViolations(
  source: string,
  workflowLabel: string,
  jobName?: string,
): string[] {
  const expectedIndent = jobName ? 4 : 0;
  const declaration = permissionDeclaration(source, expectedIndent);
  const label = jobName
    ? `${workflowLabel} / job "${jobName}"`
    : `${workflowLabel} / workflow`;
  if (!declaration) {
    return [];
  }

  const lines = source.split("\n");
  const violations: string[] = [];
  if (
    declaration.rawValue.trim() === "read-all" ||
    declaration.rawValue.trim() === "write-all"
  ) {
    violations.push(
      `${label} declares permissions: ${declaration.rawValue.trim()}; use only contents: read or contents: none. Broad read-all/write-all permissions cannot be excepted.`,
    );
    return violations;
  }

  for (const entry of declaration.entries) {
    const permissionException = permissionExceptionForEntry(lines, entry);
    const isMinimumContentsPermission =
      entry.scope === "contents" &&
      (entry.value === "read" || entry.value === "none");
    if (isMinimumContentsPermission || permissionException) continue;

    violations.push(
      `${label} grants "${entry.scope}: ${entry.value}" on line ${entry.lineIndex + 1}; use only contents: read or contents: none unless this exact structured exception is documented: "# permission-exception: scope=<scope>: <value>; capability=<capability>; rationale=<rationale>; review=<reference>" (or owner=<owner>).`,
    );
  }

  return violations;
}

function readOnlyPermissionViolations(
  source: string,
  workflowLabel: string,
): string[] {
  const violations = permissionViolations(source, workflowLabel);
  const workflowPermission = permissionDeclaration(source, 0);
  const jobs = workflowJobs(source);

  if (!workflowPermission && jobs.length === 0) {
    violations.push(
      `${workflowLabel} / workflow does not declare permissions and has no job-level permissions; it would inherit repository defaults.`,
    );
  }

  for (const job of jobs) {
    const jobPermission = permissionDeclaration(job.source, 4);
    if (jobPermission) {
      violations.push(
        ...permissionViolations(job.source, workflowLabel, job.name),
      );
      continue;
    }

    if (!workflowPermission) {
      violations.push(
        `${workflowLabel} / job "${job.name}" inherits repository default permissions; declare a minimum permission set at the workflow or job level.`,
      );
    }
  }

  return violations;
}

function isRequestedCommitReleaseTest(job: WorkflowJob): boolean {
  return (
    job.source.includes("inputs.release_commit || github.sha") &&
    (job.source.includes("test:e2e:release-check") ||
      job.source.includes("test:release-check-contract"))
  );
}

type Scenario = "provisioning" | "health" | "playwright";
type CleanupResponse = number | "network";

type CommandResult = {
  status: number | null;
  output: string;
};

const invalidCleanupConfigCases = [
  ["a missing provisioner URL", { PROVISIONER_URL: "" }],
  ["a malformed provisioner URL", { PROVISIONER_URL: "not-a-url" }],
  [
    "an unsafe provisioner URL",
    {
      PROVISIONER_URL:
        "https://fixture-user:fixture-password@unsafe.example/private?secret=fixture-query#fixture-fragment",
    },
  ],
  ["a missing provisioner token", { PROVISIONER_TOKEN: "" }],
  ["a missing lease purpose", { LEASE_PURPOSE: "" }],
  ["an invalid lease TTL", { LEASE_TTL_SECONDS: "not-a-number" }],
  ["a missing cleanup retry limit", { PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS: "" }],
  [
    "an invalid cleanup retry limit",
    { PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS: "not-a-number" },
  ],
  [
    "an invalid cleanup retry delay",
    { PREVIEW_LEASE_CLEANUP_RETRY_DELAY_MS: "0" },
  ],
] as const;

function stepRun(name: string): string {
  const lines = workflow.split("\n");
  const marker = `      - name: ${name}`;
  const start = lines.findIndex((line) => line === marker);
  if (start === -1) throw new Error(`Workflow step not found: ${name}`);

  const step = workflowStep(name);
  const runIndex = step.findIndex((line) => line.startsWith("        run:"));
  if (runIndex === -1)
    throw new Error(`Workflow step has no run block: ${name}`);

  const runLine = step[runIndex];
  if (runLine.trim() !== "run: |") {
    return runLine.replace(/^        run:\s*/, "");
  }

  return (
    step
      .slice(runIndex + 1)
      // YAML block scalars use ten spaces for the command body here: eight for
      // the step and two for the scalar content.
      .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
      .join("\n")
  );
}

function workflowStep(name: string): string[] {
  const lines = workflow.split("\n");
  const marker = `      - name: ${name}`;
  const start = lines.findIndex((line) => line === marker);
  if (start === -1) throw new Error(`Workflow step not found: ${name}`);

  const end = lines.findIndex(
    (line, index) =>
      index > start && (/^      - name: /.test(line) || /^  [^ \n]/.test(line)),
  );
  return lines.slice(start, end === -1 ? lines.length : end);
}

function workflowJob(name: string): string[] {
  const lines = workflow.split("\n");
  const marker = `  ${name}:`;
  const start = lines.findIndex((line) => line === marker);
  if (start === -1) throw new Error(`Workflow job not found: ${name}`);

  const end = lines.findIndex(
    (line, index) => index > start && /^  [^ \n]/.test(line),
  );
  return lines.slice(start, end === -1 ? lines.length : end);
}

function workflowJobStep(jobName: string, stepName: string): string[] {
  const lines = workflowJob(jobName);
  const start = lines.findIndex((line) => line === `      - name: ${stepName}`);
  if (start === -1) {
    throw new Error(`Workflow step not found in ${jobName}: ${stepName}`);
  }

  const end = lines.findIndex(
    (line, index) => index > start && /^      - name: /.test(line),
  );
  return lines.slice(start, end === -1 ? lines.length : end);
}

function playwrightCacheKeyTemplate(jobName: string): string {
  const keyLine = workflowJob(jobName).find((line) =>
    line.includes("key: playwright-browsers-"),
  );
  if (!keyLine) {
    throw new Error(
      `Workflow job has no Playwright browser cache key: ${jobName}`,
    );
  }

  return keyLine.trim().replace(/^key:\s*/, "");
}

function playwrightCacheKey(
  jobName: string,
  inputs: PlaywrightCacheInputs,
): string {
  return playwrightCacheKeyTemplate(jobName)
    .replaceAll("${{ runner.os }}", inputs.runnerOs)
    .replaceAll("${{ runner.arch }}", inputs.runnerArch)
    .replaceAll(
      "${{ steps.playwright.outputs.runner_image }}",
      inputs.runnerImage,
    )
    .replaceAll(
      "${{ steps.playwright.outputs.version }}",
      inputs.playwrightVersion,
    );
}

function workflowJobIf(jobName: string): string {
  const ifLine = workflowJob(jobName).find((line) =>
    line.trimStart().startsWith("if:"),
  );
  if (!ifLine) throw new Error(`Workflow job has no if condition: ${jobName}`);

  const match = ifLine.match(/if:\s+\$\{\{\s*(.*?)\s*\}\}/);
  if (!match) throw new Error(`Workflow job if condition is not an expression: ${jobName}`);
  return match[1];
}

function workflowJobNeeds(jobName: string): string[] {
  const lines = workflowJob(jobName);
  const needsIndex = lines.findIndex((line) => line.trimStart().startsWith("needs:"));
  if (needsIndex === -1) return [];

  const inline = lines[needsIndex].match(/needs:\s*(.+)$/)?.[1]?.trim();
  if (inline) return inline.replace(/^\[|\]$/g, "").split(",").map((name) => name.trim());

  const needs: string[] = [];
  for (const line of lines.slice(needsIndex + 1)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if ((line.match(/^    [A-Za-z0-9_-]+:/) ?? []).length > 0) break;
    const name = line.match(/^\s+-\s+([A-Za-z0-9_-]+)\s*$/)?.[1];
    if (name) needs.push(name);
  }
  return needs;
}

function evaluatesManualSelectorCondition(
  expression: string,
  scenario: ManualReleaseScenario,
  matrixRunner?: string,
  selectedPlatforms: readonly string[] = [],
): boolean {
  if (expression.includes("matrix.runner")) {
    if (scenario.eventName === "schedule") return true;
    if (scenario.runBrowserCacheRefreshCanary !== true) return false;
    return (
      matrixRunner === undefined || selectedPlatforms.includes(matrixRunner)
    );
  }
  if (expression.includes("always()")) return true;

  const supportedTerms = new Set([
    "github.event_name == 'schedule'",
    "github.event_name != 'schedule'",
    "inputs.run_provisioner_contract_check != true",
    "inputs.run_lease_age_monitor != true",
    "inputs.run_browser_cache_hit_check != true",
    "inputs.run_browser_cache_refresh_canary != true",
  ]);
  const alternatives = expression
    .split("||")
    .map((alternative) => alternative.trim());
  return alternatives.some((alternative) => {
    const terms = alternative.split("&&").map((term) => term.trim());
    return terms.every((term) => {
      if (term === "github.event_name == 'schedule'") {
        return scenario.eventName === "schedule";
      }
      if (term === "inputs.run_browser_cache_hit_check == true") {
        return scenario.runBrowserCacheHitCheck === true;
      }
      if (term === "inputs.run_browser_cache_refresh_canary == true") {
        return scenario.runBrowserCacheRefreshCanary === true;
      }
      if (supportedTerms.has(term)) {
        if (term === "github.event_name != 'schedule'") {
          return scenario.eventName !== "schedule";
        }
        if (term === "inputs.run_provisioner_contract_check != true") {
          return scenario.runProvisionerContractCheck !== true;
        }
        if (term === "inputs.run_browser_cache_hit_check != true") {
          return scenario.runBrowserCacheHitCheck !== true;
        }
        if (term === "inputs.run_browser_cache_refresh_canary != true") {
          return scenario.runBrowserCacheRefreshCanary !== true;
        }
        return scenario.runLeaseAgeMonitor !== true;
      }
      throw new Error(`Unsupported release-check job condition term: ${term}`);
    });
  });
}

function jobCanRun(
  jobName: string,
  scenario: ManualReleaseScenario,
  results: Readonly<Record<string, JobResult>>,
  matrixRunner?: string,
  selectedPlatforms: readonly string[] = [],
): boolean {
  const expression = workflowJobIf(jobName);
  if (
    !evaluatesManualSelectorCondition(
      expression,
      scenario,
      matrixRunner,
      selectedPlatforms,
    )
  ) {
    return false;
  }
  const requiredSuccessfulNeeds = [
    ...expression.matchAll(
      /needs\.([A-Za-z0-9_-]+)\.result\s*==\s*['"]success['"]/g,
    ),
  ].map((match) => match[1]);
  if (
    requiredSuccessfulNeeds.some(
      (dependency) => results[dependency] !== "success",
    )
  ) {
    return false;
  }
  if (expression.includes("always()")) return true;

  return workflowJobNeeds(jobName).every(
    (dependency) => results[dependency] === "success",
  );
}

function releaseCheckStepsReachable(
  scenario: ManualReleaseScenario,
  selectorResult: JobResult,
): string[] {
  const selectorCanRun = jobCanRun("selector-contract", scenario, {});
  const storageCanRun = jobCanRun("storage-recovery", scenario, {
    "selector-contract": selectorCanRun ? selectorResult : "skipped",
  });
  if (!storageCanRun) return [];

  return [
    "Provision commit-pinned Replit preview",
    "Install Chromium and Firefox",
    "Smoke-test Chromium and Firefox launches",
    "Run release-critical browser checks",
  ];
}

function resolvedReleaseCommit(
  scenario: ManualReleaseScenario,
  githubSha: string,
): string {
  return scenario.releaseCommit || githubSha;
}

const releaseTargetCases = [
  [
    "a missing release_commit",
    "",
    "a".repeat(40),
    true,
  ],
  [
    "a short release_commit",
    "a".repeat(39),
    "a".repeat(40),
    false,
  ],
  [
    "a non-hex release_commit",
    `${"a".repeat(39)}g`,
    "a".repeat(40),
    false,
  ],
] as const;

function instrumentNodeHeredoc(
  shellScript: string,
  instrumentation: string,
): string {
  const commandStart = shellScript.indexOf("node --input-type=module <<'NODE'");
  if (commandStart === -1) throw new Error("Node heredoc was not found.");

  const bodyStart = shellScript.indexOf("\n", commandStart) + 1;
  const terminator = shellScript.slice(bodyStart).match(/\n[ \t]*NODE(?:\n|$)/);
  const bodyEnd = terminator ? bodyStart + terminator.index! : -1;
  if (bodyStart === 0 || bodyEnd === -1) {
    throw new Error("Node heredoc body was not found.");
  }

  return [
    shellScript.slice(0, bodyStart),
    instrumentation,
    shellScript.slice(bodyStart, bodyEnd),
    shellScript.slice(bodyEnd),
  ].join("");
}

function runShell(
  script: string,
  cwd: string,
  environment: Record<string, string>,
): CommandResult {
  const result = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...environment },
    timeout: 15_000,
  });

  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function createFakeCommands(directory: string): string {
  const fakeBin = resolve(directory, "fake-bin");
  mkdirSync(fakeBin);

  writeFileSync(
    resolve(fakeBin, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
output=""
url="\${!#}"
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --output) output="$2"; shift 2 ;;
    *) shift ;;
  esac
done

if [[ "$url" == */api/healthz ]]; then
  if [[ "\${FAKE_HEALTH_STATUS}" == "200" ]]; then
    printf '{"status":"ok"}' > "$output"
    printf '200'
  else
    printf '{"status":"starting"}' > "$output"
    printf '503'
  fi
else
  printf 'fixture provisioner startup diagnostics\\nlease=fixture-lease\\n'
fi
`,
  );
  chmodSync(resolve(fakeBin, "curl"), 0o755);

  writeFileSync(
    resolve(fakeBin, "sleep"),
    `#!/usr/bin/env bash
exit 0
`,
  );
  chmodSync(resolve(fakeBin, "sleep"), 0o755);

  writeFileSync(
    resolve(fakeBin, "pnpm"),
    `#!/usr/bin/env bash
set -euo pipefail
mkdir -p test-results/auth playwright-report
printf 'browser console failure\\n' > test-results/auth/browser-console.log
printf 'playwright failure\\n' > playwright-report/index.html
exit 1
`,
  );
  chmodSync(resolve(fakeBin, "pnpm"), 0o755);

  return fakeBin;
}

function provisionerResponseInstrumentation(
  lease: unknown,
  requestPath?: string,
): string {
  const responseBody = JSON.stringify(JSON.stringify(lease));
  const capturedRequestPath = requestPath
    ? JSON.stringify(requestPath)
    : "undefined";

  return `globalThis.fetch = async (input, init) => {
  const request = {
    url: String(input),
    method: init?.method,
    headers: init?.headers,
    body: init?.body,
  };
  if (${capturedRequestPath}) {
    fs.writeFileSync(${capturedRequestPath}, JSON.stringify(request));
  }
  if (init?.method !== "POST" || String(input) !== "https://provisioner.replit.dev/v1/preview-leases") {
    throw new Error("Unexpected fixture provisioner request.");
  }
  return new Response(${responseBody}, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};`;
}

function provisionInstrumentation(scenario: Scenario, commit: string): string {
  const lease =
    scenario === "provisioning"
      ? {
          lease_id: "fixture-lease",
          commit_sha: "b".repeat(40),
          origin: "https://preview.replit.dev/",
          diagnostics_url:
            "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease",
        }
      : {
          lease_id: "fixture-lease",
          commit_sha: commit,
          origin: "https://preview.replit.dev/",
          diagnostics_url:
            "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease",
        };

  return provisionerResponseInstrumentation(lease);
}

function contractCheckInstrumentation(requestPath: string): string {
  return `import fs from "node:fs";
 const deleteStatuses = [204, 404];
 let deleteCount = 0;
 const requests = [];
 globalThis.fetch = async (input, init) => {
   requests.push({
     url: String(input),
     method: init?.method,
     headers: init?.headers,
   });
   if (init?.method === "POST" && String(input) === "https://provisioner.replit.dev/v1/preview-leases") {
     return new Response(${JSON.stringify(
       JSON.stringify({
         lease_id: "contract-check-lease",
         commit_sha: "a".repeat(40),
         origin: "https://contract-preview.replit.dev/",
       }),
     )}, {
       status: 200,
       headers: { "content-type": "application/json" },
     });
   }
   if (
     init?.method === "DELETE" &&
     String(input) === "https://provisioner.replit.dev/v1/preview-leases/contract-check-lease"
   ) {
     return new Response(null, {
       status: deleteStatuses[Math.min(deleteCount++, deleteStatuses.length - 1)],
     });
   }
   throw new Error("Unexpected contract-check request.");
 };
 process.on("exit", () => {
   fs.writeFileSync(${JSON.stringify(requestPath)}, JSON.stringify(requests));
 });
`;
}

function leaseAgeMonitorInstrumentation(
  leases: unknown[],
  requestPath: string,
  cleanupResponses: CleanupResponse | CleanupResponse[] = 204,
  cleanupRequestPath?: string,
  cleanupRequestCountPath?: string,
  responseBody = JSON.stringify({ leases }),
  responseStatus = 200,
  rejectLeaseListFetch: boolean | number = false,
  leaseListRequestCountPath?: string,
): string {
  const encodedResponseBody = JSON.stringify(responseBody);
  const responseStatuses = Array.isArray(cleanupResponses)
    ? cleanupResponses
    : [cleanupResponses];
  const leaseListFailureCount =
    typeof rejectLeaseListFetch === "number"
      ? rejectLeaseListFetch
      : rejectLeaseListFetch
        ? Number.MAX_SAFE_INTEGER
        : 0;
  return `import fs from "node:fs";
 const cleanupStatuses = ${JSON.stringify(responseStatuses)};
 let cleanupRequestCount = 0;
  let leaseListRequestCount = 0;
 const cleanupRequests = [];
 globalThis.setTimeout = (callback) => {
   callback();
   return 0;
 };
globalThis.fetch = async (input, init) => {
  const request = {
    url: String(input),
    method: init?.method,
    headers: init?.headers,
  };
  const url = new URL(String(input));
  if (
     init?.method === "GET" &&
     url.origin === "https://provisioner.replit.dev" &&
     url.pathname === "/v1/preview-leases" &&
     url.searchParams.get("purpose") === "vendor-watch-release-check"
  ) {
      leaseListRequestCount += 1;
     fs.writeFileSync(${JSON.stringify(requestPath)}, JSON.stringify(request));
      ${leaseListRequestCountPath ? `fs.writeFileSync(${JSON.stringify(leaseListRequestCountPath)}, String(leaseListRequestCount));` : ""}
       if (leaseListRequestCount <= ${leaseListFailureCount}) {
         throw new Error("fixture lease-list transport failure");
      }
     return new Response(${encodedResponseBody}, {
        status: ${responseStatus},
       headers: { "content-type": "application/json" },
     });
  }
   if (
     init?.method === "DELETE" &&
     url.origin === "https://provisioner.replit.dev" &&
     url.pathname.startsWith("/v1/preview-leases/")
   ) {
     cleanupRequestCount += 1;
     cleanupRequests.push(request);
     ${cleanupRequestPath ? `fs.writeFileSync(${JSON.stringify(cleanupRequestPath)}, JSON.stringify(cleanupRequests));` : ""}
     ${cleanupRequestCountPath ? `fs.writeFileSync(${JSON.stringify(cleanupRequestCountPath)}, String(cleanupRequestCount));` : ""}
     const responseStatus = cleanupStatuses[Math.min(cleanupRequestCount - 1, cleanupStatuses.length - 1)];
     if (responseStatus === "network") {
       throw new Error("fixture network failure");
     }
     return new Response(null, { status: responseStatus });
   }
   throw new Error("Unexpected lease-age monitor request.");
};`;
}

function cleanupInstrumentation(
  requestPath: string,
  responseStatuses: CleanupResponse | CleanupResponse[] = 204,
  requestCountPath?: string,
): string {
  const statuses = Array.isArray(responseStatuses)
    ? responseStatuses
    : [responseStatuses];
  return `import fs from "node:fs";
const responseStatuses = ${JSON.stringify(statuses)};
let requestCount = 0;
globalThis.setTimeout = (callback) => {
  callback();
  return 0;
};
globalThis.fetch = async (input, init) => {
  requestCount += 1;
  const request = {
    url: String(input),
    method: init?.method,
    headers: init?.headers,
  };
  if (init?.method !== "DELETE" || String(input) !== "https://provisioner.replit.dev/v1/preview-leases/fixture-lease") {
    throw new Error("Unexpected fixture cleanup request.");
  }
  fs.writeFileSync(${JSON.stringify(requestPath)}, JSON.stringify(request));
  ${requestCountPath ? `fs.writeFileSync(${JSON.stringify(requestCountPath)}, String(requestCount));` : ""}
  const responseStatus = responseStatuses[Math.min(requestCount - 1, responseStatuses.length - 1)];
  if (responseStatus === "network") {
    throw new Error("fixture network failure");
  }
  return new Response(null, { status: responseStatus });
};`;
}

function outputValues(path: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

function prepareEnvironment(
  directory: string,
  fakeBin: string,
): Record<string, string> {
  const runnerTemp = resolve(directory, "runner-temp");
  mkdirSync(runnerTemp);
  const outputPath = resolve(directory, "github-output");
  const envPath = resolve(directory, "github-env");
  const summaryPath = resolve(directory, "github-step-summary");
  const workflowScriptDirectory = resolve(directory, ".github/workflows");
  mkdirSync(workflowScriptDirectory, { recursive: true });
  writeFileSync(
    resolve(workflowScriptDirectory, "vendor-watch-cleanup-config.mjs"),
    readFileSync(cleanupConfigModulePath),
  );
  writeFileSync(outputPath, "");
  writeFileSync(envPath, "");
  writeFileSync(summaryPath, "");

  return {
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: outputPath,
    GITHUB_ENV: envPath,
    GITHUB_STEP_SUMMARY: summaryPath,
    RELEASE_COMMIT: "a".repeat(40),
    RELEASE_COMMIT_PATTERN: "^[0-9a-f]{40}$",
    PROVISIONER_URL: "https://provisioner.replit.dev/",
    PROVISIONER_TOKEN: "fixture-token",
    RUN_ID: "fixture-run",
    REPOSITORY: "fixture/repository",
    LEASE_PURPOSE: "vendor-watch-release-check",
    LEASE_TTL_SECONDS: "3600",
    PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS: "3",
    PREVIEW_LEASE_CLEANUP_RETRY_DELAY_MS: "5000",
    PREVIEW_URL: "https://preview.replit.dev/",
    PROVISIONER_LOG: resolve(
      runnerTemp,
      "vendor-watch-preview-provisioner.log",
    ),
    STARTUP_LOG: resolve(runnerTemp, "vendor-watch-preview-startup.log"),
    FAKE_HEALTH_STATUS: "503",
  };
}

function summaryContents(result: {
  environment: Record<string, string>;
}): string {
  return readFileSync(result.environment.GITHUB_STEP_SUMMARY, "utf8");
}

const fixturePreflightRunUrl =
  "https://github.com/fixture/repository/actions/runs/123";

function withFixturePreflightRunUrl(statusJson: string): string {
  try {
    const value: unknown = JSON.parse(statusJson);
    if (value === null || Array.isArray(value) || typeof value !== "object") {
      return statusJson;
    }

    const record = value as Record<string, unknown>;
    if (
      record.schema_version === 1 &&
      record.outcome === "blocked" &&
      record.reason === "platform_preflight" &&
      !("run_url" in record)
    ) {
      return JSON.stringify({ ...record, run_url: fixturePreflightRunUrl });
    }
  } catch {
    return statusJson;
  }
  return statusJson;
}

const unavailableBrowserCacheStatus = [
  "## Last successful Playwright browser-cache canary",
  "No successful browser-cache canary status is available yet.",
  "",
  "The release check will continue; run the scheduled or manual refresh canary to establish a runner-image-qualified baseline.",
  "",
  "Credentials, preview URLs, and raw workflow metadata are omitted from this status.",
  "",
].join("\n");

function runBrowserCacheStatusFixture({
  artifactResponse,
  statusJson = "",
  statusByArtifactId = {},
  preflightArtifactResponse = JSON.stringify({ artifacts: [] }),
  preflightArtifactResponses,
  preflightStatusJson = "",
  preflightStatusByArtifactId = {},
  olderPreflightStatusJson = "",
  preflightArtifactId = "987",
  olderPreflightArtifactId = "986",
  nowEpoch,
  dateFlavor = "gnu",
  artifactListStatuses = ["200"],
  artifactDownloadStatuses = ["200"],
  preflightArtifactListStatuses = ["200"],
  preflightArtifactDownloadStatuses = ["200"],
  unreadablePreflightArtifactIds = [],
  preflightFallbackRunResponses = ['{"workflow_runs":[]}'],
  preflightFallbackRunListStatuses = ["200"],
  preflightFallbackJobsByRunId = {},
  preflightFallbackJobsStatuses = ["200"],
  preflightFallbackLogsByJobId = {},
  preflightFallbackLogDownloadStatuses = ["200"],
  unreadablePreflightFallbackLogJobIds = [],
}: {
  artifactResponse: string;
  statusJson?: string;
  statusByArtifactId?: Record<string, string>;
  preflightArtifactResponse?: string;
  preflightArtifactResponses?: string[];
  preflightStatusJson?: string;
  preflightStatusByArtifactId?: Record<string, string>;
  olderPreflightStatusJson?: string;
  preflightArtifactId?: string;
  olderPreflightArtifactId?: string;
  nowEpoch?: number;
  dateFlavor?: "gnu" | "bsd";
  artifactListStatuses?: string[];
  artifactDownloadStatuses?: string[];
  preflightArtifactListStatuses?: string[];
  preflightArtifactDownloadStatuses?: string[];
  unreadablePreflightArtifactIds?: string[];
  preflightFallbackRunResponses?: string[];
  preflightFallbackRunListStatuses?: string[];
  preflightFallbackJobsByRunId?: Record<string, string>;
  preflightFallbackJobsStatuses?: string[];
  preflightFallbackLogsByJobId?: Record<string, string>;
  preflightFallbackLogDownloadStatuses?: string[];
  unreadablePreflightFallbackLogJobIds?: string[];
}): {
  status: number | null;
  output: string;
  summary: string;
  preflightArtifactListRequests: number;
  preflightFallbackRunPages: string[];
  preflightFallbackJobListRequests: number;
  preflightFallbackLogDownloads: number;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-browser-cache-status-"),
  );
  const statusDirectory = resolve(directory, "statuses");
  mkdirSync(statusDirectory);
  for (const [artifactId, status] of Object.entries(statusByArtifactId)) {
    if (!/^[0-9]+$/.test(artifactId)) {
      throw new Error(`Invalid fixture status artifact ID: ${artifactId}`);
    }
    writeFileSync(resolve(statusDirectory, `${artifactId}.json`), status);
  }
  const preflightStatusDirectory = resolve(directory, "preflight-statuses");
  mkdirSync(preflightStatusDirectory);
  const preflightArtifactResponseDirectory = resolve(
    directory,
    "preflight-artifact-responses",
  );
  mkdirSync(preflightArtifactResponseDirectory);
  const preflightFallbackRunsDirectory = resolve(
    directory,
    "preflight-fallback-runs",
  );
  mkdirSync(preflightFallbackRunsDirectory);
  const preflightFallbackJobsDirectory = resolve(
    directory,
    "preflight-fallback-jobs",
  );
  mkdirSync(preflightFallbackJobsDirectory);
  const preflightFallbackLogsDirectory = resolve(
    directory,
    "preflight-fallback-logs",
  );
  mkdirSync(preflightFallbackLogsDirectory);
  for (const [index, response] of preflightFallbackRunResponses.entries()) {
    writeFileSync(
      resolve(preflightFallbackRunsDirectory, `${index + 1}.json`),
      response,
    );
  }
  for (const [runId, response] of Object.entries(
    preflightFallbackJobsByRunId,
  )) {
    const pageKey = runId.match(/^([0-9]+):([1-9][0-9]*)$/);
    if (!/^[0-9]+$/.test(runId) && !pageKey) {
      throw new Error(`Invalid fixture fallback workflow run ID: ${runId}`);
    }
    writeFileSync(
      resolve(
        preflightFallbackJobsDirectory,
        pageKey ? `${pageKey[1]}-page-${pageKey[2]}.json` : `${runId}.json`,
      ),
      response,
    );
  }
  for (const [jobId, log] of Object.entries(preflightFallbackLogsByJobId)) {
    if (!/^[0-9]+$/.test(jobId)) {
      throw new Error(`Invalid fixture fallback job ID: ${jobId}`);
    }
    writeFileSync(resolve(preflightFallbackLogsDirectory, `${jobId}.txt`), log);
  }
  for (const [index, response] of (
    preflightArtifactResponses ?? [preflightArtifactResponse]
  ).entries()) {
    writeFileSync(
      resolve(preflightArtifactResponseDirectory, `${index + 1}.json`),
      response,
    );
  }
  for (const [artifactId, status] of Object.entries(
    preflightStatusByArtifactId,
  )) {
    if (!/^[0-9]+$/.test(artifactId)) {
      throw new Error(`Invalid fixture preflight artifact ID: ${artifactId}`);
    }
    writeFileSync(
      resolve(preflightStatusDirectory, `${artifactId}.json`),
      withFixturePreflightRunUrl(status),
    );
  }
  const fakeBin = createFakeCommands(directory);
  if (nowEpoch !== undefined) {
    writeFileSync(
      resolve(fakeBin, "date"),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == "-u +%s" ]]; then
  printf '%s' "$FIXED_NOW_EPOCH"
elif [[ "$DATE_FLAVOR" == "bsd" && "$*" == "-u --date="* ]]; then
  exit 1
elif [[ "$DATE_FLAVOR" == "bsd" && "$4" == "%Y-%m-%dT%H:%M:%SZ" ]]; then
  [[ "$5" == *Z ]] || exit 1
  exec /usr/bin/date -u --date="$5" +%s
elif [[ "$DATE_FLAVOR" == "bsd" && "$4" == "%Y-%m-%dT%H:%M:%S%z" ]]; then
  exec /usr/bin/date -u --date="$5" +%s
else
  exec /usr/bin/date "$@"
fi
`,
    );
    chmodSync(resolve(fakeBin, "date"), 0o755);
  }
  writeFileSync(
    resolve(fakeBin, "sleep"),
    `#!/usr/bin/env bash
set -euo pipefail
exit 0
`,
  );
  chmodSync(resolve(fakeBin, "sleep"), 0o755);
  writeFileSync(
    resolve(fakeBin, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
url=""
output=""
write_out=""
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --output) output="$2"; shift 2 ;;
    --write-out) write_out="$2"; shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done

count_file=""
if [[ "$url" == *"/actions/workflows/vendor-watch-release-check.yml/runs?"* ]]; then
  count_file="$FAKE_PREFLIGHT_FALLBACK_RUN_LIST_COUNT_FILE"
  statuses=()
  IFS=',' read -r -a statuses <<< "$FAKE_PREFLIGHT_FALLBACK_RUN_LIST_STATUSES"
  response_body='{"workflow_runs":[]}'
  response_page="\${url##*&page=}"
  printf '%s\\n' "$response_page" >> "$FAKE_PREFLIGHT_FALLBACK_RUN_PAGES_FILE"
  response_path="\${FAKE_PREFLIGHT_FALLBACK_RUNS_DIRECTORY}/\${response_page}.json"
  if [[ -f "$response_path" ]]; then
    response_body="$(cat "$response_path")"
  fi
elif [[ "$url" == *"/actions/runs/"*"/jobs?per_page=100&page="* ]]; then
  count_file="$FAKE_PREFLIGHT_FALLBACK_JOBS_COUNT_FILE"
  statuses=()
  IFS=',' read -r -a statuses <<< "$FAKE_PREFLIGHT_FALLBACK_JOBS_STATUSES"
  run_path="\${url#*/actions/runs/}"
  run_id="\${run_path%%/*}"
  response_page="\${url##*&page=}"
  response_body='{"jobs":[]}'
  response_path="\${FAKE_PREFLIGHT_FALLBACK_JOBS_DIRECTORY}/\${run_id}-page-\${response_page}.json"
  if [[ ! -f "$response_path" && "$response_page" == "1" ]]; then
    response_path="\${FAKE_PREFLIGHT_FALLBACK_JOBS_DIRECTORY}/\${run_id}.json"
  fi
  if [[ -f "$response_path" ]]; then
    response_body="$(cat "$response_path")"
  fi
elif [[ "$url" == */actions/jobs/*/logs ]]; then
  count_file="$FAKE_PREFLIGHT_FALLBACK_LOG_COUNT_FILE"
  statuses=()
  IFS=',' read -r -a statuses <<< "$FAKE_PREFLIGHT_FALLBACK_LOG_DOWNLOAD_STATUSES"
  job_id="\${url##*/actions/jobs/}"
  job_id="\${job_id%/logs}"
  response_body="preflight-fallback-log-\${job_id}"
elif [[ "$url" == *"/actions/artifacts?name=vendor-watch-browser-cache-canary-preflight-blocked&"* ]]; then
  count_file="$FAKE_PREFLIGHT_ARTIFACT_LIST_COUNT_FILE"
  statuses=()
  IFS=',' read -r -a statuses <<< "$FAKE_PREFLIGHT_ARTIFACT_LIST_STATUSES"
  response_body="\${FAKE_PREFLIGHT_ARTIFACT_RESPONSE}"
  response_page="\${url##*&page=}"
  response_path="\${FAKE_PREFLIGHT_ARTIFACT_RESPONSE_DIRECTORY}/\${response_page}.json"
  if [[ -f "$response_path" ]]; then
    response_body="$(cat "$response_path")"
  fi
elif [[ "$url" == */actions/artifacts?name=* ]]; then
  count_file="$FAKE_ARTIFACT_LIST_COUNT_FILE"
  statuses=()
  IFS=',' read -r -a statuses <<< "$FAKE_ARTIFACT_LIST_STATUSES"
  response_body="\${FAKE_ARTIFACT_RESPONSE}"
fi

if [[ -n "$count_file" ]]; then
  count=0
  if [[ -f "$count_file" ]]; then
    count="$(cat "$count_file")"
  fi
  count=$((count + 1))
  printf '%s' "$count" > "$count_file"
  status_index=$((count - 1))
  if (( status_index >= \${#statuses[@]} )); then
    status_index=$((\${#statuses[@]} - 1))
  fi
  response_status="\${statuses[$status_index]}"
  if [[ -n "$output" ]]; then
    printf '%s' "$response_body" > "$output"
  else
    printf '%s' "$response_body"
  fi
elif [[ "$url" == */actions/artifacts/*/zip ]]; then
  artifact_id="\${url##*/actions/artifacts/}"
  artifact_id="\${artifact_id%/zip}"
  if [[ ",\${FAKE_PREFLIGHT_ARTIFACT_IDS}," == *",\${artifact_id},"* ]]; then
    count_file="$FAKE_PREFLIGHT_ARTIFACT_DOWNLOAD_COUNT_FILE"
    statuses=()
    IFS=',' read -r -a statuses <<< "$FAKE_PREFLIGHT_ARTIFACT_DOWNLOAD_STATUSES"
  else
    count_file="$FAKE_ARTIFACT_DOWNLOAD_COUNT_FILE"
    statuses=()
    IFS=',' read -r -a statuses <<< "$FAKE_ARTIFACT_DOWNLOAD_STATUSES"
  fi
  count=0
  if [[ -f "$count_file" ]]; then
    count="$(cat "$count_file")"
  fi
  count=$((count + 1))
  printf '%s' "$count" > "$count_file"
  status_index=$((count - 1))
  if (( status_index >= \${#statuses[@]} )); then
    status_index=$((\${#statuses[@]} - 1))
  fi
  response_status="\${statuses[$status_index]}"
  if [[ ",\${FAKE_PREFLIGHT_ARTIFACT_IDS}," == *",\${artifact_id},"* ]]; then
    printf 'preflight-artifact-%s' "$artifact_id" > "$output"
  else
    printf 'status-artifact-%s' "$artifact_id" > "$output"
  fi
else
  echo "Unexpected fixture URL: $url" >&2
  exit 1
fi

if [[ -n "$write_out" ]]; then
  printf '%s' "$response_status"
fi
if [[ "$response_status" == "000" || "$response_status" == "network" ]]; then
  exit 7
fi
if [[ "$response_status" != 2* ]]; then
  exit 22
fi
`,
  );
  chmodSync(resolve(fakeBin, "curl"), 0o755);
  writeFileSync(
    resolve(fakeBin, "unzip"),
    `#!/usr/bin/env bash
set -euo pipefail
archive_contents="$(cat "$2")"
if [[ "$archive_contents" == preflight-artifact-* ]]; then
  artifact_id="\${archive_contents#preflight-artifact-}"
  if [[ ",$FAKE_UNREADABLE_PREFLIGHT_ARTIFACT_IDS," == *",\${artifact_id},"* ]]; then
    exit 9
  fi
  status_path="\${FAKE_PREFLIGHT_STATUS_DIRECTORY}/\${artifact_id}.json"
  if [[ -f "$status_path" ]]; then
    cat "$status_path"
  elif [[ "$artifact_id" == "\${FAKE_PREFLIGHT_ARTIFACT_ID}" ]]; then
    printf '%s' "\${FAKE_PREFLIGHT_STATUS_JSON}"
  else
    printf '%s' "\${FAKE_OLDER_PREFLIGHT_STATUS_JSON}"
  fi
elif [[ "$archive_contents" == status-artifact-* ]]; then
  artifact_id="\${archive_contents#status-artifact-}"
  status_path="\${FAKE_STATUS_DIRECTORY}/\${artifact_id}.json"
  if [[ -f "$status_path" ]]; then
    cat "$status_path"
  else
    printf '%s' "\${FAKE_STATUS_JSON}"
  fi
elif [[ "$archive_contents" == preflight-fallback-log-* ]]; then
  job_id="\${archive_contents#preflight-fallback-log-}"
  log_path="\${FAKE_PREFLIGHT_FALLBACK_LOGS_DIRECTORY}/\${job_id}.txt"
  if [[ ",$FAKE_UNREADABLE_PREFLIGHT_FALLBACK_LOG_JOB_IDS," == *",\${job_id},"* ]]; then
    if [[ -f "$log_path" ]]; then
      cat "$log_path"
    fi
    exit 9
  fi
  if [[ -f "$log_path" ]]; then
    cat "$log_path"
  fi
else
  printf '%s' "\${FAKE_STATUS_JSON}"
fi
`,
  );
  chmodSync(resolve(fakeBin, "unzip"), 0o755);

  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    GH_TOKEN: "fixture-token",
    GITHUB_API_URL: "https://api.github.com",
    GITHUB_REPOSITORY: "fixture/repository",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_WORKFLOW_FILE: "vendor-watch-release-check.yml",
    STATUS_ARTIFACT_NAME: "vendor-watch-browser-cache-canary-status",
    PREFLIGHT_ARTIFACT_NAME:
      "vendor-watch-browser-cache-canary-preflight-blocked",
    STATUS_MARKDOWN: resolve(
      directory,
      "runner-temp/vendor-watch-browser-cache-canary-status.md",
    ),
    PREFLIGHT_STATUS_MARKDOWN: resolve(
      directory,
      "runner-temp/vendor-watch-browser-cache-canary-preflight-blocked.md",
    ),
    FAKE_PREFLIGHT_STATUS_DIRECTORY: preflightStatusDirectory,
    FAKE_STATUS_DIRECTORY: statusDirectory,
    FAKE_ARTIFACT_RESPONSE: artifactResponse,
    FAKE_STATUS_JSON: statusJson,
    FAKE_PREFLIGHT_ARTIFACT_RESPONSE: preflightArtifactResponse,
    FAKE_PREFLIGHT_ARTIFACT_RESPONSE_DIRECTORY:
      preflightArtifactResponseDirectory,
    FAKE_PREFLIGHT_FALLBACK_RUNS_DIRECTORY:
      preflightFallbackRunsDirectory,
    FAKE_PREFLIGHT_FALLBACK_JOBS_DIRECTORY:
      preflightFallbackJobsDirectory,
    FAKE_PREFLIGHT_FALLBACK_LOGS_DIRECTORY:
      preflightFallbackLogsDirectory,
    FAKE_PREFLIGHT_STATUS_JSON: withFixturePreflightRunUrl(
      preflightStatusJson,
    ),
    FAKE_OLDER_PREFLIGHT_STATUS_JSON: withFixturePreflightRunUrl(
      olderPreflightStatusJson,
    ),
    FAKE_PREFLIGHT_ARTIFACT_ID: preflightArtifactId,
    FAKE_OLDER_PREFLIGHT_ARTIFACT_ID: olderPreflightArtifactId,
    FAKE_PREFLIGHT_ARTIFACT_IDS: [
      preflightArtifactId,
      olderPreflightArtifactId,
      ...Object.keys(preflightStatusByArtifactId),
      ...unreadablePreflightArtifactIds,
    ]
      .filter((artifactId, index, allIds) => allIds.indexOf(artifactId) === index)
      .join(","),
    FAKE_ARTIFACT_LIST_STATUSES: artifactListStatuses.join(","),
    FAKE_ARTIFACT_DOWNLOAD_STATUSES: artifactDownloadStatuses.join(","),
    FAKE_PREFLIGHT_ARTIFACT_LIST_STATUSES:
      preflightArtifactListStatuses.join(","),
    FAKE_PREFLIGHT_ARTIFACT_DOWNLOAD_STATUSES:
      preflightArtifactDownloadStatuses.join(","),
    FAKE_PREFLIGHT_FALLBACK_RUN_LIST_STATUSES:
      preflightFallbackRunListStatuses.join(","),
    FAKE_PREFLIGHT_FALLBACK_JOBS_STATUSES:
      preflightFallbackJobsStatuses.join(","),
    FAKE_PREFLIGHT_FALLBACK_LOG_DOWNLOAD_STATUSES:
      preflightFallbackLogDownloadStatuses.join(","),
    FAKE_UNREADABLE_PREFLIGHT_ARTIFACT_IDS:
      unreadablePreflightArtifactIds.join(","),
    FAKE_UNREADABLE_PREFLIGHT_FALLBACK_LOG_JOB_IDS:
      unreadablePreflightFallbackLogJobIds.join(","),
    FAKE_ARTIFACT_LIST_COUNT_FILE: resolve(directory, "artifact-list-count"),
    FAKE_PREFLIGHT_ARTIFACT_LIST_COUNT_FILE: resolve(
      directory,
      "preflight-artifact-list-count",
    ),
    FAKE_PREFLIGHT_FALLBACK_RUN_LIST_COUNT_FILE: resolve(
      directory,
      "preflight-fallback-run-list-count",
    ),
    FAKE_PREFLIGHT_FALLBACK_RUN_PAGES_FILE: resolve(
      directory,
      "preflight-fallback-run-pages",
    ),
    FAKE_PREFLIGHT_FALLBACK_JOBS_COUNT_FILE: resolve(
      directory,
      "preflight-fallback-jobs-count",
    ),
    FAKE_PREFLIGHT_FALLBACK_LOG_COUNT_FILE: resolve(
      directory,
      "preflight-fallback-log-count",
    ),
    FAKE_ARTIFACT_DOWNLOAD_COUNT_FILE: resolve(
      directory,
      "artifact-download-count",
    ),
    FAKE_PREFLIGHT_ARTIFACT_DOWNLOAD_COUNT_FILE: resolve(
      directory,
      "preflight-artifact-download-count",
    ),
    DATE_FLAVOR: dateFlavor,
    ...(nowEpoch === undefined ? {} : { FIXED_NOW_EPOCH: String(nowEpoch) }),
  };
  const result = runShell(
    stepRun("Show last successful browser-cache canary status"),
    directory,
    environment,
  );

  if (result.status !== 0) {
    throw new Error(
      `Browser-cache status fixture failed:\n${result.output}`,
    );
  }

  return {
    status: result.status,
    output: result.output,
    summary: summaryContents({ environment }),
    preflightArtifactListRequests: Number(
      readFileSync(environment.FAKE_PREFLIGHT_ARTIFACT_LIST_COUNT_FILE, "utf8"),
    ),
    preflightFallbackRunPages: existsSync(
      environment.FAKE_PREFLIGHT_FALLBACK_RUN_PAGES_FILE,
    )
      ? readFileSync(
          environment.FAKE_PREFLIGHT_FALLBACK_RUN_PAGES_FILE,
          "utf8",
        )
          .trim()
          .split(/\r?\n/)
      : [],
    preflightFallbackJobListRequests: existsSync(
      environment.FAKE_PREFLIGHT_FALLBACK_JOBS_COUNT_FILE,
    )
      ? Number(
          readFileSync(
            environment.FAKE_PREFLIGHT_FALLBACK_JOBS_COUNT_FILE,
            "utf8",
          ),
        )
      : 0,
    preflightFallbackLogDownloads: existsSync(
      environment.FAKE_PREFLIGHT_FALLBACK_LOG_COUNT_FILE,
    )
      ? Number(
          readFileSync(
            environment.FAKE_PREFLIGHT_FALLBACK_LOG_COUNT_FILE,
            "utf8",
          ),
        )
      : 0,
  };
}

function runCanaryNotificationFixture({
  statusJson,
  eventName = "schedule",
}: {
  statusJson?: string;
  eventName?: "schedule" | "workflow_dispatch";
}): CommandResult {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-canary-notification-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    GITHUB_EVENT_NAME: eventName,
    GITHUB_REPOSITORY: "fixture/repository",
    GITHUB_SERVER_URL: "https://github.com",
  };
  const statusPath = resolve(
    directory,
    "runner-temp/vendor-watch-browser-cache-canary-status.json",
  );
  if (statusJson !== undefined) {
    writeFileSync(statusPath, statusJson);
  }
  environment.STATUS_JSON = statusPath;

  if (eventName !== "schedule") {
    return { status: 0, output: "" };
  }
  return runShell(
    stepRun("Notify operators about failed canary platforms"),
    directory,
    environment,
  );
}

function runCanaryPublicationFailureFixture({
  statusJson,
  eventName = "schedule",
  publishOutcome = "failure",
}: {
  statusJson: string;
  eventName?: "schedule" | "workflow_dispatch";
  publishOutcome?: "success" | "failure";
}): CommandResult {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-canary-publication-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    STATUS_ARTIFACT: resolve(
      directory,
      "runner-temp/vendor-watch-browser-cache-canary-status.json",
    ),
  };
  writeFileSync(environment.STATUS_ARTIFACT, statusJson);

  if (eventName !== "schedule" || publishOutcome !== "failure") {
    return { status: 0, output: "" };
  }
  return runShell(
    stepRun("Warn when scheduled canary status publication fails"),
    directory,
    environment,
  );
}

function runFreshRunnerCacheSummary(cacheHit: "true" | "false"): string {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-fresh-runner-cache-summary-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    PLAYWRIGHT_CACHE_HIT: cacheHit,
    PLAYWRIGHT_VERSION: "1.55.0",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_IMAGE_OS: "ubuntu22",
    RUNNER_IMAGE_VERSION: "20260215.1",
  };
  const result = runShell(
    stepRun("Summarize fresh-runner Playwright browser cache"),
    directory,
    environment,
  );

  if (result.status !== 0) {
    throw new Error(
      `Fresh-runner cache summary fixture failed:\n${result.output}`,
    );
  }

  return summaryContents({ environment });
}

function runFreshRunnerCacheFailureSummary(stepName: string): string {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-fresh-runner-cache-failure-summary-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = prepareEnvironment(directory, fakeBin);
  const result = runShell(stepRun(stepName), directory, environment);

  if (result.status !== 0) {
    throw new Error(
      `Fresh-runner cache failure summary fixture failed:\n${result.output}`,
    );
  }

  return summaryContents({ environment });
}

function runEarlySetupCacheFailureSummary(
  checkoutOutcome: "success" | "failure",
  pnpmSetupOutcome: "success" | "failure" | "skipped",
  nodeSetupOutcome: "success" | "failure" | "skipped",
  workspaceDependenciesOutcome: "success" | "failure" | "skipped",
  stepName = "Summarize unavailable Playwright cache status after early setup failure",
): {
  summary: string;
  seedFailure?: {
    schema_version: number;
    runner_platform: string;
    reason: string;
  };
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-early-setup-cache-failure-summary-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    CHECKOUT_OUTCOME: checkoutOutcome,
    PNPM_SETUP_OUTCOME: pnpmSetupOutcome,
    NODE_SETUP_OUTCOME: nodeSetupOutcome,
    WORKSPACE_DEPENDENCIES_OUTCOME: workspaceDependenciesOutcome,
    PLAYWRIGHT_OUTCOME: "skipped",
    BROWSER_INSTALL_OUTCOME: "skipped",
    BROWSER_HOST_DEPENDENCIES_OUTCOME: "skipped",
    BROWSER_SMOKE_OUTCOME: "skipped",
    RUNNER_PLATFORM: "ubuntu-latest",
    CLERK_SECRET_KEY: "fixture-clerk-secret",
    DATABASE_URL: "postgres://fixture-database-secret",
    RUNNER_OS: "fixture-runner-os",
    RUNNER_ARCH: "fixture-runner-architecture",
    ImageOS: "fixture-runner-image-os",
    ImageVersion: "fixture-runner-image-version",
  };
  const result = runShell(stepRun(stepName), directory, environment);

  if (result.status !== 0) {
    throw new Error(
      `Early setup cache failure summary fixture failed:\n${result.output}`,
    );
  }

  const seedFailurePath = resolve(
    environment.RUNNER_TEMP,
    "vendor-watch-browser-cache-seed-failure/status.json",
  );
  return {
    summary: summaryContents({ environment }),
    ...(existsSync(seedFailurePath)
      ? {
          seedFailure: JSON.parse(
            readFileSync(seedFailurePath, "utf8"),
          ) as {
            schema_version: number;
            runner_platform: string;
            reason: string;
          },
        }
      : {}),
  };
}

function runPostStartupSeedFailureSummary(
  failureOutcome: "playwright" | "browser-install" | "browser-host-dependencies" | "browser-smoke",
): {
  summary: string;
  seedFailure: {
    schema_version: number;
    runner_platform: string;
    reason: string;
  };
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-post-startup-seed-failure-summary-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    CHECKOUT_OUTCOME: "success",
    PNPM_SETUP_OUTCOME: "success",
    NODE_SETUP_OUTCOME: "success",
    WORKSPACE_DEPENDENCIES_OUTCOME: "success",
    PLAYWRIGHT_OUTCOME: failureOutcome === "playwright" ? "failure" : "success",
    BROWSER_INSTALL_OUTCOME:
      failureOutcome === "browser-install" ? "failure" : "success",
    BROWSER_HOST_DEPENDENCIES_OUTCOME:
      failureOutcome === "browser-host-dependencies" ? "failure" : "success",
    BROWSER_SMOKE_OUTCOME:
      failureOutcome === "browser-smoke" ? "failure" : "success",
    RUNNER_PLATFORM: "ubuntu-latest",
    CLERK_SECRET_KEY: "fixture-clerk-secret",
    DATABASE_URL: "postgres://fixture-database-secret",
    RUNNER_OS: "fixture-runner-os",
    RUNNER_ARCH: "fixture-runner-architecture",
    ImageOS: "fixture-runner-image-os",
    ImageVersion: "fixture-runner-image-version",
  };
  const stepName =
    "Summarize unavailable Playwright cache status before browser-cache seeding";
  const result = runShell(stepRun(stepName), directory, environment);
  if (result.status !== 0) {
    throw new Error(
      `Post-startup seed failure summary fixture failed:\n${result.output}`,
    );
  }

  return {
    summary: summaryContents({ environment }),
    seedFailure: JSON.parse(
      readFileSync(
        resolve(
          environment.RUNNER_TEMP,
          "vendor-watch-browser-cache-seed-failure/status.json",
        ),
        "utf8",
      ),
    ) as {
      schema_version: number;
      runner_platform: string;
      reason: string;
    },
  };
}

function runFreshRunnerSetupFailureSummary(
  checkoutOutcome: "success" | "failure" | "skipped",
  pnpmSetupOutcome: "success" | "failure" | "skipped",
  nodeSetupOutcome: "success" | "failure" | "skipped",
  workspaceDependenciesOutcome: "success" | "failure" | "skipped",
): string {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-fresh-runner-setup-failure-summary-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    CHECKOUT_OUTCOME: checkoutOutcome,
    PNPM_SETUP_OUTCOME: pnpmSetupOutcome,
    NODE_SETUP_OUTCOME: nodeSetupOutcome,
    WORKSPACE_DEPENDENCIES_OUTCOME: workspaceDependenciesOutcome,
    CLERK_SECRET_KEY: "fixture-clerk-secret",
    DATABASE_URL: "postgres://fixture-database-secret",
    RUNNER_OS: "fixture-runner-os",
    RUNNER_ARCH: "fixture-runner-architecture",
    ImageOS: "fixture-runner-image-os",
    ImageVersion: "fixture-runner-image-version",
  };
  const stepName =
    "Summarize unavailable fresh-runner cache status after early setup failure";
  const result = runShell(stepRun(stepName), directory, environment);

  if (result.status !== 0) {
    throw new Error(
      `Fresh-runner setup failure summary fixture failed:\n${result.output}`,
    );
  }

  return summaryContents({ environment });
}

function runFreshRunnerBrowserSmokeFailure(): {
  smoke: CommandResult;
  summary: string;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-fresh-runner-browser-smoke-failure-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = prepareEnvironment(directory, fakeBin);
  const smoke = runShell(
    stepRun("Smoke-test restored Chromium and Firefox launches"),
    directory,
    environment,
  );
  const summaryStep = runShell(
    stepRun("Summarize restored browser launch failure"),
    directory,
    environment,
  );

  if (summaryStep.status !== 0) {
    throw new Error(
      `Fresh-runner browser smoke failure summary fixture failed:\n${summaryStep.output}`,
    );
  }

  return {
    smoke,
    summary: summaryContents({ environment }),
  };
}

function runFreshRunnerHostDependencyFailure(): {
  install: CommandResult;
  smoke: "skipped" | CommandResult;
  summary: string;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-fresh-runner-host-dependencies-failure-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = prepareEnvironment(directory, fakeBin);
  const install = runShell(
    stepRun("Install Playwright host dependencies for restored browsers"),
    directory,
    environment,
  );
  const summaryStep = runShell(
    stepRun("Summarize restored browser host dependency installation failure"),
    directory,
    environment,
  );

  if (summaryStep.status !== 0) {
    throw new Error(
      `Fresh-runner host dependency failure summary fixture failed:\n${summaryStep.output}`,
    );
  }

  const smoke =
    install.status === 0
      ? runShell(
          stepRun("Smoke-test restored Chromium and Firefox launches"),
          directory,
          environment,
        )
      : "skipped";

  return {
    install,
    smoke,
    summary: summaryContents({ environment }),
  };
}

function runFreshRunnerCacheMissPath(): {
  preflight: CommandResult;
  hostDependencies: "skipped" | CommandResult;
  smoke: "skipped" | CommandResult;
  summary: string;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-fresh-runner-cache-miss-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    PLAYWRIGHT_CACHE_HIT: "false",
    PLAYWRIGHT_VERSION: "1.55.0",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_IMAGE_OS: "ubuntu22",
    RUNNER_IMAGE_VERSION: "20260215.1",
  };
  const summaryStep = runShell(
    stepRun("Summarize fresh-runner Playwright browser cache"),
    directory,
    environment,
  );
  if (summaryStep.status !== 0) {
    throw new Error(
      `Fresh-runner cache-miss summary fixture failed:\n${summaryStep.output}`,
    );
  }

  const preflight = runShell(
    stepRun("Require a restored Playwright browser cache"),
    directory,
    environment,
  );
  const hostDependencies =
    preflight.status === 0
      ? runShell(
          stepRun("Install Playwright host dependencies for restored browsers"),
          directory,
          environment,
        )
      : "skipped";
  const smoke =
    hostDependencies !== "skipped" && hostDependencies.status === 0
      ? runShell(
          stepRun("Smoke-test restored Chromium and Firefox launches"),
          directory,
          environment,
        )
      : "skipped";

  return {
    preflight,
    hostDependencies,
    smoke,
    summary: summaryContents({ environment }),
  };
}

function runFreshRunnerCacheHitPath(): {
  preflight: "skipped";
  hostDependencies: CommandResult;
  smoke: CommandResult;
  summary: string;
  events: string[];
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-fresh-runner-cache-hit-"),
  );
  const fakeBin = createFakeCommands(directory);
  const eventsPath = resolve(directory, "browser-step-events");
  writeFileSync(
    resolve(fakeBin, "pnpm"),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\$*" == *"exec playwright install-deps chromium firefox"* ]]; then
  printf 'host-dependencies\\n' >> ${JSON.stringify(eventsPath)}
  exit 0
fi
if [[ "\$*" == *"run test:e2e:smoke-browsers"* ]]; then
  printf 'smoke\\n' >> ${JSON.stringify(eventsPath)}
  printf 'Chromium launch passed\\nFirefox launch passed\\n'
  exit 0
fi
echo "Unexpected pnpm fixture command: \$*" >&2
exit 1
`,
  );
  chmodSync(resolve(fakeBin, "pnpm"), 0o755);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    PLAYWRIGHT_CACHE_HIT: "true",
    PLAYWRIGHT_VERSION: "1.55.0",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_IMAGE_OS: "ubuntu22",
    RUNNER_IMAGE_VERSION: "20260215.1",
  };
  const summaryStep = runShell(
    stepRun("Summarize fresh-runner Playwright browser cache"),
    directory,
    environment,
  );
  if (summaryStep.status !== 0) {
    throw new Error(
      `Fresh-runner cache-hit summary fixture failed:\n${summaryStep.output}`,
    );
  }

  const preflight = "skipped";
  const hostDependencies = runShell(
    stepRun("Install Playwright host dependencies for restored browsers"),
    directory,
    environment,
  );
  const smoke =
    hostDependencies.status === 0
      ? runShell(
          stepRun("Smoke-test restored Chromium and Firefox launches"),
          directory,
          environment,
        )
      : {
          status: 1,
          output:
            "Smoke test was not reached because host-dependency setup failed.",
        };

  return {
    preflight,
    hostDependencies,
    smoke,
    summary: summaryContents({ environment }),
    events: readFileSync(eventsPath, "utf8").trim().split("\n").filter(Boolean),
  };
}

function runScenario(
  scenario: Scenario,
  cleanupResponse: CleanupResponse | CleanupResponse[] = 204,
): {
  directory: string;
  environment: Record<string, string>;
  provision: CommandResult;
  health?: CommandResult;
  browser?: CommandResult;
  cleanup: CommandResult;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-release-check-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = prepareEnvironment(directory, fakeBin);
  const initialization = runShell(
    stepRun("Initialize preview diagnostics"),
    directory,
    environment,
  );
  if (initialization.status !== 0) {
    throw new Error(
      `Workflow fixture initialization failed:\n${initialization.output}`,
    );
  }
  const provisionScript = instrumentNodeHeredoc(
    stepRun("Provision commit-pinned Replit preview"),
    provisionInstrumentation(scenario, environment.RELEASE_COMMIT),
  );
  const provision = runShell(provisionScript, directory, environment);
  const outputs = outputValues(environment.GITHUB_OUTPUT);

  let health: CommandResult | undefined;
  let browser: CommandResult | undefined;
  const nextEnvironment = {
    ...environment,
    PREVIEW_URL: outputs.origin ?? environment.PREVIEW_URL,
    LEASE_ID: outputs.lease_id ?? "",
    DIAGNOSTICS_URL: outputs.diagnostics_url ?? "",
    RECOVERY_CHECK_OUTCOME: scenario === "playwright" ? "failure" : "skipped",
  };

  if (provision.status === 0 && scenario !== "provisioning") {
    nextEnvironment.FAKE_HEALTH_STATUS = scenario === "health" ? "503" : "200";
    health = runShell(
      stepRun("Request and wait for Replit preview health"),
      directory,
      nextEnvironment,
    );
  }

  if (
    provision.status === 0 &&
    health?.status === 0 &&
    scenario === "playwright"
  ) {
    browser = runShell(
      stepRun("Run release-critical browser checks"),
      directory,
      nextEnvironment,
    );
  }

  const cleanupScript = instrumentNodeHeredoc(
    stepRun("Collect provisioner logs and release preview lease"),
    cleanupInstrumentation(
      resolve(directory, "lease-release-request.json"),
      cleanupResponse,
      resolve(directory, "lease-release-request-count.txt"),
    ),
  );
  const cleanup = runShell(cleanupScript, directory, nextEnvironment);

  return {
    directory,
    environment: nextEnvironment,
    provision,
    health,
    browser,
    cleanup,
  };
}

function runCleanupOnly(overrides: Record<string, string>): {
  directory: string;
  environment: Record<string, string>;
  cleanup: CommandResult;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-release-check-cleanup-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    LEASE_ID: "fixture-lease",
    ...overrides,
  };
  const cleanupScript = instrumentNodeHeredoc(
    stepRun("Collect provisioner logs and release preview lease"),
    cleanupInstrumentation(
      resolve(directory, "lease-release-request.json"),
      204,
      resolve(directory, "lease-release-request-count.txt"),
    ),
  );

  return {
    directory,
    environment,
    cleanup: runShell(cleanupScript, directory, environment),
  };
}

function runLeaseAgeMonitor(overrides: Record<string, string>): {
  directory: string;
  environment: Record<string, string>;
  monitor: CommandResult;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-lease-age-monitor-config-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    ...overrides,
  };
  const monitor = runShell(
    instrumentNodeHeredoc(
      stepRun("Release confirmed orphaned preview leases"),
      leaseAgeMonitorInstrumentation(
        [],
        resolve(directory, "lease-age-monitor-request.json"),
      ),
    ),
    directory,
    environment,
  );

  return { directory, environment, monitor };
}

function runCleanupConfigPreflight(overrides: Record<string, string>): {
  directory: string;
  environment: Record<string, string>;
  preflight: CommandResult;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-cleanup-config-preflight-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    ...overrides,
  };
  const preflight = runShell(
    stepRun("Validate scheduled cleanup configuration"),
    directory,
    environment,
  );

  return { directory, environment, preflight };
}

function runCanaryPlatformPreflight({
  eventName = "workflow_dispatch",
  platforms = "all",
}: {
  eventName?: "workflow_dispatch" | "workflow_call" | "schedule";
  platforms?: string;
} = {}): {
  directory: string;
  environment: Record<string, string>;
  preflight: CommandResult;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-canary-platform-preflight-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    EVENT_NAME: eventName,
    CANARY_PLATFORMS: platforms,
  };
  const preflight = runShell(
    stepRun("Validate browser-cache canary platform selection"),
    directory,
    environment,
  );

  return { directory, environment, preflight };
}

function runCanaryWorkflowTrigger({
  eventName,
  platforms,
}: {
  eventName: "workflow_dispatch" | "workflow_call";
  platforms: string;
}): {
  preflight: CommandResult;
  summary: string;
  matrixJobsStarted: string[];
  normalizedPlatforms: string[];
  seedPlatforms: string[];
  restorePlatforms: string[];
  statusPlatforms: string[];
} {
  const scenario: ManualReleaseScenario = {
    eventName,
    releaseCommit: "",
    runLeaseAgeMonitor: false,
    runProvisionerContractCheck: false,
    runBrowserCacheHitCheck: false,
    runBrowserCacheRefreshCanary: true,
    browserCacheRefreshCanaryPlatforms: platforms,
  };
  const result = runCanaryPlatformPreflight({ eventName, platforms });
  const preflightResult: JobResult =
    result.preflight.status === 0 ? "success" : "failure";
  const results: Record<string, JobResult> = {
    "browser-cache-refresh-platform-preflight": preflightResult,
  };
  const normalizedPlatforms = (
    outputValues(result.environment.GITHUB_OUTPUT).platforms ?? ""
  )
    .split(",")
    .filter(Boolean);
  const matrixPlatforms = [
    "ubuntu-latest",
    "windows-latest",
    "macos-latest",
  ];
  const seedPlatforms = matrixPlatforms.filter((runner) =>
    jobCanRun(
      "browser-cache-refresh-seed",
      scenario,
      results,
      runner,
      normalizedPlatforms,
    ),
  );
  results["browser-cache-refresh-seed"] =
    seedPlatforms.length > 0 ? "success" : "skipped";
  const restorePlatforms = matrixPlatforms.filter((runner) =>
    jobCanRun(
      "browser-cache-refresh-restore",
      scenario,
      results,
      runner,
      normalizedPlatforms,
    ),
  );

  return {
    preflight: result.preflight,
    summary: summaryContents(result),
    matrixJobsStarted: [
      ...(seedPlatforms.length > 0 ? ["browser-cache-refresh-seed"] : []),
      ...(restorePlatforms.length > 0 ? ["browser-cache-refresh-restore"] : []),
    ],
    normalizedPlatforms,
    seedPlatforms,
    restorePlatforms,
    statusPlatforms: normalizedPlatforms,
  };
}

function runCanaryStatusRecordFixture(
  platforms: string,
  {
    includeRunnerMetadata = true,
    runnerMetadata,
    seedFailures,
  }: {
    includeRunnerMetadata?: boolean;
    runnerMetadata?: Record<string, RunnerDimensionMetadata>;
    seedFailures?: Record<string, unknown>;
  } = {},
): {
  status: number | null;
  output: string;
  statusJson: string;
  record: {
    schema_version: number;
    retry_scope: string;
    requested_platforms: string[];
    canary_outcome: string;
    platforms: Array<{
      runner_platform: string;
      selected_for_retry: boolean;
      outcome: string;
      seed_outcome: string;
      restore_outcome: string;
      seed_failure_reason: string;
      seed_job_url: string;
      restore_job_url: string;
       playwright_version: string;
       runner_os: string;
       runner_arch: string;
       runner_image_os: string;
       runner_image_version: string;
    }>;
  };
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-canary-status-record-"),
  );
  const fakeBin = createFakeCommands(directory);
  const jobsPath = resolve(directory, "canary-jobs.json");
  const metadataDirectory = resolve(
    directory,
    "runner-temp/vendor-watch-browser-cache-runner-metadata",
  );
  const seedFailureDirectory = resolve(
    directory,
    "runner-temp/vendor-watch-browser-cache-seed-failures",
  );
  writeFileSync(
    jobsPath,
    JSON.stringify({
      jobs: [
        {
          name: "Seed Playwright cache after runner-image refresh (ubuntu-latest)",
          conclusion: "success",
          id: 101,
        },
        {
          name: "Restore Playwright cache after runner-image refresh (ubuntu-latest)",
          conclusion: "success",
          id: 102,
        },
        {
          name: "Seed Playwright cache after runner-image refresh (windows-latest)",
          conclusion: "failure",
          id: 201,
        },
        {
          name: "Restore Playwright cache after runner-image refresh (windows-latest)",
          conclusion: "failure",
          id: 202,
        },
        {
          name: "Seed Playwright cache after runner-image refresh (macos-latest)",
          conclusion: "failure",
          id: 301,
        },
        {
          name: "Restore Playwright cache after runner-image refresh (macos-latest)",
          conclusion: "failure",
          id: 302,
        },
      ],
    }),
  );
  writeFileSync(
    resolve(fakeBin, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
cat "$FAKE_CANARY_JOBS_PATH"
`,
  );
  chmodSync(resolve(fakeBin, "curl"), 0o755);

  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    FAKE_CANARY_JOBS_PATH: jobsPath,
    GH_TOKEN: "fixture-token",
    GITHUB_API_URL: "https://api.github.com",
    GITHUB_REPOSITORY: "fixture/repository",
    GITHUB_RUN_ID: "123",
    GITHUB_SERVER_URL: "https://github.com",
    CANARY_PLATFORMS: platforms,
    RUNNER_METADATA_DIR: metadataDirectory,
    SEED_FAILURE_DIR: seedFailureDirectory,
  };
  mkdirSync(metadataDirectory, { recursive: true });
  const metadataByPlatform = runnerMetadata ?? (includeRunnerMetadata
    ? {
        "ubuntu-latest": {
          playwright_version: "1.55.0",
          runner_os: "Linux",
          runner_arch: "X64",
          runner_image_os: "ubuntu22",
          runner_image_version: "20260215.1",
        },
      }
    : {});
  for (const [runnerPlatform, metadata] of Object.entries(
    metadataByPlatform,
  )) {
    writeFileSync(
      resolve(metadataDirectory, `${runnerPlatform}.json`),
      JSON.stringify({
        runner_platform: runnerPlatform,
        ...metadata,
      }),
    );
  }
  for (const [runnerPlatform, reason] of Object.entries(
    seedFailures ?? {},
  )) {
    const artifactDirectory = resolve(
      seedFailureDirectory,
      `vendor-watch-browser-cache-canary-seed-failure-${runnerPlatform}`,
    );
    mkdirSync(artifactDirectory, { recursive: true });
    writeFileSync(
      resolve(artifactDirectory, "status.json"),
      JSON.stringify({
        schema_version: 1,
        runner_platform: runnerPlatform,
        reason,
      }),
    );
  }
  const result = runShell(
    stepRun("Record browser-cache canary status"),
    directory,
    environment,
  );
  const statusPath = resolve(
    environment.RUNNER_TEMP,
    "vendor-watch-browser-cache-canary-status.json",
  );
  const statusJson = readFileSync(statusPath, "utf8");

  return {
    ...result,
    statusJson,
    record: JSON.parse(statusJson) as {
      schema_version: number;
      retry_scope: string;
      requested_platforms: string[];
      canary_outcome: string;
      platforms: Array<{
        runner_platform: string;
        selected_for_retry: boolean;
        outcome: string;
        seed_outcome: string;
        restore_outcome: string;
        seed_failure_reason: string;
        seed_job_url: string;
        restore_job_url: string;
        playwright_version: string;
        runner_os: string;
        runner_arch: string;
        runner_image_os: string;
        runner_image_version: string;
      }>;
    },
  };
}

function expectCleanupRequest(result: { directory: string }): void {
  const request = JSON.parse(
    readFileSync(
      resolve(result.directory, "lease-release-request.json"),
      "utf8",
    ),
  ) as {
    url: string;
    method: string;
    headers: Record<string, string>;
  };

  expect(request).toEqual({
    url: "https://provisioner.replit.dev/v1/preview-leases/fixture-lease",
    method: "DELETE",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer fixture-token",
    },
  });
}

function runProvisionResponse(
  lease: unknown,
  releaseCommit = "a".repeat(40),
): {
  directory: string;
  environment: Record<string, string>;
  provision: CommandResult;
  outputs: Record<string, string>;
} {
  const directory = mkdtempSync(
    resolve(tmpdir(), "vendor-watch-provisioner-contract-"),
  );
  const fakeBin = createFakeCommands(directory);
  const environment = {
    ...prepareEnvironment(directory, fakeBin),
    RELEASE_COMMIT: releaseCommit,
  };
  const initialization = runShell(
    stepRun("Initialize preview diagnostics"),
    directory,
    environment,
  );
  if (initialization.status !== 0) {
    throw new Error(
      `Workflow fixture initialization failed:\n${initialization.output}`,
    );
  }

  const provision = runShell(
    instrumentNodeHeredoc(
      stepRun("Provision commit-pinned Replit preview"),
      provisionerResponseInstrumentation(
        lease,
        resolve(directory, "provisioner-request.json"),
      ),
    ),
    directory,
    environment,
  );

  return {
    directory,
    environment,
    provision,
    outputs: outputValues(environment.GITHUB_OUTPUT),
  };
}

describe("Vendor Watch release-check workflow", () => {
  it("runs focused sign-in, admin-boundary, admin-lifecycle, and storage-recovery browser checks", () => {
    const browserStep = stepRun("Run release-critical browser checks");
    const storageJob = workflowJob("storage-recovery").join("\n");
    const packageJson = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    const releaseCommand = packageJson.scripts["test:e2e:release-check"];

    expect(browserStep).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:release-check",
    );
    expect(releaseCommand).toContain("VENDOR_WATCH_REAL_CLERK_E2E=1");
    expect(releaseCommand).toContain("--project=chromium");
    expect(releaseCommand).toContain("--project=firefox-storage-recovery");
    expect(releaseCommand).toContain(
      '-g "@release-critical|browser storage is restricted|shared timezone and admin dates synchronized across open sessions and visibility-only restores"',
    );

    const installStepPosition = storageJob.indexOf(
      "      - name: Install Chromium and Firefox",
    );
    const smokeStepPosition = storageJob.indexOf(
      "      - name: Smoke-test Chromium and Firefox launches",
    );
    const provisionStepPosition = storageJob.indexOf(
      "      - name: Provision commit-pinned Replit preview",
    );
    expect(installStepPosition).toBeGreaterThanOrEqual(0);
    expect(smokeStepPosition).toBeGreaterThan(installStepPosition);
    expect(provisionStepPosition).toBeGreaterThan(smokeStepPosition);
    expect(storageJob).toContain(
      "if: steps.playwright-cache.outputs.cache-hit == 'true'",
    );
    expect(storageJob).toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright install-deps chromium firefox",
    );
    expect(stepRun("Smoke-test Chromium and Firefox launches")).toContain(
      "test:e2e:smoke-browsers",
    );
  });

  it("explains when Chromium and Firefox cache status is unavailable", () => {
    const versionFailure = workflowStep(
      "Summarize unavailable Playwright cache status after version-resolution failure",
    ).join("\n");
    const cacheRestoreFailure = workflowStep(
      "Summarize unavailable Playwright cache status after cache-restoration failure",
    ).join("\n");

    expect(versionFailure).toContain(
      "if: ${{ always() && steps.playwright.outcome == 'failure' }}",
    );
    expect(versionFailure).toContain(
      "Cache status unavailable: Playwright version resolution failed.",
    );
    expect(cacheRestoreFailure).toContain(
      "if: ${{ always() && steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'failure' }}",
    );
    expect(cacheRestoreFailure).toContain(
      "Cache status unavailable: Playwright browser cache restoration failed.",
    );

    for (const summary of [versionFailure, cacheRestoreFailure]) {
      expect(summary).toContain(
        "A cache hit or miss could not be determined.",
      );
      expect(summary).toContain(
        "Credentials and raw runner metadata are omitted from this summary.",
      );
      expect(summary).not.toMatch(
        /(?:secrets\.|CLERK_SECRET_KEY|DATABASE_URL|PROVISIONER_TOKEN|VENDOR_WATCH_|PREVIEW_URL|PLAYWRIGHT_VERSION|RUNNER_(?:OS|ARCH|IMAGE))/,
      );
    }
  });

  it("keeps the fresh-runner cache-hit browser check opt-in and credential-free", () => {
    const cacheJob = workflowJob("browser-cache-hit").join("\n");
    const cacheScenario: ManualReleaseScenario = {
      eventName: "workflow_dispatch",
      releaseCommit: "",
      runLeaseAgeMonitor: false,
      runProvisionerContractCheck: false,
      runBrowserCacheHitCheck: true,
    };

    expect(workflow).toContain("run_browser_cache_hit_check:");
    expect(cacheJob).toContain(
      "if: ${{ inputs.run_browser_cache_hit_check == true }}",
    );
    expect(cacheJob).toContain("actions/cache/restore@");
    expect(cacheJob).toContain(
      "if: ${{ steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'success' && steps.playwright-cache.outputs.cache-hit != 'true' }}",
    );
    expect(cacheJob).toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright install-deps chromium firefox",
    );
    expect(cacheJob).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:smoke-browsers",
    );
    expect(cacheJob).toContain(
      'echo "runner_image_os=${ImageOS:-unknown}" >> "$GITHUB_OUTPUT"',
    );
    expect(cacheJob).toContain(
      'echo "runner_image_version=${ImageVersion:-unknown}" >> "$GITHUB_OUTPUT"',
    );
    expect(cacheJob).toContain(
      "RUNNER_IMAGE_OS: ${{ steps.playwright.outputs.runner_image_os }}",
    );
    expect(cacheJob).toContain(
      "RUNNER_IMAGE_VERSION: ${{ steps.playwright.outputs.runner_image_version }}",
    );
    expect(cacheJob).toContain(
      'echo "Cache miss: the opt-in check stops instead of downloading browsers."',
    );
    expect(cacheJob).toContain(
      'printf -- "- Playwright version: \\`%s\\`\\n" "$PLAYWRIGHT_VERSION"',
    );
    expect(cacheJob).toContain(
      'printf -- "- Runner image OS: \\`%s\\`\\n" "$RUNNER_IMAGE_OS"',
    );
    expect(cacheJob).toContain(
      'printf -- "- Runner image version: \\`%s\\`\\n" "$RUNNER_IMAGE_VERSION"',
    );
    expect(cacheJob).toContain(
      "Summarize Playwright version-resolution failure",
    );
    expect(cacheJob).toContain("Summarize Playwright cache-restore failure");
    expect(cacheJob).toContain(
      "if: ${{ always() && steps.playwright.outcome == 'failure' }}",
    );
    expect(cacheJob).toContain(
      "if: ${{ always() && steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'failure' }}",
    );
    expect(cacheJob).toContain(
      "Cache check unavailable: Playwright version resolution failed.",
    );
    expect(cacheJob).toContain(
      "Cache check unavailable: Playwright browser cache restore failed.",
    );
    expect(cacheJob).toContain(
      "The fresh-runner cache could not be checked, so no cache hit or miss was determined.",
    );
    expect(cacheJob).toMatch(
      /if \[\[ "\$PLAYWRIGHT_CACHE_HIT" == "true" \]\]; then[\s\S]*?else[\s\S]*?Cache key components:/,
    );
    expect(cacheJob).not.toContain('printf -- "- Runner image:');
    expect(cacheJob).not.toMatch(
      /(?:CLERK|DATABASE|PROVISIONER|VENDOR_WATCH_(?:E2E|ALLOWED|ADMIN))/,
    );
    expect(cacheJob).not.toContain("test:e2e:release-check");
    expect(jobCanRun("browser-cache-hit", cacheScenario, {})).toBe(true);
    expect(jobCanRun("selector-contract", cacheScenario, {})).toBe(false);
    expect(jobCanRun("storage-recovery", cacheScenario, {})).toBe(false);
  });

  it("runs a credential-free seed and fresh-runner restore canary after image refreshes", () => {
    const seedJob = workflowJob("browser-cache-refresh-seed").join("\n");
    const restoreJob = workflowJob("browser-cache-refresh-restore").join("\n");
    const statusJob = workflowJob("browser-cache-refresh-status").join("\n");
    const platformPreflightJob = workflowJob(
      "browser-cache-refresh-platform-preflight",
    ).join("\n");
    const canaryScenario: ManualReleaseScenario = {
      eventName: "workflow_dispatch",
      releaseCommit: "",
      runLeaseAgeMonitor: false,
      runProvisionerContractCheck: false,
      runBrowserCacheHitCheck: false,
      runBrowserCacheRefreshCanary: true,
    };

    expect(workflow).toContain("run_browser_cache_refresh_canary:");
    expect(workflow).toContain("browser_cache_refresh_canary_platforms:");
    expect(workflow).toContain("default: all");
    expect(platformPreflightJob).toContain(
      "Accepted runner labels: ${acceptedPlatformList}.",
    );
    expect(platformPreflightJob).toContain(
      "The submitted platform selection is omitted from this summary.",
    );
    expect(seedJob).toContain(
      "needs: browser-cache-refresh-platform-preflight",
    );
    expect(restoreJob).toContain(
      "- browser-cache-refresh-platform-preflight",
    );
    expect(statusJob).toContain(
      "- browser-cache-refresh-platform-preflight",
    );
    expect(seedJob).toContain(
      "contains(format(',{0},', needs.browser-cache-refresh-platform-preflight.outputs.platforms), format(',{0},', matrix.runner))",
    );
    expect(restoreJob).toContain(
      "contains(format(',{0},', needs.browser-cache-refresh-platform-preflight.outputs.platforms), format(',{0},', matrix.runner))",
    );
    expect(seedJob).toContain(
      "needs.browser-cache-refresh-platform-preflight.result == 'success'",
    );
    for (const [job, expectedName] of [
      [
        seedJob,
        "name: Seed Playwright cache after runner-image refresh (${{ matrix.runner }})",
      ],
      [
        restoreJob,
        "name: Restore Playwright cache after runner-image refresh (${{ matrix.runner }})",
      ],
    ] as const) {
      expect(job).toContain("fail-fast: false");
      expect(job).toContain(expectedName);
      expect(job).toContain("runs-on: ${{ matrix.runner }}");
      expect(job).toContain("          - ubuntu-latest");
      expect(job).toContain("          - windows-latest");
      expect(job).toContain("          - macos-latest");
      expect(job).toContain(
        'echo "cache_path=$cache_path" >> "$GITHUB_OUTPUT"',
      );
      expect(job).toContain("path: ${{ steps.playwright.outputs.cache_path }}");
      expect(job).toContain("Runner platform: \\`${RUNNER_PLATFORM}\\`");
    }
    expect(seedJob).toContain(
      'if [[ "${RUNNER_OS:-unknown}" == "Linux" ]]; then',
    );
    expect(seedJob).toContain(
      "install_command=(pnpm --filter @workspace/vendor-watch exec playwright install --with-deps chromium firefox)",
    );
    expect(seedJob).toContain(
      "install_command=(pnpm --filter @workspace/vendor-watch exec playwright install chromium firefox)",
    );
    expect(seedJob).toContain(
      'if [[ "${RUNNER_OS:-unknown}" != "Linux" ]]; then',
    );
    expect(restoreJob).toContain(
      'if [[ "${RUNNER_OS:-unknown}" != "Linux" ]]; then',
    );
    expect(statusJob).toContain(
      "if: ${{ always() && needs.browser-cache-refresh-platform-preflight.result == 'success'",
    );
    expect(statusJob).toContain('--argjson jobs "$jobs_json"');
    expect(statusJob).toContain("runner_platform: $platform");
    expect(statusJob).toContain(
      "seed_job_url: (if $selected_for_retry then job_url($seed) else \"\" end)",
    );
    expect(statusJob).toContain(
      "restore_job_url: (if $selected_for_retry then job_url($restore) else \"\" end)",
    );
    expect(restoreJob).toContain(
      "if: ${{ always() && needs.browser-cache-refresh-platform-preflight.result == 'success'",
    );
    expect(restoreJob).toContain("- browser-cache-refresh-seed");
    expect(seedJob).toContain("uses: actions/cache/restore@");
    expect(seedJob).toContain("uses: actions/cache/save@");
    expect(seedJob).not.toContain("uses: actions/cache@");
    expect(restoreJob).toContain("uses: actions/cache/restore@");
    expect(seedJob).toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright install --with-deps chromium firefox",
    );
    expect(seedJob).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:smoke-browsers",
    );
    expect(restoreJob).toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright install-deps chromium firefox",
    );
    expect(restoreJob).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:smoke-browsers",
    );
    expect(restoreJob).toContain(
      "The cache key includes the hosted runner image identity and Playwright version",
    );
    expect(seedJob).toContain("Failure phase: cache seed.");
    expect(restoreJob).toContain("id: require-cache");
    expect(restoreJob).toContain(
      "steps.require-cache.outcome == 'failure'",
    );
    expect(restoreJob).toContain("Failure phase: fresh-runner restore.");
    expect(seedJob).not.toMatch(
      /(?:CLERK|DATABASE|PROVISIONER|VENDOR_WATCH_(?:E2E|ALLOWED|ADMIN))/,
    );
    expect(restoreJob).not.toMatch(
      /(?:CLERK|DATABASE|PROVISIONER|VENDOR_WATCH_(?:E2E|ALLOWED|ADMIN))/,
    );
    expect(seedJob).not.toContain("test:e2e:release-check");
    expect(restoreJob).not.toContain("test:e2e:release-check");
    expect(playwrightCacheKeyTemplate("browser-cache-refresh-seed")).toBe(
      playwrightCacheKeyTemplate("browser-cache-refresh-restore"),
    );
    expect(playwrightCacheKeyTemplate("browser-cache-refresh-seed")).toBe(
      playwrightCacheKeyTemplate("storage-recovery"),
    );
    expect(
      jobCanRun("browser-cache-refresh-seed", canaryScenario, {
        "browser-cache-refresh-platform-preflight": "success",
      }),
    ).toBe(true);
    expect(
      jobCanRun("browser-cache-refresh-restore", canaryScenario, {
        "browser-cache-refresh-seed": "failure",
      "browser-cache-refresh-platform-preflight": "success",
      }),
    ).toBe(true);
    expect(
      jobCanRun("browser-cache-refresh-restore", canaryScenario, {
        "browser-cache-refresh-seed": "success",
      "browser-cache-refresh-platform-preflight": "success",
      }),
    ).toBe(true);
    expect(restoreJob).toContain("          - ubuntu-latest");
    expect(restoreJob).toContain("          - windows-latest");
    expect(restoreJob).toContain("          - macos-latest");
    expect(jobCanRun("selector-contract", canaryScenario, {})).toBe(false);
    expect(jobCanRun("storage-recovery", canaryScenario, {})).toBe(false);
  });

  it("keeps schema 3 through 6 on the shared runner-dimension redaction renderer", () => {
    const guidance =
      "Keep schema 3 through 6 on the shared runner_dimension_jq redaction prelude in .github/workflows/vendor-watch-release-check.yml.";
    const sharedPreludeStart = workflow.indexOf(
      "              local runner_dimension_jq\n",
    );
    const schema4Start = workflow.indexOf(
      '              if [[ "$schema_version" == "4" || "$schema_version" == "5" || "$schema_version" == "6" ]]; then',
      sharedPreludeStart,
    );
    const schema3Start = workflow.indexOf(
      '              elif [[ "$schema_version" == "3" ]]; then',
      schema4Start,
    );
    const schema2Start = workflow.indexOf(
      '              elif [[ "$schema_version" == "2" ]]; then',
      schema3Start,
    );

    expect(sharedPreludeStart, guidance).toBeGreaterThanOrEqual(0);
    expect(schema4Start, guidance).toBeGreaterThan(sharedPreludeStart);
    expect(schema3Start, guidance).toBeGreaterThan(schema4Start);
    expect(schema2Start, guidance).toBeGreaterThan(schema3Start);

    const sharedPrelude = workflow.slice(sharedPreludeStart, schema4Start);
    const schema4Branch = workflow.slice(schema4Start, schema3Start);
    const schema3Branch = workflow.slice(schema3Start, schema2Start);
    const sharedRendererInvocation = 'jq -r "$runner_dimension_jq"\'';

    expect(
      (workflow.match(/local runner_dimension_jq/g) ?? []).length,
      guidance,
    ).toBe(1);
    expect(sharedPrelude, guidance).toContain("def has_runner_dimension:");
    expect(sharedPrelude, guidance).toContain("def runner_dimension_values:");
    expect(sharedPrelude, guidance).toContain("def runner_dimension_lines:");

    for (const branch of [schema4Branch, schema3Branch]) {
      expect(branch, guidance).toContain(sharedRendererInvocation);
      expect((branch.match(/\bjq -r\b/g) ?? []).length, guidance).toBe(1);
      expect(branch, guidance).not.toContain("def runner_dimension_values:");
      expect(branch, guidance).not.toMatch(
        /\.(?:playwright_version|runner_os|runner_arch|runner_image_os|runner_image_version)\b/,
      );
    }
  });

  it.each([
    ["an unknown runner label", "linux-secret"],
    ["a duplicate runner label", "ubuntu-latest,ubuntu-latest"],
    ["an empty runner selection", "ubuntu-latest,"],
    ["a whitespace-only runner selection", "   "],
  ])("rejects %s before canary matrix jobs start", (_description, platforms) => {
    const result = runCanaryPlatformPreflight({ platforms });
    const summary = summaryContents(result);

    expect(result.preflight.status).not.toBe(0);
    expect(result.preflight.output).toContain(
      "Invalid browser-cache canary platform selection",
    );
    expect(summary).toContain(
      "## Browser-cache canary platform selection failed",
    );
    expect(summary).toContain(
      "Accepted runner labels: `ubuntu-latest`, `windows-latest`, `macos-latest`.",
    );
    if (platforms.trim()) {
      expect(summary).not.toContain(platforms.trim());
    }
    expect(summary).not.toContain("github.workflow");
    expect(outputValues(result.environment.GITHUB_OUTPUT)).toEqual({});
  });

  it.each([
    ["workflow_dispatch", "an unknown runner label", "linux-secret"],
    [
      "workflow_dispatch",
      "a duplicate runner label",
      "ubuntu-latest,ubuntu-latest",
    ],
    ["workflow_dispatch", "an empty runner selection", "ubuntu-latest,"],
    ["workflow_call", "an unknown runner label", "linux-secret"],
    [
      "workflow_call",
      "a duplicate runner label",
      "ubuntu-latest,ubuntu-latest",
    ],
    ["workflow_call", "an empty runner selection", "ubuntu-latest,"],
  ] as const)(
    "%s rejects %s through the trigger before any canary matrix job starts",
    (eventName, _description, platforms) => {
      expect(workflow).toContain(`${eventName}:`);
      expect(workflow).toContain("browser_cache_refresh_canary_platforms:");
      for (const jobName of [
        "browser-cache-refresh-seed",
        "browser-cache-refresh-restore",
      ]) {
        expect(workflowJobNeeds(jobName)).toContain(
          "browser-cache-refresh-platform-preflight",
        );
        expect(workflowJobIf(jobName)).toContain(
          "needs.browser-cache-refresh-platform-preflight.result == 'success'",
        );
      }

      const result = runCanaryWorkflowTrigger({ eventName, platforms });

      expect(result.preflight.status).not.toBe(0);
      expect(result.preflight.output).toContain(
        "Invalid browser-cache canary platform selection",
      );
      expect(result.matrixJobsStarted).toEqual([]);
      expect(result.summary).toContain(
        "## Browser-cache canary platform selection failed",
      );
      expect(result.summary).toContain(
        "Accepted runner labels: `ubuntu-latest`, `windows-latest`, `macos-latest`.",
      );
      expect(result.summary).not.toContain(platforms);
      expect(result.summary).not.toMatch(
        /(?:github\.(?:workflow|run_id|repository|server_url|event_name)|vendor-watch-release-check|fixture\/repository)/i,
      );
    },
  );

  it("records unrequested hosted runners as skipped without affecting targeted success", () => {
    const result = runCanaryStatusRecordFixture("ubuntu-latest");
    const platforms = Object.fromEntries(
      result.record.platforms.map((platform) => [
        platform.runner_platform,
        platform,
      ]),
    );

    expect(result.status).toBe(0);
    expect(result.record).toMatchObject({
      schema_version: 6,
      retry_scope: "targeted",
      requested_platforms: ["ubuntu-latest"],
      canary_outcome: "success",
    });
    expect(result.record.platforms.map(({ runner_platform }) => runner_platform)).toEqual([
      "ubuntu-latest",
      "windows-latest",
      "macos-latest",
    ]);
    expect(platforms["ubuntu-latest"]).toMatchObject({
      selected_for_retry: true,
      outcome: "success",
      seed_outcome: "success",
      restore_outcome: "success",
      seed_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/101",
      restore_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/102",
    });
    for (const runner of ["windows-latest", "macos-latest"]) {
      expect(platforms[runner]).toMatchObject({
        selected_for_retry: false,
        outcome: "skipped",
        seed_outcome: "skipped",
        restore_outcome: "skipped",
        seed_job_url: "",
        restore_job_url: "",
      });
    }
  });

  it.each([
    "checkout",
    "pnpm_setup",
    "node_setup",
    "workspace_dependencies",
    "cache_key_resolution",
    "browser_installation",
    "host_dependency_installation",
    "browser_smoke_test",
  ])("records the allowlisted %s seed failure", (reason) => {
    const result = runCanaryStatusRecordFixture("windows-latest", {
      seedFailures: { "windows-latest": reason },
    });
    const platforms = Object.fromEntries(
      result.record.platforms.map((platform) => [
        platform.runner_platform,
        platform,
      ]),
    );

    expect(result.status).toBe(0);
    expect(result.record.schema_version).toBe(6);
    expect(platforms["windows-latest"]).toMatchObject({
      selected_for_retry: true,
      outcome: "failure",
      seed_failure_reason: reason,
    });
    expect(platforms["ubuntu-latest"].seed_failure_reason).toBe("");
    expect(platforms["macos-latest"].seed_failure_reason).toBe("");
  });

  it("drops unrecognized seed failure text instead of persisting it", () => {
    const unsafeReason =
      "setup failed at https://preview.replit.dev/?token=fixture-token";
    const result = runCanaryStatusRecordFixture("windows-latest", {
      seedFailures: { "windows-latest": unsafeReason },
    });
    const windows = result.record.platforms.find(
      ({ runner_platform }) => runner_platform === "windows-latest",
    );

    expect(result.status).toBe(0);
    expect(windows?.seed_failure_reason).toBe("");
    expect(JSON.stringify(result.record)).not.toContain(unsafeReason);
    expect(JSON.stringify(result.record)).not.toContain("fixture-token");
    expect(JSON.stringify(result.record)).not.toContain("preview.replit.dev");
  });

  it("keeps a requested runner successful with valid job links when dimensions are unavailable", () => {
    const result = runCanaryStatusRecordFixture("ubuntu-latest", {
      includeRunnerMetadata: false,
    });
    const ubuntu = result.record.platforms.find(
      ({ runner_platform }) => runner_platform === "ubuntu-latest",
    );

    expect(result.status).toBe(0);
    expect(ubuntu).toMatchObject({
      selected_for_retry: true,
      outcome: "success",
      seed_outcome: "success",
      restore_outcome: "success",
      seed_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/101",
      restore_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/102",
    });
    expect(ubuntu).toMatchObject({
      runner_platform: "ubuntu-latest",
    });
    expect(ubuntu).not.toBeUndefined();
  });

  it("isolates partial schema-4 metadata across requested runners", () => {
    const recordResult = runCanaryStatusRecordFixture(
      "ubuntu-latest,windows-latest",
      {
        runnerMetadata: {
          "ubuntu-latest": {
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_image_os: "ubuntu22",
          },
          "windows-latest": {
            runner_os: "Windows",
            runner_arch: "X64",
            runner_image_version: "20260215.1",
          },
        },
      },
    );
    const platforms = Object.fromEntries(
      recordResult.record.platforms.map((platform) => [
        platform.runner_platform,
        platform,
      ]),
    );

    expect(recordResult.status).toBe(0);
    expect(recordResult.record).toMatchObject({
      schema_version: 6,
      retry_scope: "targeted",
      requested_platforms: ["ubuntu-latest", "windows-latest"],
      canary_outcome: "failure",
    });
    expect(platforms["ubuntu-latest"]).toMatchObject({
      selected_for_retry: true,
      outcome: "success",
      playwright_version: "1.55.0",
      runner_os: "Linux",
      runner_arch: "unknown",
      runner_image_os: "ubuntu22",
      runner_image_version: "unknown",
      seed_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/101",
      restore_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/102",
    });
    expect(platforms["windows-latest"]).toMatchObject({
      selected_for_retry: true,
      outcome: "failure",
      playwright_version: "unknown",
      runner_os: "Windows",
      runner_arch: "X64",
      runner_image_os: "unknown",
      runner_image_version: "20260215.1",
      seed_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/201",
      restore_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/202",
    });
    expect(platforms["macos-latest"]).toMatchObject({
      selected_for_retry: false,
      outcome: "skipped",
      playwright_version: "unknown",
      runner_os: "unknown",
      runner_arch: "unknown",
      runner_image_os: "unknown",
      runner_image_version: "unknown",
      seed_job_url: "",
      restore_job_url: "",
    });

    const summaryResult = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 735, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify(recordResult.record),
    });
    expect(summaryResult.status).toBe(0);
    const ubuntuSectionStart = summaryResult.summary.indexOf(
      "- `ubuntu-latest`: requested; success",
    );
    const windowsSectionStart = summaryResult.summary.indexOf(
      "- `windows-latest`: requested; failure",
    );
    const macosSectionStart = summaryResult.summary.indexOf(
      "- `macos-latest`: not requested; skipped",
    );
    expect(ubuntuSectionStart).toBeGreaterThanOrEqual(0);
    expect(windowsSectionStart).toBeGreaterThan(ubuntuSectionStart);
    expect(macosSectionStart).toBeGreaterThan(windowsSectionStart);

    const ubuntuSection = summaryResult.summary.slice(
      ubuntuSectionStart,
      windowsSectionStart,
    );
    const windowsSection = summaryResult.summary.slice(
      windowsSectionStart,
      macosSectionStart,
    );
    expect(ubuntuSection).toContain("- Playwright version: `1.55.0`");
    expect(ubuntuSection).toContain("- Runner OS: `Linux`");
    expect(ubuntuSection).toContain(
      "- Runner architecture: unavailable (the runner metadata field was not recorded.)",
    );
    expect(ubuntuSection).toContain("- Runner image OS: `ubuntu22`");
    expect(ubuntuSection).toContain(
      "- Runner image version: unavailable (the runner metadata field was not recorded.)",
    );
    expect(ubuntuSection).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/101",
    );
    expect(ubuntuSection).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/102",
    );
    expect(ubuntuSection).not.toContain("Windows");
    expect(ubuntuSection).not.toContain("20260215.1");

    expect(windowsSection).toContain(
      "- Playwright version: unavailable (the runner metadata field was not recorded.)",
    );
    expect(windowsSection).toContain("- Runner OS: `Windows`");
    expect(windowsSection).toContain("- Runner architecture: `X64`");
    expect(windowsSection).toContain(
      "- Runner image OS: unavailable (the runner metadata field was not recorded.)",
    );
    expect(windowsSection).toContain("- Runner image version: `20260215.1`");
    expect(windowsSection).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/201",
    );
    expect(windowsSection).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/202",
    );
    expect(windowsSection).not.toContain("1.55.0");
    expect(windowsSection).not.toContain("Linux");
    expect(windowsSection).not.toContain("ubuntu22");
    expect(summaryResult.summary).toContain(
      "- `macos-latest`: not requested; skipped",
    );
  });

  it.each([
    [
      "non-string",
      "runner_os",
      { raw: "fixture-runner-object" },
      "fixture-runner-object",
    ],
    ["empty", "runner_arch", "", null],
    ["placeholder", "runner_image_os", "unknown", null],
    ["placeholder", "runner_image_version", "N/A", "N/A"],
    [
      "unsafe",
      "playwright_version",
      "https://fixture.example/runner?password=fixture-password",
      "fixture-password",
    ],
  ] as const)(
    "normalizes %s downloaded runner metadata at the schema-5 publication boundary",
    (_fixtureName, malformedField, malformedValue, rawValue) => {
      const result = runCanaryStatusRecordFixture("ubuntu-latest", {
        runnerMetadata: {
          "ubuntu-latest": {
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "X64",
            runner_image_os: "ubuntu22",
            runner_image_version: "20260215.1",
            [malformedField]: malformedValue,
          },
        },
      });
      const ubuntu = result.record.platforms.find(
        ({ runner_platform }) => runner_platform === "ubuntu-latest",
      );

      expect(result.status).toBe(0);
      expect(result.record).toMatchObject({
        schema_version: 6,
        retry_scope: "targeted",
        requested_platforms: ["ubuntu-latest"],
        canary_outcome: "success",
      });
      expect(ubuntu).toMatchObject({
        selected_for_retry: true,
        outcome: "success",
        playwright_version:
          malformedField === "playwright_version" ? "unknown" : "1.55.0",
        runner_os: malformedField === "runner_os" ? "unknown" : "Linux",
        runner_arch: malformedField === "runner_arch" ? "unknown" : "X64",
        runner_image_os:
          malformedField === "runner_image_os" ? "unknown" : "ubuntu22",
        runner_image_version:
          malformedField === "runner_image_version"
            ? "unknown"
            : "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/101",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/102",
      });
      if (rawValue !== null) {
        expect(JSON.stringify(result.record)).not.toContain(rawValue);
      }
    },
  );

  it.each([
    ["workflow_dispatch", "ubuntu-latest", ["ubuntu-latest"]],
    [
      "workflow_dispatch",
      "ubuntu-latest, macos-latest",
      ["ubuntu-latest", "macos-latest"],
    ],
    ["workflow_call", "windows-latest", ["windows-latest"]],
    [
      "workflow_call",
      "windows-latest, macos-latest",
      ["windows-latest", "macos-latest"],
    ],
  ] as const)(
    "%s starts only the requested runner platforms for a valid targeted selection",
    (eventName, platforms, expectedPlatforms) => {
      const result = runCanaryWorkflowTrigger({ eventName, platforms });
      const statusJob = workflowJob("browser-cache-refresh-status").join("\n");

      expect(result.preflight.status).toBe(0);
      expect(result.normalizedPlatforms).toEqual(expectedPlatforms);
      expect(result.seedPlatforms).toEqual(expectedPlatforms);
      expect(result.restorePlatforms).toEqual(expectedPlatforms);
      expect(result.statusPlatforms).toEqual(expectedPlatforms);
      expect(result.matrixJobsStarted).toEqual([
        "browser-cache-refresh-seed",
        "browser-cache-refresh-restore",
      ]);
      expect(statusJob).toContain(
        "CANARY_PLATFORMS: ${{ needs.browser-cache-refresh-platform-preflight.outputs.platforms }}",
      );

      for (const jobName of [
        "browser-cache-refresh-seed",
        "browser-cache-refresh-restore",
      ]) {
        const job = workflowJob(jobName).join("\n");
        expect(job).toContain(
          "contains(format(',{0},', needs.browser-cache-refresh-platform-preflight.outputs.platforms), format(',{0},', matrix.runner))",
        );
      }
    },
  );

  it.each([
    ["all platforms", "all", "ubuntu-latest,windows-latest,macos-latest"],
    [
      "a targeted workflow-dispatch selection",
      "ubuntu-latest, macos-latest",
      "ubuntu-latest,macos-latest",
    ],
    [
      "a targeted reusable-workflow selection",
      "windows-latest",
      "windows-latest",
    ],
  ])(
    "normalizes %s without changing the selected runners",
    (_description, platforms, expected) => {
      const result = runCanaryPlatformPreflight({
        eventName:
          platforms === "windows-latest"
            ? "workflow_call"
            : "workflow_dispatch",
        platforms,
      });

      expect(result.preflight.status).toBe(0);
      expect(outputValues(result.environment.GITHUB_OUTPUT)).toEqual({
        platforms: expected,
      });
      expect(summaryContents(result)).toBe("");
    },
  );

  it("keeps scheduled canaries on the all-platform selection", () => {
    const result = runCanaryPlatformPreflight({
      eventName: "schedule",
      platforms: "linux-secret",
    });

    expect(result.preflight.status).toBe(0);
    expect(outputValues(result.environment.GITHUB_OUTPUT)).toEqual({
      platforms: "ubuntu-latest,windows-latest,macos-latest",
    });
  });

  it("runs the browser-cache canary on the scheduled cadence without preview credentials", () => {
    const seedJob = workflowJob("browser-cache-refresh-seed").join("\n");
    const restoreJob = workflowJob("browser-cache-refresh-restore").join("\n");
    const scheduledScenario: ManualReleaseScenario = {
      eventName: "schedule",
      releaseCommit: "",
      runLeaseAgeMonitor: false,
      runProvisionerContractCheck: false,
      runBrowserCacheHitCheck: false,
      runBrowserCacheRefreshCanary: false,
    };

    expect(workflow).toContain(
      "# The 15-minute cadence also runs the credential-free browser-cache refresh",
    );
    expect(workflow).toContain('cron: "*/15 * * * *"');
    expect(
      jobCanRun("browser-cache-refresh-seed", scheduledScenario, {
        "browser-cache-refresh-platform-preflight": "success",
      }),
    ).toBe(true);
    expect(
      jobCanRun("browser-cache-refresh-restore", scheduledScenario, {
        "browser-cache-refresh-seed": "success",
        "browser-cache-refresh-platform-preflight": "success",
      }),
    ).toBe(true);
    expect(jobCanRun("selector-contract", scheduledScenario, {})).toBe(false);
    expect(jobCanRun("storage-recovery", scheduledScenario, {})).toBe(false);
    expect(jobCanRun("browser-cache-hit", scheduledScenario, {})).toBe(false);

    for (const job of [seedJob, restoreJob]) {
      expect(job).not.toContain("secrets.");
      expect(job).not.toMatch(
        /(?:CLERK|DATABASE|PROVISIONER|VENDOR_WATCH_(?:E2E|ALLOWED|ADMIN))/,
      );
      expect(job).not.toContain("/v1/preview-leases");
      expect(job).not.toContain("Provision commit-pinned Replit preview");
    }
  });

  it("warns scheduled operators when preflight blocks canary status collection", () => {
    const warningJobName = "browser-cache-refresh-preflight-warning";
    const warningJob = workflowJob(warningJobName).join("\n");
    const warningStepName =
      "Warn when scheduled canary preflight blocks status collection";
    const warningStep = workflowJobStep(warningJobName, warningStepName).join(
      "\n",
    );
    const recordStepName = "Record safe preflight-blocked canary attempt";
    const recordStep = workflowJobStep(warningJobName, recordStepName).join(
      "\n",
    );
    const publishStep = workflowJobStep(
      warningJobName,
      "Publish preflight-blocked canary attempt",
    ).join("\n");
    const publishFailureWarningName =
      "Warn when scheduled preflight record publication fails";
    const fallbackStepName = "Preserve blocked preflight record in the run log";
    const fallbackStep = workflowJobStep(
      warningJobName,
      fallbackStepName,
    ).join("\n");
    const publishFailureWarningStep = workflowJobStep(
      warningJobName,
      publishFailureWarningName,
    ).join("\n");
    const statusJob = workflowJob("browser-cache-refresh-status").join("\n");
    const scenario: ManualReleaseScenario = {
      eventName: "schedule",
      releaseCommit: "",
      runLeaseAgeMonitor: false,
      runProvisionerContractCheck: false,
      runBrowserCacheHitCheck: false,
      runBrowserCacheRefreshCanary: false,
    };
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-canary-preflight-warning-"),
    );
    const summaryPath = resolve(directory, "step-summary.md");
    writeFileSync(summaryPath, "");
    const environment = {
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_REPOSITORY: "fixture/repository",
      GITHUB_RUN_ID: "123",
      GITHUB_SERVER_URL: "https://github.com",
      CANARY_PLATFORMS: "untrusted-platform-input",
      ARTIFACT_CONTENTS: "untrusted-artifact-content",
      RUNNER_TEMP: directory,
      GITHUB_TOKEN: "fixture-token",
      PREFLIGHT_STATUS_JSON: resolve(
        directory,
        "vendor-watch-browser-cache-canary-preflight-blocked/status.json",
      ),
    };

    expect(workflowJobNeeds(warningJobName)).toEqual([
      "browser-cache-refresh-platform-preflight",
    ]);
    expect(warningJob).toContain(
      "if: ${{ always() && github.event_name == 'schedule' && needs.browser-cache-refresh-platform-preflight.result == 'failure' }}",
    );
    expect(recordStep).toContain("schema_version: 1");
    expect(recordStep).toContain('outcome: "blocked"');
    expect(recordStep).toContain('reason: "platform_preflight"');
    expect(recordStep).toContain("--arg run_url");
    expect(recordStep).toContain(
      "GITHUB_RUN_ID: ${{ github.run_id }}",
    );
    expect(recordStep).not.toContain("CANARY_PLATFORMS");
    expect(recordStep).not.toContain("ARTIFACT_CONTENTS");
    expect(publishStep).toContain(
      "name: vendor-watch-browser-cache-canary-preflight-blocked",
    );
    expect(publishStep).toContain("id: publish-preflight-blocked");
    expect(publishStep).toContain("retention-days: 30");
    expect(fallbackStep).toContain(
      "if: ${{ always() && steps.publish-preflight-blocked.outcome == 'failure' }}",
    );
    expect(fallbackStep).toContain(
      "VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1",
    );
    expect(fallbackStep).not.toContain("secrets.");
    expect(fallbackStep).not.toContain("GITHUB_TOKEN");
    expect(fallbackStep).not.toContain("ARTIFACT_CONTENTS");
    expect(fallbackStep).not.toContain("RUNNER_TEMP");
    expect(publishFailureWarningStep).toContain(
      "if: ${{ always() && steps.publish-preflight-blocked.outcome == 'failure' }}",
    );
    expect(statusJob).toContain(
      "needs.browser-cache-refresh-platform-preflight.result == 'success'",
    );
    expect(
      jobCanRun("browser-cache-refresh-status", scenario, {
        "browser-cache-refresh-platform-preflight": "failure",
      }),
    ).toBe(false);

    const warning = runShell(stepRun(warningStepName), directory, environment);
    const emittedWarning =
      "Platform preflight failed, so scheduled browser-cache canary status collection did not run.";
    const output = `${warning.output}\n${summaryContents({ environment })}`;

    expect(warning.status, warning.output).toBe(0);
    expect(warning.output).toContain(
      `::warning title=Scheduled browser-cache canary status unavailable::${emittedWarning}`,
    );
    expect(summaryContents({ environment })).toContain(
      `## Scheduled browser-cache canary status unavailable\n\n${emittedWarning}`,
    );
    expect(output).not.toContain("untrusted-platform-input");
    expect(output).not.toContain("untrusted-artifact-content");
    expect(output).not.toContain(directory);
    expect(warningStep).not.toContain("CANARY_PLATFORMS");
    expect(warningStep).not.toContain("ARTIFACT_CONTENTS");

    const publishFailureWarning = runShell(
      stepRun(publishFailureWarningName),
      directory,
      environment,
    );
    const publicationFailureMessage =
      "The blocked preflight artifact could not be uploaded; later status summaries will check the validated workflow-log fallback.";
    const publicationFailureOutput = `${publishFailureWarning.output}\n${summaryContents({ environment })}`;

    expect(publishFailureWarning.status, publishFailureWarning.output).toBe(0);
    expect(publishFailureWarning.output).toContain(
      `::warning title=Scheduled browser-cache canary preflight record publication failed::${publicationFailureMessage}`,
    );
    expect(summaryContents({ environment })).toContain(
      `## Scheduled browser-cache canary preflight record publication failed\n\n${publicationFailureMessage}`,
    );
    expect(publicationFailureOutput).not.toContain("untrusted-platform-input");
    expect(publicationFailureOutput).not.toContain(
      "untrusted-artifact-content",
    );
    expect(publicationFailureOutput).not.toContain(directory);
    expect(publishFailureWarningStep).not.toContain("CANARY_PLATFORMS");
    expect(publishFailureWarningStep).not.toContain("ARTIFACT_CONTENTS");

    const record = runShell(stepRun(recordStepName), directory, environment);
    const recordPath = resolve(
      directory,
      "vendor-watch-browser-cache-canary-preflight-blocked/status.json",
    );
    const recordJson = readFileSync(recordPath, "utf8");
    const recordData = JSON.parse(recordJson);

    expect(record.status, record.output).toBe(0);
    expect(recordData).toEqual({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: expect.stringMatching(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
      ),
      run_url: "https://github.com/fixture/repository/actions/runs/123",
    });
    expect(recordJson).not.toContain("untrusted-platform-input");
    expect(recordJson).not.toContain("untrusted-artifact-content");
    expect(recordJson).not.toContain(directory);

    const fallback = runShell(
      stepRun(fallbackStepName),
      directory,
      environment,
    );
    const fallbackOutput = fallback.output;
    expect(fallback.status, fallback.output).toBe(0);
    expect(fallbackOutput).toContain(
      `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(recordData)}`,
    );
    expect(fallbackOutput).not.toContain("untrusted-platform-input");
    expect(fallbackOutput).not.toContain("untrusted-artifact-content");
    expect(fallbackOutput).not.toContain("fixture-token");
    expect(fallbackOutput).not.toContain(directory);
  });

  it("publishes a safe last-success status and shows it before release checks", () => {
    const seedJob = workflowJob("browser-cache-refresh-seed").join("\n");
    const restoreJob = workflowJob("browser-cache-refresh-restore").join("\n");
    const statusJob = workflowJob("browser-cache-refresh-status").join("\n");
    const notificationStep = workflowStep(
      "Notify operators about failed canary platforms",
    ).join("\n");
    const releaseJob = workflowJob("storage-recovery").join("\n");
    const statusStep = workflowStep(
      "Show last successful browser-cache canary status",
    ).join("\n");
    const statusStepPosition = releaseJob.indexOf(
      "      - name: Show last successful browser-cache canary status",
    );
    const cacheKeyStepPosition = releaseJob.indexOf(
      "      - name: Resolve Playwright browser cache key",
    );

    expect(restoreJob).toContain(
      "      - name: Summarize browser cache restore failure",
    );
    expect(statusJob).toContain(
      "      - name: Record browser-cache canary status",
    );
    expect(statusJob).toContain(
      "      - name: Notify operators about failed canary platforms",
    );
    expect(notificationStep).toContain(
      "if: ${{ always() && github.event_name == 'schedule' }}",
    );
    expect(notificationStep).toContain("Scheduled browser-cache canary status unavailable");
    expect(notificationStep).toContain("could not be recorded or was unusable.");
    expect(notificationStep).toContain("safe_job_url");
    expect(notificationStep).toContain(".selected_for_retry == true");
    expect(notificationStep).toContain("outcome == \"failure\"");
    expect(notificationStep).toContain("outcome == \"skipped\"");
    expect(notificationStep).toContain("seed_failure_summary");
    expect(notificationStep).toContain(
      "source checkout failed before Playwright cache resolution",
    );
    expect(notificationStep).toContain("::error");
    expect(notificationStep).toContain("::warning");
    expect(statusJob).toContain("schema_version: 6");
    expect(statusJob).toContain("requested_platforms: $selected");
    expect(statusJob).toContain("selected_for_retry: $selected_for_retry");
    expect(statusJob).toContain("retry_scope: (if ($selected | length)");
    expect(statusJob).toContain('outcome: "success"');
    expect(statusJob).toContain("canary_outcome");
    expect(statusJob).toContain("runner_platform");
    expect(statusJob).toContain("playwright_version");
    expect(statusJob).toContain("runner_image_os");
    expect(statusJob).toContain("runner_image_version");
    expect(statusJob).toContain("seed_job_url");
    expect(statusJob).toContain("restore_job_url");
    expect(statusJob).toContain("seed_failure_reason: (if $selected_for_retry");
    expect(statusJob).toContain("seed_failure_reason($platform)");
    expect(statusJob).toContain("vendor-watch-browser-cache-canary-seed-failure-*");
    expect(statusJob).toContain(
      "      - name: Download browser-cache seed failures",
    );
    expect(seedJob).toContain("      - name: Publish safe browser-cache seed failure");
    expect(restoreJob).toContain(
      "      - name: Record browser-cache runner dimensions",
    );
    expect(restoreJob).toContain(
      "      - name: Publish browser-cache runner dimensions",
    );
    expect(restoreJob).toContain(
      "name: vendor-watch-browser-cache-canary-runner-metadata-${{ matrix.runner }}",
    );
    expect(statusJob).toContain(
      "      - name: Publish browser-cache canary status",
    );
    const publishStatusStep = workflowStep(
      "Publish browser-cache canary status",
    ).join("\n");
    const publishFailureWarningStep = workflowStep(
      "Warn when scheduled canary status publication fails",
    ).join("\n");
    expect(publishStatusStep).toContain("id: publish-canary-status");
    expect(publishFailureWarningStep).toContain(
      "if: ${{ always() && github.event_name == 'schedule' && steps.publish-canary-status.outcome == 'failure' }}",
    );
    expect(publishFailureWarningStep).toContain(
      "::warning title=Scheduled browser-cache canary status publication failed::The scheduled browser-cache canary status artifact could not be published.",
    );
    expect(publishFailureWarningStep).not.toContain("STATUS_ARTIFACT");
    expect(publishFailureWarningStep).not.toContain("vendor-watch-browser-cache-canary-status.json");
    expect(statusJob).toContain(
      "name: vendor-watch-browser-cache-canary-status",
    );
    expect(statusJob).toContain("needs:");
    expect(statusJob).toContain("browser-cache-refresh-seed");
    expect(statusJob).toContain("browser-cache-refresh-restore");
    expect(statusJob).toContain(
      "if: ${{ always() && needs.browser-cache-refresh-platform-preflight.result == 'success'",
    );
    expect(statusJob).not.toContain("CLERK_SECRET_KEY");
    expect(statusJob).not.toContain("DATABASE_URL");
    expect(statusJob).not.toContain("PROVISIONER_TOKEN");

    expect(statusStep).toContain(
      "actions/artifacts?name=${STATUS_ARTIFACT_NAME}&per_page=100",
    );
    expect(statusStep).toContain(
      "actions/artifacts?name=${PREFLIGHT_ARTIFACT_NAME}&per_page=100&page=${preflight_artifact_page}",
    );
    expect(statusStep).toContain(
      "preflight_artifact_page_count < 100",
    );
    expect(statusStep).toContain(
      "preflight_status_record_count >= MAX_RECENT_PREFLIGHT_BLOCKS",
    );
    expect(statusStep).toContain("write_preflight_blocked_status");
    expect(statusStep).toContain(
      "vendor-watch-browser-cache-canary-preflight-blocked",
    );
    expect(statusStep).toContain("sort_by(.created_at)");
    expect(statusStep).toContain(
      "Recent blocked Playwright browser-cache canary preflights",
    );
    expect(statusStep).toContain("MAX_RECENT_PREFLIGHT_BLOCKS=3");
    expect(statusStep).toContain("CANARY_FRESHNESS_WINDOW_DAYS=7");
    expect(statusStep).toContain(
      "Fresh-runner restore job: [open job]",
    );
    expect(statusStep).toContain("PREFLIGHT_FALLBACK_RETENTION_DAYS=30");
    expect(statusStep).toContain("actions/workflows/${GITHUB_WORKFLOW_FILE}/runs");
    expect(statusStep).toContain("/actions/jobs/${preflight_fallback_job_id}/logs");
    expect(statusStep).toContain("VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1");
    expect(statusJob).toContain(
      "      - name: Download browser-cache runner dimensions",
    );
    expect(statusJob).toContain(
      "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
    );
    expect(statusStep).toContain("Runner platform results:");
    expect(statusStep).toContain("schema_version == 2");
    expect(statusStep).toContain("schema_version == 3");
    expect(statusStep).toContain("canary_outcome");
    expect(statusStep).toContain("macos-latest");
    expect(statusStep).toContain(
      "vendor-watch-browser-cache-canary-status.md",
    );
    expect(statusStep).toContain(
      "readonly CANARY_FRESHNESS_WINDOW_DAYS=7",
    );
    expect(statusStep).toContain(
      "readonly CANARY_FRESHNESS_WINDOW_SECONDS=$((CANARY_FRESHNESS_WINDOW_DAYS * 24 * 60 * 60))",
    );
    expect(statusStep).toContain("readonly CANARY_STATUS_MAX_ATTEMPTS=3");
    expect(statusStep).toContain(
      "readonly CANARY_STATUS_RETRY_DELAY_SECONDS=5",
    );
    expect(statusStep).toContain("fetch_canary_resource");
    expect(statusStep).toContain('"$http_status" =~ ^5[0-9]{2}$');
    expect(statusStep).toContain("readonly MIN_SUPPORTED_EPOCH=-62135596800");
    expect(statusStep).toContain("readonly MAX_SUPPORTED_EPOCH=253402300799");
    expect(statusStep).toContain("is_supported_epoch");
    expect(statusStep).toContain(
      "the recorded timestamp is outside the supported status-reporting range.",
    );
    expect(statusStep).toContain("recorded_epoch");
    expect(statusStep).toContain("age_seconds");
    expect(statusStep).toContain(
      'date -u --date="$normalized_timestamp" +%s',
    );
    expect(statusStep).toContain("parse_utc_epoch");
    expect(statusStep).toContain(
      'date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$normalized_timestamp" +%s',
    );
    expect(statusStep).toContain(
      'date -u -j -f "%Y-%m-%dT%H:%M:%S%z" "$normalized_timestamp" +%s',
    );
    expect(statusStep).toContain(
      "Warning: The last successful browser-cache canary is",
    );
    expect(statusStep).toContain(
      "The release check will continue; run the scheduled or manual refresh canary",
    );
    expect(statusStep).toContain(
      'test("^[0-9]+/job/[0-9]+$")',
    );
    expect(statusStep).not.toContain("exit 1");
    expect(releaseJob).not.toContain("actions: write");
    expect(releaseJob).toContain("actions: read");
    expect(statusStepPosition).toBeGreaterThanOrEqual(0);
    expect(cacheKeyStepPosition).toBeGreaterThan(statusStepPosition);
    expect(statusStep).not.toContain("CLERK_SECRET_KEY");
    expect(statusStep).not.toContain("DATABASE_URL");
    expect(statusStep).not.toContain("PROVISIONER_TOKEN");
  });

  it("emits a fixed safe annotation when the scheduled canary status record is missing", () => {
    const result = runCanaryNotificationFixture({});

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "::warning title=Scheduled browser-cache canary status unavailable::The scheduled browser-cache canary status record could not be recorded or was unusable.",
    );
    expect(result.output).not.toContain("runner-temp");
    expect(result.output).not.toContain("vendor-watch-browser-cache-canary-status.json");
  });

  it("warns safely when publishing a valid scheduled canary status artifact fails", () => {
    const status = runCanaryStatusRecordFixture("ubuntu-latest");
    expect(status.status).toBe(0);
    expect(status.record.canary_outcome).toBe("success");

    const result = runCanaryPublicationFailureFixture({
      statusJson: status.statusJson,
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "::warning title=Scheduled browser-cache canary status publication failed::The scheduled browser-cache canary status artifact could not be published.",
    );
    expect(result.output).not.toContain("runner-temp");
    expect(result.output).not.toContain("vendor-watch-browser-cache-canary-status.json");
    expect(result.output).not.toContain(status.statusJson);
  });

  it.each([
    ["manual run", "workflow_dispatch", "failure"],
    ["successful scheduled publication", "schedule", "success"],
  ] as const)(
    "does not add a publication warning for %s",
    (_description, eventName, publishOutcome) => {
      const status = runCanaryStatusRecordFixture("ubuntu-latest");
      const result = runCanaryPublicationFailureFixture({
        statusJson: status.statusJson,
        eventName,
        publishOutcome,
      });

      expect(result.status).toBe(0);
      expect(result.output).toBe("");
    },
  );

  it("emits a fixed safe annotation for malformed scheduled canary status without exposing its contents", () => {
    const rawContents =
      '{"private":"fixture-secret"} https://preview.replit.dev/local/status.json';
    const result = runCanaryNotificationFixture({ statusJson: rawContents });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "::warning title=Scheduled browser-cache canary status unavailable::The scheduled browser-cache canary status record could not be recorded or was unusable.",
    );
    expect(result.output).not.toContain(rawContents);
    expect(result.output).not.toContain("fixture-secret");
    expect(result.output).not.toContain("preview.replit.dev");
    expect(result.output).not.toContain("runner-temp");
    expect(result.output).not.toContain("vendor-watch-browser-cache-canary-status.json");
  });

  it("emits a fixed safe annotation for a parseable but unusable canary status record", () => {
    const rawContents = JSON.stringify({
      schema_version: 6,
      outcome: "success",
      platforms: [
        {
          runner_platform: "unknown-private-runner",
          selected_for_retry: true,
          outcome: "failure",
          details: "fixture-secret",
        },
      ],
    });
    const result = runCanaryNotificationFixture({ statusJson: rawContents });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "::warning title=Scheduled browser-cache canary status unavailable::The scheduled browser-cache canary status record could not be recorded or was unusable.",
    );
    expect(result.output).not.toContain("unknown-private-runner");
    expect(result.output).not.toContain("fixture-secret");
    expect(result.output).not.toContain("runner-temp");
    expect(result.output).not.toContain("vendor-watch-browser-cache-canary-status.json");
  });

  it("notifies scheduled canary operators with only validated outcomes and safe job links", () => {
    const result = runCanaryNotificationFixture({
      statusJson: JSON.stringify({
        schema_version: 4,
        outcome: "success",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            selected_for_retry: true,
            outcome: "failure",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/501",
          },
          {
            runner_platform: "windows-latest",
            selected_for_retry: true,
            outcome: "skipped",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/502",
          },
          {
            runner_platform: "macos-latest",
            selected_for_retry: true,
            outcome: "success",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/503",
          },
          {
            runner_platform: "linux-secret",
            selected_for_retry: true,
            outcome: "failure",
            restore_job_url: "https://example.com/private-job",
          },
        ],
      }),
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "::error title=Scheduled browser-cache canary platform failed::ubuntu-latest outcome: failure; job: https://github.com/fixture/repository/actions/runs/123/job/501",
    );
    expect(result.output).toContain(
      "::warning title=Scheduled browser-cache canary platform skipped::windows-latest outcome: skipped; job: https://github.com/fixture/repository/actions/runs/123/job/502",
    );
    expect(result.output).not.toContain("macos-latest");
    expect(result.output).not.toContain("linux-secret");
    expect(result.output).not.toContain("example.com");
  });

  it("keeps failed and skipped platforms visible when restore job links are missing or unsafe", () => {
    const unsafeUrl =
      "https://example.com/private-job?token=fixture-token";
    const result = runCanaryNotificationFixture({
      statusJson: JSON.stringify({
        schema_version: 6,
        outcome: "success",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            selected_for_retry: true,
            outcome: "failure",
          },
          {
            runner_platform: "windows-latest",
            selected_for_retry: true,
            outcome: "skipped",
            restore_job_url: unsafeUrl,
          },
        ],
      }),
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "::error title=Scheduled browser-cache canary platform failed::ubuntu-latest outcome: failure",
    );
    expect(result.output).toContain(
      "::warning title=Scheduled browser-cache canary platform skipped::windows-latest outcome: skipped",
    );
    expect(result.output).not.toContain("; job:");
    expect(result.output).not.toContain(unsafeUrl);
    expect(result.output).not.toContain("example.com");
    expect(result.output).not.toContain("fixture-token");
  });

  it("includes only fixed startup failure reasons in scheduled canary annotations", () => {
    const startupFailures = [
      {
        runner_platform: "ubuntu-latest",
        reason: "checkout",
        summary: "source checkout failed before Playwright cache resolution",
      },
      {
        runner_platform: "windows-latest",
        reason: "pnpm_setup",
        summary: "pnpm setup failed before Playwright cache resolution",
      },
      {
        runner_platform: "macos-latest",
        reason: "node_setup",
        summary: "Node.js setup failed before Playwright cache resolution",
      },
      {
        runner_platform: "ubuntu-latest",
        reason: "workspace_dependencies",
        summary:
          "workspace dependency installation failed before Playwright cache resolution",
      },
    ];
    const result = runCanaryNotificationFixture({
      statusJson: JSON.stringify({
        schema_version: 5,
        outcome: "success",
        platforms: startupFailures.map(
          ({ runner_platform, reason }, index) => ({
            runner_platform,
            selected_for_retry: true,
            outcome: "failure",
            seed_startup_failure: reason,
            restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${520 + index}`,
          }),
        ),
      }),
    });

    expect(result.status).toBe(0);
    for (const { runner_platform, summary } of startupFailures) {
      expect(result.output).toContain(
        `${runner_platform} outcome: failure; startup failure: ${summary}; job: https://github.com/fixture/repository/actions/runs/123/job/`,
      );
    }
  });

  it.each([
    [
      "cache_key_resolution",
      "Playwright browser cache key resolution failed",
    ],
    [
      "browser_installation",
      "Chromium and Firefox browser installation failed",
    ],
    [
      "host_dependency_installation",
      "Playwright host dependency installation failed",
    ],
    ["browser_smoke_test", "Chromium or Firefox browser smoke test failed"],
  ] as const)(
    "adds only the safe %s phase reason to scheduled canary annotations",
    (reason, summary) => {
      const result = runCanaryNotificationFixture({
        statusJson: JSON.stringify({
          schema_version: 6,
          outcome: "success",
          platforms: [
            {
              runner_platform: "ubuntu-latest",
              selected_for_retry: true,
              outcome: "failure",
              seed_failure_reason: reason,
              restore_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/525",
            },
          ],
        }),
      });

      expect(result.status).toBe(0);
      expect(result.output).toContain(
        `; seed failure: ${summary}; job: https://github.com/fixture/repository/actions/runs/123/job/525`,
      );
      expect(result.output).not.toContain("fixture-token");
      expect(result.output).not.toContain("preview.replit.dev");
      expect(result.output).not.toContain("raw runner metadata");
    },
  );

  it("does not expose unrecognized startup failure contents in scheduled annotations", () => {
    const unsafeReason =
      "private setup details https://preview.replit.dev/?token=fixture-token";
    const result = runCanaryNotificationFixture({
      statusJson: JSON.stringify({
        schema_version: 5,
        outcome: "success",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            selected_for_retry: true,
            outcome: "failure",
            seed_startup_failure: unsafeReason,
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/530",
          },
        ],
      }),
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "::error title=Scheduled browser-cache canary platform failed::ubuntu-latest outcome: failure; job: https://github.com/fixture/repository/actions/runs/123/job/530",
    );
    expect(result.output).not.toContain(unsafeReason);
    expect(result.output).not.toContain("fixture-token");
    expect(result.output).not.toContain("preview.replit.dev");
  });

  it("does not notify for successful canaries or manual runs", () => {
    const statusJson = JSON.stringify({
      schema_version: 4,
      outcome: "success",
      platforms: [
        {
          runner_platform: "ubuntu-latest",
          selected_for_retry: true,
          outcome: "success",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/511",
        },
        {
          runner_platform: "windows-latest",
          selected_for_retry: false,
          outcome: "skipped",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/512",
        },
      ],
    });

    const successful = runCanaryNotificationFixture({ statusJson });
    expect(successful.status).toBe(0);
    expect(successful.output).not.toContain("::error");
    expect(successful.output).not.toContain("::warning");

    const manual = runCanaryNotificationFixture({
      statusJson: JSON.stringify({
        schema_version: 4,
        outcome: "success",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            selected_for_retry: true,
            outcome: "failure",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/513",
          },
        ],
      }),
      eventName: "workflow_dispatch",
    });
    expect(manual.status).toBe(0);
    expect(manual.output).not.toContain("::error");
    expect(manual.output).not.toContain("::warning");
  });

  it("retries a transient canary artifact-list failure before rendering status", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 286,
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      artifactListStatuses: ["503", "200"],
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-20T16:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      }),
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "Canary history request attempt 1 encountered a transient API failure; retrying.",
    );
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("preview.replit.dev");
  });

  it("retries a transient canary artifact download before rendering status", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 286,
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      artifactDownloadStatuses: ["503", "200"],
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-20T16:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      }),
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      "Canary history request attempt 1 encountered a transient API failure; retrying.",
    );
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("preview.replit.dev");
  });

  it("selects the newest successful canary by recorded time when artifact upload order differs", () => {
    const makeStatus = (recordedAt: string, runnerImageVersion: string) =>
      JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: recordedAt,
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: runnerImageVersion,
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 290,
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
          {
            id: 291,
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      statusByArtifactId: {
        "290": makeStatus("2026-09-21T14:00:00Z", "20260214.1"),
        "291": makeStatus("2026-09-21T16:00:00Z", "20260216.1"),
      },
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain("- Recorded: `2026-09-21T16:00:00Z`");
    expect(result.summary).toContain("- Runner image version: `20260216.1`");
    expect(result.summary).not.toContain("2026-09-21T14:00:00Z");
    expect(result.summary).not.toContain("20260214.1");
  });

  it("ignores malformed and unparseable artifacts without losing a valid successful baseline", () => {
    const validStatus = JSON.stringify({
      schema_version: 1,
      outcome: "success",
      recorded_at: "2026-09-21T16:00:00Z",
      playwright_version: "1.55.0",
      runner_os: "Linux",
      runner_arch: "X64",
      runner_image_os: "ubuntu22",
      runner_image_version: "20260216.1",
      seed_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/456",
      restore_job_url:
        "https://github.com/fixture/repository/actions/runs/123/job/789",
    });
    const invalidTimestampStatus = JSON.stringify({
      ...JSON.parse(validStatus),
      recorded_at: "not-a-valid-timestamp",
      runner_image_version: "invalid-timestamp-artifact",
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 292,
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
          {
            id: 293,
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
          {
            id: 294,
            expired: false,
            created_at: "2026-09-21T20:00:00Z",
          },
        ],
      }),
      statusByArtifactId: {
        "292": validStatus,
        "293": invalidTimestampStatus,
        "294": '{"schema_version":1,"outcome":"success","recorded_at":',
      },
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T16:00:00Z`");
    expect(result.summary).toContain("- Runner image version: `20260216.1`");
    expect(result.summary).not.toContain("invalid-timestamp-artifact");
    expect(result.summary).not.toContain("No successful browser-cache canary status is available yet.");
  });

  it("keeps a valid successful baseline when another canary artifact cannot be downloaded", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 297,
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
          {
            id: 298,
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
        ],
      }),
      artifactDownloadStatuses: ["404", "200"],
      statusByArtifactId: {
        "298": JSON.stringify({
          schema_version: 1,
          outcome: "success",
          recorded_at: "2026-09-21T16:00:00Z",
          playwright_version: "1.55.0",
          runner_os: "Linux",
          runner_arch: "X64",
          runner_image_os: "ubuntu22",
          runner_image_version: "20260216.1",
          seed_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/456",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/789",
        }),
      },
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T16:00:00Z`");
    expect(result.summary).toContain("- Runner image version: `20260216.1`");
    expect(result.summary).not.toContain(
      "No successful browser-cache canary status is available yet.",
    );
  });

  it("shows a capped newest-first history of blocked attempts beside the unchanged successful baseline", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 286,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 986,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T16:00:00Z",
          },
          {
            id: 987,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T17:00:00Z",
          },
          {
            id: 989,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
          {
            id: 990,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
          {
            id: 988,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: true,
            created_at: "2026-09-21T20:00:00Z",
          },
        ],
      }),
      preflightStatusJson: JSON.stringify({
        schema_version: 1,
        outcome: "blocked",
        reason: "platform_preflight",
        recorded_at: "2026-09-21T17:00:00Z",
        raw_input: "untrusted-platform-input",
        artifact_contents: "untrusted-artifact-content",
        runner_path: "/runner-temp/private/path",
      }),
      preflightStatusByArtifactId: {
        "986": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T16:00:00Z",
        }),
        "987": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T17:00:00Z",
        }),
        "989": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
        }),
        "990": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T19:00:00Z",
          raw_input: "newest-untrusted-input",
          artifact_contents: "newest-untrusted-artifact",
          runner_path: "/newest/private/path",
        }),
      },
      preflightArtifactId: "990",
      olderPreflightArtifactId: "986",
      nowEpoch: Date.parse("2026-09-21T18:00:00Z") / 1000,
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(
      "- Workflow run: [open run](https://github.com/fixture/repository/actions/runs/123)",
    );
    expect(result.summary.match(/- Workflow run: \[open run\]/g)).toHaveLength(3);
    expect(result.summary).toContain("- Recorded: `2026-09-21T19:00:00Z`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T17:00:00Z`");
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(3);
    expect(
      result.summary.indexOf("2026-09-21T19:00:00Z"),
    ).toBeLessThan(result.summary.indexOf("2026-09-21T18:00:00Z"));
    expect(
      result.summary.indexOf("2026-09-21T18:00:00Z"),
    ).toBeLessThan(result.summary.indexOf("2026-09-21T17:00:00Z"));
    expect(result.summary).not.toContain("2026-09-21T16:00:00Z");
    expect(result.summary).not.toContain("untrusted-platform-input");
    expect(result.summary).not.toContain("untrusted-artifact-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
    expect(result.summary).not.toContain("newest-untrusted-input");
    expect(result.summary).not.toContain("newest-untrusted-artifact");
    expect(result.summary).not.toContain("/newest/private/path");
    expect(result.summary).not.toContain(
      "Warning: The last successful browser-cache canary is",
    );
  });

  it.each([
    [
      "a different host",
      "https://attacker.example/fixture/repository/actions/runs/123",
    ],
    [
      "a different repository",
      "https://github.com/attacker/repository/actions/runs/123",
    ],
    [
      "embedded credentials",
      "https://fixture-user:fixture-password@github.com/fixture/repository/actions/runs/123",
    ],
    [
      "a query string",
      "https://github.com/fixture/repository/actions/runs/123?token=fixture-token",
    ],
    [
      "a fragment",
      "https://github.com/fixture/repository/actions/runs/123#private",
    ],
    [
      "a job-specific suffix",
      "https://github.com/fixture/repository/actions/runs/123/job/456",
    ],
    [
      "a zero run ID",
      "https://github.com/fixture/repository/actions/runs/0",
    ],
    [
      "a non-HTTPS URL",
      "http://github.com/fixture/repository/actions/runs/123",
    ],
  ])("omits a blocked record with %s", (_description, runUrl) => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 999,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
        ],
      }),
      preflightStatusJson: JSON.stringify({
        schema_version: 1,
        outcome: "blocked",
        reason: "platform_preflight",
        recorded_at: "2026-09-21T19:00:00Z",
        run_url: runUrl,
        raw_input: "untrusted-platform-input",
        artifact_contents: "untrusted-artifact-content",
        runner_path: "/runner-temp/private/path",
      }),
      preflightArtifactId: "999",
    });

    expect(result.status).toBe(0);
    expect(result.summary).not.toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).not.toContain(runUrl);
    expect(result.summary).not.toContain("untrusted-platform-input");
    expect(result.summary).not.toContain("untrusted-artifact-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
    expect(result.summary).not.toContain("fixture-password");
    expect(result.summary).not.toContain("fixture-token");
  });

  it("keeps available blocked history when a newer preflight artifact cannot be downloaded", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 992,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
          {
            id: 991,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
        ],
      }),
      preflightArtifactId: "992",
      olderPreflightArtifactId: "991",
      preflightArtifactDownloadStatuses: ["404", "200"],
      preflightStatusByArtifactId: {
        "991": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
        }),
      },
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    expect(result.summary).not.toContain("2026-09-21T19:00:00Z");
  });

  it("recovers a validated blocked attempt from recent workflow logs after artifact upload fails", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "12345";
    const jobId = "54321";
    const mismatchedRunId = "12346";
    const mismatchedJobId = "54322";
    const rawFallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      artifact_contents: "untrusted-artifact-content",
      runner_path: "/runner-temp/private/path",
    };
    const marker =
      `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(rawFallbackRecord)}`;
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: recordedAt,
            },
            {
              id: Number(mismatchedRunId),
              event: "schedule",
              created_at: "2026-09-21T18:59:00Z",
            },
            {
              id: 11111,
              event: "schedule",
              created_at: "2026-08-20T19:00:00Z",
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [mismatchedRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(mismatchedJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        "11111": JSON.stringify({
          jobs: [
            {
              id: 11112,
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `fixture-token /runner-temp/private/path untrusted-artifact-content\n2026-09-21T19:00:01Z printf 'VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 %s\\\\n' "$safe_record"\n2026-09-21T19:00:02Z ${marker}\n`,
        [mismatchedJobId]:
          '2026-09-21T18:59:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 {"schema_version":1,"outcome":"blocked","reason":"platform_preflight","recorded_at":"2026-09-21T18:59:00Z","run_url":"https://github.com/fixture/repository/actions/runs/99999"}\n',
        "11112":
          '2026-08-20T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 {"schema_version":1,"outcome":"blocked","reason":"platform_preflight","recorded_at":"2026-08-20T19:00:00Z","run_url":"https://github.com/fixture/repository/actions/runs/11111"}\n',
      },
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain("2026-08-20T19:00:00Z");
    expect(result.summary).not.toContain("2026-09-21T18:59:00Z");
    expect(result.summary).not.toContain(
      `https://github.com/fixture/repository/actions/runs/${mismatchedRunId}`,
    );
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-artifact-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
  });

  it("finds safe blocked history when the warning job is on a valid continuation page", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "12345";
    const jobId = "54321";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      raw_input: "untrusted-fallback-record-content",
      runner_path: "/runner-temp/private/path",
    };
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: recordedAt,
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 60000 + index,
            name: `Other job ${index}`,
          })),
        }),
        [`${runId}:2`]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `untrusted-workflow-log-content fixture-token /runner-temp/private/path\n2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackJobListRequests).toBe(2);
    expect(result.preflightFallbackLogDownloads).toBe(1);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain("- History: Incomplete.");
    expect(result.summary).not.toContain("untrusted-workflow-log-content");
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-fallback-record-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
    expect(result.output).not.toContain("untrusted-workflow-log-content");
    expect(result.output).not.toContain("fixture-token");
    expect(result.output).not.toContain("untrusted-fallback-record-content");
    expect(result.output).not.toContain("/runner-temp/private/path");
  });

  it("finds a blocked preflight job after two full pages of workflow jobs", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "12345";
    const jobId = "54321";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
    };
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: recordedAt,
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 60000 + index,
            name: `Other job ${index}`,
          })),
        }),
        [`${runId}:2`]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 60100 + index,
            name: `Other job ${index + 100}`,
          })),
        }),
        [`${runId}:3`]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackJobListRequests).toBeGreaterThanOrEqual(3);
    expect(result.preflightFallbackLogDownloads).toBe(1);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain("- History: Incomplete.");
  });

  it("recovers a blocked preflight from the second page of workflow runs", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "90000";
    const jobId = "90001";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
    };
    const firstRunPage = JSON.stringify({
      workflow_runs: Array.from({ length: 100 }, (_, index) => ({
        id: 80000 + index,
        event: "schedule",
        created_at: recordedAt,
      })),
    });
    const secondRunPage = JSON.stringify({
      workflow_runs: [
        {
          id: Number(runId),
          event: "schedule",
          created_at: recordedAt,
        },
      ],
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [firstRunPage, secondRunPage],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackRunPages).toEqual(["1", "2"]);
    expect(result.preflightFallbackLogDownloads).toBe(1);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain("- History: Incomplete.");
  });

  it("recovers a blocked preflight when both workflow runs and jobs continue", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "91000";
    const jobId = "91001";
    const rawLogContent = "untrusted-raw-workflow-log-content";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      log_contents: "untrusted-fallback-record-content",
      runner_path: "/runner-temp/private/path",
    };
    const firstRunPage = JSON.stringify({
      workflow_runs: Array.from({ length: 100 }, (_, index) => ({
        id: 80000 + index,
        event: "schedule",
        created_at: recordedAt,
      })),
    });
    const secondRunPage = JSON.stringify({
      workflow_runs: [
        {
          id: Number(runId),
          event: "schedule",
          created_at: recordedAt,
        },
      ],
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [firstRunPage, secondRunPage],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 92000 + index,
            name: `Other workflow job ${index + 1}`,
          })),
        }),
        [`${runId}:2`]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `untrusted-log-header ${rawLogContent}\n2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\nuntrusted-log-footer ${rawLogContent}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackRunPages).toEqual(["1", "2"]);
    expect(result.preflightFallbackJobListRequests).toBe(102);
    expect(result.preflightFallbackLogDownloads).toBe(1);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(1);
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain("- History: Incomplete.");
    expect(result.summary).not.toContain(rawLogContent);
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-fallback-record-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
  });

  it("keeps validated blocked history when a job continuation fails for a run on the workflow continuation page", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const earlierRunId = "92000";
    const earlierJobId = "92001";
    const continuationRunId = "93000";
    const rawLogContent = "untrusted-raw-workflow-log-content";
    const untrustedContinuationContent = "untrusted-failed-job-page-content";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${earlierRunId}`,
      credentials: "fixture-token",
      log_contents: "untrusted-fallback-record-content",
      runner_path: "/runner-temp/private/path",
    };
    const firstRunPage = JSON.stringify({
      workflow_runs: [
        {
          id: Number(earlierRunId),
          event: "schedule",
          created_at: recordedAt,
        },
        ...Array.from({ length: 99 }, (_, index) => ({
          id: 94000 + index,
          event: "workflow_dispatch",
          created_at: recordedAt,
        })),
      ],
    });
    const continuationRunPage = JSON.stringify({
      workflow_runs: [
        {
          id: Number(continuationRunId),
          event: "schedule",
          created_at: "2026-09-21T18:00:00Z",
          untrusted: "untrusted-workflow-run-field",
        },
      ],
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [firstRunPage, continuationRunPage],
      preflightFallbackJobsStatuses: ["200", "200", "503"],
      preflightFallbackJobsByRunId: {
        [earlierRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(earlierJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [continuationRunId]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 95000 + index,
            name: `Other workflow job ${index + 1}`,
          })),
        }),
        [`${continuationRunId}:2`]: JSON.stringify({
          jobs: [{ id: 96000, name: untrustedContinuationContent }],
        }),
      },
      preflightFallbackLogsByJobId: {
        [earlierJobId]: `untrusted-log-header ${rawLogContent}\n2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\nuntrusted-log-footer ${rawLogContent}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackRunPages).toEqual(["1", "2"]);
    expect(result.preflightFallbackJobListRequests).toBeGreaterThanOrEqual(3);
    expect(result.preflightFallbackLogDownloads).toBe(1);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${earlierRunId}`,
    );
    for (const untrustedContent of [
      rawLogContent,
      untrustedContinuationContent,
      "untrusted-workflow-run-field",
      "fixture-token",
      "untrusted-fallback-record-content",
      "/runner-temp/private/path",
    ]) {
      expect(result.summary).not.toContain(untrustedContent);
      expect(result.output).not.toContain(untrustedContent);
    }
    expect(result.summary).not.toContain(
      `https://github.com/fixture/repository/actions/runs/${continuationRunId}`,
    );
  });

  it("keeps the successful canary baseline and multiple validated blocked records when a later run's jobs continuation fails", () => {
    const newestRecordedAt = "2026-09-21T19:00:00Z";
    const olderRecordedAt = "2026-09-21T18:30:00Z";
    const newestRunId = "92000";
    const newestJobId = "92001";
    const olderRunId = "92002";
    const olderJobId = "92003";
    const continuationRunId = "93000";
    const rawLogContent = "untrusted-raw-workflow-log-content";
    const olderRawLogContent = "untrusted-older-raw-workflow-log-content";
    const untrustedContinuationContent = "untrusted-failed-job-page-content";
    const fallbackRecord = (
      recordedAt: string,
      runId: string,
      untrustedContent: string,
    ) => ({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      log_contents: untrustedContent,
      runner_path: "/runner-temp/private/path",
    });
    const firstRunPage = JSON.stringify({
      workflow_runs: [
        {
          id: Number(newestRunId),
          event: "schedule",
          created_at: newestRecordedAt,
        },
        {
          id: Number(olderRunId),
          event: "schedule",
          created_at: olderRecordedAt,
        },
        ...Array.from({ length: 98 }, (_, index) => ({
          id: 94000 + index,
          event: "workflow_dispatch",
          created_at: newestRecordedAt,
        })),
      ],
    });
    const continuationRunPage = JSON.stringify({
      workflow_runs: [
        {
          id: Number(continuationRunId),
          event: "schedule",
          created_at: "2026-09-21T18:00:00Z",
          untrusted: "untrusted-workflow-run-field",
        },
      ],
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T16:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [firstRunPage, continuationRunPage],
      preflightFallbackJobsStatuses: ["200", "200", "200", "503"],
      preflightFallbackJobsByRunId: {
        [newestRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(newestJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [olderRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(olderJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [continuationRunId]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 95000 + index,
            name: `Other workflow job ${index + 1}`,
          })),
        }),
        [`${continuationRunId}:2`]: JSON.stringify({
          jobs: [{ id: 96000, name: untrustedContinuationContent }],
        }),
      },
      preflightFallbackLogsByJobId: {
        [newestJobId]: `untrusted-log-header ${rawLogContent}\n2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord(newestRecordedAt, newestRunId, "untrusted-newest-fallback-record-content"))}\nuntrusted-log-footer ${rawLogContent}\n`,
        [olderJobId]: `untrusted-log-header ${olderRawLogContent}\n2026-09-21T18:30:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord(olderRecordedAt, olderRunId, "untrusted-older-fallback-record-content"))}\nuntrusted-log-footer ${olderRawLogContent}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackRunPages).toEqual(["1", "2"]);
    expect(result.preflightFallbackJobListRequests).toBeGreaterThanOrEqual(4);
    expect(result.preflightFallbackLogDownloads).toBe(2);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${newestRecordedAt}\``);
    expect(result.summary).toContain(`- Recorded: \`${olderRecordedAt}\``);
    const newestRunUrl = `https://github.com/fixture/repository/actions/runs/${newestRunId}`;
    const olderRunUrl = `https://github.com/fixture/repository/actions/runs/${olderRunId}`;
    expect(result.summary).toContain(newestRunUrl);
    expect(result.summary).toContain(olderRunUrl);
    expect(result.summary.indexOf(newestRunUrl)).toBeLessThan(
      result.summary.indexOf(olderRunUrl),
    );
    for (const untrustedContent of [
      rawLogContent,
      olderRawLogContent,
      untrustedContinuationContent,
      "untrusted-workflow-run-field",
      "fixture-token",
      "untrusted-newest-fallback-record-content",
      "untrusted-older-fallback-record-content",
      "/runner-temp/private/path",
    ]) {
      expect(result.summary).not.toContain(untrustedContent);
      expect(result.output).not.toContain(untrustedContent);
    }
    expect(result.summary).not.toContain(
      `https://github.com/fixture/repository/actions/runs/${continuationRunId}`,
    );
  });

  it("stops after the short final job page when no blocked preflight job exists", () => {
    const runId = "12345";
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: "2026-09-21T19:00:00Z",
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 60000 + index,
            name: `Other job ${index}`,
          })),
        }),
        [`${runId}:2`]: JSON.stringify({
          jobs: [
            { id: 60100, name: "Other job 100" },
            { id: 60101, name: "Other job 101" },
          ],
        }),
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackJobListRequests).toBe(2);
    expect(result.preflightFallbackLogDownloads).toBe(0);
    expect(result.summary).not.toContain("- History: Incomplete.");
  });

  it("keeps recovered blocked history and marks it incomplete when a later job page fails", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "12345";
    const jobId = "54321";
    const laterRunId = "12346";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
    };
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: recordedAt,
            },
            {
              id: Number(laterRunId),
              event: "schedule",
              created_at: "2026-09-21T18:00:00Z",
            },
          ],
        }),
      ],
      preflightFallbackJobsStatuses: ["200", "200", "503"],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [laterRunId]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 70000 + index,
            name: `Other job ${index}`,
          })),
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackJobListRequests).toBeGreaterThan(2);
    expect(result.preflightFallbackLogDownloads).toBe(1);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain(
      `https://github.com/fixture/repository/actions/runs/${laterRunId}`,
    );
  });

  it("keeps multiple validated blocked records and the successful baseline when a later workflow-run listing fails", () => {
    const newestRecordedAt = "2026-09-21T19:00:00Z";
    const newestRunId = "19000";
    const newestJobId = "19001";
    const olderRecordedAt = "2026-09-21T18:30:00Z";
    const olderRunId = "19002";
    const olderJobId = "19003";
    const untrustedWorkflowData = "untrusted-workflow-lookup-data";
    const newestRawLogContent = "untrusted-newest-workflow-log-content";
    const olderRawLogContent = "untrusted-older-workflow-log-content";
    const fallbackRecord = (
      recordedAt: string,
      runId: string,
      rawLogContent: string,
    ) => ({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      raw_input: untrustedWorkflowData,
      artifact_contents: "untrusted-artifact-contents",
      runner_path: "/runner-temp/private/path",
      log_contents: rawLogContent,
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T16:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(newestRunId),
              event: "schedule",
              created_at: newestRecordedAt,
              untrusted: untrustedWorkflowData,
            },
            {
              id: Number(olderRunId),
              event: "schedule",
              created_at: olderRecordedAt,
              untrusted: untrustedWorkflowData,
            },
            ...Array.from({ length: 98 }, (_, index) => ({
              id: 20000 + index,
              event: "workflow_dispatch",
              created_at: newestRecordedAt,
              untrusted: untrustedWorkflowData,
            })),
          ],
        }),
        JSON.stringify({
          workflow_runs: [{ untrusted: untrustedWorkflowData }],
        }),
      ],
      preflightFallbackRunListStatuses: ["200", "503"],
      preflightFallbackJobsByRunId: {
        [newestRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(newestJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [olderRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(olderJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [newestJobId]: `untrusted-log-header ${newestRawLogContent}\n2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord(newestRecordedAt, newestRunId, newestRawLogContent))}\nuntrusted-log-footer ${newestRawLogContent}\n`,
        [olderJobId]: `untrusted-log-header ${olderRawLogContent}\n2026-09-21T18:30:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord(olderRecordedAt, olderRunId, olderRawLogContent))}\nuntrusted-log-footer ${olderRawLogContent}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackRunPages).toContain("2");
    expect(result.preflightFallbackLogDownloads).toBe(2);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${newestRecordedAt}\``);
    expect(result.summary).toContain(`- Recorded: \`${olderRecordedAt}\``);
    const newestRunUrl = `https://github.com/fixture/repository/actions/runs/${newestRunId}`;
    const olderRunUrl = `https://github.com/fixture/repository/actions/runs/${olderRunId}`;
    expect(result.summary).toContain(newestRunUrl);
    expect(result.summary).toContain(olderRunUrl);
    expect(result.summary.indexOf(newestRunUrl)).toBeLessThan(
      result.summary.indexOf(olderRunUrl),
    );
    for (const untrustedContent of [
      untrustedWorkflowData,
      newestRawLogContent,
      olderRawLogContent,
      "untrusted-artifact-contents",
      "/runner-temp/private/path",
      "fixture-token",
    ]) {
      expect(result.summary).not.toContain(untrustedContent);
      expect(result.output).not.toContain(untrustedContent);
    }
  });

  it("keeps multiple validated blocked records and the successful baseline when a later run's first job listing fails", () => {
    const newestRecordedAt = "2026-09-21T19:00:00Z";
    const newestRunId = "19000";
    const newestJobId = "19001";
    const olderRecordedAt = "2026-09-21T18:30:00Z";
    const olderRunId = "19002";
    const olderJobId = "19003";
    const failedRunId = "18000";
    const untrustedWorkflowData = "untrusted-workflow-lookup-data";
    const newestRawLogContent = "untrusted-newest-workflow-log-content";
    const olderRawLogContent = "untrusted-older-workflow-log-content";
    const fallbackRecord = (
      recordedAt: string,
      runId: string,
      rawLogContent: string,
    ) => ({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      raw_input: untrustedWorkflowData,
      artifact_contents: "untrusted-artifact-contents",
      log_contents: rawLogContent,
      runner_path: "/runner-temp/private/path",
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T16:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(newestRunId),
              event: "schedule",
              created_at: newestRecordedAt,
            },
            {
              id: Number(olderRunId),
              event: "schedule",
              created_at: olderRecordedAt,
            },
            {
              id: Number(failedRunId),
              event: "schedule",
              created_at: "2026-09-21T18:00:00Z",
              untrusted: untrustedWorkflowData,
            },
          ],
        }),
      ],
      preflightFallbackJobsStatuses: ["200", "200", "503"],
      preflightFallbackJobsByRunId: {
        [newestRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(newestJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [olderRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(olderJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [failedRunId]: JSON.stringify({
          jobs: [{ name: untrustedWorkflowData }],
        }),
      },
      preflightFallbackLogsByJobId: {
        [newestJobId]: `untrusted-log-header ${newestRawLogContent}\n2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord(newestRecordedAt, newestRunId, newestRawLogContent))}\nuntrusted-log-footer ${newestRawLogContent}\n`,
        [olderJobId]: `untrusted-log-header ${olderRawLogContent}\n2026-09-21T18:30:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord(olderRecordedAt, olderRunId, olderRawLogContent))}\nuntrusted-log-footer ${olderRawLogContent}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackJobListRequests).toBeGreaterThanOrEqual(3);
    expect(result.preflightFallbackLogDownloads).toBe(2);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(2);
    expect(result.summary).toContain(`- Recorded: \`${newestRecordedAt}\``);
    expect(result.summary).toContain(`- Recorded: \`${olderRecordedAt}\``);
    const newestRunUrl = `https://github.com/fixture/repository/actions/runs/${newestRunId}`;
    const olderRunUrl = `https://github.com/fixture/repository/actions/runs/${olderRunId}`;
    expect(result.summary).toContain(newestRunUrl);
    expect(result.summary).toContain(olderRunUrl);
    expect(result.summary.indexOf(newestRunUrl)).toBeLessThan(
      result.summary.indexOf(olderRunUrl),
    );
    for (const untrustedContent of [
      untrustedWorkflowData,
      newestRawLogContent,
      olderRawLogContent,
      "untrusted-artifact-contents",
      "/runner-temp/private/path",
      "fixture-token",
    ]) {
      expect(result.summary).not.toContain(untrustedContent);
      expect(result.output).not.toContain(untrustedContent);
    }
  });

  it.each([
    {
      lookup: "workflow-run listing",
      responseKind: "workflow-runs",
      malformedResponse: "{not-json untrusted-malformed-history-response",
    },
    {
      lookup: "workflow-run listing",
      responseKind: "workflow-runs",
      malformedResponse: JSON.stringify({
        workflow_runs: "untrusted-malformed-history-response",
      }),
    },
    {
      lookup: "per-run job listing",
      responseKind: "jobs",
      malformedResponse: "{not-json untrusted-malformed-history-response",
    },
    {
      lookup: "per-run job listing",
      responseKind: "jobs",
      malformedResponse: JSON.stringify({
        jobs: "untrusted-malformed-history-response",
      }),
    },
  ] as const)(
    "keeps recovered blocked history and the successful baseline when a later $lookup returns malformed data",
    ({ lookup, responseKind, malformedResponse }) => {
      const recordedAt = "2026-09-21T19:00:00Z";
      const runId = "19000";
      const jobId = "19001";
      const laterRunId = "18000";
      const untrustedHistoryData = "untrusted-malformed-history-response";
      const fallbackRecord = {
        schema_version: 1,
        outcome: "blocked",
        reason: "platform_preflight",
        recorded_at: recordedAt,
        run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
        credentials: "fixture-token",
        raw_input: untrustedHistoryData,
        runner_path: "/runner-temp/private/path",
      };
      const firstRunPage = JSON.stringify({
        workflow_runs:
          responseKind === "jobs"
            ? [
                {
                  id: Number(runId),
                  event: "schedule",
                  created_at: recordedAt,
                },
                {
                  id: Number(laterRunId),
                  event: "schedule",
                  created_at: "2026-09-21T18:00:00Z",
                },
              ]
            : [
                {
                  id: Number(runId),
                  event: "schedule",
                  created_at: recordedAt,
                },
                ...Array.from({ length: 99 }, (_, index) => ({
                  id: 20000 + index,
                  event: "workflow_dispatch",
                  created_at: recordedAt,
                })),
              ],
      });
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: 700,
              name: "vendor-watch-browser-cache-canary-status",
              expired: false,
              created_at: "2026-09-21T16:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 1,
          outcome: "success",
          recorded_at: "2026-09-21T15:00:00Z",
          playwright_version: "1.55.0",
          runner_os: "Linux",
          runner_arch: "X64",
          runner_image_os: "ubuntu22",
          runner_image_version: "20260215.1",
          seed_job_url:
            "https://github.com/fixture/repository/actions/runs/700/job/701",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/700/job/702",
        }),
        preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
        nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
        preflightFallbackRunResponses:
          responseKind === "workflow-runs"
            ? [firstRunPage, malformedResponse]
            : [firstRunPage],
        preflightFallbackJobsByRunId: {
          [runId]: JSON.stringify({
            jobs: [
              {
                id: Number(jobId),
                name: "Warn when scheduled canary preflight blocks status collection",
              },
            ],
          }),
          ...(responseKind === "jobs"
            ? { [laterRunId]: malformedResponse }
            : {}),
        },
        preflightFallbackLogsByJobId: {
          [jobId]: `2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\n`,
        },
      });

      expect(result.status).toBe(0);
      expect(result.summary).toContain(
        "## Last successful Playwright browser-cache canary",
      );
      expect(result.summary).toContain("- Outcome: `success`");
      expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
      expect(result.summary).toContain(
        "## Recent blocked Playwright browser-cache canary preflights",
      );
      expect(result.summary).toContain(
        "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
      );
      expect(result.summary).toContain("- Status: `blocked`");
      expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
      expect(result.summary).toContain(
        `https://github.com/fixture/repository/actions/runs/${runId}`,
      );
      expect(result.summary).not.toContain(untrustedHistoryData);
      expect(result.summary).not.toContain("fixture-token");
      expect(result.summary).not.toContain("/runner-temp/private/path");
      expect(result.summary).not.toContain(
        `https://github.com/fixture/repository/actions/runs/${laterRunId}`,
      );
    },
  );

  it("keeps validated blocked history when a continuation job-list page is malformed", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "19000";
    const jobId = "19001";
    const malformedRunId = "18000";
    const malformedResponseMarker = "untrusted-malformed-continuation-response";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      raw_input: "untrusted-fallback-record-content",
      runner_path: "/runner-temp/private/path",
    };
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: recordedAt,
            },
            {
              id: Number(malformedRunId),
              event: "schedule",
              created_at: "2026-09-21T18:00:00Z",
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [`${malformedRunId}:1`]: JSON.stringify({
          jobs: Array.from({ length: 100 }, (_, index) => ({
            id: 20000 + index,
            name: `Other workflow job ${index + 1}`,
          })),
        }),
        [`${malformedRunId}:2`]: JSON.stringify({
          jobs: malformedResponseMarker,
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\n`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackJobListRequests).toBe(3);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain(malformedResponseMarker);
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-fallback-record-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
    expect(result.summary).not.toContain(
      `https://github.com/fixture/repository/actions/runs/${malformedRunId}`,
    );
  });

  it("keeps earlier blocked records newest-first and the successful baseline when a later workflow log cannot be downloaded", () => {
    const newestRecordedAt = "2026-09-21T19:00:00Z";
    const newestRunId = "19000";
    const newestJobId = "19001";
    const olderRecordedAt = "2026-09-21T18:30:00Z";
    const olderRunId = "18500";
    const olderJobId = "18501";
    const unavailableRunId = "18000";
    const unavailableJobId = "18001";
    const validFallbackRecord = (recordedAt: string, runId: string) => ({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      log_contents: "untrusted-workflow-log-content",
      runner_path: "/runner-temp/private/path",
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(newestRunId),
              event: "schedule",
              created_at: newestRecordedAt,
            },
            {
              id: Number(olderRunId),
              event: "schedule",
              created_at: olderRecordedAt,
            },
            {
              id: Number(unavailableRunId),
              event: "schedule",
              created_at: "2026-09-21T18:00:00Z",
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [newestRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(newestJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [olderRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(olderJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [unavailableRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(unavailableJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [newestJobId]: `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(validFallbackRecord(newestRecordedAt, newestRunId))}\n`,
        [olderJobId]: `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(validFallbackRecord(olderRecordedAt, olderRunId))}\n`,
        [unavailableJobId]:
          "fixture-token untrusted-unavailable-log-content /runner-temp/unavailable-path",
      },
      preflightFallbackLogDownloadStatuses: ["200", "200", "503"],
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackLogDownloads).toBeGreaterThanOrEqual(3);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${newestRecordedAt}\``);
    expect(result.summary).toContain(`- Recorded: \`${olderRecordedAt}\``);
    const newestRecordPosition = result.summary.indexOf(
      `https://github.com/fixture/repository/actions/runs/${newestRunId}`,
    );
    const olderRecordPosition = result.summary.indexOf(
      `https://github.com/fixture/repository/actions/runs/${olderRunId}`,
    );
    expect(newestRecordPosition).toBeGreaterThanOrEqual(0);
    expect(olderRecordPosition).toBeGreaterThan(newestRecordPosition);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${newestRunId}`,
    );
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${olderRunId}`,
    );
    expect(result.summary).not.toContain("2026-09-21T18:00:00Z");
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-workflow-log-content");
    expect(result.summary).not.toContain("untrusted-unavailable-log-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
    expect(result.summary).not.toContain("/runner-temp/unavailable-path");
    expect(result.summary).not.toContain("credentials");
    expect(result.summary).not.toContain("log_contents");
    expect(result.summary).not.toContain("runner_path");
  });

  it("keeps older blocked records newest-first when the newest workflow log cannot be downloaded", () => {
    const newestRecordedAt = "2026-09-21T19:00:00Z";
    const newestRunId = "19000";
    const newestJobId = "19001";
    const newerReadableRecordedAt = "2026-09-21T18:30:00Z";
    const newerReadableRunId = "18500";
    const newerReadableJobId = "18501";
    const olderReadableRecordedAt = "2026-09-21T18:00:00Z";
    const olderReadableRunId = "18000";
    const olderReadableJobId = "18001";
    const validFallbackRecord = (recordedAt: string, runId: string) => ({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      log_contents: "untrusted-workflow-log-content",
      runner_path: "/runner-temp/private/path",
    });
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(newestRunId),
              event: "schedule",
              created_at: newestRecordedAt,
            },
            {
              id: Number(newerReadableRunId),
              event: "schedule",
              created_at: newerReadableRecordedAt,
            },
            {
              id: Number(olderReadableRunId),
              event: "schedule",
              created_at: olderReadableRecordedAt,
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [newestRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(newestJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [newerReadableRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(newerReadableJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [olderReadableRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(olderReadableJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [newestJobId]:
          "fixture-token untrusted-newest-failed-log-content /runner-temp/newest-failed-path",
        [newerReadableJobId]: `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(validFallbackRecord(newerReadableRecordedAt, newerReadableRunId))}\n`,
        [olderReadableJobId]: `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(validFallbackRecord(olderReadableRecordedAt, olderReadableRunId))}\n`,
      },
      preflightFallbackLogDownloadStatuses: [
        "503",
        "503",
        "503",
        "200",
        "200",
      ],
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackLogDownloads).toBeGreaterThanOrEqual(5);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(
      `- Recorded: \`${newerReadableRecordedAt}\``,
    );
    expect(result.summary).toContain(
      `- Recorded: \`${olderReadableRecordedAt}\``,
    );
    expect(result.summary).not.toContain(newestRecordedAt);
    const newerReadableRecordPosition = result.summary.indexOf(
      `https://github.com/fixture/repository/actions/runs/${newerReadableRunId}`,
    );
    const olderReadableRecordPosition = result.summary.indexOf(
      `https://github.com/fixture/repository/actions/runs/${olderReadableRunId}`,
    );
    expect(newerReadableRecordPosition).toBeGreaterThanOrEqual(0);
    expect(olderReadableRecordPosition).toBeGreaterThan(
      newerReadableRecordPosition,
    );
    expect(result.summary).not.toContain(
      `https://github.com/fixture/repository/actions/runs/${newestRunId}`,
    );
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-workflow-log-content");
    expect(result.summary).not.toContain("untrusted-newest-failed-log-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
    expect(result.summary).not.toContain("/runner-temp/newest-failed-path");
    expect(result.summary).not.toContain("credentials");
    expect(result.summary).not.toContain("log_contents");
    expect(result.summary).not.toContain("runner_path");
  });

  it("keeps valid blocked history and the successful baseline when a downloaded workflow log is unreadable", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "19000";
    const jobId = "19001";
    const unreadableRunId = "18000";
    const unreadableJobId = "18001";
    const unsafeArchiveRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: "2026-09-21T18:00:00Z",
      run_url: `https://github.com/fixture/repository/actions/runs/${unreadableRunId}`,
      credentials: "fixture-token",
      log_contents: "untrusted-corrupt-log-contents",
      runner_path: "/runner-temp/private/path",
    };
    const unsafeArchiveContents = `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(unsafeArchiveRecord)}\n`;
    const validFallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      log_contents: "untrusted-workflow-log-content",
      runner_path: "/runner-temp/private/path",
    };
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T16:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({ artifacts: [] }),
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: recordedAt,
            },
            {
              id: Number(unreadableRunId),
              event: "schedule",
              created_at: "2026-09-21T18:00:00Z",
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
        [unreadableRunId]: JSON.stringify({
          jobs: [
            {
              id: Number(unreadableJobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(validFallbackRecord)}\n`,
        [unreadableJobId]: unsafeArchiveContents,
      },
      unreadablePreflightFallbackLogJobIds: [unreadableJobId],
    });

    expect(result.status).toBe(0);
    expect(result.preflightFallbackLogDownloads).toBe(2);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain(
      `https://github.com/fixture/repository/actions/runs/${runId}`,
    );
    expect(result.summary).not.toContain("2026-09-21T18:00:00Z");
    expect(result.summary).not.toContain(
      `https://github.com/fixture/repository/actions/runs/${unreadableRunId}`,
    );
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-workflow-log-content");
    expect(result.summary).not.toContain(unsafeArchiveContents);
    expect(result.summary).not.toContain("/runner-temp/private/path");
    expect(result.output).not.toContain("fixture-token");
    expect(result.output).not.toContain("untrusted-workflow-log-content");
    expect(result.output).not.toContain(unsafeArchiveContents);
    expect(result.output).not.toContain("/runner-temp/private/path");
  });

  it("keeps interleaved artifact and workflow-log history newest-first without duplicates", () => {
    const blockedRecords = [
      {
        recordedAt: "2026-09-21T19:00:00Z",
        runId: "19000",
        jobId: "19001",
      },
      {
        recordedAt: "2026-09-21T18:00:00Z",
        runId: "18000",
        jobId: "18001",
      },
      {
        recordedAt: "2026-09-21T17:00:00Z",
        runId: "17000",
        jobId: "17001",
      },
    ];
    const fallbackRecord = ({
      recordedAt,
      runId,
    }: {
      recordedAt: string;
      runId: string;
    }) => ({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      artifact_contents: "untrusted-log-artifact-content",
      runner_path: "/log-runner/private/path",
    });
    const logRuns = blockedRecords.map(({ recordedAt, runId }) => ({
      id: Number(runId),
      event: "schedule",
      created_at: recordedAt,
    }));
    const logJobsByRunId = Object.fromEntries(
      blockedRecords.map(({ runId, jobId }) => [
        runId,
        JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      ]),
    );
    const logContentsByJobId = Object.fromEntries(
      blockedRecords.map(({ recordedAt, runId, jobId }) => [
        jobId,
        `2026-09-21T${recordedAt.slice(11, 19)}Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord({ recordedAt, runId }))}\n`,
      ]),
    );
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 802,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
          {
            id: 800,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T16:00:00Z",
          },
        ],
      }),
      preflightStatusByArtifactId: {
        "802": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
          run_url:
            "https://github.com/fixture/repository/actions/runs/18000",
          raw_input: "untrusted-artifact-input",
          artifact_contents: "untrusted-artifact-data",
          runner_path: "/artifact-runner/private/path",
        }),
        "800": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T16:00:00Z",
          run_url:
            "https://github.com/fixture/repository/actions/runs/16000",
        }),
      },
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({ workflow_runs: logRuns }),
      ],
      preflightFallbackJobsByRunId: logJobsByRunId,
      preflightFallbackLogsByJobId: logContentsByJobId,
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(3);
    expect(result.summary.match(/- Recorded: `2026-09-21T19:00:00Z`/g)).toHaveLength(1);
    expect(result.summary.match(/- Recorded: `2026-09-21T18:00:00Z`/g)).toHaveLength(1);
    expect(result.summary.match(/- Recorded: `2026-09-21T17:00:00Z`/g)).toHaveLength(1);
    expect(result.summary).not.toContain("2026-09-21T16:00:00Z");
    expect(result.summary.indexOf("2026-09-21T19:00:00Z")).toBeLessThan(
      result.summary.indexOf("2026-09-21T18:00:00Z"),
    );
    expect(result.summary.indexOf("2026-09-21T18:00:00Z")).toBeLessThan(
      result.summary.indexOf("2026-09-21T17:00:00Z"),
    );
    expect(result.summary).toContain(
      "https://github.com/fixture/repository/actions/runs/19000",
    );
    expect(result.summary).toContain(
      "https://github.com/fixture/repository/actions/runs/18000",
    );
    expect(result.summary).toContain(
      "https://github.com/fixture/repository/actions/runs/17000",
    );
    expect(result.summary).not.toContain(
      "https://github.com/fixture/repository/actions/runs/16000",
    );
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-log-artifact-content");
    expect(result.summary).not.toContain("/log-runner/private/path");
    expect(result.summary).not.toContain("untrusted-artifact-input");
    expect(result.summary).not.toContain("untrusted-artifact-data");
    expect(result.summary).not.toContain("/artifact-runner/private/path");
  });

  it("keeps mixed blocked history ordered and deduplicated when a fallback log download fails", () => {
    const blockedRecords = [
      {
        recordedAt: "2026-09-21T19:00:00Z",
        runId: "19000",
        jobId: "19001",
      },
      {
        recordedAt: "2026-09-21T18:00:00Z",
        runId: "18000",
        jobId: "18001",
      },
      {
        recordedAt: "2026-09-21T17:00:00Z",
        runId: "17000",
        jobId: "17001",
      },
      {
        recordedAt: "2026-09-21T16:00:00Z",
        runId: "16000",
        jobId: "16001",
      },
    ];
    const fallbackRecord = ({
      recordedAt,
      runId,
    }: {
      recordedAt: string;
      runId: string;
    }) => ({
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      log_contents: "untrusted-workflow-log-content",
      runner_path: "/log-runner/private/path",
    });
    const logRuns = blockedRecords.map(({ recordedAt, runId }) => ({
      id: Number(runId),
      event: "schedule",
      created_at: recordedAt,
    }));
    const logJobsByRunId = Object.fromEntries(
      blockedRecords.map(({ runId, jobId }) => [
        runId,
        JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      ]),
    );
    const logContentsByJobId = Object.fromEntries(
      blockedRecords.map(({ recordedAt, runId, jobId }) => [
        jobId,
        runId === "17000"
          ? "fixture-token untrusted-failed-log-content /runner-temp/failed-path"
          : `2026-09-21T${recordedAt.slice(11, 19)}Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord({ recordedAt, runId }))}\n`,
      ]),
    );
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 700,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T15:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/701",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/700/job/702",
      }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 802,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
          {
            id: 800,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      preflightStatusByArtifactId: {
        "802": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
          run_url: "https://github.com/fixture/repository/actions/runs/18000",
          credentials: "fixture-token",
          artifact_contents: "untrusted-artifact-content",
          runner_path: "/artifact-runner/private/path",
        }),
        "800": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T15:00:00Z",
        }),
      },
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({ workflow_runs: logRuns }),
      ],
      preflightFallbackJobsByRunId: logJobsByRunId,
      preflightFallbackLogsByJobId: logContentsByJobId,
      preflightFallbackLogDownloadStatuses: [
        "200",
        "200",
        "503",
        "503",
        "503",
        "200",
      ],
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T15:00:00Z`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(3);
    for (const recordedAt of [
      "2026-09-21T19:00:00Z",
      "2026-09-21T18:00:00Z",
      "2026-09-21T16:00:00Z",
    ]) {
      expect(
        result.summary.match(new RegExp(`- Recorded: \`${recordedAt}\``, "g")),
      ).toHaveLength(1);
    }
    expect(result.summary).not.toContain("2026-09-21T17:00:00Z");
    const newestPosition = result.summary.indexOf(
      "https://github.com/fixture/repository/actions/runs/19000",
    );
    const duplicateArtifactAndLogPosition = result.summary.indexOf(
      "https://github.com/fixture/repository/actions/runs/18000",
    );
    const oldestPosition = result.summary.indexOf(
      "https://github.com/fixture/repository/actions/runs/16000",
    );
    expect(newestPosition).toBeGreaterThanOrEqual(0);
    expect(duplicateArtifactAndLogPosition).toBeGreaterThan(newestPosition);
    expect(oldestPosition).toBeGreaterThan(duplicateArtifactAndLogPosition);
    expect(
      result.summary.match(
        /https:\/\/github\.com\/fixture\/repository\/actions\/runs\/18000/g,
      ),
    ).toHaveLength(1);
    expect(result.summary).not.toContain(
      "https://github.com/fixture/repository/actions/runs/17000",
    );
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("untrusted-workflow-log-content");
    expect(result.summary).not.toContain("untrusted-artifact-content");
    expect(result.summary).not.toContain("untrusted-failed-log-content");
    expect(result.summary).not.toContain("/log-runner/private/path");
    expect(result.summary).not.toContain("/artifact-runner/private/path");
    expect(result.summary).not.toContain("/runner-temp/failed-path");
    expect(result.output).not.toContain("fixture-token");
    expect(result.output).not.toContain("untrusted-workflow-log-content");
    expect(result.output).not.toContain("untrusted-artifact-content");
    expect(result.output).not.toContain("untrusted-failed-log-content");
    expect(result.output).not.toContain("/log-runner/private/path");
    expect(result.output).not.toContain("/artifact-runner/private/path");
    expect(result.output).not.toContain("/runner-temp/failed-path");
  });

  it("keeps canary status collection available when a later blocked-history page fails", () => {
    const preflightArtifactName =
      "vendor-watch-browser-cache-canary-preflight-blocked";
    const firstPage = [
      {
        id: 1003,
        name: preflightArtifactName,
        expired: false,
        created_at: "2026-09-21T18:00:00Z",
      },
      {
        id: 1002,
        name: preflightArtifactName,
        expired: false,
        created_at: "2026-09-21T17:00:00Z",
      },
      ...Array.from({ length: 98 }, (_, index) => ({
        id: index + 1,
        name: preflightArtifactName,
        expired: true,
        created_at: "2026-09-21T15:00:00Z",
      })),
    ];
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 1001,
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
        ],
      }),
      preflightArtifactResponses: [
        JSON.stringify({ artifacts: firstPage }),
        JSON.stringify({ artifacts: [] }),
      ],
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T18:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      }),
      preflightArtifactListStatuses: ["200", "404"],
      preflightStatusByArtifactId: {
        "1002": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T17:00:00Z",
        }),
        "1003": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
        }),
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightArtifactListRequests).toBe(2);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain(
      "- History: Incomplete. Some recent blocked records could not be read; validated records already found are retained below.",
    );
    expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T17:00:00Z`");
  });

  it.each([
    ["malformed JSON", "{not-json"],
    ["a missing artifacts field", JSON.stringify({})],
    ["a non-array artifacts field", JSON.stringify({ artifacts: {} })],
  ])(
    "marks blocked history incomplete when a later listing page contains %s",
    (_description, invalidResponse) => {
      const preflightArtifactName =
        "vendor-watch-browser-cache-canary-preflight-blocked";
      const firstPage = [
        {
          id: 1003,
          name: preflightArtifactName,
          expired: false,
          created_at: "2026-09-21T18:00:00Z",
        },
        ...Array.from({ length: 99 }, (_, index) => ({
          id: index + 1,
          name: preflightArtifactName,
          expired: true,
          created_at: "2026-09-21T15:00:00Z",
        })),
      ];
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: 1001,
              expired: false,
              created_at: "2026-09-21T19:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 1,
          outcome: "success",
          recorded_at: "2026-09-21T18:00:00Z",
          playwright_version: "1.55.0",
          runner_os: "Linux",
          runner_arch: "X64",
          runner_image_os: "ubuntu22",
          runner_image_version: "20260215.1",
          seed_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/456",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/789",
        }),
        preflightArtifactResponses: [
          JSON.stringify({ artifacts: firstPage }),
          invalidResponse,
        ],
        preflightStatusByArtifactId: {
          "1003": JSON.stringify({
            schema_version: 1,
            outcome: "blocked",
            reason: "platform_preflight",
            recorded_at: "2026-09-21T18:00:00Z",
          }),
        },
      });

      expect(result.status).toBe(0);
      expect(result.preflightArtifactListRequests).toBe(2);
      expect(result.summary).toContain(
        "## Last successful Playwright browser-cache canary",
      );
      expect(result.summary).toContain("- Outcome: `success`");
      expect(result.summary).toContain(
        "## Recent blocked Playwright browser-cache canary preflights",
      );
      expect(result.summary).toContain("- History: Incomplete.");
      expect(result.summary).toContain("- Status: `blocked`");
      expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    },
  );

  it("labels blocked history incomplete when its first page fails without hiding canary status", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 1001,
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T18:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      }),
      preflightArtifactListStatuses: ["404"],
    });

    expect(result.status).toBe(0);
    expect(result.preflightArtifactListRequests).toBe(1);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- History: Incomplete.");
    expect(result.summary).not.toContain("- Status: `blocked`");
  });

  it("keeps valid blocked history when a downloaded preflight archive is unreadable", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 993,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
          {
            id: 992,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
        ],
      }),
      preflightStatusByArtifactId: {
        "993": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T19:00:00Z",
        }),
        "992": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
        }),
      },
      unreadablePreflightArtifactIds: ["993"],
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    expect(result.summary).not.toContain("2026-09-21T19:00:00Z");
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(1);
  });

  it("recovers an unreadable blocked artifact from its matching workflow log without duplicating history", () => {
    const recordedAt = "2026-09-21T19:00:00Z";
    const runId = "19000";
    const jobId = "19001";
    const fallbackRecord = {
      schema_version: 1,
      outcome: "blocked",
      reason: "platform_preflight",
      recorded_at: recordedAt,
      run_url: `https://github.com/fixture/repository/actions/runs/${runId}`,
      credentials: "fixture-token",
      unvalidated_field: "untrusted-fallback-record-content",
      runner_path: "/log-runner/private/path",
    };
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 993,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: recordedAt,
          },
          {
            id: 992,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
        ],
      }),
      preflightStatusByArtifactId: {
        "992": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
          run_url: "https://github.com/fixture/repository/actions/runs/18000",
        }),
      },
      unreadablePreflightArtifactIds: ["993"],
      nowEpoch: Date.parse("2026-09-21T20:00:00Z") / 1000,
      preflightFallbackRunResponses: [
        JSON.stringify({
          workflow_runs: [
            {
              id: Number(runId),
              event: "schedule",
              created_at: recordedAt,
            },
          ],
        }),
      ],
      preflightFallbackJobsByRunId: {
        [runId]: JSON.stringify({
          jobs: [
            {
              id: Number(jobId),
              name: "Warn when scheduled canary preflight blocks status collection",
            },
          ],
        }),
      },
      preflightFallbackLogsByJobId: {
        [jobId]: `untrusted-workflow-log-content fixture-token /log-runner/private/path\n2026-09-21T19:00:01Z VENDOR_WATCH_CANARY_PREFLIGHT_FALLBACK_V1 ${JSON.stringify(fallbackRecord)}\n`,
      },
    });
    const recoveredRunUrl = `https://github.com/fixture/repository/actions/runs/${runId}`;

    expect(result.status).toBe(0);
    expect(result.preflightFallbackLogDownloads).toBe(1);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(2);
    expect(
      result.summary.match(/- Recorded: `2026-09-21T19:00:00Z`/g),
    ).toHaveLength(1);
    expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    expect(result.summary.indexOf(recoveredRunUrl)).toBeLessThan(
      result.summary.indexOf(
        "https://github.com/fixture/repository/actions/runs/18000",
      ),
    );
    expect(result.summary.split(recoveredRunUrl)).toHaveLength(2);
    for (const untrustedValue of [
      "fixture-token",
      "unvalidated_field",
      "untrusted-fallback-record-content",
      "untrusted-workflow-log-content",
      "/log-runner/private/path",
    ]) {
      expect(result.summary).not.toContain(untrustedValue);
      expect(result.output).not.toContain(untrustedValue);
    }
  });

  it("fills the three-record blocked history from usable archives after newer damage", () => {
    const preflightArtifactName =
      "vendor-watch-browser-cache-canary-preflight-blocked";
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 995,
            name: preflightArtifactName,
            expired: false,
            created_at: "2026-09-21T22:00:00Z",
          },
          {
            id: 994,
            name: preflightArtifactName,
            expired: false,
            created_at: "2026-09-21T21:00:00Z",
          },
          {
            id: 993,
            name: preflightArtifactName,
            expired: false,
            created_at: "2026-09-21T20:00:00Z",
          },
          {
            id: 992,
            name: preflightArtifactName,
            expired: false,
            created_at: "2026-09-21T19:00:00Z",
          },
          {
            id: 991,
            name: preflightArtifactName,
            expired: false,
            created_at: "2026-09-21T18:00:00Z",
          },
          {
            id: 990,
            name: preflightArtifactName,
            expired: false,
            created_at: "2026-09-21T17:00:00Z",
          },
        ],
      }),
      preflightStatusByArtifactId: {
        "993": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T20:00:00Z",
        }),
        "992": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T19:00:00Z",
        }),
        "991": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
        }),
        "990": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T17:00:00Z",
        }),
      },
      unreadablePreflightArtifactIds: ["995", "994"],
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(3);
    expect(result.summary).toContain("- Recorded: `2026-09-21T20:00:00Z`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T19:00:00Z`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    expect(result.summary).not.toContain("2026-09-21T22:00:00Z");
    expect(result.summary).not.toContain("2026-09-21T21:00:00Z");
    expect(result.summary).not.toContain("2026-09-21T17:00:00Z");
    expect(
      result.summary.indexOf("2026-09-21T20:00:00Z"),
    ).toBeLessThan(result.summary.indexOf("2026-09-21T19:00:00Z"));
    expect(
      result.summary.indexOf("2026-09-21T19:00:00Z"),
    ).toBeLessThan(result.summary.indexOf("2026-09-21T18:00:00Z"));
  });

  it("continues into later artifact pages to find the three newest usable blocked records", () => {
    const preflightArtifactName =
      "vendor-watch-browser-cache-canary-preflight-blocked";
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: preflightArtifactName,
      expired: true,
      created_at: "2026-09-21T15:00:00Z",
    }));
    const usableSecondPage = [
      {
        id: 103,
        name: preflightArtifactName,
        expired: false,
        created_at: "2026-09-21T18:00:00Z",
      },
      {
        id: 102,
        name: preflightArtifactName,
        expired: false,
        created_at: "2026-09-21T17:00:00Z",
      },
      {
        id: 101,
        name: preflightArtifactName,
        expired: false,
        created_at: "2026-09-21T16:00:00Z",
      },
    ];
    const secondPage = [
      ...usableSecondPage,
      ...Array.from({ length: 97 }, (_, index) => ({
        id: index + 200,
        name: preflightArtifactName,
        expired: true,
        created_at: "2026-09-21T15:00:00Z",
      })),
    ];
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({ artifacts: [] }),
      preflightArtifactResponses: [
        JSON.stringify({ artifacts: firstPage }),
        JSON.stringify({ artifacts: secondPage }),
      ],
      preflightStatusByArtifactId: {
        "101": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T16:00:00Z",
        }),
        "102": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T17:00:00Z",
        }),
        "103": JSON.stringify({
          schema_version: 1,
          outcome: "blocked",
          reason: "platform_preflight",
          recorded_at: "2026-09-21T18:00:00Z",
        }),
      },
    });

    expect(result.status).toBe(0);
    expect(result.preflightArtifactListRequests).toBe(2);
    expect(result.summary.match(/- Status: `blocked`/g)).toHaveLength(3);
    expect(result.summary).not.toContain("- History: Incomplete.");
    expect(result.summary).toContain("- Recorded: `2026-09-21T18:00:00Z`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T17:00:00Z`");
    expect(result.summary).toContain("- Recorded: `2026-09-21T16:00:00Z`");
  });

  it("keeps a successful baseline and its freshness warning when it follows a blocked preflight", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 289,
            name: "vendor-watch-browser-cache-canary-status",
            expired: false,
            created_at: "2026-09-14T18:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-14T18:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      }),
      preflightArtifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 989,
            name: "vendor-watch-browser-cache-canary-preflight-blocked",
            expired: false,
            created_at: "2026-09-14T17:00:00Z",
          },
        ],
      }),
      preflightStatusJson: JSON.stringify({
        schema_version: 1,
        outcome: "blocked",
        reason: "platform_preflight",
        recorded_at: "2026-09-14T17:00:00Z",
        raw_input: "untrusted-platform-input",
        artifact_contents: "untrusted-artifact-content",
        runner_path: "/runner-temp/private/path",
      }),
      preflightArtifactId: "989",
      nowEpoch: Date.parse("2026-09-21T18:01:00Z") / 1000,
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(
      "## Last successful Playwright browser-cache canary",
    );
    expect(result.summary).toContain("- Outcome: `success`");
    expect(result.summary).toContain("- Recorded: `2026-09-14T18:00:00Z`");
    expect(result.summary).toContain("- Age: `168 hours`");
    expect(result.summary).toContain(
      "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
    );
    expect(result.summary).toContain(
      "## Recent blocked Playwright browser-cache canary preflights",
    );
    expect(result.summary).toContain("- Status: `blocked`");
    expect(result.summary).toContain("- Recorded: `2026-09-14T17:00:00Z`");
    expect(result.summary).not.toContain("untrusted-platform-input");
    expect(result.summary).not.toContain("untrusted-artifact-content");
    expect(result.summary).not.toContain("/runner-temp/private/path");
  });

  it("keeps a permanent canary artifact failure unavailable without retrying", () => {
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        message: "fixture-raw-api-response",
      }),
      artifactListStatuses: ["401", "200"],
    });

    expect(result.status).toBe(0);
    expect(result.summary).toBe(unavailableBrowserCacheStatus);
    expect(result.output).not.toContain("retrying");
    expect(result.summary).not.toContain("fixture-raw-api-response");
    expect(result.summary).not.toContain("fixture-token");
    expect(result.summary).not.toContain("preview.replit.dev");
  });

  it.each([
    [
      "a missing artifact response",
      JSON.stringify({ artifacts: [] }),
      "",
    ],
    [
      "an expired artifact response",
      JSON.stringify({
        artifacts: [
          {
            id: 284,
            expired: true,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
        message: "fixture-raw-api-response",
      }),
      "",
    ],
    [
      "malformed status JSON",
      JSON.stringify({
        artifacts: [{ id: 284, expired: false, created_at: "2026-09-21T15:00:00Z" }],
        message: "fixture-raw-api-response",
      }),
      '{"schema_version":1,"outcome":"success","recorded_at":',
    ],
    [
      "an unsafe job link",
      JSON.stringify({
        artifacts: [{ id: 284, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "2026-09-21T16:00:00Z",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456?token=fixture-token",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
        preview_url: "https://preview.replit.dev/fixture-secret",
      }),
    ],
  ])(
    "renders only the safe unavailable status for %s",
    (_caseName, artifactResponse, statusJson) => {
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse,
        statusJson,
      });

      expect(summary).toBe(unavailableBrowserCacheStatus);
      expect(summary).not.toContain("https://preview.replit.dev/");
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("fixture-raw-api-response");
      expect(summary).not.toContain("123");
      expect(summary).not.toContain("1.55.0");
    },
  );

  it.each([
    [2, "malformed platform outcome", { outcome: "unknown" }],
    [2, "missing platform outcome", {}],
    [3, "malformed platform outcome", { outcome: "unknown" }],
    [3, "missing platform outcome", {}],
  ] as const)(
    "renders only the safe unavailable status for a schema-%s %s",
    (schemaVersion, _fixtureName, invalidPlatformOutcome) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (runnerPlatform, index) => ({
          runner_platform: runnerPlatform,
          ...(index === 1 ? invalidPlatformOutcome : { outcome: "success" }),
          seed_outcome: "success",
          restore_outcome: "success",
          ...(schemaVersion === 3
            ? {
                playwright_version: "1.55.0",
                runner_os: ["Linux", "Windows", "macOS"][index],
                runner_arch: index === 2 ? "ARM64" : "X64",
                runner_image_os: ["ubuntu22", "win22", "macos14"][index],
                runner_image_version: "20260215.1",
              }
            : {}),
          seed_job_url:
            index === 1
              ? "https://github.com/fixture/repository/actions/runs/123/job/456?token=fixture-token"
              : `https://github.com/fixture/repository/actions/runs/123/job/${470 + index * 2}`,
          restore_job_url:
            index === 1
              ? "https://preview.replit.dev/fixture-secret"
              : `https://github.com/fixture/repository/actions/runs/123/job/${471 + index * 2}`,
        }),
      );

      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion === 2 ? 295 : 296,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
          message: "fixture-raw-api-response",
        }),
        statusJson: JSON.stringify({
          schema_version: schemaVersion,
          outcome: "success",
          canary_outcome: "success",
          recorded_at: "2026-09-21T16:00:00Z",
          workflow_metadata: "fixture-raw-workflow-metadata",
          credential: "fixture-token",
          preview_url: "https://preview.replit.dev/fixture-secret",
          platforms,
        }),
      });

      expect(result.status).toBe(0);
      expect(result.summary).toBe(unavailableBrowserCacheStatus);
      expect(result.summary).not.toContain("fixture-raw-api-response");
      expect(result.summary).not.toContain("fixture-raw-workflow-metadata");
      expect(result.summary).not.toContain("fixture-token");
      expect(result.summary).not.toContain("preview.replit.dev");
      expect(result.summary).not.toContain("github.com/fixture/repository");
      expect(result.summary).not.toContain("123");
    },
  );

  it.each(["gnu", "bsd"] as const)(
    "keeps an invalid timezone offset non-failing and metadata-free on %s date",
    (dateFlavor) => {
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: 285,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 1,
          outcome: "success",
          recorded_at: "2026-09-20T16:00:00+0599",
          playwright_version: "1.55.0",
          runner_os: "Linux",
          runner_arch: "X64",
          runner_image_os: "ubuntu22",
          runner_image_version: "20260215.1",
          seed_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/456",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/789",
          workflow_metadata: "fixture-raw-workflow-metadata",
        }),
        dateFlavor,
      });

      expect(result.status).toBe(0);
      expect(result.summary).toContain("- Outcome: `success`");
      expect(result.summary).toContain(
        "- Age: unavailable (the recorded timestamp could not be parsed safely.)",
      );
      expect(result.summary).not.toContain("fixture-raw-workflow-metadata");
      expect(result.summary).not.toContain("fixture-token");
      expect(result.summary).not.toContain("preview.replit.dev");
      expect(result.summary).toContain(
        "Credentials and preview URLs are omitted from this status.",
      );
    },
  );

  it.each([
    ["invalid month", "2026-13-20T16:00:00Z"],
    ["invalid day", "2026-02-30T16:00:00Z"],
    ["invalid clock value", "2026-09-20T24:00:00Z"],
    ["invalid minute", "2026-09-20T16:60:00Z"],
    ["invalid second", "2026-09-20T16:00:60Z"],
  ] as const)(
    "keeps an invalid calendar or clock value non-failing and metadata-free on GNU and BSD date paths (%s)",
    (_fixtureName, recordedAt) => {
      for (const dateFlavor of ["gnu", "bsd"] as const) {
        const result = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: 286,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: 1,
            outcome: "success",
            recorded_at: recordedAt,
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "X64",
            runner_image_os: "ubuntu22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/456",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/789",
            workflow_metadata: "fixture-raw-workflow-metadata",
          }),
          dateFlavor,
        });

        expect(result.status).toBe(0);
        expect(result.summary).toContain("- Outcome: `success`");
        expect(result.summary).toContain(
          "- Age: unavailable (the recorded timestamp could not be parsed safely.)",
        );
        expect(result.summary).not.toContain(
          "Warning: The last successful browser-cache canary is",
        );
        expect(result.summary).not.toContain("fixture-raw-workflow-metadata");
        expect(result.summary).not.toContain("fixture-token");
        expect(result.summary).not.toContain("preview.replit.dev");
        expect(result.summary).toContain(
          "Credentials and preview URLs are omitted from this status.",
        );
      }
    },
  );

  it.each([
    [2, "invalid minute", "2026-09-20T16:60:00Z"],
    [2, "invalid second", "2026-09-20T16:00:60Z"],
    [3, "invalid minute", "2026-09-20T16:60:00Z"],
    [3, "invalid second", "2026-09-20T16:00:60Z"],
  ] as const)(
    "keeps a malformed schema-%s multi-runner timestamp non-failing and metadata-free on GNU and BSD date paths (%s)",
    (schemaVersion, _fixtureName, recordedAt) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (runnerPlatform, index) => ({
          runner_platform: runnerPlatform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          ...(schemaVersion === 3
            ? {
                playwright_version: "1.55.0",
                runner_os: ["Linux", "Windows", "macOS"][index],
                runner_arch: index === 2 ? "ARM64" : "X64",
                runner_image_os: ["ubuntu22", "win22", "macos14"][index],
                runner_image_version: "20260215.1",
              }
            : {}),
          seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${510 + index * 2}`,
          restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${511 + index * 2}`,
        }),
      );

      for (const dateFlavor of ["gnu", "bsd"] as const) {
        const result = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: schemaVersion === 2 ? 291 : 292,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: schemaVersion,
            outcome: "success",
            canary_outcome: "success",
            recorded_at: recordedAt,
            workflow_metadata: "fixture-raw-workflow-metadata",
            unsafe_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/456?token=fixture-token",
            platforms,
          }),
          dateFlavor,
        });

        expect(result.status).toBe(0);
        expect(result.summary).toContain("- Status record: `success`");
        expect(result.summary).toContain("- Canary outcome: `success`");
        expect(result.summary).toContain(
          "- Age: unavailable (the recorded timestamp could not be parsed safely.)",
        );
        expect(result.summary).not.toContain(
          "Warning: The last successful browser-cache canary is",
        );
        expect(result.summary).not.toContain("fixture-raw-workflow-metadata");
        expect(result.summary).not.toContain("fixture-token");
        expect(result.summary).not.toContain("preview.replit.dev");
      }
    },
  );

  it.each([
    [
      "fresh",
      "2026-09-20T16:00:00Z",
      "2026-09-20T21:30:00+05:30",
      "2026-09-20T12:00:00-04:00",
      "2026-09-20T12:00:00-0400",
      "- Age: `24 hours`",
      "",
    ],
    [
      "stale",
      "2026-09-14T15:59:59Z",
      "2026-09-14T21:29:59+05:30",
      "2026-09-14T11:59:59-04:00",
      "2026-09-14T11:59:59-0400",
      "- Age: `168 hours`",
      "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
    ],
    [
      "future-dated",
      "2026-09-21T16:17:00Z",
      "2026-09-21T21:47:00+05:30",
      "2026-09-21T12:17:00-04:00",
      "2026-09-21T12:17:00-0400",
      "- Age: `0 hours`",
      "Clock skew amount: 17 minutes ahead of the workflow clock.",
    ],
  ] as const)(
    "keeps UTC and positive/negative explicit-offset %s canary timestamps equivalent on hosted date environments",
    (
      _caseName,
      utcRecordedAt,
      positiveOffsetRecordedAt,
      negativeOffsetRecordedAt,
      negativeOffsetWithoutColonRecordedAt,
      expectedAge,
      expectedAdditional,
    ) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (platform, index) => ({
          runner_platform: platform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          playwright_version: "1.55.0",
          runner_os: ["Linux", "Windows", "macOS"][index],
          runner_arch: index === 2 ? "ARM64" : "X64",
          runner_image_os: ["ubuntu22", "win22", "macos14"][index],
          runner_image_version: "20260215.1",
          seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${610 + index * 2}`,
          restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${611 + index * 2}`,
        }),
      );

      for (const [dateFlavor, recordedAt] of [
        ["gnu", utcRecordedAt],
        ["gnu", positiveOffsetRecordedAt],
        ["gnu", negativeOffsetRecordedAt],
        ["gnu", negativeOffsetWithoutColonRecordedAt],
        ["bsd", utcRecordedAt],
        ["bsd", positiveOffsetRecordedAt],
        ["bsd", negativeOffsetRecordedAt],
        ["bsd", negativeOffsetWithoutColonRecordedAt],
      ] as const) {
        const result = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: 610,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: 3,
            outcome: "success",
            canary_outcome: "success",
            recorded_at: recordedAt,
            workflow_metadata: "fixture-raw-workflow-metadata",
            platforms,
          }),
          nowEpoch: 1790006400,
          dateFlavor,
        });

        expect(result.status).toBe(0);
        expect(result.summary).toContain("- Status record: `success`");
        expect(result.summary).toContain("- Canary outcome: `success`");
        expect(result.summary).toContain(expectedAge);
        expect(result.summary).not.toContain("unavailable");
        expect(result.summary).not.toContain("fixture-token");
        expect(result.summary).not.toContain("preview.replit.dev");
        expect(result.summary).not.toContain("fixture-raw-workflow-metadata");
        if (expectedAdditional.startsWith("Warning:")) {
          expect(result.summary).toContain(expectedAdditional);
        } else if (expectedAdditional) {
          expect(result.summary).toContain(
            "Clock skew detected: the last successful browser-cache canary timestamp is ahead of the workflow clock; treating its age as 0 hours.",
          );
          expect(result.summary).toContain(expectedAdditional);
        } else {
          expect(result.summary).not.toContain(
            "Warning: The last successful browser-cache canary is",
          );
          expect(result.summary).not.toContain("Clock skew detected:");
        }
      }
    },
  );

  it.each([
    [
      "fresh",
      "2026-09-20T16:00:00.125Z",
      "2026-09-20T21:30:00.125+05:30",
      "2026-09-20T12:00:00.125-04:00",
      "- Age: `24 hours`",
      "",
    ],
    [
      "stale",
      "2026-09-14T15:59:59.875Z",
      "2026-09-14T21:29:59.875+05:30",
      "2026-09-14T11:59:59.875-04:00",
      "- Age: `168 hours`",
      "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
    ],
    [
      "future-dated",
      "2026-09-21T16:17:00.500Z",
      "2026-09-21T21:47:00.500+05:30",
      "2026-09-21T12:17:00.500-04:00",
      "- Age: `0 hours`",
      "Clock skew amount: 17 minutes ahead of the workflow clock.",
    ],
  ] as const)(
    "keeps fractional-second UTC and explicit-offset %s canary timestamps equivalent on hosted date environments",
    (
      _caseName,
      utcRecordedAt,
      positiveOffsetRecordedAt,
      negativeOffsetRecordedAt,
      expectedAge,
      expectedAdditional,
    ) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (platform, index) => ({
          runner_platform: platform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          playwright_version: "1.55.0",
          runner_os: ["Linux", "Windows", "macOS"][index],
          runner_arch: index === 2 ? "ARM64" : "X64",
          runner_image_os: ["ubuntu22", "win22", "macos14"][index],
          runner_image_version: "20260215.1",
          seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${640 + index * 2}`,
          restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${641 + index * 2}`,
        }),
      );

      for (const [dateFlavor, recordedAt] of [
        ["gnu", utcRecordedAt],
        ["gnu", positiveOffsetRecordedAt],
        ["gnu", negativeOffsetRecordedAt],
        ["bsd", utcRecordedAt],
        ["bsd", positiveOffsetRecordedAt],
        ["bsd", negativeOffsetRecordedAt],
      ] as const) {
        const result = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: 640,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: 3,
            outcome: "success",
            canary_outcome: "success",
            recorded_at: recordedAt,
            workflow_metadata: "fixture-raw-workflow-metadata",
            platforms,
          }),
          nowEpoch: 1790006400,
          dateFlavor,
        });

        expect(result.status).toBe(0);
        expect(result.summary).toContain("- Status record: `success`");
        expect(result.summary).toContain("- Canary outcome: `success`");
        expect(result.summary).toContain(expectedAge);
        expect(result.summary).not.toContain("unavailable");
        expect(result.summary).not.toContain("fixture-token");
        expect(result.summary).not.toContain("preview.replit.dev");
        expect(result.summary).not.toContain("fixture-raw-workflow-metadata");
        if (expectedAdditional.startsWith("Warning:")) {
          expect(result.summary).toContain(expectedAdditional);
        } else if (expectedAdditional) {
          expect(result.summary).toContain(
            "Clock skew detected: the last successful browser-cache canary timestamp is ahead of the workflow clock; treating its age as 0 hours.",
          );
          expect(result.summary).toContain(expectedAdditional);
        } else {
          expect(result.summary).not.toContain(
            "Warning: The last successful browser-cache canary is",
          );
          expect(result.summary).not.toContain("Clock skew detected:");
        }
      }
    },
  );

  it.each([
    ["ubuntu-latest", "gnu"],
    ["windows-latest", "gnu"],
    ["macos-latest", "bsd"],
  ] as const)(
    "keeps canary age semantics consistent on the %s hosted date environment",
    (runnerPlatform, dateFlavor) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (platform, index) => ({
          runner_platform: platform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          playwright_version: "1.55.0",
          runner_os: ["Linux", "Windows", "macOS"][index],
          runner_arch: index === 2 ? "ARM64" : "X64",
          runner_image_os: ["ubuntu22", "win22", "macos14"][index],
          runner_image_version: "20260215.1",
          seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${620 + index * 2}`,
          restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${621 + index * 2}`,
        }),
      );
      const cases = [
        {
          name: "fresh",
          recordedAt: "2026-09-20T16:00:00Z",
          expected: "- Age: `24 hours`",
        },
        {
          name: "stale",
          recordedAt: "2026-09-14T15:59:59Z",
          expected: "- Age: `168 hours`",
          warning:
            "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
        },
        {
          name: "future-dated",
          recordedAt: "2026-09-21T16:17:00Z",
          expected: "- Age: `0 hours`",
          skew: "Clock skew amount: 17 minutes ahead of the workflow clock.",
        },
        {
          name: "unsupported-range",
          recordedAt: "0000-01-01T00:00:00Z",
          expected:
            "- Age: unavailable (the recorded timestamp is outside the supported status-reporting range.)",
        },
      ] as const;

      for (const [index, fixture] of cases.entries()) {
        const result = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: 620 + index,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: 3,
            outcome: "success",
            canary_outcome: "success",
            recorded_at: fixture.recordedAt,
            platforms,
          }),
          nowEpoch: 1790006400,
          dateFlavor,
        });

        expect(result.status).toBe(0);
        expect(result.summary).toContain("- Status record: `success`");
        expect(result.summary).toContain("- Canary outcome: `success`");
        expect(result.summary).toContain(fixture.expected);
        expect(result.summary).not.toContain("fixture-token");
        expect(result.summary).not.toContain("preview.replit.dev");
        if ("warning" in fixture) {
          expect(result.summary).toContain(fixture.warning);
        } else {
          expect(result.summary).not.toContain(
            "Warning: The last successful browser-cache canary is",
          );
        }
        if ("skew" in fixture) {
          expect(result.summary).toContain(
            "Clock skew detected: the last successful browser-cache canary timestamp is ahead of the workflow clock; treating its age as 0 hours.",
          );
          expect(result.summary).toContain(fixture.skew);
        } else {
          expect(result.summary).not.toContain("Clock skew detected:");
        }
      }
    },
  );

  it.each([
    ["ubuntu-latest", "gnu"],
    ["windows-latest", "gnu"],
    ["macos-latest", "bsd"],
  ] as const)(
    "accepts the supported lower and upper canary timestamps on the %s hosted date environment",
    (runnerPlatform, dateFlavor) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (platform, index) => ({
          runner_platform: platform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          playwright_version: "1.55.0",
          runner_os: ["Linux", "Windows", "macOS"][index],
          runner_arch: index === 2 ? "ARM64" : "X64",
          runner_image_os: ["ubuntu22", "win22", "macos14"][index],
          runner_image_version: "20260215.1",
          seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${630 + index * 2}`,
          restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${631 + index * 2}`,
        }),
      );
      const boundaryCases = [
        {
          recordedAt: "0001-01-01T00:00:00Z",
          expected: "- Age: `more than 100 years`",
          additional:
            "Warning: The last successful browser-cache canary is more than 100 years old, exceeding the 7-day freshness window.",
        },
        {
          recordedAt: "9999-12-31T23:59:59Z",
          expected: "- Age: `0 hours`",
          additional:
            "Clock skew amount: more than 100 years ahead of the workflow clock.",
        },
      ] as const;

      for (const [index, fixture] of boundaryCases.entries()) {
        const result = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: 630 + index,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: 3,
            outcome: "success",
            canary_outcome: "success",
            recorded_at: fixture.recordedAt,
            platforms,
          }),
          nowEpoch: 1790006400,
          dateFlavor,
        });

        expect(result.status).toBe(0);
        expect(result.summary).toContain(fixture.expected);
        expect(result.summary).toContain(fixture.additional);
        expect(result.summary).not.toContain("fixture-token");
        expect(result.summary).not.toContain("preview.replit.dev");
      }
    },
  );

  it.each([
    ["fresh", "2026-09-20T16:00:00Z", 24, false],
    ["boundary", "2026-09-14T16:00:00Z", 168, false],
    ["stale", "2026-09-14T15:59:59Z", 168, true],
    ["future-dated", "2026-09-22T16:00:00Z", 0, false],
  ] as const)(
    "handles a %s canary at the seven-day freshness boundary",
    (_caseName, recordedAt, ageHours, isStale) => {
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: 286,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 1,
          outcome: "success",
          recorded_at: recordedAt,
          playwright_version: "1.55.0",
          runner_os: "Linux",
          runner_arch: "X64",
          runner_image_os: "ubuntu22",
          runner_image_version: "20260215.1",
          seed_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/456",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/789",
        }),
        nowEpoch: 1790006400,
      });

      expect(summary).toContain(`- Age: \`${ageHours} hours\``);
      expect(summary).toContain(
        "Credentials and preview URLs are omitted from this status.",
      );
      if (isStale) {
        expect(summary).toContain(
          "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
        );
        expect(summary).toContain(
          "The release check will continue; run the scheduled or manual refresh canary to establish a current runner-image-qualified baseline.",
        );
      } else {
        expect(summary).not.toContain(
          "Warning: The last successful browser-cache canary is",
        );
      }
    },
  );

  it("uses the saved canary run time for freshness, not the later artifact upload time", () => {
    const uploadedAt = "2026-09-21T15:59:59Z";
    const recordedAt = "2026-09-14T15:59:59Z";
    const result = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 286,
            expired: false,
            created_at: uploadedAt,
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: recordedAt,
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/456",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/789",
      }),
      nowEpoch: Date.parse("2026-09-21T16:00:00Z") / 1000,
    });

    expect(result.status).toBe(0);
    expect(result.summary).toContain(`- Recorded: \`${recordedAt}\``);
    expect(result.summary).toContain("- Age: `168 hours`");
    expect(result.summary).toContain(
      "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
    );
    expect(result.summary).not.toContain(uploadedAt);
  });

  it.each([
    [2, "just below", "2026-09-14T16:00:02Z", 167, false, ""],
    [2, "just above", "2026-09-14T15:58:58Z", 168, true, ""],
    [2, "future-dated", "2026-09-22T16:00:00Z", 0, false, "24 hours"],
    [
      2,
      "future-dated by less than one minute",
      "2026-09-21T16:00:30Z",
      0,
      false,
      "less than 1 minute",
    ],
    [
      2,
      "future-dated by minutes",
      "2026-09-21T16:17:00Z",
      0,
      false,
      "17 minutes",
    ],
    [
      2,
      "future-dated by mixed hours and minutes",
      "2026-09-21T18:23:00Z",
      0,
      false,
      "2 hours 23 minutes",
    ],
    [
      2,
      "extremely future-dated",
      "9999-12-31T23:59:59Z",
      0,
      false,
      "more than 100 years",
    ],
    [3, "just below", "2026-09-14T16:00:02Z", 167, false, ""],
    [3, "just above", "2026-09-14T15:58:58Z", 168, true, ""],
    [3, "future-dated", "2026-09-22T16:00:00Z", 0, false, "24 hours"],
    [
      3,
      "future-dated by less than one minute",
      "2026-09-21T16:00:30Z",
      0,
      false,
      "less than 1 minute",
    ],
    [
      3,
      "future-dated by minutes",
      "2026-09-21T16:17:00Z",
      0,
      false,
      "17 minutes",
    ],
    [
      3,
      "future-dated by mixed hours and minutes",
      "2026-09-21T18:23:00Z",
      0,
      false,
      "2 hours 23 minutes",
    ],
    [
      3,
      "extremely future-dated",
      "9999-12-31T23:59:59Z",
      0,
      false,
      "more than 100 years",
    ],
  ] as const)(
    "keeps a credential-free schema-%s canary status safe %s the seven-day cutoff",
    (
      schemaVersion,
      _position,
      recordedAt,
      ageHours,
      isStale,
      expectedSkewDuration,
    ) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (runnerPlatform, index) => ({
          runner_platform: runnerPlatform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          ...(schemaVersion === 3
            ? {
                playwright_version: "1.55.0",
                runner_os: ["Linux", "Windows", "macOS"][index],
                runner_arch: index === 2 ? "ARM64" : "X64",
                runner_image_os: ["ubuntu22", "win22", "macos14"][index],
                runner_image_version: "20260215.1",
              }
            : {}),
          seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${530 + index * 2}`,
          restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${531 + index * 2}`,
        }),
      );
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion === 2 ? 295 : 296,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: schemaVersion,
          outcome: "success",
          canary_outcome: "success",
          recorded_at: recordedAt,
          platforms,
        }),
        nowEpoch: 1790006400,
      });

      expect(result.status).toBe(0);
      expect(result.summary).toContain("- Status record: `success`");
      expect(result.summary).toContain("- Canary outcome: `success`");
      expect(result.summary).toContain(`- Age: \`${ageHours} hours\``);
      expect(result.summary).not.toContain("fixture-token");
      expect(result.summary).not.toContain("preview.replit.dev");
      if (isStale) {
        expect(result.summary).toContain(
          "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
        );
        expect(result.summary).toContain(
          "The release check will continue; run the scheduled or manual refresh canary to establish a current runner-image-qualified baseline.",
        );
      } else {
        expect(result.summary).not.toContain(
          "Warning: The last successful browser-cache canary is",
        );
      }
      if (expectedSkewDuration) {
        const skewSummary = result.summary
          .split("\n")
          .filter((line) => line.startsWith("Clock skew"))
          .join("\n");

        expect(result.summary).toContain(
          "Clock skew detected: the last successful browser-cache canary timestamp is ahead of the workflow clock; treating its age as 0 hours.",
        );
        expect(result.summary).toContain(
          `Clock skew amount: ${expectedSkewDuration} ahead of the workflow clock.`,
        );
        expect(skewSummary.length).toBeLessThanOrEqual(200);
        expect(skewSummary).not.toMatch(
          /fixture-token|preview\.replit\.dev|fixture\/repository|actions\/runs|1\.55\.0/,
        );
        expect(result.summary).not.toContain(
          "exceeding the 7-day freshness window",
        );
      } else {
        expect(result.summary).not.toContain("Clock skew detected:");
      }
    },
  );

  it.each([2, 3] as const)(
    "bounds an extremely old schema-%s canary age without leaking workflow metadata",
    (schemaVersion) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (runnerPlatform, index) => ({
          runner_platform: runnerPlatform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          ...(schemaVersion === 3
            ? {
                playwright_version: "1.55.0",
                runner_os: ["Linux", "Windows", "macOS"][index],
                runner_arch: index === 2 ? "ARM64" : "X64",
                runner_image_os: ["ubuntu22", "win22", "macos14"][index],
                runner_image_version: "20260215.1",
              }
            : {}),
          seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${540 + index * 2}`,
          restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${541 + index * 2}`,
        }),
      );
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion === 2 ? 297 : 298,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: schemaVersion,
          outcome: "success",
          canary_outcome: "success",
          recorded_at: "0001-01-01T00:00:00Z",
          platforms,
        }),
        nowEpoch: 1790006400,
      });

      expect(result.status).toBe(0);
      expect(result.summary).toContain("- Status record: `success`");
      expect(result.summary).toContain("- Canary outcome: `success`");
      expect(result.summary).toContain("- Age: `more than 100 years`");
      expect(result.summary).toContain(
        "Warning: The last successful browser-cache canary is more than 100 years old, exceeding the 7-day freshness window.",
      );
      expect(result.summary).toContain(
        "The release check will continue; run the scheduled or manual refresh canary to establish a current runner-image-qualified baseline.",
      );
      expect(result.summary).not.toContain("fixture-token");
      expect(result.summary).not.toContain("preview.replit.dev");
      expect(result.summary).not.toContain("raw_workflow_metadata");
    },
  );

  it("keeps a valid canary readable when recorded_at cannot be parsed", () => {
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          {
            id: 288,
            expired: false,
            created_at: "2026-09-21T15:00:00Z",
          },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 1,
        outcome: "success",
        recorded_at: "not-a-timestamp",
        playwright_version: "1.55.0",
        runner_os: "Linux",
        runner_arch: "X64",
        runner_image_os: "ubuntu22",
        runner_image_version: "20260215.1",
        seed_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/480",
        restore_job_url:
          "https://github.com/fixture/repository/actions/runs/123/job/481",
      }),
    });

    expect(summary).toContain("- Outcome: `success`");
    expect(summary).toContain(
      "- Age: unavailable (the recorded timestamp could not be parsed safely.)",
    );
    expect(summary).not.toContain(
      "Warning: The last successful browser-cache canary is",
    );
  });

  it.each([
    [2, "before", "0000-01-01T00:00:00Z"],
    [2, "after", "10000-01-01T00:00:00Z"],
    [3, "before", "0000-01-01T00:00:00Z"],
    [3, "after", "10000-01-01T00:00:00Z"],
  ] as const)(
    "keeps a schema-%s canary readable when recorded_at is %s the supported status range",
    (schemaVersion, _position, recordedAt) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (runnerPlatform, index) => ({
          runner_platform: runnerPlatform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          ...(schemaVersion === 3
            ? {
                playwright_version: "1.55.0",
                runner_os: ["Linux", "Windows", "macOS"][index],
                runner_arch: index === 2 ? "ARM64" : "X64",
                runner_image_os: ["ubuntu22", "win22", "macos14"][index],
                runner_image_version: "20260215.1",
              }
            : {}),
          seed_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/600",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/601",
        }),
      );
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion * 100 + (recordedAt.startsWith("0000") ? 99 : 100),
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: schemaVersion,
          outcome: "success",
          canary_outcome: "success",
          recorded_at: recordedAt,
          platforms,
        }),
        nowEpoch: 1790006400,
      });

      expect(summary).toContain("- Status record: `success`");
      expect(summary).toContain(
        "- Age: unavailable (the recorded timestamp is outside the supported status-reporting range.)",
      );
      expect(summary).not.toContain(
        "Warning: The last successful browser-cache canary is",
      );
    },
  );

  it.each([2, 3] as const)(
    "keeps a schema-%s canary readable when the workflow clock is outside the supported status range",
    (schemaVersion) => {
      const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"].map(
        (runnerPlatform) => ({
          runner_platform: runnerPlatform,
          outcome: "success",
          seed_outcome: "success",
          restore_outcome: "success",
          ...(schemaVersion === 3
            ? {
                playwright_version: "1.55.0",
                runner_os: "Linux",
                runner_arch: "X64",
                runner_image_os: "ubuntu22",
                runner_image_version: "20260215.1",
              }
            : {}),
          seed_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/602",
          restore_job_url:
            "https://github.com/fixture/repository/actions/runs/123/job/603",
        }),
      );
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion * 100 + 2,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: schemaVersion,
          outcome: "success",
          canary_outcome: "success",
          recorded_at: "2026-09-21T16:00:00Z",
          platforms,
        }),
        nowEpoch: 253402300800,
      });

      expect(summary).toContain("- Status record: `success`");
      expect(summary).toContain(
        "- Age: unavailable (the workflow timestamp could not be represented safely.)",
      );
      expect(summary).not.toContain(
        "Warning: The last successful browser-cache canary is",
      );
    },
  );

  it.each([
    [
      2,
      {
        schema_version: 2,
        outcome: "success",
        canary_outcome: "success",
        recorded_at: "not-a-schema-2-timestamp",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/490",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/491",
          },
          {
            runner_platform: "windows-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/492",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/493",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/494",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/495",
          },
        ],
      },
    ],
    [
      3,
      {
        schema_version: 3,
        outcome: "success",
        canary_outcome: "success",
        recorded_at: "not-a-schema-3-timestamp",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "X64",
            runner_image_os: "ubuntu22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/496",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/497",
          },
          {
            runner_platform: "windows-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Windows",
            runner_arch: "X64",
            runner_image_os: "win22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/498",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/499",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "macOS",
            runner_arch: "ARM64",
            runner_image_os: "macos14",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/500",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/501",
          },
        ],
      },
    ],
  ] as const)(
    "keeps a valid schema-%s canary readable when recorded_at cannot be parsed",
    (schemaVersion, statusRecord) => {
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion === 2 ? 289 : 290,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify(statusRecord),
      });

      expect(result.status).toBe(0);
      expect(result.summary).toContain("- Status record: `success`");
      expect(result.summary).toContain("- Canary outcome: `success`");
      expect(result.summary).toContain(
        "- Age: unavailable (the recorded timestamp could not be parsed safely.)",
      );
      expect(result.summary).not.toContain(
        "Warning: The last successful browser-cache canary is",
      );
    },
  );

  it.each([
    [
      2,
      {
        schema_version: 2,
        outcome: "success",
        canary_outcome: "success",
        recorded_at: "2026-09-14T15:59:59Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/502",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/503",
          },
          {
            runner_platform: "windows-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/504",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/505",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/506",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/507",
          },
        ],
      },
    ],
    [
      3,
      {
        schema_version: 3,
        outcome: "success",
        canary_outcome: "success",
        recorded_at: "2026-09-14T15:59:59Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "X64",
            runner_image_os: "ubuntu22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/508",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/509",
          },
          {
            runner_platform: "windows-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Windows",
            runner_arch: "X64",
            runner_image_os: "win22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/510",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/511",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "macOS",
            runner_arch: "ARM64",
            runner_image_os: "macos14",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/512",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/513",
          },
        ],
      },
    ],
  ] as const)(
    "renders age and warns without failing for a stale schema-%s canary",
    (schemaVersion, statusRecord) => {
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion === 2 ? 291 : 292,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify(statusRecord),
        nowEpoch: 1790006400,
      });

      expect(result.status).toBe(0);
      expect(result.summary).toContain("- Status record: `success`");
      expect(result.summary).toContain("- Canary outcome: `success`");
      expect(result.summary).toContain("- Age: `168 hours`");
      expect(result.summary).toContain(
        "Warning: The last successful browser-cache canary is 168 hours old, exceeding the 7-day freshness window.",
      );
      expect(result.summary).toContain(
        "The release check will continue; run the scheduled or manual refresh canary to establish a current runner-image-qualified baseline.",
      );
      expect(result.summary).not.toContain("fixture-token");
      expect(result.summary).not.toContain("preview.replit.dev");
    },
  );

  it.each([
    [
      2,
      {
        schema_version: 2,
        outcome: "success",
        canary_outcome: "success",
        recorded_at: "2026-09-14T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/514",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/515",
          },
          {
            runner_platform: "windows-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/516",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/517",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/518",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/519",
          },
        ],
      },
    ],
    [
      3,
      {
        schema_version: 3,
        outcome: "success",
        canary_outcome: "success",
        recorded_at: "2026-09-14T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "X64",
            runner_image_os: "ubuntu22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/520",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/521",
          },
          {
            runner_platform: "windows-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Windows",
            runner_arch: "X64",
            runner_image_os: "win22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/522",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/523",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "macOS",
            runner_arch: "ARM64",
            runner_image_os: "macos14",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/524",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/525",
          },
        ],
      },
    ],
  ] as const)(
    "keeps an exactly seven-day schema-%s canary fresh",
    (schemaVersion, statusRecord) => {
      const result = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: schemaVersion === 2 ? 293 : 294,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify(statusRecord),
        nowEpoch: 1790006400,
      });

      expect(result.status).toBe(0);
      expect(result.summary).toContain("- Status record: `success`");
      expect(result.summary).toContain("- Canary outcome: `success`");
      expect(result.summary).toContain("- Age: `168 hours`");
      expect(result.summary).not.toContain(
        "Warning: The last successful browser-cache canary is",
      );
      expect(result.summary).not.toContain("fixture-token");
      expect(result.summary).not.toContain("preview.replit.dev");
    },
  );

  it("renders every runner platform from a schema-2 canary status", () => {
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 285, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 2,
        outcome: "success",
        canary_outcome: "failure",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/456",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/457",
          },
          {
            runner_platform: "windows-latest",
            outcome: "failure",
            seed_outcome: "success",
            restore_outcome: "failure",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/458",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/459",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/460",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/461",
          },
        ],
      }),
    });

    expect(summary).toContain("## Last successful Playwright browser-cache canary");
    expect(summary).toContain("- Canary outcome: `failure`");
    expect(summary).toContain("Runner platform results:");
    expect(summary).toContain(
      "- `ubuntu-latest`: success (seed: success, fresh-runner restore: success)",
    );
    expect(summary).toContain(
      "- `windows-latest`: failure (seed: success, fresh-runner restore: failure)",
    );
    expect(summary).toContain(
      "- `macos-latest`: success (seed: success, fresh-runner restore: success)",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/458",
    );
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain("preview.replit.dev");
  });

  it("renders Playwright and hosted runner-image dimensions for every schema-3 platform", () => {
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 287, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 3,
        outcome: "success",
        canary_outcome: "failure",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "X64",
            runner_image_os: "ubuntu22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/470",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/471",
          },
          {
            runner_platform: "windows-latest",
            outcome: "failure",
            seed_outcome: "success",
            restore_outcome: "failure",
            playwright_version: "1.55.0",
            runner_os: "Windows",
            runner_arch: "X64",
            runner_image_os: "win22",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/472",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/473",
          },
          {
            runner_platform: "macos-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "macOS",
            runner_arch: "ARM64",
            runner_image_os: "macos14",
            runner_image_version: "20260215.1",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/474",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/475",
          },
        ],
      }),
    });

    expect(summary).toContain("- Canary outcome: `failure`");
    expect(summary).toContain("- Playwright version: `1.55.0`");
    expect(summary).toContain("- Runner OS: `Linux`");
    expect(summary).toContain("- Runner architecture: `X64`");
    expect(summary).toContain("- Runner image OS: `ubuntu22`");
    expect(summary).toContain("- Runner image version: `20260215.1`");
    expect(summary).toContain("- Runner image OS: `win22`");
    expect(summary).toContain("- Runner image OS: `macos14`");
    expect(summary).not.toContain("ImageOS");
    expect(summary).not.toContain("ImageVersion");
    expect(summary).not.toContain("preview.replit.dev");
  });

  it.each([
    ["seed_outcome", "unsafe", "https://fixture.example/step?token=fixture-token"],
    ["seed_outcome", "empty", ""],
    ["seed_outcome", "placeholder", "unknown"],
    ["seed_outcome", "unexpected", "Linux (fixture-runner-unexpected)"],
    ["restore_outcome", "unsafe", "https://fixture.example/step?token=fixture-token"],
    ["restore_outcome", "empty", ""],
    ["restore_outcome", "placeholder", "unknown"],
    ["restore_outcome", "unexpected", "Linux (fixture-runner-unexpected)"],
  ] as const)(
    "renders a safe unavailable %s value for %s schema-3 canary outcomes",
    (malformedField, _fixtureName, malformedValue) => {
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            { id: 729, expired: false, created_at: "2026-09-21T15:00:00Z" },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 3,
          outcome: "success",
          canary_outcome: "success",
          recorded_at: "2026-09-21T16:00:00Z",
          platforms: [
            {
              runner_platform: "ubuntu-latest",
              outcome: "success",
              seed_outcome: "success",
              restore_outcome: "success",
              [malformedField]: malformedValue,
              playwright_version: "1.55.0",
              runner_os: "Linux",
              runner_arch: "X64",
              runner_image_os: "ubuntu22",
              runner_image_version: "20260215.1",
              seed_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/729",
              restore_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/730",
            },
            ...["windows-latest", "macos-latest"].map((runner_platform, index) => ({
              runner_platform,
              outcome: "success",
              seed_outcome: "success",
              restore_outcome: "success",
              playwright_version: "1.55.0",
              runner_os: index === 0 ? "Windows" : "macOS",
              runner_arch: index === 0 ? "X64" : "ARM64",
              runner_image_os: index === 0 ? "win22" : "macos14",
              runner_image_version: "20260215.1",
              seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${731 + index * 2}`,
              restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${732 + index * 2}`,
            })),
          ],
        }),
      });

      const unavailableOutcome =
        "unavailable (the canary step outcome was not recognized.)";
      const expectedStatusLine =
        malformedField === "seed_outcome"
          ? `- \`ubuntu-latest\`: success (seed: ${unavailableOutcome}, fresh-runner restore: success)`
          : `- \`ubuntu-latest\`: success (seed: success, fresh-runner restore: ${unavailableOutcome})`;

      expect(summary).toContain(expectedStatusLine);
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/729",
      );
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/730",
      );
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/731",
      );
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/732",
      );
      if (malformedValue) {
        expect(summary).not.toContain(malformedValue);
      }
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("fixture-runner-unexpected");
      expect(summary).not.toContain("preview.replit.dev");
    },
  );

  it.each([2, 3] as const)(
    "explains %s runner outcomes without exposing extra metadata",
    (schemaVersion) => {
      const createPlatform = (
        runnerPlatform: string,
        outcome: JobResult,
        index: number,
      ) => ({
        runner_platform: runnerPlatform,
        outcome,
        seed_outcome: outcome === "skipped" ? "skipped" : outcome,
        restore_outcome: outcome === "skipped" ? "skipped" : outcome,
        ...(schemaVersion === 3
          ? {
              playwright_version: "1.55.0",
              runner_os: ["Linux", "Windows", "macOS"][index],
              runner_arch: index === 2 ? "ARM64" : "X64",
              runner_image_os: ["ubuntu22", "win22", "macos14"][index],
              runner_image_version: "20260215.1",
            }
          : {}),
        seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${700 + index * 2}`,
        restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${701 + index * 2}`,
      });

      const runSummary = (
        outcomes: [JobResult, JobResult, JobResult],
        artifactId: number,
      ) =>
        runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: artifactId,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: schemaVersion,
            outcome: "success",
            canary_outcome: outcomes.every((outcome) => outcome === "success")
              ? "success"
              : "failure",
            recorded_at: "2026-09-21T16:00:00Z",
            platforms: [
              createPlatform("ubuntu-latest", outcomes[0], 0),
              createPlatform("windows-latest", outcomes[1], 1),
              createPlatform("macos-latest", outcomes[2], 2),
            ],
          }),
        }).summary;

      const successSummary = runSummary(["success", "success", "success"], 700);
      expect(successSummary).not.toContain("Runner result summary:");

      const partialSummary = runSummary(["success", "failure", "skipped"], 701);
      expect(partialSummary).toContain(
        "- Runner result summary: 2 runner platforms did not complete successfully (1 failed (windows-latest); 1 skipped (macos-latest)).",
      );
      expect(partialSummary).not.toContain("fixture-token");
      expect(partialSummary).not.toContain("preview.replit.dev");
      expect(partialSummary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/702",
      );

      const allFailedSummary = runSummary(
        ["failure", "failure", "failure"],
        702,
      );
      expect(allFailedSummary).toContain(
        "- Runner result summary: 3 runner platforms did not complete successfully (3 failed (ubuntu-latest, windows-latest, macos-latest)).",
      );
    },
  );

  it("identifies a targeted platform retry and keeps its job links safe", () => {
    const platforms = [
      ["ubuntu-latest", true, "success", "success", 720],
      ["windows-latest", false, "skipped", "skipped", 722],
      ["macos-latest", true, "success", "success", 724],
    ].map(([runnerPlatform, selectedForRetry, outcome, stepOutcome, jobId]) => ({
      runner_platform: runnerPlatform,
      selected_for_retry: selectedForRetry,
      outcome,
      seed_outcome: stepOutcome,
      restore_outcome: stepOutcome,
      playwright_version: selectedForRetry ? "1.55.0" : "unknown",
      runner_os: selectedForRetry ? "Linux" : "unknown",
      runner_arch: selectedForRetry ? "X64" : "unknown",
      runner_image_os: selectedForRetry ? "ubuntu22" : "unknown",
      runner_image_version: selectedForRetry ? "20260215.1" : "unknown",
      seed_job_url: selectedForRetry
        ? `https://github.com/fixture/repository/actions/runs/123/job/${jobId}`
        : "",
      restore_job_url: selectedForRetry
        ? `https://github.com/fixture/repository/actions/runs/123/job/${Number(jobId) + 1}`
        : "",
    }));
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 719, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 4,
        outcome: "success",
        retry_scope: "targeted",
        requested_platforms: ["ubuntu-latest", "macos-latest"],
        canary_outcome: "success",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms,
      }),
    });

    expect(summary).toContain(
      "- Retry scope: targeted runner platforms (ubuntu-latest, macos-latest)",
    );
    expect(summary).toContain("- `ubuntu-latest`: requested; success");
    expect(summary).toContain("- `windows-latest`: not requested; skipped");
    expect(summary).not.toContain("- Playwright version: `unknown`");
    expect(summary).not.toContain("- Seed job: [open job]()");
    expect(summary).not.toContain("- Fresh-runner restore job: [open job]()");
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/720",
    );
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain("preview.replit.dev");
  });

  it.each([
    [
      "checkout",
      "source checkout failed before Playwright cache resolution.",
    ],
    ["pnpm_setup", "pnpm setup failed before Playwright cache resolution."],
    ["node_setup", "Node.js setup failed before Playwright cache resolution."],
    [
      "workspace_dependencies",
      "workspace dependency installation failed before Playwright cache resolution.",
    ],
  ])("renders the safe %s startup reason from schema-5 history", (reason, expected) => {
    const runnerPlatforms = [
      "ubuntu-latest",
      "windows-latest",
      "macos-latest",
    ];
    const platforms = runnerPlatforms.map((runner_platform, index) => ({
      runner_platform,
      selected_for_retry: true,
      outcome: index === 0 ? "failure" : "success",
      seed_outcome: index === 0 ? "failure" : "success",
      restore_outcome: index === 0 ? "failure" : "success",
      seed_startup_failure: index === 0 ? reason : "",
      playwright_version: "1.55.0",
      runner_os: ["Linux", "Windows", "macOS"][index],
      runner_arch: index === 2 ? "ARM64" : "X64",
      runner_image_os: ["ubuntu22", "win22", "macos14"][index],
      runner_image_version: "20260215.1",
      seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${810 + index * 2}`,
      restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${811 + index * 2}`,
    }));
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 809, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 5,
        outcome: "success",
        retry_scope: "all",
        requested_platforms: runnerPlatforms,
        canary_outcome: "failure",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms,
      }),
    });

    expect(summary).toContain(`Seed startup failure: ${expected}`);
    expect(summary).toContain("- Canary outcome: `failure`");
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/810",
    );
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain("preview.replit.dev");
    expect(summary).not.toContain("raw runner metadata");
  });

  it.each([
    [
      "cache_key_resolution",
      "Seed failure: Playwright browser cache key resolution failed.",
    ],
    [
      "browser_installation",
      "Seed failure: Chromium and Firefox browser installation failed.",
    ],
    [
      "host_dependency_installation",
      "Seed failure: Playwright host dependency installation failed.",
    ],
    [
      "browser_smoke_test",
      "Seed failure: Chromium or Firefox browser smoke test failed.",
    ],
  ] as const)(
    "renders the recognized %s reason from schema-6 history",
    (reason, expected) => {
      const runnerPlatforms = [
        "ubuntu-latest",
        "windows-latest",
        "macos-latest",
      ];
      const platforms = runnerPlatforms.map((runner_platform, index) => ({
        runner_platform,
        selected_for_retry: index === 0,
        outcome: index === 0 ? "failure" : "skipped",
        seed_outcome: index === 0 ? "failure" : "skipped",
        restore_outcome: index === 0 ? "failure" : "skipped",
        seed_failure_reason: index === 0 ? reason : "",
        playwright_version: index === 0 ? "1.55.0" : "unknown",
        runner_os: ["Linux", "Windows", "macOS"][index],
        runner_arch: index === 2 ? "ARM64" : "X64",
        runner_image_os: ["ubuntu22", "win22", "macos14"][index],
        runner_image_version: "20260215.1",
        seed_job_url:
          index === 0
            ? "https://github.com/fixture/repository/actions/runs/123/job/830"
            : "",
        restore_job_url:
          index === 0
            ? "https://github.com/fixture/repository/actions/runs/123/job/831"
            : "",
      }));
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            {
              id: 829,
              expired: false,
              created_at: "2026-09-21T15:00:00Z",
            },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 6,
          outcome: "success",
          retry_scope: "targeted",
          requested_platforms: ["ubuntu-latest"],
          canary_outcome: "failure",
          recorded_at: "2026-09-21T16:00:00Z",
          platforms,
        }),
      });

      expect(summary).toContain(expected);
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/830",
      );
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("preview.replit.dev");
      expect(summary).not.toContain("raw runner metadata");
      expect(summary).not.toContain("fixture-runner");
    },
  );

  it("rejects an unrecognized schema-6 seed reason without exposing its contents", () => {
    const unsafeReason =
      "https://preview.replit.dev/?token=fixture-token runner-fixture";
    const platforms = [
      "ubuntu-latest",
      "windows-latest",
      "macos-latest",
    ].map((runner_platform, index) => ({
      runner_platform,
      selected_for_retry: index === 0,
      outcome: index === 0 ? "failure" : "skipped",
      seed_outcome: index === 0 ? "failure" : "skipped",
      restore_outcome: index === 0 ? "failure" : "skipped",
      seed_failure_reason: index === 0 ? unsafeReason : "",
      playwright_version: index === 0 ? "1.55.0" : "unknown",
      runner_os: ["Linux", "Windows", "macOS"][index],
      runner_arch: index === 2 ? "ARM64" : "X64",
      runner_image_os: ["ubuntu22", "win22", "macos14"][index],
      runner_image_version: "20260215.1",
      seed_job_url:
        index === 0
          ? "https://github.com/fixture/repository/actions/runs/123/job/832"
          : "",
      restore_job_url:
        index === 0
          ? "https://github.com/fixture/repository/actions/runs/123/job/833"
          : "",
    }));
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [
          { id: 831, expired: false, created_at: "2026-09-21T15:00:00Z" },
        ],
      }),
      statusJson: JSON.stringify({
        schema_version: 6,
        outcome: "success",
        retry_scope: "targeted",
        requested_platforms: ["ubuntu-latest"],
        canary_outcome: "failure",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms,
      }),
    });

    expect(summary).toBe(unavailableBrowserCacheStatus);
    expect(summary).not.toContain(unsafeReason);
    expect(summary).not.toContain("fixture-token");
  });

  it("renders unavailable schema-4 dimensions without hiding requested job links", () => {
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 725, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 4,
        outcome: "success",
        retry_scope: "targeted",
        requested_platforms: ["ubuntu-latest"],
        canary_outcome: "success",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            selected_for_retry: true,
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "unknown",
            runner_os: "unknown",
            runner_arch: "unknown",
            runner_image_os: "unknown",
            runner_image_version: "unknown",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/725",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/726",
          },
          {
            runner_platform: "windows-latest",
            selected_for_retry: false,
            outcome: "skipped",
            seed_outcome: "skipped",
            restore_outcome: "skipped",
            playwright_version: "unknown",
            runner_os: "unknown",
            runner_arch: "unknown",
            runner_image_os: "unknown",
            runner_image_version: "unknown",
            seed_job_url: "",
            restore_job_url: "",
          },
          {
            runner_platform: "macos-latest",
            selected_for_retry: false,
            outcome: "skipped",
            seed_outcome: "skipped",
            restore_outcome: "skipped",
            playwright_version: "unknown",
            runner_os: "unknown",
            runner_arch: "unknown",
            runner_image_os: "unknown",
            runner_image_version: "unknown",
            seed_job_url: "",
            restore_job_url: "",
          },
        ],
      }),
    });

    expect(summary).toContain("- `ubuntu-latest`: requested; success");
    expect(summary).toContain(
      "Runner dimensions: unavailable (the runner metadata artifact was not available.)",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/725",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/726",
    );
    expect(summary).not.toContain("- `ubuntu-latest`: not requested; skipped");
    expect(summary).not.toContain("Playwright version: `unknown`");
    expect(summary).not.toContain("Runner OS: `unknown`");
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain("preview.replit.dev");
  });

  it("renders available schema-4 dimensions alongside unavailable fields", () => {
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 727, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 4,
        outcome: "success",
        retry_scope: "targeted",
        requested_platforms: ["ubuntu-latest"],
        canary_outcome: "success",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            selected_for_retry: true,
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "unknown",
            runner_image_os: "ubuntu22",
            runner_image_version: "unknown",
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/727",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/728",
          },
          {
            runner_platform: "windows-latest",
            selected_for_retry: false,
            outcome: "skipped",
            seed_outcome: "skipped",
            restore_outcome: "skipped",
            playwright_version: "unknown",
            runner_os: "unknown",
            runner_arch: "unknown",
            runner_image_os: "unknown",
            runner_image_version: "unknown",
            seed_job_url: "",
            restore_job_url: "",
          },
          {
            runner_platform: "macos-latest",
            selected_for_retry: false,
            outcome: "skipped",
            seed_outcome: "skipped",
            restore_outcome: "skipped",
            playwright_version: "unknown",
            runner_os: "unknown",
            runner_arch: "unknown",
            runner_image_os: "unknown",
            runner_image_version: "unknown",
            seed_job_url: "",
            restore_job_url: "",
          },
        ],
      }),
    });

    expect(summary).toContain("- `ubuntu-latest`: requested; success");
    expect(summary).toContain("- Playwright version: `1.55.0`");
    expect(summary).toContain("- Runner OS: `Linux`");
    expect(summary).toContain("- Runner image OS: `ubuntu22`");
    expect(summary).toContain(
      "- Runner architecture: unavailable (the runner metadata field was not recorded.)",
    );
    expect(summary).toContain(
      "- Runner image version: unavailable (the runner metadata field was not recorded.)",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/727",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/728",
    );
    expect(summary).toContain("- `windows-latest`: not requested; skipped");
    expect(summary).toContain("- `macos-latest`: not requested; skipped");
    expect(summary).not.toContain("- Playwright version: `unknown`");
    expect(summary).not.toContain("- Runner dimensions: unavailable");
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain("preview.replit.dev");
  });

  it("hides malformed schema-4 dimensions without hiding requested state or job links", () => {
    const malformedDimensions = [
      "1.55.0\nfixture-secret",
      "Linux (fixture-token)",
      "https://fixture.example/runner?password=fixture-password",
      "20260215.1; fixture-credential",
    ];
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 729, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 4,
        outcome: "success",
        retry_scope: "targeted",
        requested_platforms: ["ubuntu-latest"],
        canary_outcome: "success",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            selected_for_retry: true,
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: malformedDimensions[0],
            runner_os: malformedDimensions[1],
            runner_arch: "X64;fixture-authorization",
            runner_image_os: malformedDimensions[2],
            runner_image_version: malformedDimensions[3],
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/729",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/730",
          },
          ...["windows-latest", "macos-latest"].map((runner_platform) => ({
            runner_platform,
            selected_for_retry: false,
            outcome: "skipped",
            seed_outcome: "skipped",
            restore_outcome: "skipped",
            playwright_version: "unknown",
            runner_os: "unknown",
            runner_arch: "unknown",
            runner_image_os: "unknown",
            runner_image_version: "unknown",
            seed_job_url: "",
            restore_job_url: "",
          })),
        ],
      }),
    });

    expect(summary).toContain("- `ubuntu-latest`: requested; success");
    expect(summary).toContain(
      "- Runner dimensions: unavailable (the runner metadata artifact was not available.)",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/729",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/730",
    );
    for (const rawDimension of malformedDimensions) {
      expect(summary).not.toContain(rawDimension);
    }
    expect(summary).not.toContain("fixture-authorization");
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain("fixture-password");
    expect(summary).not.toContain("fixture-credential");
  });

  it.each([
    ["playwright_version", 1550000000, "1550000000"],
    ["runner_os", { raw: "fixture-runner-object" }, "fixture-runner-object"],
    ["runner_arch", ["fixture-runner-array"], "fixture-runner-array"],
    ["runner_image_os", true, "true"],
    ["runner_image_version", 20260215, "20260215"],
  ] as const)(
    "rejects a schema-4 status artifact with non-string %s metadata",
    (malformedField, malformedValue, rawValue) => {
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            { id: 731, expired: false, created_at: "2026-09-21T15:00:00Z" },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 4,
          outcome: "success",
          retry_scope: "targeted",
          requested_platforms: ["ubuntu-latest"],
          canary_outcome: "success",
          recorded_at: "2026-09-21T16:00:00Z",
          platforms: [
            {
              runner_platform: "ubuntu-latest",
              selected_for_retry: true,
              outcome: "success",
              seed_outcome: "success",
              restore_outcome: "success",
              playwright_version: "1.55.0",
              runner_os: "Linux",
              runner_arch: "X64",
              runner_image_os: "ubuntu22",
              runner_image_version: "20260215.1",
              [malformedField]: malformedValue,
              seed_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/731",
              restore_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/732",
            },
            ...["windows-latest", "macos-latest"].map((runner_platform) => ({
              runner_platform,
              selected_for_retry: false,
              outcome: "skipped",
              seed_outcome: "skipped",
              restore_outcome: "skipped",
              playwright_version: "unknown",
              runner_os: "unknown",
              runner_arch: "unknown",
              runner_image_os: "unknown",
              runner_image_version: "unknown",
              seed_job_url: "",
              restore_job_url: "",
            })),
          ],
        }),
      });

      expect(summary).toBe(unavailableBrowserCacheStatus);
      expect(summary).not.toContain(rawValue);
      expect(summary).not.toContain("https://github.com/fixture/repository");
      expect(summary).not.toContain("fixture-runner");
    },
  );

  it.each([
    ["empty", ""],
    ["placeholder", "unknown"],
    ["unexpected", "Linux (fixture-runner-unexpected)"],
  ] as const)(
    "redacts one %s schema-4 runner dimension while preserving valid dimensions and links",
    (_fixtureName, malformedValue) => {
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            { id: 733, expired: false, created_at: "2026-09-21T15:00:00Z" },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 4,
          outcome: "success",
          retry_scope: "targeted",
          requested_platforms: ["ubuntu-latest"],
          canary_outcome: "success",
          recorded_at: "2026-09-21T16:00:00Z",
          platforms: [
            {
              runner_platform: "ubuntu-latest",
              selected_for_retry: true,
              outcome: "success",
              seed_outcome: "success",
              restore_outcome: "success",
              playwright_version: "1.55.0",
              runner_os: "Linux",
              runner_arch: malformedValue,
              runner_image_os: "ubuntu22",
              runner_image_version: "20260215.1",
              seed_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/733",
              restore_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/734",
            },
            ...["windows-latest", "macos-latest"].map((runner_platform) => ({
              runner_platform,
              selected_for_retry: false,
              outcome: "skipped",
              seed_outcome: "skipped",
              restore_outcome: "skipped",
              playwright_version: "unknown",
              runner_os: "unknown",
              runner_arch: "unknown",
              runner_image_os: "unknown",
              runner_image_version: "unknown",
              seed_job_url: "",
              restore_job_url: "",
            })),
          ],
        }),
      });

      expect(summary).toContain("- `ubuntu-latest`: requested; success");
      expect(summary).toContain("- Playwright version: `1.55.0`");
      expect(summary).toContain("- Runner OS: `Linux`");
      expect(summary).toContain("- Runner image OS: `ubuntu22`");
      expect(summary).toContain("- Runner image version: `20260215.1`");
      expect(summary).toContain(
        "- Runner architecture: unavailable (the runner metadata field was not recorded.)",
      );
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/733",
      );
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/734",
      );
      expect(summary).not.toContain(
        `Runner architecture: \`${malformedValue}\``,
      );
      expect(summary).not.toContain("fixture-runner-unexpected");
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("preview.replit.dev");
    },
  );

  it("redacts unsafe schema-3 runner dimensions while preserving valid dimensions and links", () => {
    const malformedDimensions = [
      "1.55.0\nfixture-secret",
      "Linux (fixture-token)",
      "https://fixture.example/runner?password=fixture-password",
      "20260215.1; fixture-credential",
    ];
    const { summary } = runBrowserCacheStatusFixture({
      artifactResponse: JSON.stringify({
        artifacts: [{ id: 735, expired: false, created_at: "2026-09-21T15:00:00Z" }],
      }),
      statusJson: JSON.stringify({
        schema_version: 3,
        outcome: "success",
        canary_outcome: "success",
        recorded_at: "2026-09-21T16:00:00Z",
        platforms: [
          {
            runner_platform: "ubuntu-latest",
            outcome: "success",
            seed_outcome: "success",
            restore_outcome: "success",
            playwright_version: malformedDimensions[0],
            runner_os: malformedDimensions[1],
            runner_arch: "X64",
            runner_image_os: malformedDimensions[2],
            runner_image_version: malformedDimensions[3],
            seed_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/735",
            restore_job_url:
              "https://github.com/fixture/repository/actions/runs/123/job/736",
          },
          ...["windows-latest", "macos-latest"].map((runner_platform, index) => ({
            runner_platform,
            outcome: "skipped",
            seed_outcome: "skipped",
            restore_outcome: "skipped",
            playwright_version: "unknown",
            runner_os: "unknown",
            runner_arch: "unknown",
            runner_image_os: "unknown",
            runner_image_version: "unknown",
            seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${739 + index * 2}`,
            restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${740 + index * 2}`,
          })),
        ],
      }),
    });

    expect(summary).toContain("- `ubuntu-latest`: success");
    expect(summary).toContain("- Runner architecture: `X64`");
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/735",
    );
    expect(summary).toContain(
      "https://github.com/fixture/repository/actions/runs/123/job/736",
    );
    expect(summary).toContain(
      "- Playwright version: unavailable (the runner metadata field was not recorded.)",
    );
    expect(summary).toContain(
      "- Runner OS: unavailable (the runner metadata field was not recorded.)",
    );
    expect(summary).toContain(
      "- Runner image OS: unavailable (the runner metadata field was not recorded.)",
    );
    expect(summary).toContain(
      "- Runner image version: unavailable (the runner metadata field was not recorded.)",
    );
    for (const rawDimension of malformedDimensions) {
      expect(summary).not.toContain(rawDimension);
    }
    expect(summary).not.toContain("fixture-secret");
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain("fixture-password");
    expect(summary).not.toContain("fixture-credential");
  });

  it.each([
    [
      "Playwright version",
      "playwright_version",
      "1.55.0",
      "1.55.0\nfixture-secret",
    ],
    ["Runner OS", "runner_os", "Linux", "Linux (fixture-token)"],
    [
      "Runner architecture",
      "runner_arch",
      "X64",
      "https://fixture.example/runner?password=fixture-password",
    ],
    [
      "Runner image OS",
      "runner_image_os",
      "ubuntu22",
      "ubuntu22; fixture-credential",
    ],
    [
      "Runner image version",
      "runner_image_version",
      "20260215.1",
      "20260215.1\nfixture-secret",
    ],
  ] as const)(
    "applies the same safe and unsafe %s redaction to schema 3 and schema 4",
    (_label, dimension, safeValue, unsafeValue) => {
      const summaries = [3, 4].map((schemaVersion) => {
        const platforms = ["ubuntu-latest", "windows-latest", "macos-latest"];
        const statusPlatforms = platforms.map((runner_platform, index) => {
          const isRequested = index === 0;
          const basePlatform = {
            runner_platform,
            outcome: isRequested ? "success" : "skipped",
            seed_outcome: isRequested ? "success" : "skipped",
            restore_outcome: isRequested ? "success" : "skipped",
            playwright_version: "1.55.0",
            runner_os: "Linux",
            runner_arch: "X64",
            runner_image_os: "ubuntu22",
            runner_image_version: "20260215.1",
            seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${750 + index * 2}`,
            restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${751 + index * 2}`,
            [dimension]: safeValue,
          };
          return schemaVersion === 4
            ? { ...basePlatform, selected_for_retry: isRequested }
            : basePlatform;
        });
        const { summary } = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: 749 + schemaVersion,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify({
            schema_version: schemaVersion,
            outcome: "success",
            ...(schemaVersion === 4
              ? {
                  retry_scope: "targeted",
                  requested_platforms: ["ubuntu-latest"],
                  canary_outcome: "success",
                }
              : { canary_outcome: "success" }),
            recorded_at: "2026-09-21T16:00:00Z",
            platforms: statusPlatforms,
          }),
        });
        const unsafeStatus = JSON.parse(
          JSON.stringify({
            schema_version: schemaVersion,
            outcome: "success",
            ...(schemaVersion === 4
              ? {
                  retry_scope: "targeted",
                  requested_platforms: ["ubuntu-latest"],
                  canary_outcome: "success",
                }
              : { canary_outcome: "success" }),
            recorded_at: "2026-09-21T16:00:00Z",
            platforms: statusPlatforms.map((platform, index) =>
              index === 0
                ? { ...platform, [dimension]: unsafeValue }
                : platform,
            ),
          }),
        );
        const { summary: unsafeSummary } = runBrowserCacheStatusFixture({
          artifactResponse: JSON.stringify({
            artifacts: [
              {
                id: 759 + schemaVersion,
                expired: false,
                created_at: "2026-09-21T15:00:00Z",
              },
            ],
          }),
          statusJson: JSON.stringify(unsafeStatus),
        });

        return { schemaVersion, summary, unsafeSummary };
      });

      for (const { schemaVersion, summary, unsafeSummary } of summaries) {
        expect(summary).toContain(`- ${_label}: \`${safeValue}\``);
        expect(unsafeSummary).toContain(
          `- ${_label}: unavailable (the runner metadata field was not recorded.)`,
        );
        expect(unsafeSummary).not.toContain(unsafeValue);
        expect(unsafeSummary).not.toContain("fixture-secret");
        expect(unsafeSummary).not.toContain("fixture-token");
        expect(unsafeSummary).not.toContain("fixture-password");
        expect(unsafeSummary).not.toContain("fixture-credential");
        expect(unsafeSummary).toContain(
          schemaVersion === 4
            ? "- `ubuntu-latest`: requested; success"
            : "- `ubuntu-latest`: success",
        );
      }
    },
  );

  it.each([
    ["empty", ""],
    ["placeholder", "unknown"],
    ["unexpected", "Linux (fixture-runner-unexpected)"],
  ] as const)(
    "redacts one %s schema-3 runner dimension while preserving valid dimensions and links",
    (_fixtureName, malformedValue) => {
      const { summary } = runBrowserCacheStatusFixture({
        artifactResponse: JSON.stringify({
          artifacts: [
            { id: 737, expired: false, created_at: "2026-09-21T15:00:00Z" },
          ],
        }),
        statusJson: JSON.stringify({
          schema_version: 3,
          outcome: "success",
          canary_outcome: "success",
          recorded_at: "2026-09-21T16:00:00Z",
          platforms: [
            {
              runner_platform: "ubuntu-latest",
              outcome: "success",
              seed_outcome: "success",
              restore_outcome: "success",
              playwright_version: "1.55.0",
              runner_os: "Linux",
              runner_arch: malformedValue,
              runner_image_os: "ubuntu22",
              runner_image_version: "20260215.1",
              seed_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/737",
              restore_job_url:
                "https://github.com/fixture/repository/actions/runs/123/job/738",
            },
            ...["windows-latest", "macos-latest"].map((runner_platform, index) => ({
              runner_platform,
              outcome: "skipped",
              seed_outcome: "skipped",
              restore_outcome: "skipped",
              playwright_version: "unknown",
              runner_os: "unknown",
              runner_arch: "unknown",
              runner_image_os: "unknown",
              runner_image_version: "unknown",
              seed_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${741 + index * 2}`,
              restore_job_url: `https://github.com/fixture/repository/actions/runs/123/job/${742 + index * 2}`,
            })),
          ],
        }),
      });

      expect(summary).toContain("- `ubuntu-latest`: success");
      expect(summary).toContain("- Playwright version: `1.55.0`");
      expect(summary).toContain("- Runner OS: `Linux`");
      expect(summary).toContain("- Runner image OS: `ubuntu22`");
      expect(summary).toContain("- Runner image version: `20260215.1`");
      expect(summary).toContain(
        "- Runner architecture: unavailable (the runner metadata field was not recorded.)",
      );
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/737",
      );
      expect(summary).toContain(
        "https://github.com/fixture/repository/actions/runs/123/job/738",
      );
      expect(summary).not.toContain(
        `Runner architecture: \`${malformedValue}\``,
      );
      expect(summary).not.toContain("fixture-runner-unexpected");
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("preview.replit.dev");
    },
  );

  it("stops cache-miss preflight failures before host setup and browser smoke tests", () => {
    const cacheJob = workflowJob("browser-cache-hit").join("\n");
    const cacheSummaryPosition = cacheJob.indexOf(
      "      - name: Summarize fresh-runner Playwright browser cache",
    );
    const requireCachePosition = cacheJob.indexOf(
      "      - name: Require a restored Playwright browser cache",
    );
    const hostDependenciesPosition = cacheJob.indexOf(
      "      - name: Install Playwright host dependencies for restored browsers",
    );
    const smokePosition = cacheJob.indexOf(
      "      - name: Smoke-test restored Chromium and Firefox launches",
    );

    expect(cacheSummaryPosition).toBeGreaterThanOrEqual(0);
    expect(requireCachePosition).toBeGreaterThan(cacheSummaryPosition);
    expect(hostDependenciesPosition).toBeGreaterThan(requireCachePosition);
    expect(smokePosition).toBeGreaterThan(hostDependenciesPosition);
    expect(cacheJob).toContain(
      "if: ${{ steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'success' && steps.playwright-cache.outputs.cache-hit == 'true' }}",
    );
    expect(cacheJob).toContain(
      "if: ${{ steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'success' && steps.playwright-cache.outputs.cache-hit == 'true' && steps.browser-host-dependencies.outcome == 'success' }}",
    );

    const { preflight, hostDependencies, smoke, summary } =
      runFreshRunnerCacheMissPath();
    expect(preflight.status).not.toBe(0);
    expect(preflight.output).toContain("Playwright browser cache miss");
    expect(hostDependencies).toBe("skipped");
    expect(smoke).toBe("skipped");
    expect(summary).toBe(
      [
        "## Fresh-runner Playwright browser cache",
        "Cache miss: the opt-in check stops instead of downloading browsers.",
        "",
        "Cache key components:",
        "- Playwright version: `1.55.0`",
        "- Runner OS: `Linux`",
        "- Runner architecture: `X64`",
        "- Runner image OS: `ubuntu22`",
        "- Runner image version: `20260215.1`",
        "",
      ].join("\n"),
    );
    expect(summary).not.toContain("host dependency installation failure");
    expect(summary).not.toContain("browser launch failure");
  });

  it("runs restored-browser setup and smoke checks after an exact cache hit", () => {
    const cacheJob = workflowJob("browser-cache-hit").join("\n");
    const cacheSummaryPosition = cacheJob.indexOf(
      "      - name: Summarize fresh-runner Playwright browser cache",
    );
    const requireCachePosition = cacheJob.indexOf(
      "      - name: Require a restored Playwright browser cache",
    );
    const hostDependenciesPosition = cacheJob.indexOf(
      "      - name: Install Playwright host dependencies for restored browsers",
    );
    const smokePosition = cacheJob.indexOf(
      "      - name: Smoke-test restored Chromium and Firefox launches",
    );

    expect(cacheSummaryPosition).toBeGreaterThanOrEqual(0);
    expect(requireCachePosition).toBeGreaterThan(cacheSummaryPosition);
    expect(hostDependenciesPosition).toBeGreaterThan(requireCachePosition);
    expect(smokePosition).toBeGreaterThan(hostDependenciesPosition);
    expect(cacheJob).toContain(
      "if: ${{ steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'success' && steps.playwright-cache.outputs.cache-hit == 'true' }}",
    );
    expect(cacheJob).toContain(
      "if: ${{ steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'success' && steps.playwright-cache.outputs.cache-hit == 'true' && steps.browser-host-dependencies.outcome == 'success' }}",
    );

    const { preflight, hostDependencies, smoke, summary, events } =
      runFreshRunnerCacheHitPath();
    expect(preflight).toBe("skipped");
    expect(hostDependencies.status).toBe(0);
    expect(smoke.status).toBe(0);
    expect(events).toEqual(["host-dependencies", "smoke"]);
    expect(summary).toBe(
      [
        "## Fresh-runner Playwright browser cache",
        "Cache hit: restored Playwright browsers from the cache.",
        "",
      ].join("\n"),
    );
    expect(smoke.output).toContain("Chromium launch passed");
    expect(smoke.output).toContain("Firefox launch passed");
  });

  it("summarizes fresh-runner cache hits and misses without unsafe metadata", () => {
    expect(runFreshRunnerCacheSummary("true")).toBe(
      [
        "## Fresh-runner Playwright browser cache",
        "Cache hit: restored Playwright browsers from the cache.",
        "",
      ].join("\n"),
    );

    expect(runFreshRunnerCacheSummary("false")).toBe(
      [
        "## Fresh-runner Playwright browser cache",
        "Cache miss: the opt-in check stops instead of downloading browsers.",
        "",
        "Cache key components:",
        "- Playwright version: `1.55.0`",
        "- Runner OS: `Linux`",
        "- Runner architecture: `X64`",
        "- Runner image OS: `ubuntu22`",
        "- Runner image version: `20260215.1`",
        "",
      ].join("\n"),
    );
  });

  it("summarizes fresh-runner cache-check failures without unsafe metadata", () => {
    const versionFailureSummary = runFreshRunnerCacheFailureSummary(
      "Summarize Playwright version-resolution failure",
    );
    const restoreFailureSummary = runFreshRunnerCacheFailureSummary(
      "Summarize Playwright cache-restore failure",
    );

    expect(versionFailureSummary).toBe(
      [
        "## Fresh-runner Playwright browser cache",
        "Cache check unavailable: Playwright version resolution failed.",
        "",
        "The fresh-runner cache could not be checked, so no cache hit or miss was determined.",
        "",
        "Credentials, preview URLs, and raw configuration values are omitted from this summary.",
        "",
      ].join("\n"),
    );
    expect(restoreFailureSummary).toBe(
      [
        "## Fresh-runner Playwright browser cache",
        "Cache check unavailable: Playwright browser cache restore failed.",
        "",
        "The fresh-runner cache could not be checked, so no cache hit or miss was determined.",
        "",
        "Credentials, preview URLs, and raw configuration values are omitted from this summary.",
        "",
      ].join("\n"),
    );

    for (const summary of [versionFailureSummary, restoreFailureSummary]) {
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("https://preview.replit.dev/");
      expect(summary).not.toContain("PROVISIONER_URL");
      expect(summary).not.toContain("PLAYWRIGHT_VERSION");
    }
  });

  it.each([
    [
      "source checkout",
      "failure",
      "skipped",
      "skipped",
      "skipped",
      "source checkout failed before Playwright cache resolution.",
    ],
    [
      "pnpm setup",
      "success",
      "failure",
      "skipped",
      "skipped",
      "pnpm setup failed before Playwright cache resolution.",
    ],
    [
      "Node.js setup",
      "success",
      "success",
      "failure",
      "skipped",
      "Node.js setup failed before Playwright cache resolution.",
    ],
    [
      "workspace dependency installation",
      "success",
      "success",
      "success",
      "failure",
      "workspace dependency installation failed before Playwright cache resolution.",
    ],
  ] as const)(
    "explains unavailable fresh-runner cache status when %s fails",
    (
      _failureStage,
      checkoutOutcome,
      pnpmSetupOutcome,
      nodeSetupOutcome,
      workspaceDependenciesOutcome,
      reason,
    ) => {
      const cacheJob = workflowJob("browser-cache-hit").join("\n");
      const checkoutPosition = cacheJob.indexOf(
        "      - name: Check out source",
      );
      const pnpmSetupPosition = cacheJob.indexOf("      - name: Set up pnpm");
      const nodeSetupPosition = cacheJob.indexOf(
        "      - name: Set up Node.js",
      );
      const failureSummaryPosition = cacheJob.indexOf(
        "      - name: Summarize unavailable fresh-runner cache status after early setup failure",
      );
      const dependencyInstallPosition = cacheJob.indexOf(
        "      - name: Install workspace dependencies",
      );
      const versionResolutionPosition = cacheJob.indexOf(
        "      - name: Resolve Playwright browser cache key",
      );
      const failureSummary = workflowJobStep(
        "browser-cache-hit",
        "Summarize unavailable fresh-runner cache status after early setup failure",
      );
      const summary = runFreshRunnerSetupFailureSummary(
        checkoutOutcome,
        pnpmSetupOutcome,
        nodeSetupOutcome,
        workspaceDependenciesOutcome,
      );

      expect(checkoutPosition).toBeGreaterThanOrEqual(0);
      expect(pnpmSetupPosition).toBeGreaterThan(checkoutPosition);
      expect(pnpmSetupPosition).toBeGreaterThanOrEqual(0);
      expect(nodeSetupPosition).toBeGreaterThan(pnpmSetupPosition);
      expect(dependencyInstallPosition).toBeGreaterThan(nodeSetupPosition);
      expect(failureSummaryPosition).toBeGreaterThan(dependencyInstallPosition);
      expect(failureSummaryPosition).toBeLessThan(versionResolutionPosition);
      expect(cacheJob.slice(checkoutPosition, pnpmSetupPosition)).toContain(
        "id: checkout",
      );
      expect(cacheJob.slice(pnpmSetupPosition, nodeSetupPosition)).toContain(
        "id: pnpm-setup",
      );
      expect(
        cacheJob.slice(nodeSetupPosition, dependencyInstallPosition),
      ).toContain("id: node-setup");
      expect(
        cacheJob.slice(dependencyInstallPosition, failureSummaryPosition),
      ).toContain("id: workspace-dependencies");
      expect(failureSummary.join("\n")).toContain(
        "if: ${{ always() && (steps.checkout.outcome == 'failure' || steps.pnpm-setup.outcome == 'failure' || steps.node-setup.outcome == 'failure' || steps.workspace-dependencies.outcome == 'failure') }}",
      );
      expect(failureSummary.join("\n")).toContain(
        "CHECKOUT_OUTCOME: ${{ steps.checkout.outcome }}",
      );
      expect(failureSummary.join("\n")).toContain(
        "PNPM_SETUP_OUTCOME: ${{ steps.pnpm-setup.outcome }}",
      );
      expect(failureSummary.join("\n")).toContain(
        "NODE_SETUP_OUTCOME: ${{ steps.node-setup.outcome }}",
      );
      expect(failureSummary.join("\n")).toContain(
        "WORKSPACE_DEPENDENCIES_OUTCOME: ${{ steps.workspace-dependencies.outcome }}",
      );
      expect(failureSummary.join("\n")).not.toMatch(
        /secrets\.|runner\.(?:os|arch)|RUNNER_|ImageOS|ImageVersion/,
      );
      expect(summary).toBe(
        [
          "## Fresh-runner Playwright browser cache",
          `Cache check unavailable: ${reason}`,
          "The fresh-runner cache could not be checked, so no cache hit or miss was determined.",
          "",
          "Credentials and raw runner metadata are omitted from this summary.",
          "",
        ].join("\n"),
      );
      for (const sensitiveValue of [
        "fixture-token",
        "fixture-clerk-secret",
        "fixture-database-secret",
        "fixture-runner-os",
        "fixture-runner-architecture",
        "fixture-runner-image-os",
        "fixture-runner-image-version",
        "https://preview.replit.dev/",
      ]) {
        expect(summary).not.toContain(sensitiveValue);
      }
    },
  );

  it.each([
    [
      "source checkout",
      "failure",
      "skipped",
      "skipped",
      "skipped",
      "source checkout failed before Playwright cache resolution.",
    ],
    [
      "pnpm setup",
      "success",
      "failure",
      "skipped",
      "skipped",
      "pnpm setup failed before Playwright cache resolution.",
    ],
    [
      "Node.js setup",
      "success",
      "success",
      "failure",
      "skipped",
      "Node.js setup failed before Playwright cache resolution.",
    ],
    [
      "workspace dependency installation",
      "success",
      "success",
      "success",
      "failure",
      "workspace dependency installation failed before Playwright cache resolution.",
    ],
  ] as const)(
    "explains unavailable Playwright cache status when %s fails early",
    (
      _failureStage,
      checkoutOutcome,
      pnpmSetupOutcome,
      nodeSetupOutcome,
      workspaceDependenciesOutcome,
      reason,
    ) => {
      const storageJob = workflowJob("storage-recovery").join("\n");
      const checkoutPosition = storageJob.indexOf(
        "      - name: Check out source",
      );
      const dependencyInstallPosition = storageJob.indexOf(
        "      - name: Install workspace dependencies",
      );
      const failureSummaryPosition = storageJob.indexOf(
        "      - name: Summarize unavailable Playwright cache status after early setup failure",
      );
      const canaryStatusPosition = storageJob.indexOf(
        "      - name: Show last successful browser-cache canary status",
      );
      const versionResolutionPosition = storageJob.indexOf(
        "      - name: Resolve Playwright browser cache key",
      );
      const failureSummary = workflowJobStep(
        "storage-recovery",
        "Summarize unavailable Playwright cache status after early setup failure",
      );
      const { summary } = runEarlySetupCacheFailureSummary(
        checkoutOutcome,
        pnpmSetupOutcome,
        nodeSetupOutcome,
        workspaceDependenciesOutcome,
      );

      expect(checkoutPosition).toBeGreaterThanOrEqual(0);
      expect(
        storageJob.slice(checkoutPosition, dependencyInstallPosition),
      ).toContain("id: checkout");
      expect(
        storageJob.slice(checkoutPosition, dependencyInstallPosition),
      ).toContain("id: pnpm-setup");
      expect(
        storageJob.slice(checkoutPosition, dependencyInstallPosition),
      ).toContain("id: node-setup");
      expect(
        storageJob.slice(dependencyInstallPosition, failureSummaryPosition),
      ).toContain("id: workspace-dependencies");
      expect(failureSummaryPosition).toBeGreaterThan(dependencyInstallPosition);
      expect(failureSummaryPosition).toBeLessThan(canaryStatusPosition);
      expect(failureSummaryPosition).toBeLessThan(versionResolutionPosition);
      expect(failureSummary.join("\n")).toContain(
        "if: ${{ always() && (steps.checkout.outcome == 'failure' || steps.pnpm-setup.outcome == 'failure' || steps.node-setup.outcome == 'failure' || steps.workspace-dependencies.outcome == 'failure') }}",
      );
      expect(failureSummary.join("\n")).toContain(
        "PNPM_SETUP_OUTCOME: ${{ steps.pnpm-setup.outcome }}",
      );
      expect(failureSummary.join("\n")).toContain(
        "NODE_SETUP_OUTCOME: ${{ steps.node-setup.outcome }}",
      );
      expect(failureSummary.join("\n")).not.toMatch(
        /secrets\.|runner\.(?:os|arch)|RUNNER_|ImageOS|ImageVersion/,
      );
      expect(summary).toBe(
        [
          "## Playwright browser setup",
          `Cache status unavailable: ${reason}`,
          "A cache hit or miss could not be determined.",
          "",
          "Credentials and raw runner metadata are omitted from this summary.",
          "",
        ].join("\n"),
      );
      for (const sensitiveValue of [
        "fixture-token",
        "fixture-clerk-secret",
        "fixture-database-secret",
        "fixture-runner-os",
        "fixture-runner-architecture",
        "fixture-runner-image-os",
        "fixture-runner-image-version",
        "https://preview.replit.dev/",
      ]) {
        expect(summary).not.toContain(sensitiveValue);
      }
    },
  );

  it.each([
    [
      "source checkout",
      "failure",
      "skipped",
      "skipped",
      "skipped",
      "source checkout failed before Playwright cache resolution.",
    ],
    [
      "pnpm setup",
      "success",
      "failure",
      "skipped",
      "skipped",
      "pnpm setup failed before Playwright cache resolution.",
    ],
    [
      "Node.js setup",
      "success",
      "success",
      "failure",
      "skipped",
      "Node.js setup failed before Playwright cache resolution.",
    ],
    [
      "workspace dependency installation",
      "success",
      "success",
      "success",
      "failure",
      "workspace dependency installation failed before Playwright cache resolution.",
    ],
  ] as const)(
    "explains when Playwright cache seeding is unavailable after %s fails",
    (
      _failureStage,
      checkoutOutcome,
      pnpmSetupOutcome,
      nodeSetupOutcome,
      workspaceDependenciesOutcome,
      reason,
    ) => {
      const seedJob = workflowJob("browser-cache-refresh-seed").join("\n");
      const checkoutPosition = seedJob.indexOf(
        "      - name: Check out source",
      );
      const pnpmSetupPosition = seedJob.indexOf("      - name: Set up pnpm");
      const nodeSetupPosition = seedJob.indexOf("      - name: Set up Node.js");
      const dependencyInstallPosition = seedJob.indexOf(
        "      - name: Install workspace dependencies",
      );
      const failureSummaryName =
        "Summarize unavailable Playwright cache status before browser-cache seeding";
      const failureSummaryPosition = seedJob.indexOf(
        `      - name: ${failureSummaryName}`,
      );
      const versionResolutionPosition = seedJob.indexOf(
        "      - name: Resolve Playwright browser cache key",
      );
      const failureSummary = workflowJobStep(
        "browser-cache-refresh-seed",
        failureSummaryName,
      );
      const { summary, seedFailure } = runEarlySetupCacheFailureSummary(
        checkoutOutcome,
        pnpmSetupOutcome,
        nodeSetupOutcome,
        workspaceDependenciesOutcome,
        failureSummaryName,
      );
      const expectedFailureCode =
        checkoutOutcome === "failure"
          ? "checkout"
          : pnpmSetupOutcome === "failure"
            ? "pnpm_setup"
            : nodeSetupOutcome === "failure"
              ? "node_setup"
              : "workspace_dependencies";

      expect(checkoutPosition).toBeGreaterThanOrEqual(0);
      expect(pnpmSetupPosition).toBeGreaterThan(checkoutPosition);
      expect(nodeSetupPosition).toBeGreaterThan(pnpmSetupPosition);
      expect(dependencyInstallPosition).toBeGreaterThan(nodeSetupPosition);
      expect(failureSummaryPosition).toBeGreaterThan(dependencyInstallPosition);
      expect(failureSummaryPosition).toBeLessThan(versionResolutionPosition);
      expect(seedJob.slice(checkoutPosition, pnpmSetupPosition)).toContain(
        "id: checkout",
      );
      expect(seedJob.slice(pnpmSetupPosition, nodeSetupPosition)).toContain(
        "id: pnpm-setup",
      );
      expect(seedJob.slice(nodeSetupPosition, dependencyInstallPosition)).toContain(
        "id: node-setup",
      );
      expect(
        seedJob.slice(dependencyInstallPosition, failureSummaryPosition),
      ).toContain("id: workspace-dependencies");
      expect(failureSummary.join("\n")).toContain(
        "if: ${{ always() && (steps.checkout.outcome == 'failure' || steps.pnpm-setup.outcome == 'failure' || steps.node-setup.outcome == 'failure' || steps.workspace-dependencies.outcome == 'failure' || steps.playwright.outcome == 'failure' || steps.browser-install.outcome == 'failure' || steps.browser-host-dependencies.outcome == 'failure' || steps.browser-smoke.outcome == 'failure') }}",
      );
      for (const outcomeName of [
        "CHECKOUT_OUTCOME",
        "PNPM_SETUP_OUTCOME",
        "NODE_SETUP_OUTCOME",
        "WORKSPACE_DEPENDENCIES_OUTCOME",
        "PLAYWRIGHT_OUTCOME",
        "BROWSER_INSTALL_OUTCOME",
        "BROWSER_HOST_DEPENDENCIES_OUTCOME",
        "BROWSER_SMOKE_OUTCOME",
      ]) {
        expect(failureSummary.join("\n")).toContain(`${outcomeName}:`);
      }
      expect(failureSummary.join("\n")).not.toMatch(
        /secrets\.|runner\.(?:os|arch)|RUNNER_(?:OS|ARCH)|ImageOS|ImageVersion/,
      );
      expect(summary).toBe(
        [
          "## Playwright browser cache refresh canary",
          `Cache seeding unavailable: ${reason}`,
          "The scheduled cache seed could not determine a cache hit or miss.",
          "",
          "Credentials and raw runner metadata are omitted from this summary.",
          "",
        ].join("\n"),
      );
      expect(seedFailure).toEqual({
        schema_version: 1,
        runner_platform: "ubuntu-latest",
        reason: expectedFailureCode,
      });
      expect(JSON.stringify(seedFailure)).not.toMatch(
        /(?:https?:\/\/|preview\.replit\.dev|fixture-token|fixture-runner)/i,
      );
      for (const sensitiveValue of [
        "fixture-token",
        "fixture-clerk-secret",
        "fixture-database-secret",
        "fixture-runner-os",
        "fixture-runner-architecture",
        "fixture-runner-image-os",
        "fixture-runner-image-version",
        "https://preview.replit.dev/",
      ]) {
        expect(summary).not.toContain(sensitiveValue);
      }
    },
  );

  it.each([
    [
      "cache-key resolution",
      "playwright",
      "cache_key_resolution",
      "Playwright browser cache key resolution failed.",
    ],
    [
      "browser installation",
      "browser-install",
      "browser_installation",
      "Chromium and Firefox browser installation failed.",
    ],
    [
      "host dependency installation",
      "browser-host-dependencies",
      "host_dependency_installation",
      "Playwright host dependency installation failed.",
    ],
    [
      "browser smoke test",
      "browser-smoke",
      "browser_smoke_test",
      "Chromium or Firefox browser smoke test failed.",
    ],
  ] as const)(
    "records a safe canary reason when post-startup %s fails",
    (phase, failedOutcome, reason, summaryReason) => {
      const seedJob = workflowJob("browser-cache-refresh-seed").join("\n");
      const summaryStep = workflowJobStep(
        "browser-cache-refresh-seed",
        "Summarize unavailable Playwright cache status before browser-cache seeding",
      ).join("\n");
      const publishStep = workflowJobStep(
        "browser-cache-refresh-seed",
        "Publish safe browser-cache seed failure",
      ).join("\n");
      const phaseOutcome = `${failedOutcome.toUpperCase().replaceAll("-", "_")}_OUTCOME`;
      const { summary, seedFailure } =
        runPostStartupSeedFailureSummary(failedOutcome);

      expect(seedJob).toContain(`id: ${failedOutcome}`);
      expect(summaryStep).toContain(`${phaseOutcome}:`);
      expect(publishStep).toContain(
        "name: vendor-watch-browser-cache-canary-seed-failure-${{ matrix.runner }}",
      );
      expect(summary).toContain(`Cache seeding unavailable: ${summaryReason}`);
      expect(seedFailure).toEqual({
        schema_version: 1,
        runner_platform: "ubuntu-latest",
        reason,
      });
      for (const diagnostics of [summary, JSON.stringify(seedFailure)]) {
        expect(diagnostics).not.toContain("fixture-token");
        expect(diagnostics).not.toContain("fixture-clerk-secret");
        expect(diagnostics).not.toContain("fixture-database-secret");
        expect(diagnostics).not.toContain("fixture-runner-os");
        expect(diagnostics).not.toContain("fixture-runner-architecture");
        expect(diagnostics).not.toContain("fixture-runner-image-os");
        expect(diagnostics).not.toContain("fixture-runner-image-version");
        expect(diagnostics).not.toContain("https://preview.replit.dev/");
      }
      expect(phase).toBeTruthy();
    },
  );

  it("keeps restored-browser launch failures actionable without browser downloads or unsafe diagnostics", () => {
    const cacheJob = workflowJob("browser-cache-hit").join("\n");
    const requireCachePosition = cacheJob.indexOf(
      "      - name: Require a restored Playwright browser cache",
    );
    const hostDependenciesPosition = cacheJob.indexOf(
      "      - name: Install Playwright host dependencies for restored browsers",
    );
    const smokePosition = cacheJob.indexOf(
      "      - name: Smoke-test restored Chromium and Firefox launches",
    );
    const failureSummaryPosition = cacheJob.indexOf(
      "      - name: Summarize restored browser launch failure",
    );

    expect(requireCachePosition).toBeGreaterThanOrEqual(0);
    expect(hostDependenciesPosition).toBeGreaterThan(requireCachePosition);
    expect(smokePosition).toBeGreaterThan(hostDependenciesPosition);
    expect(failureSummaryPosition).toBeGreaterThan(smokePosition);
    expect(cacheJob).toContain("id: browser-smoke");
    expect(cacheJob).toContain(
      "if: ${{ always() && steps.browser-smoke.outcome == 'failure' }}",
    );
    expect(cacheJob).toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright install-deps chromium firefox",
    );
    expect(cacheJob).not.toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright install --with-deps chromium firefox",
    );
    expect(cacheJob).toContain(
      "The cache-hit check did not download browser binaries.",
    );

    const { smoke, summary } = runFreshRunnerBrowserSmokeFailure();
    expect(smoke.status).not.toBe(0);
    expect(smoke.output).toContain("Restored Playwright browser launch failed");
    expect(smoke.output).toContain(
      "Chromium or Firefox could not launch from the restored cache",
    );
    expect(summary).toBe(
      [
        "## Restored Playwright browser launch failure",
        "Chromium or Firefox could not launch from the restored cache.",
        "",
        "The restored browser cache may be incomplete, or runner host dependencies may be missing. The cache-hit check did not download browser binaries.",
        "",
        "The smoke-test step log contains the browser launch output.",
        "",
        "Credentials, preview URLs, and raw configuration values are omitted from this summary.",
        "",
      ].join("\n"),
    );
    for (const diagnostics of [smoke.output, summary]) {
      expect(diagnostics).not.toContain("fixture-token");
      expect(diagnostics).not.toContain("https://preview.replit.dev/");
      expect(diagnostics).not.toContain("PROVISIONER_URL");
      expect(diagnostics).not.toContain("CLERK_SECRET_KEY");
      expect(diagnostics).not.toContain("DATABASE_URL");
    }
  });

  it("summarizes restored-browser host dependency failures separately from browser restoration", () => {
    const cacheJob = workflowJob("browser-cache-hit").join("\n");
    const hostDependenciesPosition = cacheJob.indexOf(
      "      - name: Install Playwright host dependencies for restored browsers",
    );
    const hostDependencyFailureSummaryPosition = cacheJob.indexOf(
      "      - name: Summarize restored browser host dependency installation failure",
    );
    const smokePosition = cacheJob.indexOf(
      "      - name: Smoke-test restored Chromium and Firefox launches",
    );

    expect(hostDependenciesPosition).toBeGreaterThanOrEqual(0);
    expect(hostDependencyFailureSummaryPosition).toBeGreaterThan(
      hostDependenciesPosition,
    );
    expect(smokePosition).toBeGreaterThan(hostDependencyFailureSummaryPosition);
    expect(cacheJob).toContain("id: browser-host-dependencies");
    expect(cacheJob).toContain(
      "if: ${{ always() && steps.browser-host-dependencies.outcome == 'failure' }}",
    );
    expect(cacheJob).toContain(
      "if: ${{ steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'success' && steps.playwright-cache.outputs.cache-hit == 'true' && steps.browser-host-dependencies.outcome == 'success' }}",
    );
    expect(cacheJob).toContain(
      "Native runner libraries could not be installed for the restored browser cache.",
    );
    expect(cacheJob).toContain(
      "Browser binaries were restored separately and were not downloaded by this check.",
    );

    const { install, smoke, summary } = runFreshRunnerHostDependencyFailure();
    expect(install.status).not.toBe(0);
    expect(smoke).toBe("skipped");
    expect(install.output).toContain(
      "Restored Playwright host dependency installation failed",
    );
    expect(install.output).toContain(
      "Native runner libraries could not be installed for the restored browser cache",
    );
    expect(summary).toBe(
      [
        "## Restored Playwright host dependency installation failure",
        "Native runner libraries could not be installed for the restored browser cache.",
        "",
        "This failure occurred during host-dependency installation, after browser binaries were restored. This setup path did not download browser binaries.",
        "",
        "The host-dependency installation step log contains the installation output.",
        "",
        "Credentials, preview URLs, and raw runner metadata are omitted from this summary.",
        "",
      ].join("\n"),
    );
    for (const diagnostics of [install.output, summary]) {
      expect(diagnostics).not.toContain("fixture-token");
      expect(diagnostics).not.toContain("https://preview.replit.dev/");
      expect(diagnostics).not.toContain("PROVISIONER_URL");
      expect(diagnostics).not.toContain("CLERK_SECRET_KEY");
      expect(diagnostics).not.toContain("DATABASE_URL");
      expect(diagnostics).not.toContain("ImageVersion");
      expect(diagnostics).not.toContain("RUNNER_IMAGE_VERSION");
    }
  });

  it.each([
    [
      "successful",
      "success",
      "Cache miss: Chromium and Firefox installation completed; browser files are ready for caching.",
      "",
    ],
    [
      "failed",
      "failure",
      "Cache miss: browser installation did not complete; no usable browser cache was created.",
      "Cache miss: Chromium and Firefox installation completed; browser files are ready for caching.",
    ],
    [
      "incomplete",
      "skipped",
      "Cache miss: browser installation did not complete; no usable browser cache was created.",
      "Cache miss: Chromium and Firefox installation completed; browser files are ready for caching.",
    ],
  ])(
    "reports a cache miss accurately after a %s browser installation",
    (_description, installOutcome, expectedMessage, unexpectedMessage) => {
      const regularJob = workflowJob("storage-recovery").join("\n");
      const installPosition = regularJob.indexOf(
        "      - name: Install Chromium and Firefox",
      );
      const summaryPosition = regularJob.indexOf(
        "      - name: Summarize Playwright browser setup",
      );
      const summaryStep = workflowStep(
        "Summarize Playwright browser setup",
      ).join("\n");
      const directory = mkdtempSync(
        resolve(tmpdir(), "vendor-watch-browser-setup-summary-"),
      );
      const summaryPath = resolve(directory, "summary.md");
      writeFileSync(summaryPath, "");

      expect(installPosition).toBeGreaterThanOrEqual(0);
      expect(summaryPosition).toBeGreaterThan(installPosition);
      expect(summaryStep).toContain(
        "CHROMIUM_INSTALL_OUTCOME: ${{ steps.browser-install.outcome }}",
      );

      const result = runShell(
        stepRun("Summarize Playwright browser setup"),
        repositoryRoot,
        {
          GITHUB_STEP_SUMMARY: summaryPath,
          PLAYWRIGHT_CACHE_HIT: "false",
          CHROMIUM_INSTALL_OUTCOME: installOutcome,
          PLAYWRIGHT_VERSION: "1.55.0",
          RUNNER_OS: "Linux",
          RUNNER_ARCH: "X64",
          RUNNER_IMAGE_OS: "ubuntu22",
          RUNNER_IMAGE_VERSION: "20260215.1",
        },
      );

      expect(result.status).toBe(0);
      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain(expectedMessage);
      if (unexpectedMessage) {
        expect(summary).not.toContain(unexpectedMessage);
      }
      expect(summary).toContain("- Playwright version: `1.55.0`");
    },
  );

  it("keeps browser setup failure explanations consistent across release-check jobs", () => {
    const browserCheckJobs = ["browser-cache-hit", "storage-recovery"];
    const sharedHostDependencyExplanation = [
      "Native runner libraries could not be installed for the restored browser cache.",
      "Browser binaries were restored separately and were not downloaded by this check.",
      "This failure occurred during host-dependency installation, after browser binaries were restored. This setup path did not download browser binaries.",
      "Credentials, preview URLs, and raw runner metadata are omitted from this summary.",
    ];

    for (const jobName of browserCheckJobs) {
      const job = workflowJob(jobName).join("\n");
      const setupEnd = job.indexOf(
        "      - name: Initialize preview diagnostics",
      );
      const setup = setupEnd === -1 ? job : job.slice(0, setupEnd);
      const hostDependencyStep = setup.indexOf(
        "      - name: Install Playwright host dependencies for restored browsers",
      );
      const hostDependencySummary = setup.indexOf(
        "      - name: Summarize restored browser host dependency installation failure",
      );
      const smokeStep = setup.indexOf(
        jobName === "browser-cache-hit"
          ? "      - name: Smoke-test restored Chromium and Firefox launches"
          : "      - name: Smoke-test Chromium and Firefox launches",
      );
      const hostDependencySummaryEnd = setup.indexOf(
        "      - name:",
        hostDependencySummary + "      - name:".length,
      );
      const hostDependencyFailureBlock = setup.slice(
        hostDependencySummary,
        hostDependencySummaryEnd === -1
          ? setup.length
          : hostDependencySummaryEnd,
      );

      expect(hostDependencyStep).toBeGreaterThanOrEqual(0);
      expect(hostDependencySummary).toBeGreaterThan(hostDependencyStep);
      expect(smokeStep).toBeGreaterThan(hostDependencySummary);
      expect(setup).toContain("id: browser-host-dependencies");
      expect(setup).toContain(
        "if: ${{ always() && steps.browser-host-dependencies.outcome == 'failure' }}",
      );
      for (const explanation of sharedHostDependencyExplanation) {
        expect(setup).toContain(explanation);
      }

      expect(hostDependencyFailureBlock).not.toMatch(
        /(?:fixture-token|https:\/\/preview\.replit\.dev\/|CLERK_SECRET_KEY|DATABASE_URL|PROVISIONER_URL|ImageVersion|RUNNER_IMAGE_VERSION)/,
      );
    }

    const regularJob = workflowJob("storage-recovery").join("\n");
    expect(regularJob).toContain("id: browser-install");
    expect(regularJob).toContain(
      "if: ${{ always() && steps.browser-install.outcome == 'failure' }}",
    );
    expect(regularJob).toContain(
      "Browser binaries and native runner libraries could not be installed by the regular release check.",
    );
    expect(regularJob).toContain(
      "The regular release check did not restore browser binaries from cache, and the combined browser and host-dependency installation failed.",
    );
    expect(regularJob).toContain(
      "if: ${{ (steps.playwright-cache.outputs.cache-hit == 'true' && steps.browser-host-dependencies.outcome == 'success') || (steps.playwright-cache.outputs.cache-hit != 'true' && steps.browser-install.outcome == 'success') }}",
    );
  });

  it("publishes reusable browser caches only after complete install and smoke success", () => {
    const cacheWriters = [
      {
        jobName: "browser-cache-refresh-seed",
        restoreStepName:
          "Restore existing Playwright browser cache before seeding",
        installStepName: "Install Chromium and Firefox for cache seed",
        smokeStepName: "Smoke-test seeded Chromium and Firefox launches",
        saveStepName: "Save smoke-tested Playwright browser cache",
        expectedPath: "path: ${{ steps.playwright.outputs.cache_path }}",
      },
      {
        jobName: "storage-recovery",
        restoreStepName: "Restore Playwright browser cache",
        installStepName: "Install Chromium and Firefox",
        smokeStepName: "Smoke-test Chromium and Firefox launches",
        saveStepName: "Save verified Playwright browser cache",
        expectedPath: "path: ~/.cache/ms-playwright",
      },
    ] as const;
    const saveCondition =
      "if: ${{ success() && steps.playwright-cache.outputs.cache-hit != 'true' && steps.browser-install.outcome == 'success' && steps.browser-smoke.outcome == 'success' }}";

    for (const {
      jobName,
      restoreStepName,
      installStepName,
      smokeStepName,
      saveStepName,
      expectedPath,
    } of cacheWriters) {
      const job = workflowJob(jobName).join("\n");
      const restoreStep = workflowJobStep(jobName, restoreStepName).join("\n");
      const saveStepLines = workflowJobStep(jobName, saveStepName);
      const saveStep = saveStepLines.join("\n");
      const installPosition = job.indexOf(`      - name: ${installStepName}`);
      const smokePosition = job.indexOf(`      - name: ${smokeStepName}`);
      const savePosition = job.indexOf(`      - name: ${saveStepName}`);

      expect(restoreStep).toContain("uses: actions/cache/restore@");
      expect(saveStep).toContain("uses: actions/cache/save@");
      expect(saveStep).toContain(saveCondition);
      expect(saveStep).toContain(expectedPath);
      expect(installPosition).toBeGreaterThanOrEqual(0);
      expect(smokePosition).toBeGreaterThan(installPosition);
      expect(savePosition).toBeGreaterThan(smokePosition);
      expect(job).not.toContain("uses: actions/cache@");

      const savedKey = saveStepLines
        .find((line) => line.trim().startsWith("key: playwright-browsers-"))
        ?.trim()
        .replace(/^key:\s*/, "");
      expect(savedKey).toBe(playwrightCacheKeyTemplate(jobName));

      const conditionLine = saveStepLines.find((line) =>
        line.trim().startsWith("if: "),
      );
      if (!conditionLine) throw new Error(`${saveStepName} has no condition`);
      const condition = conditionLine.trim().replace(/^if:\s*/, "");
      const allowsSave = (scenario: {
        workflowSucceeded: boolean;
        cacheHit: "true" | "false";
        installOutcome: "success" | "failure" | "skipped";
        smokeOutcome: "success" | "failure" | "skipped";
      }) => {
        const evaluated = condition
          .replace("${{", "")
          .replace("}}", "")
          .replaceAll("success()", String(scenario.workflowSucceeded))
          .replaceAll(
            "steps.playwright-cache.outputs.cache-hit != 'true'",
            String(scenario.cacheHit !== "true"),
          )
          .replaceAll(
            "steps.browser-install.outcome == 'success'",
            String(scenario.installOutcome === "success"),
          )
          .replaceAll(
            "steps.browser-smoke.outcome == 'success'",
            String(scenario.smokeOutcome === "success"),
          );
        const terms = evaluated.split("&&").map((term) => term.trim());
        expect(terms.every((term) => term === "true" || term === "false")).toBe(
          true,
        );
        return terms.every((term) => term === "true");
      };

      expect(
        allowsSave({
          workflowSucceeded: true,
          cacheHit: "false",
          installOutcome: "success",
          smokeOutcome: "success",
        }),
      ).toBe(true);
      for (const scenario of [
        {
          workflowSucceeded: false,
          cacheHit: "false",
          installOutcome: "failure",
          smokeOutcome: "skipped",
        },
        {
          workflowSucceeded: true,
          cacheHit: "false",
          installOutcome: "skipped",
          smokeOutcome: "skipped",
        },
        {
          workflowSucceeded: false,
          cacheHit: "false",
          installOutcome: "success",
          smokeOutcome: "failure",
        },
        {
          workflowSucceeded: true,
          cacheHit: "true",
          installOutcome: "skipped",
          smokeOutcome: "success",
        },
      ] as const) {
        expect(allowsSave(scenario)).toBe(false);
      }
    }

    const selectorJob = workflowJob("selector-contract").join("\n");
    const selectorCacheRestore = workflowJobStep(
      "selector-contract",
      "Restore Playwright browser cache",
    ).join("\n");
    expect(selectorCacheRestore).toContain("uses: actions/cache/restore@");
    expect(selectorJob).not.toContain("uses: actions/cache/save@");
    expect(selectorJob).not.toContain("uses: actions/cache@");
  });

  it("invalidates Playwright browser caches when the Playwright version or runner image changes", () => {
    const cacheJobs = [
      "browser-cache-hit",
      "browser-cache-refresh-seed",
      "browser-cache-refresh-restore",
      "selector-contract",
      "storage-recovery",
    ];
    const baseline: PlaywrightCacheInputs = {
      runnerOs: "Linux",
      runnerArch: "X64",
      runnerImage: "ubuntu22-20260215.1",
      playwrightVersion: "1.55.0",
    };

    for (const jobName of cacheJobs) {
      const job = workflowJob(jobName).join("\n");
      const keyTemplate = playwrightCacheKeyTemplate(jobName);

      expect(keyTemplate).toContain(
        "playwright-browsers-verified-v2-${{ runner.os }}",
      );
      expect(keyTemplate).not.toContain(
        "playwright-browsers-${{ runner.os }}",
      );
      expect(job).toContain(
        "pnpm --filter @workspace/vendor-watch exec playwright --version",
      );
      expect(job).toContain(
        'echo "runner_image=${ImageOS:-unknown}-${ImageVersion:-unknown}"',
      );
      expect(keyTemplate).toContain("${{ runner.os }}");
      expect(keyTemplate).toContain("${{ runner.arch }}");
      expect(keyTemplate).toContain(
        "${{ steps.playwright.outputs.runner_image }}",
      );
      expect(keyTemplate).toContain("${{ steps.playwright.outputs.version }}");

      const baselineKey = playwrightCacheKey(jobName, baseline);
      expect(
        playwrightCacheKey(jobName, {
          ...baseline,
          playwrightVersion: "1.56.0",
        }),
      ).not.toBe(baselineKey);
      expect(
        playwrightCacheKey(jobName, {
          ...baseline,
          runnerImage: "ubuntu22-20260301.1",
        }),
      ).not.toBe(baselineKey);
      expect(
        playwrightCacheKey(jobName, {
          ...baseline,
          runnerImage: "ubuntu24-20260215.1",
        }),
      ).not.toBe(baselineKey);
    }

    expect(playwrightCacheKeyTemplate("browser-cache-hit")).toBe(
      playwrightCacheKeyTemplate("storage-recovery"),
    );
  });

  it("runs the selector contract in a credential-free gate before browser recovery", () => {
    const selectorJob = workflowJob("selector-contract").join("\n");
    const storageJob = workflowJob("storage-recovery").join("\n");
    const packageJson = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    const chromiumHelpCommand =
      packageJson.scripts["test:e2e:public-help-chromium"];
    const chromiumHelpInstall =
      packageJson.scripts["pretest:e2e:public-help-chromium"];
    const chromiumHelpStep = workflowStep(
      "Run Chromium public Help keyboard navigation check",
    ).join("\n");
    const chromiumHelpArtifactStep = workflowStep(
      "Upload Chromium Help failure details",
    ).join("\n");
    const helpAccessibilityCommand =
      packageJson.scripts["test:e2e:public-help-accessibility"];
    const helpAccessibilityInstall =
      packageJson.scripts["pretest:e2e:public-help-accessibility"];
    const helpAccessibilityStep = workflowStep(
      "Run Chromium public Help accessibility check",
    ).join("\n");
    const helpAccessibilityArtifactStep = workflowStep(
      "Upload Chromium Help accessibility failure details",
    ).join("\n");
    const profileRestorationCommand =
      packageJson.scripts["test:e2e:profile-restoration"];
    const safariHelpCommand =
      packageJson.scripts["test:e2e:public-help-safari"];
    const safariHelpInstall =
      packageJson.scripts["pretest:e2e:public-help-safari"];
    const safariHelpStep = workflowStep(
      "Run Safari public Help keyboard navigation check",
    ).join("\n");
    const safariHelpArtifactStep = workflowStep(
      "Upload Safari Help failure details",
    ).join("\n");
    const firefoxHelpCommand =
      packageJson.scripts["test:e2e:public-help-firefox"];
    const firefoxHelpInstall =
      packageJson.scripts["pretest:e2e:public-help-firefox"];
    const firefoxHelpStep = workflowStep(
      "Run Firefox public Help keyboard navigation check",
    ).join("\n");
    const firefoxHelpArtifactStep = workflowStep(
      "Upload Firefox Help failure details",
    ).join("\n");
    const shuffledUiFilesStep = workflowStep(
      "Run shuffled stateful UI test files",
    ).join("\n");
    const shuffledWorkspaceStateStep = workflowStep(
      "Run shuffled workspace and provider UI test files",
    ).join("\n");
    const historyExportPlaywrightConfig = readFileSync(
      resolve(import.meta.dirname, "../playwright.history-export.config.ts"),
      "utf8",
    );
    const installChromiumStep = workflowStep(
      "Install Chromium for profile-restoration check",
    ).join("\n");
    const cacheSummaryStep = workflowStep(
      "Summarize Chromium cache reuse",
    ).join("\n");
    const cacheKeyTemplate = playwrightCacheKeyTemplate("selector-contract");

    expect(selectorJob).toContain(
      "pnpm --filter @workspace/vendor-watch run test:release-check-contract",
    );
    expect(chromiumHelpInstall).toBe("playwright install chromium");
    expect(chromiumHelpInstall).not.toContain("firefox");
    expect(chromiumHelpInstall).not.toContain("webkit");
    expect(chromiumHelpCommand).toContain("--project=chromium");
    expect(chromiumHelpCommand).toContain(
      "signed-out visitors can open every public help topic using the keyboard",
    );
    expect(chromiumHelpCommand).not.toContain("firefox");
    expect(chromiumHelpCommand).not.toContain("webkit");
    expect(chromiumHelpStep).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:public-help-chromium",
    );
    expect(chromiumHelpStep).toContain(
      "if: ${{ always() && steps.release-check-contract.outcome == 'success' }}",
    );
    expect(chromiumHelpStep).toContain("id: chromium-help");
    expect(chromiumHelpArtifactStep).toContain(
      "if: ${{ always() && steps.chromium-help.outcome == 'failure' }}",
    );
    expect(chromiumHelpArtifactStep).toContain(
      "vendor-watch-chromium-help-failure-details",
    );
    expect(chromiumHelpArtifactStep).toContain(
      "artifacts/vendor-watch/playwright-report/",
    );
    expect(chromiumHelpArtifactStep).toContain(
      "artifacts/vendor-watch/test-results/history-export/",
    );
    expect(helpAccessibilityInstall).toBe("playwright install chromium");
    expect(helpAccessibilityCommand).toContain("--project=chromium");
    expect(helpAccessibilityCommand).toContain(
      "signed-out public Help exposes screen-reader-friendly topic names and page structure",
    );
    expect(helpAccessibilityCommand).not.toContain("firefox");
    expect(helpAccessibilityCommand).not.toContain("webkit");
    expect(helpAccessibilityStep).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:public-help-accessibility",
    );
    expect(helpAccessibilityStep).toContain(
      "if: ${{ always() && steps.release-check-contract.outcome == 'success' }}",
    );
    expect(helpAccessibilityStep).toContain("id: chromium-help-accessibility");
    expect(helpAccessibilityArtifactStep).toContain(
      "if: ${{ always() && steps.chromium-help-accessibility.outcome == 'failure' }}",
    );
    expect(helpAccessibilityArtifactStep).toContain(
      "vendor-watch-chromium-help-accessibility-failure-details",
    );
    expect(helpAccessibilityArtifactStep).toContain(
      "artifacts/vendor-watch/playwright-report/",
    );
    expect(helpAccessibilityArtifactStep).toContain(
      "artifacts/vendor-watch/test-results/history-export/",
    );
    expect(safariHelpInstall).toBe("playwright install --with-deps webkit");
    expect(safariHelpCommand).toContain("--project=webkit");
    expect(safariHelpCommand).toContain(
      "signed-out visitors can open every public help topic using the keyboard",
    );
    expect(safariHelpStep).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:public-help-safari",
    );
    expect(safariHelpStep).not.toMatch(/continue-on-error:\s*true/);
    expect(safariHelpStep).toContain("id: safari-help");
    expect(safariHelpArtifactStep).toContain(
      "if: ${{ always() && steps.safari-help.outcome == 'failure' }}",
    );
    expect(safariHelpArtifactStep).toContain(
      "artifacts/vendor-watch/playwright-report/",
    );
    expect(safariHelpArtifactStep).toContain(
      "artifacts/vendor-watch/test-results/history-export/",
    );
    expect(firefoxHelpInstall).toBe("playwright install firefox");
    expect(firefoxHelpInstall).not.toContain("webkit");
    expect(firefoxHelpCommand).toContain("--project=firefox");
    expect(firefoxHelpCommand).toContain(
      "signed-out visitors can open every public help topic using the keyboard",
    );
    expect(firefoxHelpStep).toContain(
      "pnpm --filter @workspace/vendor-watch run test:e2e:public-help-firefox",
    );
    expect(firefoxHelpStep).toContain(
      "if: ${{ always() && steps.release-check-contract.outcome == 'success' }}",
    );
    expect(firefoxHelpStep).not.toContain("webkit");
    expect(firefoxHelpArtifactStep).toContain(
      "if: ${{ always() && steps.firefox-help.outcome == 'failure' }}",
    );
    expect(firefoxHelpArtifactStep).toContain(
      "vendor-watch-firefox-help-failure-details",
    );
    expect(firefoxHelpArtifactStep).toContain(
      "artifacts/vendor-watch/playwright-report/",
    );
    expect(firefoxHelpArtifactStep).toContain(
      "artifacts/vendor-watch/test-results/history-export/",
    );
    expect(
      stepRun("Run release-check selector contract"),
    ).toBe("pnpm --filter @workspace/vendor-watch run test:release-check-contract");
    expect(historyExportPlaywrightConfig).toContain(
      'trace: "retain-on-failure"',
    );
    expect(historyExportPlaywrightConfig).toContain(
      'screenshot: "only-on-failure"',
    );
    expect(historyExportPlaywrightConfig).toContain(
      '["html", { open: "never" }]',
    );
    expect(storageJob).toContain("needs: selector-contract");
    expect(stepRun("Run profile-restoration cleanup checks")).toBe(
      "pnpm --filter @workspace/vendor-watch run test:e2e:profile-restoration",
    );
    expect(profileRestorationCommand).toContain(
      "VENDOR_WATCH_PROFILE_RESTORATION_E2E=1",
    );
    expect(profileRestorationCommand).toContain("fails( to launch)?");
    expect(profileRestorationCommand).toContain(
      "( with no original profile)?",
    );
    expect(
      packageJson.scripts["pretest:e2e:profile-restoration"],
    ).toBeUndefined();
    expect(selectorJob).toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright --version",
    );
    expect(selectorJob).toContain(
      "echo \"runner_image=${ImageOS:-unknown}-${ImageVersion:-unknown}\"",
    );
    expect(selectorJob).toContain("path: ~/.cache/ms-playwright");
    expect(cacheKeyTemplate).toContain("${{ runner.os }}");
    expect(cacheKeyTemplate).toContain("${{ runner.arch }}");
    expect(cacheKeyTemplate).toContain(
      "${{ steps.playwright.outputs.runner_image }}",
    );
    expect(cacheKeyTemplate).toContain(
      "${{ steps.playwright.outputs.version }}",
    );
    expect(cacheKeyTemplate).toBe(
      playwrightCacheKeyTemplate("storage-recovery"),
    );
    expect(installChromiumStep).toContain(
      "if: steps.playwright-cache.outputs.cache-hit != 'true'",
    );
    expect(installChromiumStep).toContain(
      "pnpm --filter @workspace/vendor-watch exec playwright install chromium",
    );
    expect(cacheSummaryStep).toContain(
      "if: ${{ always() && steps.playwright-cache.outcome == 'success' }}",
    );
    expect(cacheSummaryStep).toContain(
      "PLAYWRIGHT_CACHE_HIT: ${{ steps.playwright-cache.outputs.cache-hit }}",
    );
    expect(cacheSummaryStep).toContain(
      "CHROMIUM_INSTALL_OUTCOME: ${{ steps.browser-install.outcome }}",
    );
    expect(cacheSummaryStep).not.toMatch(
      /secrets\.|runner\.(?:os|arch)|RUNNER_|ImageOS|ImageVersion/,
    );
    expect(
      selectorJob.indexOf("      - name: Restore Playwright browser cache"),
    ).toBeLessThan(
      selectorJob.indexOf(
        "      - name: Install Chromium for profile-restoration check",
      ),
    );
    expect(
      selectorJob.indexOf("      - name: Install Chromium for profile-restoration check"),
    ).toBeLessThan(
      selectorJob.indexOf("      - name: Summarize Chromium cache reuse"),
    );
    expect(
      selectorJob.indexOf("      - name: Summarize Chromium cache reuse"),
    ).toBeLessThan(
      selectorJob.indexOf("      - name: Run profile-restoration cleanup checks"),
    );
    expect(
      selectorJob.indexOf(
        "      - name: Install Chromium for profile-restoration check",
      ),
    ).toBeLessThan(
      selectorJob.indexOf("      - name: Run profile-restoration cleanup checks"),
    );
    expect(selectorJob).not.toMatch(
      /continue-on-error:\s*true/,
    );
    expect(packageJson.scripts["test:release-check-contract"]).toBe(
      "vitest run --config vitest.config.ts test/release-check-scenarios.test.ts test/release-check-workflow.test.ts",
    );
    expect(packageJson.scripts["test:ui-files:shuffled"]).toBe(
      "vitest run --config vitest.config.ts test/admin-console.test.tsx test/auth-onboarding.test.tsx --sequence.shuffle.files --sequence.seed=${VITEST_SEQUENCE_SEED:-1} --no-file-parallelism",
    );
    expect(packageJson.scripts["test:workspace-state:shuffled"]).toBe(
      "vitest run --config vitest.config.ts test/vendor-monitoring-workspace-switch.test.tsx test/workspace-impact.test.tsx test/workspace-navigation.test.tsx --sequence.shuffle.files --sequence.seed=${VITEST_SEQUENCE_SEED:-1} --no-file-parallelism",
    );
    expect(shuffledUiFilesStep).toContain(
      "if: ${{ steps.release-check-contract.outcome == 'success' }}",
    );
    expect(stepRun("Run shuffled stateful UI test files")).toContain(
      "Stateful UI test-file shuffle seed: $seed",
    );
    expect(stepRun("Run shuffled stateful UI test files")).toContain(
      "Reproduce with VITEST_SEQUENCE_SEED=$seed pnpm --filter @workspace/vendor-watch run test:ui-files:shuffled",
    );
    expect(shuffledWorkspaceStateStep).toContain(
      "if: ${{ steps.release-check-contract.outcome == 'success' }}",
    );
    expect(shuffledWorkspaceStateStep).toContain(
      "Workspace/provider UI test-file shuffle seed: $seed",
    );
    expect(shuffledWorkspaceStateStep).toContain(
      "Reproduce with VITEST_SEQUENCE_SEED=$seed pnpm --filter @workspace/vendor-watch run test:workspace-state:shuffled",
    );
    expect(selectorJob).toContain(
      "if: ${{ github.event_name != 'schedule' && inputs.run_provisioner_contract_check != true && inputs.run_lease_age_monitor != true && inputs.run_browser_cache_hit_check != true && inputs.run_browser_cache_refresh_canary != true }}",
    );
    expect(selectorJob).toContain(
      "RELEASE_COMMIT: ${{ inputs.release_commit || github.sha }}",
    );
    expect(selectorJob).toContain("ref: ${{ env.RELEASE_COMMIT }}");
    expect(storageJob).toContain(
      "RELEASE_COMMIT: ${{ inputs.release_commit || github.sha }}",
    );
    expect(storageJob).toContain(
      "ref: ${{ env.RELEASE_COMMIT }}",
    );
    expect(selectorJob).not.toMatch(
      /(?:CLERK|DATABASE|PROVISIONER|VENDOR_WATCH_(?:E2E|ALLOWED|ADMIN))/,
    );
    expect(selectorJob).not.toContain("secrets.");
    expect(storageJob).toContain("needs: selector-contract");
    expect(storageJob).not.toContain(
      "pnpm --filter @workspace/vendor-watch run test:release-check-contract",
    );
    expect(storageJob.indexOf("needs: selector-contract")).toBeLessThan(
      storageJob.indexOf("      - name: Install Chromium and Firefox"),
    );
    expect(storageJob.indexOf("needs: selector-contract")).toBeLessThan(
      storageJob.indexOf("      - name: Provision commit-pinned Replit preview"),
    );
  });

  it.each([
    [
      "cache hit",
      "true",
      "skipped",
      "Cache hit: Chromium was restored from the Playwright browser cache.",
    ],
    [
      "cache miss",
      "false",
      "success",
      "Cache miss: Chromium was installed for the profile-restoration check.",
    ],
  ])(
    "summarizes Chromium setup after a %s without exposing sensitive values",
    (_scenario, cacheHit, installOutcome, expectedMessage) => {
      const directory = mkdtempSync(
        resolve(tmpdir(), "vendor-watch-chromium-cache-summary-"),
      );
      const summaryPath = resolve(directory, "summary.md");
      writeFileSync(summaryPath, "");

      const result = runShell(
        stepRun("Summarize Chromium cache reuse"),
        repositoryRoot,
        {
          GITHUB_STEP_SUMMARY: summaryPath,
          PLAYWRIGHT_CACHE_HIT: cacheHit,
          CHROMIUM_INSTALL_OUTCOME: installOutcome,
          CLERK_SECRET_KEY: "fixture-token",
          RUNNER_OS: "fixture-runner-metadata",
          ImageOS: "fixture-image-os",
          ImageVersion: "fixture-image-version",
        },
      );

      expect(result.status).toBe(0);
      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain(expectedMessage);
      expect(summary).toContain(
        "Credentials and raw runner metadata are omitted from this summary.",
      );
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("fixture-runner-metadata");
      expect(summary).not.toContain("fixture-image-os");
      expect(summary).not.toContain("fixture-image-version");
    },
  );

  it.each([
    [
      "Playwright version resolution failure",
      "Summarize unavailable Chromium cache status after Playwright version resolution failure",
      "steps.playwright.outcome == 'failure'",
      "Cache status unavailable: Playwright version resolution failed.",
    ],
    [
      "cache restore failure",
      "Summarize unavailable Chromium cache status after cache restore failure",
      "steps.playwright.outcome == 'success' && steps.playwright-cache.outcome == 'failure'",
      "Cache status unavailable: Playwright browser cache restoration failed.",
    ],
  ])(
    "explains unavailable Chromium cache status after %s without exposing sensitive values",
    (_scenario, stepName, condition, expectedMessage) => {
      const step = workflowStep(stepName).join("\n");
      const directory = mkdtempSync(
        resolve(tmpdir(), "vendor-watch-chromium-cache-unavailable-"),
      );
      const summaryPath = resolve(directory, "summary.md");
      writeFileSync(summaryPath, "");

      expect(step).toContain(`if: \${{ always() && ${condition} }}`);
      expect(step).not.toMatch(
        /secrets\.|runner\.(?:os|arch)|RUNNER_|ImageOS|ImageVersion/,
      );

      const result = runShell(stepRun(stepName), repositoryRoot, {
        GITHUB_STEP_SUMMARY: summaryPath,
        CLERK_SECRET_KEY: "fixture-token",
        RUNNER_OS: "fixture-runner-metadata",
        ImageOS: "fixture-image-os",
        ImageVersion: "fixture-image-version",
      });

      expect(result.status).toBe(0);
      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain(expectedMessage);
      expect(summary).toContain(
        "A cache hit or miss could not be determined.",
      );
      expect(summary).toContain(
        "Credentials and raw runner metadata are omitted from this summary.",
      );
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain("fixture-runner-metadata");
      expect(summary).not.toContain("fixture-image-os");
      expect(summary).not.toContain("fixture-image-version");
    },
  );

  it("uses one full-SHA validation pattern across every release target path", () => {
    const validationScripts = [
      stepRun("Validate release commit target"),
      stepRun("Provision commit-pinned Replit preview"),
      stepRun("Run live preview provisioner contract check"),
    ];

    expect(
      workflow.match(
        /^  RELEASE_COMMIT_PATTERN: \^\[0-9a-f\]\{40\}\$$/gm,
      ),
    ).toHaveLength(1);
    for (const script of validationScripts) {
      expect(script).toContain("releaseCommitPattern");
      expect(script).toContain("new RegExp(releaseCommitPattern, \"i\").test(commit)");
      expect(script).not.toMatch(/\/\^\[0-9a-f\]\{40\}\$\//);
    }
  });

  it("checks every release-related workflow entrypoint against the shared commit rule", () => {
    const workflows = repositoryWorkflowSources();
    const violations = releaseCheckCommitValidationViolations(workflows);

    expect(workflows.length).toBeGreaterThan(0);
    expect(releaseCheckWorkflowSources().length).toBeGreaterThan(0);
    expect(
      violations,
      violations.length > 0
        ? `Release-check commit-validation bypasses detected:\n${violations.join("\n")}`
        : undefined,
    ).toEqual([]);
  });

  it("reports a release job outside the release-check workflow that hard-codes the commit rule", () => {
    const fixture = `name: Future release
on:
  workflow_dispatch:
    inputs:
      release_commit:
        required: false
jobs:
  publish-release:
    runs-on: ubuntu-latest
    steps:
      - name: Validate release commit
        run: |
          commit="\${{ inputs.release_commit || github.sha }}"
          if [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
            echo "valid release commit"
          fi
`;

    expect(
      releaseCheckCommitValidationViolations([
        {
          label: ".github/workflows/future-release.yml",
          source: fixture,
        },
      ]),
    ).toEqual([
      '.github/workflows/future-release.yml / workflow does not define the shared commit-validation setting RELEASE_COMMIT_PATTERN.',
      '.github/workflows/future-release.yml / job "publish-release" / release-related path does not consume the shared commit-validation setting RELEASE_COMMIT_PATTERN.',
    ]);
  });

  it("reports a hard-coded commit rule hidden in an invoked release script", () => {
    const scriptPath = "scripts/release-selector.sh";
    const fixture = `name: Future release
on:
  workflow_dispatch:
env:
  ${sharedCommitValidationSetting}: ^[0-9a-f]{40}$
jobs:
  publish-release:
    runs-on: ubuntu-latest
    steps:
      - run: ./${scriptPath}
`;

    expect(
      releaseCheckCommitValidationViolations(
        [
          {
            label: ".github/workflows/future-release.yml",
            source: fixture,
          },
        ],
        [
          {
            path: scriptPath,
            source: `#!/usr/bin/env bash
commit="$1"
if [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "valid release commit"
fi
`,
          },
        ],
      ),
    ).toEqual([
      `.github/workflows/future-release.yml / job "publish-release" / script "${scriptPath}" hard-codes a commit selector or validation regex; consume the shared commit-validation setting RELEASE_COMMIT_PATTERN.`,
    ]);
  });

  it("accepts an invoked release script that consumes the shared commit rule", () => {
    const scriptPath = "scripts/release-selector.mjs";
    const fixture = `name: Future release
on:
  workflow_dispatch:
env:
  ${sharedCommitValidationSetting}: ^[0-9a-f]{40}$
jobs:
  publish-release:
    runs-on: ubuntu-latest
    steps:
      - run: node ./${scriptPath}
`;

    expect(
      releaseCheckCommitValidationViolations(
        [
          {
            label: ".github/workflows/future-release.yml",
            source: fixture,
          },
        ],
        [
          {
            path: scriptPath,
            source: `const commit = process.env.RELEASE_COMMIT;
const pattern = process.env.${sharedCommitValidationSetting};
if (!new RegExp(pattern, "i").test(commit)) {
  throw new Error("invalid release commit");
}
`,
          },
        ],
      ),
    ).toEqual([]);
  });

  it("reports the workflow and release path that bypasses the shared commit rule", () => {
    const fixture = `name: Future release-check
on:
  workflow_dispatch:
    inputs:
      run_provisioner_contract_check:
        required: false
jobs:
  selector-contract:
    runs-on: ubuntu-latest
    steps:
      - run: echo "selector uses a hard-coded regex"
  preview-provisioning:
    runs-on: ubuntu-latest
    steps:
      - name: Provision preview
        run: |
          node -e 'fetch("/v1/preview-leases", { method: "POST", body: JSON.stringify({ commit_sha: process.env.RELEASE_COMMIT }) })'
  provisioner-contract:
    if: \${{ inputs.run_provisioner_contract_check == true }}
    runs-on: ubuntu-latest
    steps:
      - run: echo "opt-in contract uses a hard-coded regex"
`;

    expect(
      releaseCheckCommitValidationViolations([
        {
          label: ".github/workflows/future-release-check.yml",
          source: `env:
  ${sharedCommitValidationSetting}: ^[0-9a-f]{40}$
${fixture}`,
        },
      ]),
    ).toEqual([
      '.github/workflows/future-release-check.yml / job "selector-contract" / selector path does not consume the shared commit-validation setting RELEASE_COMMIT_PATTERN.',
      '.github/workflows/future-release-check.yml / job "preview-provisioning" / preview provisioning path does not consume the shared commit-validation setting RELEASE_COMMIT_PATTERN.',
      '.github/workflows/future-release-check.yml / job "provisioner-contract" / opt-in provisioner contract path does not consume the shared commit-validation setting RELEASE_COMMIT_PATTERN.',
    ]);
  });

  it("reports a release-check job that overrides the shared commit rule", () => {
    const fixture = `name: Future release-check
on:
  workflow_dispatch:
jobs:
  selector-contract:
    env:
      RELEASE_COMMIT_PATTERN: ^[0-9a-f]{39}$
    runs-on: ubuntu-latest
    steps:
      - run: |
          releaseCommitPattern="$RELEASE_COMMIT_PATTERN"
          node -e 'new RegExp(releaseCommitPattern, "i").test(process.env.RELEASE_COMMIT)'
`;

    expect(
      releaseCheckCommitValidationViolations([
        {
          label: ".github/workflows/future-release-check.yml",
          source: `env:
  ${sharedCommitValidationSetting}: ^[0-9a-f]{40}$
${fixture}`,
        },
      ]),
    ).toEqual([
      '.github/workflows/future-release-check.yml / job "selector-contract" overrides RELEASE_COMMIT_PATTERN with "^[0-9a-f]{39}$" (workflow value: "^[0-9a-f]{40}$").',
    ]);
  });

  it.each([
    [
      "the default manual release target",
      {
        eventName: "workflow_dispatch",
        releaseCommit: "",
        runLeaseAgeMonitor: false,
        runProvisionerContractCheck: false,
        runBrowserCacheHitCheck: false,
      },
      "fixture-github-sha",
    ],
    [
      "an explicit release commit",
      {
        eventName: "workflow_dispatch",
        releaseCommit: "a".repeat(40),
        runLeaseAgeMonitor: false,
        runProvisionerContractCheck: false,
        runBrowserCacheHitCheck: false,
      },
      "a".repeat(40),
    ],
  ] as const)(
    "keeps the provisioner and browser setup behind selector validation for %s",
    (_description, scenario, githubSha) => {
      const selectorJob = workflowJob("selector-contract").join("\n");
      const storageJob = workflowJob("storage-recovery").join("\n");
      const resolvedCommit = resolvedReleaseCommit(scenario, githubSha);

      expect(scenario.eventName).toBe("workflow_dispatch");
      expect(resolvedCommit).toBe(
        scenario.releaseCommit || githubSha,
      );
      expect(selectorJob).toContain(
        "RELEASE_COMMIT: ${{ inputs.release_commit || github.sha }}",
      );
      expect(storageJob).toContain(
        "RELEASE_COMMIT: ${{ inputs.release_commit || github.sha }}",
      );
      expect(selectorJob).toContain("ref: ${{ env.RELEASE_COMMIT }}");
      expect(storageJob).toContain("ref: ${{ env.RELEASE_COMMIT }}");
      expect(jobCanRun("selector-contract", scenario, {})).toBe(true);

      expect(releaseCheckStepsReachable(scenario, "success")).toEqual([
        "Provision commit-pinned Replit preview",
        "Install Chromium and Firefox",
        "Smoke-test Chromium and Firefox launches",
        "Run release-critical browser checks",
      ]);
      expect(releaseCheckStepsReachable(scenario, "failure")).toEqual([]);
      expect(workflowJobNeeds("storage-recovery")).toEqual([
        "selector-contract",
      ]);
    },
  );

  it.each([
    [
      "the default github.sha target",
      {
        eventName: "workflow_dispatch",
        releaseCommit: "",
        runLeaseAgeMonitor: false,
        runProvisionerContractCheck: false,
        runBrowserCacheHitCheck: false,
      },
      "b".repeat(40),
    ],
    [
      "the explicit manual/reusable workflow target",
      {
        eventName: "workflow_call",
        releaseCommit: "a".repeat(40),
        runLeaseAgeMonitor: false,
        runProvisionerContractCheck: false,
        runBrowserCacheHitCheck: false,
      },
      "b".repeat(40),
    ],
  ] as const)(
    "tests the exact selected commit through checkout and preview provisioning for %s",
    (_description, scenario, githubSha) => {
      const selectorJob = workflowJob("selector-contract").join("\n");
      const storageJob = workflowJob("storage-recovery").join("\n");
      const selectedCommit = resolvedReleaseCommit(scenario, githubSha);

      expect(selectorJob).toContain(
        "RELEASE_COMMIT: ${{ inputs.release_commit || github.sha }}",
      );
      expect(selectorJob).toContain("ref: ${{ env.RELEASE_COMMIT }}");
      expect(storageJob).toContain(
        "RELEASE_COMMIT: ${{ inputs.release_commit || github.sha }}",
      );
      expect(storageJob).toContain("ref: ${{ env.RELEASE_COMMIT }}");

      const result = runProvisionResponse(
        {
          lease_id: "fixture-lease",
          commit_sha: selectedCommit,
          origin: "https://preview.replit.dev/",
          diagnostics_url:
            "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease",
        },
        selectedCommit,
      );

      expect(
        result.provision.status,
        `selected commit fixture failed:\n${result.provision.output}`,
      ).toBe(0);
      expect(result.environment.RELEASE_COMMIT).toBe(selectedCommit);

      const request = JSON.parse(
        readFileSync(
          resolve(result.directory, "provisioner-request.json"),
          "utf8",
        ),
      ) as { body: string };
      expect(JSON.parse(request.body).commit_sha).toBe(selectedCommit);
    },
  );

  it.each(releaseTargetCases)(
    "validates %s before checkout or preview provisioning",
    (_description, releaseCommit, githubSha, valid) => {
      const directory = mkdtempSync(
        resolve(tmpdir(), "vendor-watch-release-target-validation-"),
      );
      const provisionerMarker = resolve(directory, "provisioner-started");
      const validationStep = stepRun("Validate release commit target");
      const result = runShell(
        `${validationStep}\n\nprintf 'started\\n' > ${JSON.stringify(provisionerMarker)}`,
        directory,
        {
          RELEASE_COMMIT: releaseCommit || githubSha,
          RELEASE_COMMIT_PATTERN: "^[0-9a-f]{40}$",
        },
      );

      expect(result.status === 0).toBe(valid);
      expect(existsSync(provisionerMarker)).toBe(valid);
      if (!valid) {
        expect(result.output).toContain(
          "release_commit must be empty or a full 40-character commit SHA.",
        );
        expect(result.output).not.toContain(releaseCommit);
        expect(result.output).not.toContain("fixture-token");
        expect(result.output).not.toContain("preview.replit.dev");
      }

      const selectorJob = workflowJob("selector-contract").join("\n");
      const checkoutIndex = selectorJob.indexOf("      - name: Check out source");
      const validationIndex = selectorJob.indexOf(
        "      - name: Validate release commit target",
      );
      const storageJob = workflowJob("storage-recovery").join("\n");
      expect(validationIndex).toBeGreaterThanOrEqual(0);
      expect(validationIndex).toBeLessThan(checkoutIndex);
      expect(storageJob).toContain("needs: selector-contract");
    },
  );

  it("runs a scheduled cleanup configuration preflight before the lease monitor", () => {
    const preflightJobStart = workflow.indexOf("  cleanup-config-preflight:");
    const monitorJobStart = workflow.indexOf("  lease-age-monitor:");
    const preflightJob = workflow.slice(preflightJobStart, monitorJobStart);

    expect(preflightJobStart).toBeGreaterThanOrEqual(0);
    expect(workflow).toContain(
      "if: ${{ github.event_name == 'schedule' || inputs.run_lease_age_monitor == true }}",
    );
    expect(workflow).toContain("needs: cleanup-config-preflight");
    expect(preflightJob).not.toContain("fetch(");
    expect(preflightJob).not.toContain("/v1/preview-leases");
    expect(preflightJob).not.toContain("DELETE");
  });

  it("reports a safe successful cleanup configuration preflight", () => {
    const result = runCleanupConfigPreflight({});

    expect(
      result.preflight.status,
      `preflight fixture failed:\n${result.preflight.output}`,
    ).toBe(0);
    expect(result.preflight.output).toContain(
      "Preview lease cleanup configuration preflight passed.",
    );
    expect(result.preflight.output).not.toContain("fixture-token");

    const summary = summaryContents(result);
    expect(summary).toContain(
      "## Preview lease cleanup configuration preflight passed",
    );
    expect(summary).toContain(
      "The scheduled stale-lease cleanup configuration is valid and ready to use.",
    );
    expect(summary).not.toContain("fixture-token");
    expect(summary).not.toContain(result.environment.PROVISIONER_URL);
    expect(summary).not.toContain(result.environment.PREVIEW_URL);
  });

  it.each(invalidCleanupConfigCases)(
    "reports a safe failed cleanup configuration preflight for %s",
    (_description, overrides) => {
      const result = runCleanupConfigPreflight(overrides);

      expect(result.preflight.status).not.toBe(0);
      expect(result.preflight.output).not.toContain("fixture-token");
      expect(result.preflight.output).not.toContain("fixture-password");
      expect(result.preflight.output).not.toContain("fixture-query");

      const summary = summaryContents(result);
      expect(summary).toContain(
        "## Preview lease cleanup configuration preflight failed",
      );
      expect(summary).toContain(
        "The scheduled stale-lease cleanup configuration is invalid and must be repaired before cleanup can run.",
      );
      expect(summary).toContain(
        "Review the provisioner URL, token, lease settings, and cleanup retry settings.",
      );
      expect(summary).toContain(
        "Credentials, preview URLs, and raw configuration values are omitted from this summary.",
      );
      expect(summary).not.toContain("fixture-token");
      if (result.environment.PROVISIONER_URL) {
        expect(summary).not.toContain(result.environment.PROVISIONER_URL);
      }
      expect(summary).not.toContain(result.environment.PREVIEW_URL);
      expect(summary).not.toContain("fixture-user");
      expect(summary).not.toContain("fixture-password");
      expect(summary).not.toContain("fixture-query");
    },
  );

  it("keeps the live provisioner contract check explicitly opt-in", () => {
    const contractJob = workflowJob("provisioner-contract").join("\n");

    expect(workflow).toContain("run_provisioner_contract_check:");
    expect(workflow).toContain(
      "if: ${{ inputs.run_provisioner_contract_check == true }}",
    );
    expect(workflow).toContain(
      "if: ${{ github.event_name != 'schedule' && inputs.run_provisioner_contract_check != true && inputs.run_lease_age_monitor != true && inputs.run_browser_cache_hit_check != true && inputs.run_browser_cache_refresh_canary != true }}",
    );
    expect(workflow).toContain("run_lease_age_monitor:");
    expect(workflow).toContain(
      "if: ${{ github.event_name == 'schedule' || inputs.run_lease_age_monitor == true }}",
    );
    expect(workflow).toContain(
      'purpose: "vendor-watch-provisioner-contract-check"',
    );
    expect(workflow).toContain("lease_ttl_seconds: 300");
    expect(contractJob).not.toContain("actions/upload-artifact");
    expect(contractJob).not.toContain("DIAGNOSTICS_URL");
  });

  it("keeps both preview cleanup paths on the shared retry and error contract", () => {
    const cleanupPaths = [
      stepRun("Release confirmed orphaned preview leases"),
      stepRun("Collect provisioner logs and release preview lease"),
    ];
    const sharedPolicyReferences = [
      "PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS",
      "PREVIEW_LEASE_CLEANUP_RETRY_DELAY_MS",
    ];
    const sharedCleanupErrors = [
      "Preview lease cleanup failed after transient network errors.",
      "Preview lease cleanup returned HTTP ${response.status} after ${maxAttempts} attempts.",
      "Preview lease cleanup returned HTTP ${response.status}.",
    ];

    expect(workflow).toContain("PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS: 3");
    expect(workflow).toContain("PREVIEW_LEASE_CLEANUP_RETRY_DELAY_MS: 5000");
    expect(cleanupPaths[0]).toContain("loadCleanupConfig");
    expect(cleanupPaths[1]).toContain(
      'required("PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS")',
    );
    for (const policyReference of sharedPolicyReferences) {
      expect(cleanupConfigSource).toContain(policyReference);
    }
    for (const cleanupPath of cleanupPaths) {
      expect(cleanupPath).toContain(
        "for (let attempt = 1; attempt <= maxAttempts; attempt += 1)",
      );
      expect(cleanupPath).toContain(
        "if (response.status >= 500 && response.status <= 599)",
      );
      expect(cleanupPath).toContain("retryDelayMs");
      expect(cleanupPath).toMatch(
        /await (?:wait\(retryDelayMs\)|new Promise\(\(resolve\) => setTimeout\(resolve, retryDelayMs\)\));/,
      );
      for (const cleanupError of sharedCleanupErrors) {
        expect(cleanupPath).toContain(cleanupError);
      }
    }

    expect(
      cleanupPaths[0].match(
        /Preview lease cleanup attempt \$\{attempt\} (?:encountered a transient network error|returned HTTP \$\{response\.status\}); retrying\./g,
      ),
    ).toHaveLength(2);
    expect(
      cleanupPaths[1].match(
        /Preview lease cleanup attempt \$\{attempt\} (?:encountered a transient network error|returned HTTP \$\{response\.status\}); retrying\./g,
      ),
    ).toHaveLength(2);
  });

  it("executes the opt-in contract check without leaking credentials", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-provisioner-contract-check-"),
    );
    const fakeBin = createFakeCommands(directory);
    const environment = {
      ...prepareEnvironment(directory, fakeBin),
      CONTRACT_COMMIT: "a".repeat(40),
    };
    const contract = runShell(
      instrumentNodeHeredoc(
        stepRun("Run live preview provisioner contract check"),
        contractCheckInstrumentation(
          resolve(directory, "contract-check-requests.json"),
        ),
      ),
      directory,
      environment,
    );

    expect(
      contract.status,
      `contract check fixture failed:\n${contract.output}`,
    ).toBe(0);
    expect(contract.output).toContain(
      "live release and expiry handling, 5xx retries, and non-retryable status rejection",
    );
    expect(contract.output).not.toContain("fixture-token");

    const requests = JSON.parse(
      readFileSync(resolve(directory, "contract-check-requests.json"), "utf8"),
    ) as Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
    }>;
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({
      url: "https://provisioner.replit.dev/v1/preview-leases",
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: "Bearer fixture-token",
        "Content-Type": "application/json",
      },
    });
    expect(requests.slice(1)).toEqual([
      {
        url: "https://provisioner.replit.dev/v1/preview-leases/contract-check-lease",
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer fixture-token",
        },
      },
      {
        url: "https://provisioner.replit.dev/v1/preview-leases/contract-check-lease",
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer fixture-token",
        },
      },
    ]);
  });

  it("runs the scheduled lease-age monitor with a safe metadata allowlist", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-"),
    );
    const fakeBin = createFakeCommands(directory);
    const environment = prepareEnvironment(directory, fakeBin);
    const responseSecret = "fixture-response-secret";
    const diagnosticsContents = "private startup diagnostics";
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "fresh-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 30_000).toISOString(),
              origin: "https://fresh-preview.replit.dev/",
            },
            {
              lease_id: "other-purpose-lease",
              purpose: "unrelated-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
              diagnostics_url: `https://diagnostics.replit.dev/${responseSecret}`,
            },
            {
              lease_id: "stale-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
              expires_at: new Date(Date.now() - 3_600_000).toISOString(),
              repository: "fixture/repository",
              commit_sha: "a".repeat(40),
              github_run_id: "fixture-run",
              origin: `https://preview.replit.dev/${responseSecret}`,
              diagnostics_url: `https://diagnostics.replit.dev/${responseSecret}`,
              diagnostics: diagnosticsContents,
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
          204,
          resolve(directory, "lease-release-requests.json"),
        ),
      ),
      directory,
      environment,
    );

    expect(monitor.status).toBe(0);
    expect(monitor.output).toContain("stale-lease");
    expect(monitor.output).toContain("age_seconds");
    expect(monitor.output).toContain("fixture/repository");
    expect(monitor.output).toContain("fixture-run");
    expect(monitor.output).toContain("Attempting release of stale");
    expect(monitor.output).toContain("Release attempt for lease stale-lease: released");
    expect(monitor.output).not.toContain("other-purpose-lease");
    expect(monitor.output).not.toContain(responseSecret);
    expect(monitor.output).not.toContain(diagnosticsContents);
    expect(monitor.output).not.toContain("origin");
    expect(monitor.output).not.toContain("diagnostics");
    expect(monitor.output).not.toContain("fixture-token");

    const request = JSON.parse(
      readFileSync(
        resolve(directory, "lease-age-monitor-request.json"),
        "utf8",
      ),
    ) as {
      url: string;
      method: string;
      headers: Record<string, string>;
    };
    expect(request).toMatchObject({
      url: "https://provisioner.replit.dev/v1/preview-leases?purpose=vendor-watch-release-check",
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: "Bearer fixture-token",
      },
    });

    const cleanupRequests = JSON.parse(
      readFileSync(resolve(directory, "lease-release-requests.json"), "utf8"),
    ) as Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
    }>;
    expect(cleanupRequests).toEqual([
      {
        url: "https://provisioner.replit.dev/v1/preview-leases/stale-lease",
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer fixture-token",
        },
      },
    ]);
  });

  it("rejects malformed matching lease records before issuing any cleanup request", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-malformed-"),
    );
    const fakeBin = createFakeCommands(directory);
    const responseSecret = "malformed-response-secret";
    const responseOrigin = `https://malformed-preview.replit.dev/${responseSecret}`;
    const diagnosticsUrl = `https://diagnostics.replit.dev/${responseSecret}`;
    const diagnosticsContents = "malformed private startup diagnostics";
    const cleanupRequestPath = resolve(
      directory,
      "lease-release-requests.json",
    );
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "valid-stale-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
            },
            {
              lease_id: "malformed-lease",
              purpose: "vendor-watch-release-check",
              created_at: "not-a-timestamp",
              origin: responseOrigin,
              diagnostics_url: diagnosticsUrl,
              diagnostics: diagnosticsContents,
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
          204,
          cleanupRequestPath,
        ),
      ),
      directory,
      prepareEnvironment(directory, fakeBin),
    );

    expect(monitor.status).not.toBe(0);
    expect(monitor.output).toContain(
      "Preview lease age check returned an invalid lease record.",
    );
    expect(monitor.output).not.toContain("fixture-token");
    expect(monitor.output).not.toContain(responseOrigin);
    expect(monitor.output).not.toContain(diagnosticsUrl);
    expect(monitor.output).not.toContain(diagnosticsContents);
    expect(existsSync(cleanupRequestPath)).toBe(false);
  });

  it.each([
    [
      "invalid JSON",
      "fixture-response-detail-secret: {not valid JSON",
      "Preview lease age check returned invalid JSON.",
    ],
    [
      "a missing lease list",
      JSON.stringify({
        response_secret: "fixture-response-detail-secret",
        origin: "https://malformed-preview.replit.dev/",
        diagnostics: "private provisioner response details",
      }),
      "Preview lease age check returned no lease list.",
    ],
    [
      "a non-array lease list",
      JSON.stringify({
        leases: {
          lease_id: "fixture-lease",
          response_secret: "fixture-response-detail-secret",
          origin: "https://malformed-preview.replit.dev/",
          diagnostics: "private provisioner response details",
        },
      }),
      "Preview lease age check returned no lease list.",
    ],
  ] as const)(
    "rejects %s before issuing any cleanup request",
    (_description, responseBody, expectedMessage) => {
      const directory = mkdtempSync(
        resolve(tmpdir(), "vendor-watch-lease-age-monitor-response-shape-"),
      );
      const fakeBin = createFakeCommands(directory);
      const cleanupRequestPath = resolve(
        directory,
        "lease-release-requests.json",
      );
      const monitor = runShell(
        instrumentNodeHeredoc(
          stepRun("Release confirmed orphaned preview leases"),
          leaseAgeMonitorInstrumentation(
            [],
            resolve(directory, "lease-age-monitor-request.json"),
            204,
            cleanupRequestPath,
            undefined,
            responseBody,
          ),
        ),
        directory,
        prepareEnvironment(directory, fakeBin),
      );

      expect(monitor.status).not.toBe(0);
      expect(monitor.output).toContain(expectedMessage);
      expect(monitor.output).not.toContain("fixture-token");
      expect(monitor.output).not.toContain("fixture-response-detail-secret");
      expect(monitor.output).not.toContain(
        "https://malformed-preview.replit.dev/",
      );
      expect(monitor.output).not.toContain(
        "private provisioner response details",
      );
      expect(existsSync(cleanupRequestPath)).toBe(false);
    },
  );

  it.each([
    [401, "fixture-unauthorized-response-secret"],
    [503, "fixture-upstream-response-secret"],
  ] as const)(
    "rejects a lease-list HTTP %s response before issuing any cleanup request",
    (responseStatus, responseSecret) => {
      const directory = mkdtempSync(
        resolve(tmpdir(), "vendor-watch-lease-age-monitor-http-error-"),
      );
      const fakeBin = createFakeCommands(directory);
      const cleanupRequestPath = resolve(
        directory,
        "lease-release-requests.json",
      );
      const upstreamDetails = `private upstream response details for ${responseSecret}`;
      const monitor = runShell(
        instrumentNodeHeredoc(
          stepRun("Release confirmed orphaned preview leases"),
          leaseAgeMonitorInstrumentation(
            [],
            resolve(directory, "lease-age-monitor-request.json"),
            204,
            cleanupRequestPath,
            undefined,
            JSON.stringify({
              error: responseSecret,
              details: upstreamDetails,
            }),
            responseStatus,
          ),
        ),
        directory,
        prepareEnvironment(directory, fakeBin),
      );

      expect(monitor.status).not.toBe(0);
      expect(monitor.output).toContain(
        `Preview lease age check returned HTTP ${responseStatus}.`,
      );
      expect(monitor.output).not.toContain("fixture-token");
      expect(monitor.output).not.toContain(responseSecret);
      expect(monitor.output).not.toContain(upstreamDetails);
      expect(existsSync(cleanupRequestPath)).toBe(false);
    },
  );

  it("retries a transient lease-list failure before cleaning up stale leases", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-retry-success-"),
    );
    const fakeBin = createFakeCommands(directory);
    const cleanupRequestPath = resolve(
      directory,
      "lease-release-requests.json",
    );
    const leaseListRequestCountPath = resolve(
      directory,
      "lease-list-request-count.txt",
    );
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "recovered-stale-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
          204,
          cleanupRequestPath,
          undefined,
          JSON.stringify({
            leases: [
              {
                lease_id: "recovered-stale-lease",
                purpose: "vendor-watch-release-check",
                created_at: new Date(Date.now() - 7_200_000).toISOString(),
              },
            ],
          }),
          200,
          1,
          leaseListRequestCountPath,
        ),
      ),
      directory,
      prepareEnvironment(directory, fakeBin),
    );

    expect(monitor.status, monitor.output).toBe(0);
    expect(
      readFileSync(leaseListRequestCountPath, "utf8"),
    ).toBe("2");
    expect(monitor.output).toContain(
      "lease age check attempt 1 encountered a transient network error; retrying.",
    );
    expect(monitor.output).toContain(
      "Release attempt for lease recovered-stale-lease: released",
    );
    expect(
      JSON.parse(
        readFileSync(cleanupRequestPath, "utf8"),
      ),
    ).toHaveLength(1);
    expect(monitor.output).not.toContain("fixture-token");
  });

  it("reports a safe reachability error after exhausting lease-list retries", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-network-error-"),
    );
    const fakeBin = createFakeCommands(directory);
    const cleanupRequestPath = resolve(
      directory,
      "lease-release-requests.json",
    );
    const leaseListRequestCountPath = resolve(
      directory,
      "lease-list-request-count.txt",
    );
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [],
          resolve(directory, "lease-age-monitor-request.json"),
          204,
          cleanupRequestPath,
          undefined,
          JSON.stringify({
            error: "fixture-upstream-secret",
            details: "private provisioner transport details",
          }),
          200,
          true,
          leaseListRequestCountPath,
        ),
      ),
      directory,
      prepareEnvironment(directory, fakeBin),
    );

    expect(monitor.status).not.toBe(0);
    expect(monitor.output).toContain(
      "Preview lease age check could not reach the provisioner.",
    );
    expect(
      readFileSync(leaseListRequestCountPath, "utf8"),
    ).toBe("3");
    expect(monitor.output).not.toContain("fixture-token");
    expect(monitor.output).not.toContain("fixture-upstream-secret");
    expect(monitor.output).not.toContain(
      "private provisioner transport details",
    );
    expect(monitor.output).not.toContain("fixture lease-list transport failure");
    expect(existsSync(cleanupRequestPath)).toBe(false);
  });

  it("passes the lease-age monitor when only fresh or unrelated leases exist", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-clean-"),
    );
    const fakeBin = createFakeCommands(directory);
    const environment = prepareEnvironment(directory, fakeBin);
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "fresh-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 30_000).toISOString(),
            },
            {
              lease_id: "other-purpose-lease",
              purpose: "unrelated-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
        ),
      ),
      directory,
      environment,
    );

    expect(monitor.status, monitor.output).toBe(0);
    expect(monitor.output).toContain(
      "no vendor-watch-release-check lease exceeded",
    );
    expect(monitor.output).not.toContain("fixture-token");
  });

  it.each(invalidCleanupConfigCases)(
    "summarizes scheduled cleanup configuration failures for %s",
    (_description, overrides) => {
      const result = runLeaseAgeMonitor(overrides);

      expect(result.monitor.status).not.toBe(0);
      expect(result.monitor.output).not.toContain("fixture-token");

      const summary = summaryContents(result);
      expect(summary).toContain(
        "## Preview lease cleanup configuration failure",
      );
      expect(summary).toContain(
        "The scheduled stale-lease cleanup could not start because its provisioner configuration is invalid.",
      );
      expect(summary).toContain(
        "Review the scheduled job's provisioner URL, token, and cleanup retry settings.",
      );
      expect(summary).toContain(
        "Credentials, preview URLs, and raw configuration values are omitted from this summary.",
      );
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain(result.environment.PREVIEW_URL);
      expect(summary).not.toContain("fixture-user");
      expect(summary).not.toContain("fixture-password");
      expect(summary).not.toContain("fixture-query");
      expect(
        existsSync(resolve(result.directory, "lease-age-monitor-request.json")),
      ).toBe(false);
    },
  );

  it("treats already-expired stale lease responses as successful without retrying", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-404-"),
    );
    const fakeBin = createFakeCommands(directory);
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "already-expired-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
          404,
          resolve(directory, "lease-release-requests.json"),
          resolve(directory, "lease-release-request-count.txt"),
        ),
      ),
      directory,
      prepareEnvironment(directory, fakeBin),
    );

    expect(monitor.status, monitor.output).toBe(0);
    expect(monitor.output).toContain(
      "Release attempt for lease already-expired-lease: already expired",
    );
    expect(
      readFileSync(resolve(directory, "lease-release-request-count.txt"), "utf8"),
    ).toBe("1");
    expect(monitor.output).not.toContain("fixture-token");
  });

  it("fails stale lease cleanup on a non-retryable response after one attempt", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-non-retryable-"),
    );
    const fakeBin = createFakeCommands(directory);
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "unauthorized-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
              origin: "https://preview.replit.dev/private",
              diagnostics_url: "https://diagnostics.replit.dev/private",
              diagnostics: "private diagnostics",
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
          401,
          resolve(directory, "lease-release-requests.json"),
          resolve(directory, "lease-release-request-count.txt"),
        ),
      ),
      directory,
      prepareEnvironment(directory, fakeBin),
    );

    expect(monitor.status).not.toBe(0);
    expect(monitor.output).toContain(
      "Release attempt for lease unauthorized-lease failed: Preview lease cleanup returned HTTP 401.",
    );
    expect(monitor.output).not.toContain("fixture-token");
    expect(monitor.output).not.toContain("preview.replit.dev/private");
    expect(monitor.output).not.toContain("diagnostics.replit.dev/private");
    expect(monitor.output).not.toContain("private diagnostics");
    expect(
      readFileSync(resolve(directory, "lease-release-request-count.txt"), "utf8"),
    ).toBe("1");
  });

  it("releases every stale lease before failing on a non-retryable cleanup response", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-continue-on-error-"),
    );
    const fakeBin = createFakeCommands(directory);
    const responseSecret = "fixture-response-secret";
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "failed-release-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
              origin: `https://preview.replit.dev/${responseSecret}`,
              diagnostics_url: `https://diagnostics.replit.dev/${responseSecret}`,
              diagnostics: "private diagnostics",
            },
            {
              lease_id: "successful-release-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
              origin: `https://preview.replit.dev/${responseSecret}`,
              diagnostics_url: `https://diagnostics.replit.dev/${responseSecret}`,
              diagnostics: "private diagnostics",
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
          [401, 204],
          resolve(directory, "lease-release-requests.json"),
        ),
      ),
      directory,
      prepareEnvironment(directory, fakeBin),
    );

    expect(monitor.status).not.toBe(0);
    expect(monitor.output).toContain(
      "Release attempt for lease failed-release-lease failed: Preview lease cleanup returned HTTP 401.",
    );
    expect(monitor.output).toContain(
      "Release attempt for lease successful-release-lease: released",
    );
    expect(monitor.output).not.toContain("fixture-token");
    expect(monitor.output).not.toContain(responseSecret);
    expect(monitor.output).not.toContain("private diagnostics");
    expect(monitor.output).not.toContain("origin");
    expect(monitor.output).not.toContain("diagnostics");

    const cleanupRequests = JSON.parse(
      readFileSync(resolve(directory, "lease-release-requests.json"), "utf8"),
    ) as Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
    }>;
    expect(cleanupRequests).toEqual([
      {
        url: "https://provisioner.replit.dev/v1/preview-leases/failed-release-lease",
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer fixture-token",
        },
      },
      {
        url: "https://provisioner.replit.dev/v1/preview-leases/successful-release-lease",
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer fixture-token",
        },
      },
    ]);
  });

  it("reports every failed stale lease cleanup without leaking private metadata", () => {
    const directory = mkdtempSync(
      resolve(tmpdir(), "vendor-watch-lease-age-monitor-multiple-failures-"),
    );
    const fakeBin = createFakeCommands(directory);
    const firstSecret = "first-private-preview-value";
    const secondSecret = "second-private-preview-value";
    const firstOrigin = `https://first-preview.replit.dev/${firstSecret}`;
    const secondOrigin = `https://second-preview.replit.dev/${secondSecret}`;
    const firstDiagnosticsUrl = `https://diagnostics.replit.dev/first/${firstSecret}`;
    const secondDiagnosticsUrl = `https://diagnostics.replit.dev/second/${secondSecret}`;
    const firstDiagnostics = "first private startup diagnostics";
    const secondDiagnostics = "second private startup diagnostics";
    const monitorEnvironment = prepareEnvironment(directory, fakeBin);
    const monitor = runShell(
      instrumentNodeHeredoc(
        stepRun("Release confirmed orphaned preview leases"),
        leaseAgeMonitorInstrumentation(
          [
            {
              lease_id: "first-failed-release-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
              origin: firstOrigin,
              diagnostics_url: firstDiagnosticsUrl,
              diagnostics: firstDiagnostics,
            },
            {
              lease_id: "second-failed-release-lease",
              purpose: "vendor-watch-release-check",
              created_at: new Date(Date.now() - 7_200_000).toISOString(),
              origin: secondOrigin,
              diagnostics_url: secondDiagnosticsUrl,
              diagnostics: secondDiagnostics,
            },
          ],
          resolve(directory, "lease-age-monitor-request.json"),
          [401, 403],
          resolve(directory, "lease-release-requests.json"),
        ),
      ),
      directory,
      monitorEnvironment,
    );

    expect(monitor.status).not.toBe(0);
    expect(monitor.output).toContain(
      "Release attempt for lease first-failed-release-lease failed: Preview lease cleanup returned HTTP 401.",
    );
    expect(monitor.output).toContain(
      "Release attempt for lease second-failed-release-lease failed: Preview lease cleanup returned HTTP 403.",
    );
    expect(monitor.output).toContain(
      "Failed to release 2 orphaned release-check preview lease(s).",
    );
    expect(monitor.output).not.toContain("Bearer fixture-token");
    expect(monitor.output).not.toContain(firstOrigin);
    expect(monitor.output).not.toContain(secondOrigin);
    expect(monitor.output).not.toContain(firstDiagnosticsUrl);
    expect(monitor.output).not.toContain(secondDiagnosticsUrl);
    expect(monitor.output).not.toContain(firstDiagnostics);
    expect(monitor.output).not.toContain(secondDiagnostics);

    const summary = readFileSync(
      monitorEnvironment.GITHUB_STEP_SUMMARY,
      "utf8",
    );
    expect(summary).toContain("## Preview lease cleanup failures");
    expect(summary).toContain("- `first-failed-release-lease`: HTTP 401");
    expect(summary).toContain("- `second-failed-release-lease`: HTTP 403");
    expect(summary).not.toContain("Bearer fixture-token");
    expect(summary).not.toContain(firstOrigin);
    expect(summary).not.toContain(secondOrigin);
    expect(summary).not.toContain(firstDiagnosticsUrl);
    expect(summary).not.toContain(secondDiagnosticsUrl);
    expect(summary).not.toContain(firstDiagnostics);
    expect(summary).not.toContain(secondDiagnostics);

    const cleanupRequests = JSON.parse(
      readFileSync(resolve(directory, "lease-release-requests.json"), "utf8"),
    ) as Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
    }>;
    expect(cleanupRequests).toEqual([
      {
        url: "https://provisioner.replit.dev/v1/preview-leases/first-failed-release-lease",
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer fixture-token",
        },
      },
      {
        url: "https://provisioner.replit.dev/v1/preview-leases/second-failed-release-lease",
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer fixture-token",
        },
      },
    ]);
  });

  it.each([
    ["provisioning", "provisioning handoff failure"],
    ["health", "preview health failure"],
    ["playwright", "Playwright failure"],
  ] as const)(
    "releases the preview and keeps diagnostics after a %s",
    (scenario, description) => {
      const result = runScenario(scenario);
      const runnerTemp = result.environment.RUNNER_TEMP;

      expect(
        result.provision.status,
        `${description}: provisioning should fail only for the provisioning scenario`,
      ).toBe(scenario === "provisioning" ? 1 : 0);
      if (scenario === "health") expect(result.health?.status).not.toBe(0);
      if (scenario === "playwright") expect(result.browser?.status).not.toBe(0);

      expect(
        result.cleanup.status,
        `always-run cleanup:\n${result.cleanup.output}`,
      ).toBe(0);
      expectCleanupRequest(result);

      const startupLog = readFileSync(
        resolve(runnerTemp, "vendor-watch-preview-startup.log"),
        "utf8",
      );
      const healthLog = readFileSync(
        resolve(runnerTemp, "vendor-watch-preview-health.log"),
        "utf8",
      );
      const provisionerLog = readFileSync(
        resolve(runnerTemp, "vendor-watch-preview-provisioner.log"),
        "utf8",
      );
      expect(result.cleanup.output).not.toContain("fixture-token");
      expect(startupLog).not.toContain("fixture-token");
      expect(healthLog).not.toContain("fixture-token");
      expect(provisionerLog).not.toContain("fixture-token");
      const summary = summaryContents(result);
      if (scenario === "playwright") {
        expect(summary).toContain("## Preview release-check test failure");
        expect(summary).not.toContain("teardown failure");
        expect(summary).not.toContain(result.environment.PREVIEW_URL);
        expect(summary).not.toContain(
          "fixture provisioner startup diagnostics",
        );
        expect(summary).not.toContain("fixture-response-secret");
      } else {
        expect(summary).not.toContain("test failure");
      }

      expect(
        existsSync(resolve(runnerTemp, "vendor-watch-preview-startup.log")),
      ).toBe(true);
      expect(
        existsSync(resolve(runnerTemp, "vendor-watch-preview-health.log")),
      ).toBe(true);
      expect(
        existsSync(resolve(runnerTemp, "vendor-watch-preview-provisioner.log")),
      ).toBe(true);
      if (scenario !== "provisioning") {
        expect(
          readFileSync(
            resolve(runnerTemp, "vendor-watch-preview-provisioner.log"),
            "utf8",
          ),
        ).toContain("fixture provisioner startup diagnostics");
      }

      if (scenario === "playwright") {
        expect(
          readFileSync(
            resolve(result.directory, "test-results/auth/browser-console.log"),
            "utf8",
          ),
        ).toContain("browser console failure");
        expect(
          readFileSync(
            resolve(result.directory, "playwright-report/index.html"),
            "utf8",
          ),
        ).toContain("playwright failure");
      }
    },
  );

  it("treats an already-expired lease cleanup response as successful", () => {
    const result = runScenario("health", 404);

    expect(result.health?.status).not.toBe(0);
    expect(
      result.cleanup.status,
      `404 cleanup should be accepted:\n${result.cleanup.output}`,
    ).toBe(0);
    expectCleanupRequest(result);
    expect(
      readFileSync(
        resolve(result.directory, "lease-release-request-count.txt"),
        "utf8",
      ),
    ).toBe("1");
    expect(result.cleanup.output).toContain("Released Replit preview lease.");
    expect(result.cleanup.output).not.toContain("fixture-token");
    expect(
      readFileSync(
        resolve(
          result.environment.RUNNER_TEMP,
          "vendor-watch-preview-startup.log",
        ),
        "utf8",
      ),
    ).not.toContain("fixture-token");
  });

  it("retries transient 5xx cleanup responses before succeeding", () => {
    const result = runScenario("health", [503, 502, 204]);

    expect(result.cleanup.status, result.cleanup.output).toBe(0);
    expect(
      readFileSync(
        resolve(result.directory, "lease-release-request-count.txt"),
        "utf8",
      ),
    ).toBe("3");
    expect(result.cleanup.output).toContain(
      "cleanup attempt 1 returned HTTP 503; retrying.",
    );
    expect(result.cleanup.output).toContain(
      "cleanup attempt 2 returned HTTP 502; retrying.",
    );
    expect(result.cleanup.output).not.toContain("fixture-token");
    expect(
      readFileSync(
        resolve(
          result.environment.RUNNER_TEMP,
          "vendor-watch-preview-startup.log",
        ),
        "utf8",
      ),
    ).not.toContain("fixture-token");
  });

  it("retries transient network cleanup errors before succeeding", () => {
    const result = runScenario("health", ["network", 204]);

    expect(result.cleanup.status, result.cleanup.output).toBe(0);
    expect(
      readFileSync(
        resolve(result.directory, "lease-release-request-count.txt"),
        "utf8",
      ),
    ).toBe("2");
    expect(result.cleanup.output).toContain(
      "cleanup attempt 1 encountered a transient network error; retrying.",
    );
    expect(result.cleanup.output).not.toContain("fixture-token");
    expect(
      readFileSync(
        resolve(
          result.environment.RUNNER_TEMP,
          "vendor-watch-preview-startup.log",
        ),
        "utf8",
      ),
    ).not.toContain("fixture-token");
  });

  it("fails after the bounded number of transient cleanup retries", () => {
    const result = runScenario("health", [503, 503, 503, 503]);

    expect(result.cleanup.status).not.toBe(0);
    expect(
      readFileSync(
        resolve(result.directory, "lease-release-request-count.txt"),
        "utf8",
      ),
    ).toBe("3");
    expect(result.cleanup.output).toContain(
      "cleanup returned HTTP 503 after 3 attempts.",
    );
    const summary = summaryContents(result);
    expect(summary).toContain("## Preview release-check teardown failure");
    expect(summary).toContain(
      "Preview lease `fixture-lease` could not be released: HTTP 503.",
    );
    expect(summary).not.toContain("Bearer fixture-token");
    expect(summary).not.toContain(result.environment.PREVIEW_URL);
    expect(summary).not.toContain("fixture provisioner startup diagnostics");
    expect(summary).not.toContain("fixture-response-secret");
    expect(result.cleanup.output).not.toContain("fixture-token");
    expect(
      readFileSync(
        resolve(
          result.environment.RUNNER_TEMP,
          "vendor-watch-preview-startup.log",
        ),
        "utf8",
      ),
    ).not.toContain("fixture-token");
  });

  it.each([
    [
      "a missing provisioner URL",
      { PROVISIONER_URL: "" },
      "Cannot release preview lease: provisioner URL is missing.",
      undefined,
    ],
    [
      "an unsafe provisioner URL",
      {
        PROVISIONER_URL:
          "https://fixture-user:fixture-password@unsafe.example/private?secret=fixture-query#fixture-fragment",
      },
      "Cannot release preview lease: provisioner URL is unsafe.",
      "https://fixture-user:fixture-password@unsafe.example/private?secret=fixture-query#fixture-fragment",
    ],
    [
      "an invalid retry policy",
      { PREVIEW_LEASE_CLEANUP_MAX_ATTEMPTS: "not-a-number" },
      "Preview lease cleanup retry policy is invalid.",
      undefined,
    ],
    [
      "an invalid retry delay",
      { PREVIEW_LEASE_CLEANUP_RETRY_DELAY_MS: "0" },
      "Preview lease cleanup retry policy is invalid.",
      undefined,
    ],
  ] as const)(
    "keeps a sanitized teardown warning visible for %s",
    (_description, overrides, rawError, privateValue) => {
      const result = runCleanupOnly(overrides);

      expect(result.cleanup.status).not.toBe(0);
      expect(result.cleanup.output).toContain(rawError);
      expect(
        existsSync(resolve(result.directory, "lease-release-request.json")),
      ).toBe(false);

      const summary = summaryContents(result);
      expect(summary).toContain("## Preview release-check teardown failure");
      expect(summary).toContain(
        "Preview lease `fixture-lease` could not be released: configuration error.",
      );
      expect(summary).toContain(
        "This teardown failure is separate from the release-check test result.",
      );
      expect(summary).not.toContain("fixture-token");
      expect(summary).not.toContain(result.environment.PREVIEW_URL);
      expect(summary).not.toContain(rawError);
      if (privateValue) expect(summary).not.toContain(privateValue);
    },
  );

  it("keeps the cleanup and diagnostic upload steps unconditional", () => {
    const cleanupStep = stepRun(
      "Collect provisioner logs and release preview lease",
    );
    const cleanupStart = workflow.indexOf(
      "      - name: Collect provisioner logs and release preview lease",
    );
    const uploadStart = workflow.indexOf(
      "      - name: Upload release-check diagnostics",
    );

    expect(workflow.slice(cleanupStart, cleanupStart + 200)).toContain(
      "if: ${{ always() }}",
    );
    expect(workflow.slice(uploadStart, uploadStart + 180)).toContain(
      "if: ${{ always() }}",
    );
    expect(workflowStep("Upload release-check diagnostics").join("\n")).toContain(
      "uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2",
    );
    expect(cleanupStep).toContain('if [[ -n "${LEASE_ID:-}" ]]');
    expect(workflow).toContain("vendor-watch-preview-health.log");
    expect(workflow).toContain("vendor-watch-preview-startup.log");
    expect(workflow).toContain("vendor-watch-preview-provisioner.log");
    expect(workflow).toContain("artifacts/vendor-watch/test-results/auth/");
    expect(workflow).toContain("artifacts/vendor-watch/playwright-report/");
  });

  it("pins cleanup validator checkouts to the running workflow revision", () => {
    for (const jobName of ["cleanup-config-preflight", "lease-age-monitor"]) {
      const checkoutStep = workflowJob(jobName)
        .slice(
          workflowJob(jobName).findIndex(
            (line) => line === "      - name: Check out workflow scripts",
          ),
        )
        .join("\n");

      expect(checkoutStep).toContain(
        "uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2",
      );
      expect(checkoutStep).toContain("ref: ${{ github.workflow_sha }}");
      expect(checkoutStep).not.toContain("github.sha");
    }
  });

  it("pins every third-party action to an immutable commit with a readable version", () => {
    expect(mutableThirdPartyActionReferences(workflow)).toEqual([]);

    const actionLines = workflow
      .split("\n")
      .filter((line) =>
        /^\s*(?:-\s*)?uses:\s*[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+@/.test(line),
      );
    expect(actionLines).toHaveLength(38);
    for (const line of actionLines) {
      expect(line).toMatch(
        /@[0-9a-f]{40}\s+#\s+v\d+(?:\.\d+){1,2}\s*$/i,
      );
    }

    const mutableFixture = `jobs:
  release-check:
    steps:
      - uses: actions/checkout@v4
`;
    expect(
      mutableWorkflowActionReferences([
        {
          label: ".github/workflows/fixture.yml",
          source: mutableFixture,
        },
      ]),
    ).toEqual([
      ".github/workflows/fixture.yml: actions/checkout@v4 (line 4)",
    ]);
  });

  it("review-pins every third-party action across repository workflows", () => {
    const workflowSources = repositoryWorkflowSources();

    expect(workflowSources.length).toBeGreaterThan(0);
    expect(mutableWorkflowActionReferences(workflowSources)).toEqual([]);

    for (const { label, source } of workflowSources) {
      const actionLines = source
        .split("\n")
        .filter((line) =>
          /^\s*(?:-\s*)?uses:\s*[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+@/.test(line),
        );

      for (const line of actionLines) {
        expect(
          line,
          `${label} contains an action without a readable version comment`,
        ).toMatch(/@[0-9a-f]{40}\s+#\s+v\d+(?:\.\d+){1,2}\s*$/i);
      }
    }
  });

  it("pins repository-local scripts in scheduled, reusable, and manual workflows", () => {
    const manualOnlyWorkflow = `name: Manual workflow
on:
  workflow_dispatch:
jobs:
  manual-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.workflow_sha }}
      - run: pnpm --filter @workspace/vendor-watch run test
`;
    const workflowPaths = repositoryScriptWorkflowPaths();
    const workflowSources = [
      ...workflowPaths.map((path) => readFileSync(path, "utf8")),
      manualOnlyWorkflow,
    ];

    expect(workflowPaths.length).toBeGreaterThan(0);
    expect(hasPermissionAuditTrigger(manualOnlyWorkflow)).toBe(true);

    for (const source of workflowSources) {
      for (const job of workflowJobs(source)) {
        if (!importsRepositoryLocalScript(job.source)) continue;
        if (isRequestedCommitReleaseTest(job)) continue;

        expect(job.source).toContain("uses: actions/checkout@");
        expect(job.source).toContain("ref: ${{ github.workflow_sha }}");
      }
    }
  });

  it("includes workflow_dispatch-only workflows in the permission audit", () => {
    expect(
      hasPermissionAuditTrigger(`name: Manual workflow
on:
  workflow_dispatch:
    inputs:
      reason:
        required: false
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: echo fixture
`),
    ).toBe(true);
  });

  it("limits scheduled, reusable, and manually triggered workflows to documented read-only permissions", () => {
    const violations = permissionAuditedWorkflowPaths().flatMap((path) =>
      readOnlyPermissionViolations(readFileSync(path, "utf8"), path),
    );

    expect(
      violations,
      violations.length > 0
        ? `Excessive GitHub Actions permissions detected:\n${violations.join("\n")}`
        : undefined,
    ).toEqual([]);
  });

  it("reports the workflow and job that introduce excessive permissions", () => {
    const violations = readOnlyPermissionViolations(
      `name: Fixture
on:
  workflow_dispatch:
permissions:
  contents: write
jobs:
  unsafe-job:
    permissions:
      actions: read
    runs-on: ubuntu-latest
    steps:
      - run: echo fixture
`,
      ".github/workflows/fixture.yml",
    );

    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain(
      '.github/workflows/fixture.yml / workflow grants "contents: write"',
    );
    expect(violations[1]).toContain(
      '.github/workflows/fixture.yml / job "unsafe-job" grants "actions: read"',
    );
  });

  it("requires permission exceptions to name the capability and review or owner", () => {
    const validSource = `name: Fixture
on:
  workflow_dispatch:
permissions:
  # permission-exception: scope=contents: write; capability=publish release-check status; rationale=the manual handoff updates the release status; review=security-123
  contents: write
jobs:
  unsafe-job:
    permissions:
      # permission-exception: scope=actions: read; capability=inspect the release workflow run; rationale=the manually triggered check reads its own run metadata; owner=@vendor-watch-maintainers
      actions: read
    runs-on: ubuntu-latest
    steps:
      - run: echo fixture
`;

    expect(
      readOnlyPermissionViolations(validSource, ".github/workflows/fixture.yml"),
    ).toEqual([]);

    const vagueExceptionSource = validSource.replace(
      "  # permission-exception: scope=contents: write; capability=publish release-check status; rationale=the manual handoff updates the release status; review=security-123",
      "# permission-exception: needed for the scheduled handoff",
    );
    expect(
      readOnlyPermissionViolations(
        vagueExceptionSource,
        ".github/workflows/fixture.yml",
      ),
    ).toEqual([
      expect.stringContaining(
        '.github/workflows/fixture.yml / workflow grants "contents: write"',
      ),
    ]);

    const mismatchedScopeSource = validSource.replace(
      "scope=actions: read",
      "scope=actions: write",
    );
    expect(
      readOnlyPermissionViolations(
        mismatchedScopeSource,
        ".github/workflows/fixture.yml",
      ),
    ).toEqual([
      expect.stringContaining(
        '.github/workflows/fixture.yml / job "unsafe-job" grants "actions: read"',
      ),
    ]);

    const missingReviewOrOwnerSource = validSource.replace(
      "rationale=the manual handoff updates the release status; review=security-123",
      "rationale=the scheduled handoff updates the release status; review=",
    );
    expect(
      readOnlyPermissionViolations(
        missingReviewOrOwnerSource,
        ".github/workflows/fixture.yml",
      ),
    ).toEqual([
      expect.stringContaining(
        '.github/workflows/fixture.yml / workflow grants "contents: write"',
      ),
    ]);
  });

  it("accepts the complete lease handoff required before browser tests start", () => {
    const commit = "a".repeat(40);
    const result = runProvisionResponse({
      lease_id: "fixture-lease",
      commit_sha: commit,
      origin: "https://preview.replit.dev/",
      diagnostics_url:
        "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease",
    });

    expect(
      result.provision.status,
      `valid provisioner response was rejected:\n${result.provision.output}`,
    ).toBe(0);
    expect(result.outputs).toMatchObject({
      lease_id: "fixture-lease",
      origin: "https://preview.replit.dev/",
      diagnostics_url:
        "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease",
    });
    expect(readFileSync(result.environment.GITHUB_ENV, "utf8")).toContain(
      "VENDOR_WATCH_E2E_BASE_URL=https://preview.replit.dev/\n",
    );
  });

  it("sends the exact release metadata to the configured provisioner", () => {
    const commit = "a".repeat(40);
    const result = runProvisionResponse({
      lease_id: "fixture-lease",
      commit_sha: commit,
      origin: "https://preview.replit.dev/",
      diagnostics_url:
        "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease",
    });

    expect(
      result.provision.status,
      `valid provisioner response was rejected:\n${result.provision.output}`,
    ).toBe(0);

    const request = JSON.parse(
      readFileSync(
        resolve(result.directory, "provisioner-request.json"),
        "utf8",
      ),
    ) as {
      url: string;
      method: string;
      headers: Record<string, string>;
      body: string;
    };

    expect(request).toMatchObject({
      url: "https://provisioner.replit.dev/v1/preview-leases",
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: "Bearer fixture-token",
        "Content-Type": "application/json",
      },
    });
    expect(JSON.parse(request.body)).toEqual({
      repository: "fixture/repository",
      commit_sha: commit,
      github_run_id: "fixture-run",
      purpose: "vendor-watch-release-check",
      lease_ttl_seconds: 3600,
    });

    const startupLog = readFileSync(
      resolve(
        result.environment.RUNNER_TEMP,
        "vendor-watch-preview-startup.log",
      ),
      "utf8",
    );
    expect(result.provision.output).not.toContain("fixture-token");
    expect(startupLog).not.toContain("fixture-token");
  });

  const commit = "a".repeat(40);
  const validLease = {
    lease_id: "fixture-lease",
    commit_sha: commit,
    origin: "https://preview.replit.dev/",
    diagnostics_url:
      "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease",
  };
  const { diagnostics_url: _diagnosticsUrl, ...missingDiagnostics } =
    validLease;

  it.each([
    [
      "a published origin",
      { ...validLease, origin: "https://vendor-watch.replit.app/" },
      "published Replit app",
    ],
    [
      "a non-Replit origin",
      { ...validLease, origin: "https://preview.example.com/" },
      "point to a Replit host",
    ],
    [
      "credentials in the origin",
      { ...validLease, origin: "https://user:secret@preview.replit.dev/" },
      "credentials, query parameters, or fragments",
    ],
    [
      "a query string in diagnostics_url",
      {
        ...validLease,
        diagnostics_url:
          "https://diagnostics.replit.dev/v1/diagnostics/fixture-lease?token=secret",
      },
      "credentials, query parameters, or fragments",
    ],
    [
      "a missing diagnostics_url",
      missingDiagnostics,
      "must be an absolute URL",
    ],
    [
      "a commit mismatch",
      { ...validLease, commit_sha: "b".repeat(40) },
      "did not confirm the requested commit",
    ],
  ] as const)(
    "rejects %s before preview health or browser tests can start",
    (_description, lease, expectedMessage) => {
      const result = runProvisionResponse(lease);

      expect(
        result.provision.status,
        `unsafe provisioner response was accepted:\n${result.provision.output}`,
      ).not.toBe(0);
      expect(result.provision.output).toContain(expectedMessage);
      expect(result.outputs.origin).toBeUndefined();
      // The workflow records the lease ID before validating the remaining
      // handoff so cleanup can still release a lease from a malformed response.
      expect(result.outputs.lease_id).toBe("fixture-lease");
    },
  );
});
