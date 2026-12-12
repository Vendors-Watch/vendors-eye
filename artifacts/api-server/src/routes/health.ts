import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { isBackgroundWorkerAvailable } from "../lib/background-worker-health";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  res.set("Cache-Control", "no-store");
  if (!isBackgroundWorkerAvailable()) {
    res.status(503).json(HealthCheckResponse.parse({ status: "background-worker-unavailable" }));
    return;
  }
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

export default router;
