import { defineConfig, mergeConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import appConfig from "../../vite.config";

const csv = Buffer.from(
  "Actor,Revision\n'=1+1,1\n\"Reviewed \"\"Northstar, Inc.\"\"\nafter the outage\",2\n",
);
const largeRowCount = 50_000;
const largeCsv = Buffer.from([
  "Actor,Revision",
  "First Saved Decision,1",
  ...Array.from({ length: largeRowCount - 2 }, (_, index) => {
    const revision = index + 2;
    return `Saved decision ${revision},${revision}`;
  }),
  `Last Saved Decision,${largeRowCount}`,
].join("\n") + "\n");
let truncateNextCsvResponse = false;
let serveLargeCsvNext = false;
let csvRequestCount = 0;
let truncatedCsvResponseCount = 0;
let truncatedLargeCsvResponseCount = 0;
let truncatedLargeCsvBytesSent = 0;
let completeCsvResponseCount = 0;
let largeCsvResponseCount = 0;

const historyExportApi: Plugin = {
  name: "history-export-e2e-api",
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const url = new URL(request.url ?? "/", "http://localhost");

      if (
        request.method === "GET"
        && ["/app/admin/notifications", "/app/admin/audit", "/app/help"].includes(url.pathname)
      ) {
        request.url = "/test/e2e/admin-digest-recovery-fixture.html";
        next();
        return;
      }

      if (request.method === "POST" && url.pathname === "/__test/exports/truncate-next") {
        truncateNextCsvResponse = true;
        response.writeHead(204);
        response.end();
        return;
      }

      if (request.method === "POST" && url.pathname === "/__test/exports/large-next") {
        serveLargeCsvNext = true;
        response.writeHead(204);
        response.end();
        return;
      }

      if (request.method === "GET" && url.pathname === "/__test/exports/state") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({
          csvRequestCount,
          truncatedCsvResponseCount,
          truncatedLargeCsvResponseCount,
          truncatedLargeCsvBytesSent,
          completeCsvResponseCount,
          largeCsvResponseCount,
        }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/workspace/assignable-members") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify([{ userId: "fixture-member", displayName: "Browser Tester" }]));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/changes/42/impact") {
        const now = new Date().toISOString();
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({
          changeId: 42,
          candidateServices: [{
            id: 1,
            name: "Browser fixture service",
            description: null,
            vendorIds: [],
            createdAt: now,
            updatedAt: now,
          }],
          affectedServiceIds: [],
          ownerUserId: null,
          decision: null,
          mitigation: null,
          updatedAt: null,
          updatedBy: null,
          version: 0,
        }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/changes/42/impact/history") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ entries: [], nextCursor: null, hasMore: false }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/changes/42/impact/history.csv") {
        csvRequestCount += 1;
        const responseCsv = serveLargeCsvNext ? largeCsv : csv;
        const isLargeCsvResponse = responseCsv === largeCsv;
        serveLargeCsvNext = false;
        response.writeHead(200, {
          "content-type": "text/csv; charset=utf-8",
          "content-length": String(responseCsv.byteLength),
          connection: "close",
        });

        if (truncateNextCsvResponse) {
          truncateNextCsvResponse = false;
          truncatedCsvResponseCount += 1;
          const truncatedByteCount = isLargeCsvResponse
            ? Math.floor(responseCsv.byteLength * 0.98)
            : Math.floor(responseCsv.byteLength / 2);
          if (isLargeCsvResponse) {
            truncatedLargeCsvResponseCount += 1;
            truncatedLargeCsvBytesSent = truncatedByteCount;
          }
          response.flushHeaders();
          response.write(responseCsv.subarray(0, truncatedByteCount));
          setTimeout(() => response.destroy(), 25);
          return;
        }

        completeCsvResponseCount += 1;
        if (isLargeCsvResponse) largeCsvResponseCount += 1;
        response.end(responseCsv);
        return;
      }

      next();
    });
  },
};

export default mergeConfig(
  appConfig,
  defineConfig({
    plugins: [historyExportApi],
    resolve: {
      alias: [
        {
          find: /^@clerk\/react$/,
          replacement: fileURLToPath(new URL("./clerk-react.mock.ts", import.meta.url)),
        },
      ],
    },
    server: {
      host: "127.0.0.1",
      port: 4179,
      strictPort: true,
    },
  }),
);