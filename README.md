# Vendors Eye

Vendors Eye helps engineering teams track operational changes across the AI providers their production systems depend on. It monitors official provider sources and connects supported changes to each workspace's manually configured exposure profile.

## What it monitors

The product includes a curated catalog for OpenAI, Anthropic, Google Cloud, AWS Bedrock, and Azure OpenAI. Depending on provider source availability, monitoring covers pricing, rate limits and quotas, releases, model lifecycle changes, usage and responsible-AI policies, service status, and security advisories. Security-advisory coverage varies by provider and is not a scan of customer infrastructure, repositories, or dependencies. Assessments use captured evidence to explain possible operational relevance; they are decision support, not legal or security advice.

Workspace admins configure the services and usage conditions they rely on. Vendors Eye uses those profiles to help teams review changes, deadlines, evidence, and next steps.

## Project structure

- artifacts/vendor-watch/ — React and Vite web application
- artifacts/api-server/ — Express API and background workers
- lib/db/ — PostgreSQL schema and Drizzle ORM
- lib/api-spec/ — OpenAPI contract and generated client/schema sources
- scripts/ — repository validation and public-build checks

The project is a pnpm monorepo using Node.js 24 and TypeScript. The frontend uses the generated API client; OpenAPI is the contract source of truth.

## Development in Replit

1. Open the project in Replit and install the locked workspace dependencies with pnpm install --frozen-lockfile.
2. Configure the development database connection as the DATABASE_URL Replit Secret. Never commit database URLs, API keys, or other credentials.
3. Start the configured API Server and Vendors Eye workflows. Their commands are pnpm --filter @workspace/api-server run dev and pnpm --filter @workspace/vendor-watch run dev.

The API server listens on port 5000 in development. Replit's managed workflows provide artifact-specific PORT and BASE_PATH values used by the proxied previews.

## Common checks

- pnpm run typecheck — typecheck shared libraries and workspace artifacts
- pnpm --filter @workspace/api-server run test — run API tests
- pnpm --filter @workspace/vendor-watch run test — run web-app tests
- pnpm --filter @workspace/vendor-watch run test:public-build — verify public-page production output
- pnpm run validate:workflows — validate GitHub Actions workflow syntax

Use pnpm --filter @workspace/db run push only to synchronize the development database schema. After changing lib/api-spec/openapi.yaml, regenerate the API client and Zod schemas with pnpm --filter @workspace/api-spec run codegen.

For local artifact builds, provide the artifact's PORT and BASE_PATH environment values; Replit's configured workflows supply them for previews.
