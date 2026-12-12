import { fork, type ChildProcess } from "node:child_process";
import { logger } from "./logger";

type Role = "api" | "worker";
type ChildState = {
  child?: ChildProcess;
  startedAt: number;
  lastHeartbeat: number;
  ready: boolean;
  terminating: boolean;
  failures: number;
  restart?: NodeJS.Timeout;
  forceKill?: NodeJS.Timeout;
};

export function superviseProcesses(options: {
  apiPath: string;
  workerPath: string;
  spawn?: (path: string, role: Role) => ChildProcess;
  onStopped: (exitCode: number) => void;
}) {
  const states: Record<Role, ChildState> = {
    api: { startedAt: 0, lastHeartbeat: 0, ready: false, terminating: false, failures: 0 },
    worker: { startedAt: 0, lastHeartbeat: 0, ready: false, terminating: false, failures: 0 },
  };
  let workerHealthy = false;
  let stopping = false;
  let shutdownPromise: Promise<void> | undefined;
  const spawn = options.spawn ?? ((path: string) => fork(path, [], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env: { ...process.env, VENDOR_WATCH_SUPERVISED: "true" },
  }));

  function publishHealth() {
    const child = states.api.child;
    if (child?.connected) {
      child.send({ type: "worker-health", healthy: workerHealthy && states.worker.ready }, (error) => {
        if (error && !stopping) logger.warn({ err: error }, "Could not publish worker health to API");
      });
    }
  }

  function terminate(role: Role, reason: string) {
    const state = states[role];
    const child = state.child;
    if (!child || state.terminating) return;
    state.terminating = true;
    if (role === "worker") {
      workerHealthy = false;
      publishHealth();
    }
    logger.error({ role, reason }, "Managed process is unhealthy; restarting");
    child.kill("SIGTERM");
    state.forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  }

  function start(role: Role) {
    if (stopping) return;
    const state = states[role];
    state.ready = false;
    state.terminating = false;
    state.startedAt = Date.now();
    state.lastHeartbeat = Date.now();
    let child: ChildProcess;
    const failed = (error?: unknown) => {
      if (state.child !== child) return;
      if (state.forceKill) clearTimeout(state.forceKill);
      state.child = undefined;
      state.ready = false;
      if (role === "worker") {
        workerHealthy = false;
        publishHealth();
      }
      if (stopping) return;
      state.failures = Date.now() - state.startedAt >= 5 * 60_000 ? 1 : state.failures + 1;
      logger.error({ role, err: error, consecutiveFailures: state.failures }, "Managed process exited");
      if (state.failures >= 6) {
        logger.fatal({ role }, "Repeated process failures; exiting so the host can recover the service");
        void stop(1);
        return;
      }
      state.restart = setTimeout(() => start(role), Math.min(1_000 * 2 ** (state.failures - 1), 30_000));
    };
    try {
      child = spawn(role === "api" ? options.apiPath : options.workerPath, role);
      state.child = child;
    } catch (error) {
      // A synchronous spawn failure has no child/exit event.
      state.failures += 1;
      logger.error({ role, err: error }, "Could not start managed process");
      if (state.failures >= 6) void stop(1);
      else state.restart = setTimeout(() => start(role), Math.min(1_000 * 2 ** (state.failures - 1), 30_000));
      return;
    }
    child.once("exit", (code, signal) => failed(new Error(`Process exited (${code ?? signal})`)));
    child.once("error", (error) => {
      if (child.pid) terminate(role, "child process error");
      else failed(error);
    });
    child.on("message", (message) => {
      if (state.child !== child || state.terminating || stopping ||
          typeof message !== "object" || message === null || !("type" in message)) return;
      if (message.type === "ready") {
        state.ready = true;
        state.lastHeartbeat = Date.now();
        logger.info({ role }, "Managed process ready");
        // Worker reports real job health in its immediately following heartbeat.
        publishHealth();
      } else if (role === "worker" && message.type === "worker-heartbeat" &&
          "healthy" in message && typeof message.healthy === "boolean") {
        state.lastHeartbeat = Date.now();
        workerHealthy = message.healthy;
        publishHealth();
      }
    });
    if (role === "api") publishHealth();
  }

  const watchdog = setInterval(() => {
    for (const role of ["api", "worker"] as const) {
      const state = states[role];
      if (!state.child) continue;
      if (!state.ready && Date.now() - state.startedAt > 60_000) {
        terminate(role, "startup deadline exceeded");
      } else if (role === "worker" && state.ready && Date.now() - state.lastHeartbeat > 45_000) {
        terminate(role, "worker heartbeat overdue");
      }
    }
  }, 5_000);
  watchdog.unref();

  function stop(exitCode = 0): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    clearInterval(watchdog);
    workerHealthy = false;
    publishHealth();
    const children: ChildProcess[] = [];
    for (const state of Object.values(states)) {
      if (state.restart) clearTimeout(state.restart);
      if (state.forceKill) clearTimeout(state.forceKill);
      if (state.child) children.push(state.child);
    }
    shutdownPromise = new Promise<void>((resolve) => {
      let remaining = children.length;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        resolve();
        options.onStopped(exitCode);
      };
      const deadline = setTimeout(() => {
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
        finish();
      }, 30_000);
      if (!remaining) finish();
      for (const child of children) {
        child.once("exit", () => { if (--remaining === 0) finish(); });
        child.kill("SIGTERM");
      }
    });
    return shutdownPromise;
  }

  start("worker");
  start("api");
  return { stop };
}
