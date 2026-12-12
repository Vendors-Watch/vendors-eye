# App-managed authentication release check

This suite is intentionally separate from the Vitest component tests. It opens a
real browser against the Vendors Eye development preview. Browser sessions are
signed with the app's session secret for controlled test identities; Google
OAuth is not contacted. Clerk Development is used only to find legacy user IDs
so workspace membership and administrator boundaries can be checked. The suite
never runs as part of `pnpm test`.

## Decision-history browser recovery check

This browser check uses the isolated Vite fixture shared with the history-export
check. It intercepts the generated API client's paginated history requests,
returns a transient HTTP 503 for the older-page cursor, then verifies that the
retry sends the same cursor and appends the recovered decisions once.

Run it in Chromium and Firefox with:

```sh
pnpm --filter @workspace/vendor-watch run test:e2e:decision-history
```

## Billing-history browser download check

This Chromium check opens the real admin audit page with an active administrator
session, requests billing history through the generated API client, and verifies
the browser downloads a CSV containing rows from both history pages. The API is
isolated with browser fixtures; the app UI, pagination client, CSV generation,
and browser download handling run in Chromium.

Run it with:

```sh
pnpm --filter @workspace/vendor-watch run test:e2e:billing-history-export
```

## Admin digest browser recovery check

This Chromium check opens the real admin console at
`/app/admin/notifications`, uses the generated API client, and intercepts the
admin API with an isolated fixture. The digest-send request returns HTTP 503;
the browser verifies the failure details and troubleshooting link remain in
the confirmation dialog while Delivery History remains empty.

Run it with:

```sh
pnpm --filter @workspace/vendor-watch run test:e2e:admin-digest-recovery
```

## Controlled identities

Create six distinct users in the Clerk **Development** instance. Before the
release check, mark each one with the public metadata value
`vendor_watch_e2e: true` (or set it to its role name: `allowed`, `rejected`,
`onboarding`, `expired`, `admin`, or `member`). The setup refuses to modify an
identity without that marker, so an incorrectly configured real user cannot be
reset.

- `VENDOR_WATCH_E2E_ALLOWED_EMAIL`: an approved user with a completed profile
- `VENDOR_WATCH_E2E_REJECTED_EMAIL`: a user not present in the API allowlist
- `VENDOR_WATCH_E2E_ONBOARDING_EMAIL`: a fresh user whose profile is incomplete
- `VENDOR_WATCH_E2E_EXPIRED_EMAIL`: a dedicated user whose sessions may be revoked
- `VENDOR_WATCH_E2E_ADMIN_EMAIL`: an approved user explicitly bootstrapped as an administrator
- `VENDOR_WATCH_E2E_MEMBER_EMAIL`: an approved regular member used for the admin boundary check

The release-only global setup leaves external login sessions untouched. It
restores a completed baseline profile for approved identities, removes the
rejected profile, and removes the onboarding profile so the API creates a fresh
incomplete profile when that journey starts.
It runs only when `VENDOR_WATCH_REAL_CLERK_E2E=1` and the base URL is a Replit
development preview (`*.replit.dev` or `*.repl.co`). Localhost, credentials or
URL parameters, arbitrary hosts, and published `*.replit.app` hosts are rejected.
The setup checks `GET /api/healthz` and refuses to touch Clerk or the database
until it receives HTTP 200 with `{ "status": "ok" }`.

The API Server must run with all five approved Clerk user IDs in
`VENDOR_WATCH_ALLOWED_CLERK_USER_IDS` (allowed, onboarding, expired, admin, and
member), must exclude the rejected identity, and must include only the
administrator identity in `VENDOR_WATCH_ADMIN_CLERK_USER_IDS`. Export the same
values in the release-check environment so the preflight can verify that setup
before opening a browser.

## Run

Set these values in the release-check environment, not in source control:

```sh
export VENDOR_WATCH_REAL_CLERK_E2E=1
export VENDOR_WATCH_E2E_BASE_URL="https://<your-preview>.replit.dev/"
export SESSION_SECRET="same secret as the API preview"
export VENDOR_WATCH_E2E_ALLOWED_EMAIL="..."
export VENDOR_WATCH_E2E_REJECTED_EMAIL="..."
export VENDOR_WATCH_E2E_ONBOARDING_EMAIL="..."
export VENDOR_WATCH_E2E_EXPIRED_EMAIL="..."
export VENDOR_WATCH_E2E_ADMIN_EMAIL="..."
export VENDOR_WATCH_E2E_MEMBER_EMAIL="..."
export VENDOR_WATCH_ALLOWED_CLERK_USER_IDS="allowed-id,onboarding-id,expired-id,admin-id,member-id"
export VENDOR_WATCH_ADMIN_CLERK_USER_IDS="admin-id"
pnpm --filter @workspace/vendor-watch run test:e2e:auth
```

The auth suite keeps Chromium as its baseline project and adds a targeted
Firefox project for the storage-restricted recovery journey. Install the
Playwright Firefox browser once on a new release-check machine if it is not
already available:

