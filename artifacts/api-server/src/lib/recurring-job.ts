export type JobSnapshot = {
  name: string;
  runningSince: number | null;
  lastCompletedAt: number | null;
  lastFailedAt: number | null;
  overdue: boolean;
};

/** One active run per process; database locks still coordinate other processes. */
export function startRecurringJob(options: {
  name: string;
  intervalMs: number;
  run: () => Promise<unknown>;
  onError: (error: unknown) => void;
}) {
  let stopped = false;
  let active: Promise<void> | undefined;
  let runningSince: number | null = null;
  let lastCompletedAt: number | null = null;
  let lastFailedAt: number | null = null;
  const tick = () => {
    if (stopped || active) return;
    runningSince = Date.now();
    active = Promise.resolve()
      .then(options.run)
      .then(() => { lastCompletedAt = Date.now(); })
      .catch((error: unknown) => {
        lastFailedAt = Date.now();
        options.onError(error);
      })
      .finally(() => {
        runningSince = null;
        active = undefined;
      });
  };
  tick();
  const timer = setInterval(tick, options.intervalMs);
  timer.unref();
  return {
    snapshot(): JobSnapshot {
      return {
        name: options.name, runningSince, lastCompletedAt, lastFailedAt,
        overdue: runningSince !== null &&
          Date.now() - runningSince > Math.max(options.intervalMs, 10 * 60_000),
      };
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      return active ?? Promise.resolve();
    },
  };
}
