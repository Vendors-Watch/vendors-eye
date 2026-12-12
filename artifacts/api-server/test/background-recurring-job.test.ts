import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRecurringJob } from "../src/lib/recurring-job";

describe("recurring background jobs", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts without HTTP traffic, repeats, and stops scheduling", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const job = startRecurringJob({ name: "test", intervalMs: 1_000, run, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(job.snapshot().lastCompletedAt).not.toBeNull();
    await job.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("does not overlap active work and waits for it during shutdown", async () => {
    let complete!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => { complete = resolve; }));
    const job = startRecurringJob({ name: "test", intervalMs: 1_000, run, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(1);
    const drained = vi.fn();
    const stopping = job.stop().then(drained);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(drained).not.toHaveBeenCalled();
    complete();
    await stopping;
    expect(drained).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("records a failure and recovers at the next interval", async () => {
    const error = new Error("provider unavailable");
    const run = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const onError = vi.fn();
    const job = startRecurringJob({ name: "test", intervalMs: 1_000, run, onError });
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(error);
    expect(job.snapshot().lastFailedAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(job.snapshot().lastCompletedAt!).toBeGreaterThan(job.snapshot().lastFailedAt!);
    await job.stop();
  });

  it("marks hung cycles overdue and clears the warning when they finish", async () => {
    let complete!: () => void;
    const job = startRecurringJob({
      name: "test", intervalMs: 60_000, onError: vi.fn(),
      run: () => new Promise<void>((resolve) => { complete = resolve; }),
    });
    await vi.advanceTimersByTimeAsync(601_000);
    expect(job.snapshot().overdue).toBe(true);
    const stopped = job.stop();
    complete();
    await stopped;
    expect(job.snapshot().overdue).toBe(false);
  });
});