```sh
pnpm --filter @workspace/vendor-watch exec playwright install firefox
```

The Chromium project remains the baseline check. To run only the
storage-restricted recovery scenario in both engines, keep
`VENDOR_WATCH_STORAGE_RESTRICTION_E2E=1` set and use:

```sh
pnpm --filter @workspace/vendor-watch exec playwright test \
  --config playwright.auth.config.ts \
  --project=chromium \
  --project=firefox-storage-recovery \
  -g "browser storage is restricted"
```

The release-critical billing journey signs in as the controlled administrator,
creates and removes isolated temporary parent/child workspaces and a scheduled
Team subscription, then checks the Settings summary and child-workspace control
boundary. It also signs in as the controlled member and confirms the browser's
billing-summary request is denied.

For the opt-in release check, use the dedicated command. Its pre-step installs
the Chromium and Firefox Playwright browser binaries before the tests start. It
runs the release-critical sign-in, allowlist, and administrator-boundary
journeys in Chromium plus the storage-restricted recovery journey in Chromium
and Firefox. It enables the real-Clerk and storage-restriction gates itself,
while all Clerk identity, allowlist, database, and preview URL values still
come from the release-check environment:

```sh
pnpm --filter @workspace/vendor-watch run test:e2e:release-check
```

The repository workflow
`.github/workflows/vendor-watch-release-check.yml` is manual by default and
can also be called by a release workflow. It does not accept a preview URL.
Instead, it asks the configured Replit-side preview provisioner for a
commit-pinned lease, validates the returned development origin and commit, and
then polls `/api/healthz` before passing the origin to Playwright. It installs
Chromium and Firefox, runs the focused sign-in and administrator access checks
alongside the storage-restricted recovery project pair, collects
provisioner/startup/health logs, and releases the lease in an `always()` cleanup
step.

### Replit-side preview provisioner

The workflow intentionally uses a provisioner contract rather than an
undocumented Replit control-plane endpoint. Configure the GitHub repository
variable `REPLIT_PREVIEW_PROVISIONER_URL` with the HTTPS URL of a
Replit-hosted provisioner, and store its short-lived external access token as
the `REPLIT_PREVIEW_PROVISIONER_TOKEN` GitHub secret. Replit external access
tokens are intended for API traffic to private Replit apps; keep the token out
of source control and logs.

The provisioner must implement these authenticated endpoints:

- `POST /v1/preview-leases` accepts
  `{ repository, commit_sha, github_run_id, purpose, lease_ttl_seconds }`.
  It must start the development workflow for exactly `commit_sha` and return
  `{ lease_id, commit_sha, origin, diagnostics_url }`.
- `DELETE /v1/preview-leases/{lease_id}` stops the preview and releases all
  resources. Releasing an already-expired lease may return `404`; cleanup
  retries transient network failures and HTTP 5xx responses at most twice.
- `GET /v1/preview-leases?purpose=vendor-watch-release-check` returns the
  active leases for that exact purpose as `{ leases: [...] }` (an array response
  is also accepted). Each returned release-check lease must include its
  `lease_id`, `purpose`, and ISO `created_at`; `repository`, `commit_sha`,
  `github_run_id`, and `expires_at` are safe optional metadata fields.
- `GET` at `diagnostics_url` returns the provisioner’s startup/process logs for
  the lease. The URL must be a Replit HTTPS URL and must not put credentials in
  the URL.

The returned `origin` must be an HTTPS `*.replit.dev` or `*.repl.co`
development URL. Published `*.replit.app` origins are rejected. The workflow
compares the returned commit with the requested full SHA before it makes any
health request or opens a browser, and uploads the provisioner logs even when
provisioning, health, or Playwright fails. The provisioner owns the preview
process; the workflow owns the lease and always calls cleanup.

The workflow also runs a preview-only lease-age monitor every 15 minutes. It
queries only `vendor-watch-release-check` leases and reports a lease ID, age
in seconds, and an allowlisted set of provisioner metadata when a lease is
older than its expected 3600-second TTL. It then attempts to release each
confirmed stale lease through the authenticated `DELETE` contract, treating a
`404` as already expired and retrying transient network or HTTP 5xx failures
at most twice. It does not print the bearer token, preview origin, diagnostics
URL, or diagnostics contents. The same monitor can be run manually with
**Check for and release release-check preview leases older than their
3600-second TTL** enabled. A failed release makes the monitor fail after it
has attempted every stale lease; it never deletes leases or touches leases
belonging to another purpose.

The workflow provisions `github.sha` by default. A release workflow can pass a
full `release_commit` SHA when calling it. Do not pass a preview URL or use
production/published-host credentials; URL validation and the global setup
still reject unsafe hosts and identities without the `vendor_watch_e2e` marker
before any browser opens.

