import express, { type Express, type Request } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { getVendorWatchAllowedOrigins } from "./lib/vendor-watch-auth";

const app: Express = express();
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use("/api/billing/paddle/webhook", (_request, response, next) => {
  response.set("Cache-Control", "no-store");
  next();
});
app.use(
  cors({
    credentials: true,
    origin: (origin, callback) => {
      // Same-origin requests do not include Origin and do not need a CORS
      // response header. Cross-origin callers must be explicitly allowlisted.
      callback(null, !origin || getVendorWatchAllowedOrigins().has(origin));
    },
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    exposedHeaders: ["X-Next-Cursor"],
  }),
);
app.use("/api/billing/paddle/webhook", (_request, response, next) => {
  response.set("Cache-Control", "no-store");
  next();
});
app.use(express.json({
  verify: (request, _response, body) => {
    if ((request as Request).originalUrl.split("?")[0] === "/api/billing/paddle/webhook") {
      (request as Request & { rawBody?: Buffer }).rawBody = Buffer.from(body);
    }
  },
}));
app.use(express.urlencoded({ extended: true }));
app.use("/api", router);

export default app;
