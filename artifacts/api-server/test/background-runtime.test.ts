import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { superviseProcesses } from "../src/lib/process-supervisor";

vi.mock("../src/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

async function waitUntil(check: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Managed process did not reach the expected state");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("background runtime deployment contract", () => {
  it("builds and starts the supervisor, not an HTTP process with recurring timers", async () => {
    const root = path.resolve(import.meta.dirname, "..");
    const [manifest, build, api, worker, pkg] = await Promise.all([
      readFile(path.join(root, ".replit-artifact/artifact.toml"), "utf8"),
      readFile(path.join(root, "build.mjs"), "utf8"),
      readFile(path.join(root, "src/index.ts"), "utf8"),
      readFile(path.join(root, "src/worker.ts"), "utf8"),
      readFile(path.join(root, "package.json"), "utf8"),
    ]);
    expect(manifest).toContain("artifacts/api-server/dist/production.mjs");
    expect(JSON.parse(pkg).scripts.start).toContain("dist/production.mjs");
    expect(build).toContain('["index", "worker", "production"]');
    expect(api).not.toMatch(/startVendorWatchScheduler|startNotificationScheduler|setInterval/);
    for (const name of ["provider-scans", "notification-delivery", "rejected-invitation-cleanup", "unsent-invitation-recovery"]) {
      expect(worker).toContain(name);
    }
  });

  it("recovers real worker and API child crashes independently without leaving orphan processes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "vendor-worker-supervision-"));
    const fixture = path.join(directory, "child.mjs");
    const children: { role: string; child: ChildProcess; healthy?: boolean; exited: boolean }[] = [];
    const onStopped = vi.fn();
    let supervisor: ReturnType<typeof superviseProcesses> | undefined;
    try {
      await writeFile(fixture, `
        const role = process.env.FIXTURE_ROLE;
        process.on("message", message => {
          if (role === "api" && message.type === "worker-health") {
            process.send({ type: "observed-health", healthy: message.healthy });
          }
        });
        process.on("disconnect", () => process.exit(0));
        process.on("SIGTERM", () => process.exit(0));
        process.send({ type: "ready" });
        if (role === "worker") {
          const beat = () => process.send({ type: "worker-heartbeat", healthy: true });
          beat();
          setInterval(beat, 50);
        }
      `);
      supervisor = superviseProcesses({
        apiPath: fixture, workerPath: fixture, onStopped,
        spawn: (entry, role) => {
          const child = fork(entry, [], {
            stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
            env: { ...process.env, FIXTURE_ROLE: role },
          });
          const record = { role, child, healthy: undefined as boolean | undefined, exited: false };
          children.push(record);
          child.on("message", (message) => {
            if (typeof message === "object" && message !== null &&
                "type" in message && message.type === "observed-health" &&
                "healthy" in message && typeof message.healthy === "boolean") record.healthy = message.healthy;
          });
          child.on("exit", () => { record.exited = true; });
          return child;
        },
      });
      const current = (role: string) => children.filter((entry) => entry.role === role).at(-1)!;
      await waitUntil(() => current("api").healthy === true);
      const originalApi = current("api");
      const originalWorker = current("worker");
      originalWorker.child.kill("SIGKILL");
      await waitUntil(() => originalApi.healthy === false);
      await waitUntil(() => current("worker") !== originalWorker && originalApi.healthy === true);
      expect(current("api")).toBe(originalApi);
      const replacementWorker = current("worker");
      originalApi.child.kill("SIGKILL");
      await waitUntil(() => current("api") !== originalApi && current("api").healthy === true);
      expect(current("worker")).toBe(replacementWorker);
      await supervisor.stop();
      expect(onStopped).toHaveBeenCalledWith(0);
      expect(children.every((entry) => entry.exited)).toBe(true);
    } finally {
      await supervisor?.stop();
      for (const { child, exited } of children) if (!exited) child.kill("SIGKILL");
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);
});