To check the live provisioner contract without running browser tests, manually
dispatch the workflow with **Run live provisioner contract check** enabled (or
pass `run_provisioner_contract_check: true` from a calling workflow). This is
the required opt-in guard. Run it only with a provisioner configured for
short-lived development previews: the check creates one 300-second lease,
requires the returned origin to be `*.replit.dev` or `*.repl.co`, releases it,
and confirms that releasing it again returns HTTP 404. It also checks the
workflow's bounded retry behavior for transient HTTP 5xx responses and its
rejection of non-retryable responses without making extra live leases.

The contract check needs only the configured
`REPLIT_PREVIEW_PROVISIONER_URL` repository variable and
`REPLIT_PREVIEW_PROVISIONER_TOKEN` secret. It does not accept a preview URL,
does not use a published `*.replit.app` origin, does not print the bearer
token, and does not upload diagnostics. Keep the provisioner token short-lived
and scoped to the preview-only provisioner; never use production credentials or
a production/published environment for this check.

The notification recovery storage regression is skipped unless
`VENDOR_WATCH_STORAGE_RESTRICTION_E2E=1`. When enabled, it signs in with the
controlled administrator identity, then makes reads, writes, and removals for
that recovery key throw before opening the notification page. It does not
modify browser storage behavior for Clerk sign-in.

The release-only reset is covered by a fixture test that runs the setup twice and
checks that the approved, rejected, onboarding, expired, admin, and member
identities converge to the same state without touching an unmarked identity.
It also makes the onboarding and member identities active members of the default
workspace and resets that workspace's shared exposure profile before the browser
suite, so the real two-browser setup-race journey is repeatable:

```sh
pnpm --filter @workspace/vendor-watch exec vitest run --config vitest.config.ts test/e2e/global-setup.test.ts
```

The release workflow's provisioning, health-check, and browser-failure cleanup
paths are covered offline by a fixture test. It executes the workflow's own
shell and Node blocks with mocked provisioner responses and local fake commands;
it never contacts a Replit workspace:

```sh
pnpm --filter @workspace/vendor-watch exec vitest run \
  --config vitest.config.ts test/release-check-workflow.test.ts
```

The fixture verifies that a lease returned before a later failure is deleted,
that provisioner/startup/health diagnostics are created, and that browser
failure artifacts remain available for upload.

The same offline fixture also documents the provisioner handoff contract before
browser tests start. A valid response must include `lease_id`, a matching
full `commit_sha`, a development-only `origin` on `*.replit.dev` or `*.repl.co`,
and a credential-free, query-free `diagnostics_url` on a Replit host. Published
`*.replit.app` origins, non-Replit hosts, URL credentials or query strings,
missing diagnostics, and commit mismatches are rejected without contacting a
real workspace. The lease ID is retained when later validation fails so the
unconditional cleanup step can still release the provisioned lease.

The fixture also captures the mocked `POST /v1/preview-leases` request and
verifies the configured provisioner URL, bearer authorization, repository, full
release commit, GitHub run ID, release-check purpose, and 3600-second lease
TTL. The bearer token is checked from the temporary fixture capture and is
asserted absent from the workflow output and startup log.

It also captures the mocked cleanup `DELETE` request and verifies the configured
provisioner endpoint, returned lease ID, and bearer authorization. An HTTP 404
from cleanup is treated as success because the lease may already have expired.
Transient network errors and HTTP 5xx responses are retried with a bounded
five-second delay before cleanup fails. The fixture checks that 404 does not
retry, transient failures do retry, and the bearer token is absent from cleanup
and diagnostic logs.

The offline fixture also runs the lease-age monitor against mocked list and
cleanup responses. It verifies the purpose filter, stale-lease age report,
successful cleanup, already-expired `404` handling, non-retryable failure
handling, safe metadata allowlist, and that bearer tokens, preview origins,
diagnostics URLs, and diagnostics contents never appear in monitor output.

`CLERK_SECRET_KEY` is read from the Replit Secret named `CLERK_SECRET_KEY` and
is never printed or sent to the browser. The run refuses published
`*.replit.app` hosts, localhost, and any host outside a Replit preview.
`DATABASE_URL` is used only by the release-only setup to reset the six marked
test profiles, the controlled setup members, and the default workspace profile;
it is never used by browser code.

The sign-in helper mints an app-managed session for the exact controlled legacy
user ID after verifying its test marker. The expired-session case uses a
short-lived expired app token. These test sessions do not exercise Google
itself; Google callback validation and invitation return-path preservation are
covered by API and UI tests.

On failure, Playwright preserves a screenshot, trace, video, browser console
attachment, and failed-network attachment under `test-results/auth/`.

## Google OAuth boundary

`test:e2e:google-sign-in` verifies that a Replit development preview renders
the app-managed Google sign-in and sign-up routes. It requires only
`VENDOR_WATCH_E2E_BASE_URL`; it does not require Clerk test identities or
complete a real Google account login. The API integration test stubs Google's
token exchange and verifies state, nonce, verified-email checks, legacy account
linking, session creation, and the invitation return path without contacting
Google.
