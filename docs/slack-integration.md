# Vendors Eye Slack integration

Workspace administrators manage Slack at **Settings → Manage Slack notifications** (`/app/settings/integrations`). Members can view the connection and delivery status but cannot change it.

## Slack app setup

1. Create a Slack app at https://api.slack.com/apps.
2. Under **OAuth & Permissions**, add these **Bot Token Scopes**:
   - `chat:write`
   - `chat:write.public` (post to selected public channels without requiring an invitation)
   - `channels:read`
   - `groups:read` (list private channels the bot has been invited to)
3. Add the production redirect URL:
   `https://vendorseye.com/api/integrations/slack/oauth/callback`
4. For development testing, also add the exact preview origin followed by
   `/api/integrations/slack/oauth/callback`. Use the current HTTPS preview origin,
   not localhost. The origin must be in the server's allowed app origins. OAuth
   uses the same exact URI when authorizing and exchanging the code.
5. If customers outside your Slack organization need to install the app, enable
   the app's distribution in Slack. Slack may impose approval/review requirements.
6. Configure the server-side values below through Replit Secrets. None belong in
   a `VITE_` variable.
7. Connect as a workspace admin, choose a channel, save settings, and send a test.
   For private channels, invite the Vendors Eye bot to the channel first.

The published app was private when this integration was added. OAuth redirects
return through the user's browser, not a server webhook. The user must be able to
access the app in that browser. External customers cannot use a private deployment
unless they have access; check publishing visibility before a public launch.

## Required server values

| Name | Source / purpose |
| --- | --- |
| `SLACK_CLIENT_ID` | Slack app **Basic Information → App Credentials** |
| `SLACK_CLIENT_SECRET` | Same Slack app credentials; server only |
| `SLACK_SIGNING_SECRET` | Same Slack app credentials; used to key one-use OAuth state digests |
| `SLACK_TOKEN_ENCRYPTION_KEY` | A stable, base64-encoded 32-byte random key for AES-256-GCM token encryption |

Generate the encryption key privately with `openssl rand -base64 32` and enter it
through Secrets. Keep it stable and backed up securely: replacing or losing it
requires reconnecting every Slack installation. Never commit it or paste it into
chat.

Slack OAuth callbacks do not carry Slack request signatures. Callback verification
uses random, ten-minute, single-use state bound to the authenticated user and
active workspace. No incoming Events API, slash commands, or interaction webhook
is required. The message buttons are direct URL links.

Both ordinary and rotating Slack bot tokens are supported. Refresh tokens are
encrypted separately and refreshed under a workspace integration row lock.

## Behavior and delivery safety

- Slack is currently enabled for all workspaces. The single
  `hasWorkspaceFeature(workspaceId, "slack")` policy is the future entitlement
  boundary. No billing or plan enforcement is implemented.
- Critical and high alerts default to on; medium and low default to off.
  Weekly digests default to on. These preferences are separate from email.
- Only completed analyses can create change alerts. Provider monitoring persists
  the Slack outbox before starting an immediate background attempt; it does not
  wait for Slack's network response.
- Alert messages include change evidence, impact, recommendation, and the real
  `/app/changes/:id` route on the app origin used to connect Slack.
- Weekly messages reuse the existing digest data and scheduler. They summarize
  unresolved/upcoming changes, rather than claiming that all were detected during
  the current week. The button opens `/app`.
- Each change/channel event and scheduled weekly/channel event has a database
  uniqueness key. Delivery workers claim events atomically and use a stable Slack
  `client_msg_id`.
- Explicit rejections retry up to three total attempts with a delay. Rate-limit
  responses honor `Retry-After`.
- Lost responses and interrupted in-flight attempts remain **Outcome unknown**.
  They are not automatically resent, because Slack may already have accepted the
  original message. Check the channel before manually sending again.
- Revoked tokens mark the connection as needing reauthorization. Reconnection
  requires selecting the destination channel again.
- Disconnect removes encrypted access/refresh credentials locally and stops new
  delivery. Vendor changes and prior delivery records are preserved. The Slack
  app can also be uninstalled in Slack to revoke its access there.

## Verification

The focused Slack API tests use an isolated development workspace and simulated
Slack API responses. They cover workspace-admin permissions, one-use OAuth state,
channel validation, encrypted tokens, rotating-token refresh concurrency, test
messages, alert and digest deduplication, rejected/unknown outcomes, and disconnect.
They do not substitute for a real Slack OAuth install and channel test.

Run them with:

```sh
pnpm --filter @workspace/api-server exec vitest run \
  --config vitest.config.ts test/vendor-watch-slack.test.ts
```

Development schema changes are applied through the existing Drizzle workflow.
Publish to apply the new Slack tables to production; there is no startup-time or
deployment-build schema mutation.

## Changed files

New implementation files:

- `artifacts/api-server/src/lib/slack-client.ts`
- `artifacts/api-server/src/lib/slack-messages.ts`
- `artifacts/api-server/src/lib/vendor-watch-slack.ts`
- `artifacts/api-server/src/lib/vendor-watch-entitlements.ts`
- `artifacts/api-server/src/routes/slack.ts`
- `artifacts/api-server/test/vendor-watch-slack.test.ts`
- `artifacts/vendor-watch/src/components/SlackIntegrationPage.tsx`
- `lib/db/src/schema/slack.ts`
- `docs/slack-integration.md`

Existing integration points:

- `artifacts/api-server/src/lib/vendor-watch-analysis.ts`
- `artifacts/api-server/src/lib/vendor-watch-notifications.ts`
- `artifacts/api-server/src/routes/index.ts`
- `artifacts/vendor-watch/src/App.tsx`
- `artifacts/vendor-watch/src/lib/analytics.ts`
- `lib/db/src/schema/index.ts`
- `lib/api-spec/openapi.yaml`

Regenerated contract files:

- `lib/api-client-react/src/generated/api.ts`
- `lib/api-client-react/src/generated/api.schemas.ts`
- `lib/api-zod/src/generated/api.ts`
- `lib/api-zod/src/generated/types/index.ts`
- `lib/api-zod/src/generated/types/slackChannel.zod.ts`
- `lib/api-zod/src/generated/types/slackDelivery.zod.ts`
- `lib/api-zod/src/generated/types/slackIntegrationStatus.zod.ts`
- `lib/api-zod/src/generated/types/slackSettingsInput.zod.ts`
- `lib/api-zod/src/generated/types/completeSlackOAuthParams.zod.ts`
- `lib/api-zod/src/generated/types/listSlackChannels200.zod.ts`
- `lib/api-zod/src/generated/types/startSlackOAuth200.zod.ts`
