import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { superviseProcesses } from "../src/lib/process-supervisor";

vi.mock("../src/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

class FakeChild extends EventEmitter {
  connected = true;
  exitCode = null;
  signalCode = null;
  send = vi.fn((_message: unknown, callback?: (error: Error | null) => void) => {
    callback?.(null);
    return true;
  });
  kill = vi.fn((_signal?: string) => true);
}

describe("dedicated API and worker supervision", () => {
  let children: { role: "api" | "worker"; child: FakeChild }[];
  let onStopped: ReturnType<typeof vi.fn>;
  let supervisor: ReturnType<typeof superviseProcesses>;
  const current = (role: "api" | "worker") => children.filter((item) => item.role === role).at(-1)!.child;
  function ready() {
    current("api").emit("message", { type: "ready" });
    current("worker").emit("message", { type: "ready" });
    current("worker").emit("message", { type: "worker-heartbeat", healthy: true });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    children = [];
    onStopped = vi.fn();
    supervisor = superviseProcesses({
      apiPath: "api.mjs", workerPath: "worker.mjs", onStopped,
      spawn: (_path, role) => {
        const child = new FakeChild();
        children.push({ role, child });
        return child as unknown as ChildProcess;
      },
    });
  });
  afterEach(async () => {
    const done = supervisor.stop();
    for (const { child } of children) child.emit("exit", 0, null);
    await done;
    vi.useRealTimers();
  });

  it("starts both processes and fails readiness until a worker heartbeat arrives", () => {
    expect(children.map(({ role }) => role)).toEqual(["worker", "api"]);
    expect(current("api").send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: false }, expect.any(Function));
    ready();
    expect(current("api").send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: true }, expect.any(Function));
    current("worker").emit("message", { type: "worker-heartbeat", healthy: false });
    expect(current("api").send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: false }, expect.any(Function));
  });

  it("restarts only a crashed worker and restores health after its replacement is ready", async () => {
    ready();
    const api = current("api");
    const oldWorker = current("worker");
    oldWorker.emit("exit", 1, null);
    expect(api.send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: false }, expect.any(Function));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(current("api")).toBe(api);
    expect(current("worker")).not.toBe(oldWorker);
    oldWorker.emit("message", { type: "worker-heartbeat", healthy: true });
    expect(api.send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: false }, expect.any(Function));
    current("worker").emit("message", { type: "ready" });
    current("worker").emit("message", { type: "worker-heartbeat", healthy: true });
    expect(api.send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: true }, expect.any(Function));
  });

  it("keeps scheduled work running when the HTTP API restarts", async () => {
    ready();
    const worker = current("worker");
    current("api").emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(current("worker")).toBe(worker);
    expect(worker.kill).not.toHaveBeenCalled();
    expect(current("api").send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: true }, expect.any(Function));
  });

  it("terminates a worker with an overdue heartbeat and escalates if it will not exit", async () => {
    ready();
    const worker = current("worker");
    await vi.advanceTimersByTimeAsync(50_000);
    expect(worker.kill).toHaveBeenCalledWith("SIGTERM");
    expect(current("api").send).toHaveBeenLastCalledWith(
      { type: "worker-health", healthy: false }, expect.any(Function));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(worker.kill).toHaveBeenCalledWith("SIGKILL");
    worker.emit("exit", null, "SIGKILL");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(current("worker")).not.toBe(worker);
  });

  it("enforces a startup deadline", async () => {
    await vi.advanceTimersByTimeAsync(65_000);
    expect(current("worker").kill).toHaveBeenCalledWith("SIGTERM");
    expect(current("api").kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("drains both children and cancels pending restarts on shutdown", async () => {
    ready();
    current("worker").emit("exit", 1, null);
    const done = supervisor.stop();
    expect(current("api").kill).toHaveBeenCalledWith("SIGTERM");
    expect(onStopped).not.toHaveBeenCalled();
    current("api").emit("exit", 0, null);
    await done;
    expect(onStopped).toHaveBeenCalledWith(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(children).toHaveLength(2);
  });

  it("exits the supervisor after repeated short-lived failures instead of retrying forever", async () => {
    ready();
    for (let failure = 0; failure < 6; failure++) {
      current("worker").emit("exit", 1, null);
      if (failure < 5) await vi.advanceTimersByTimeAsync(1_000 * 2 ** failure);
    }
    expect(current("api").kill).toHaveBeenCalledWith("SIGTERM");
    current("api").emit("exit", 0, null);
    await Promise.resolve();
    expect(onStopped).toHaveBeenCalledWith(1);
  });
});
