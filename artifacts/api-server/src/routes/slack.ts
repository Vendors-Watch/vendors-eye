import { randomBytes } from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, eq, gt, lt, inArray, sql } from "drizzle-orm";
import {
  GetSlackIntegrationUpdatesResponse, ListSlackDeliveryHistoryQueryParams,
  ListSlackDeliveryHistoryResponse, RetrySlackTestDeliveryParams, RetrySlackTestDeliveryResponse, SlackSettingsInput,
} from "@workspace/api-zod";
import {
  db, slackDeliveriesTable, slackIntegrationsTable, slackOAuthStatesTable,
  vendorWatchMembersTable, vendorWatchWorkspacesTable,
} from "@workspace/db";
import { getVendorWatchAllowedOrigins, requireVendorWatchAuth } from "../lib/vendor-watch-auth";
import { encryptSlackToken, hashSlackState, isSlackConfigured, SlackError, slackApi, SLACK_SCOPES } from "../lib/slack-client";
import {
  getSlackIntegration, getSlackStatus, listSlackDeliveryHistory, listWorkspaceSlackChannels,
  retrySlackTestDelivery, sendSlackDigest, sendSlackTest, serializeSlackDelivery,
} from "../lib/vendor-watch-slack";
import { hasWorkspaceFeature } from "../lib/vendor-watch-entitlements";
import { logger } from "../lib/logger";

const router: IRouter = Router();
router.use(requireVendorWatchAuth);

type Actor = { workspaceId: string; userId: string; canManage: boolean };

async function actorFor(request: Request, response: Response, adminOnly = false, requireFeature = true): Promise<Actor | null> {
  const user = request.vendorWatchUser;
  if (!user?.workspaceId || !user.id || user.id === "vendor-watch-api-client") {
    response.status(403).json({ error: "A workspace member session is required." });
    return null;
  }
  const [member] = await db.select().from(vendorWatchMembersTable).where(and(
    eq(vendorWatchMembersTable.workspaceId, user.workspaceId),
    eq(vendorWatchMembersTable.userId, user.id),
    eq(vendorWatchMembersTable.status, "active"),
  ));
  if (!member || (adminOnly && member.role !== "admin")) {
    response.status(403).json({ error: adminOnly ? "Only workspace admins can manage Slack." : "Workspace membership is required." });
    return null;
  }
  if (requireFeature && !await hasWorkspaceFeature(user.workspaceId, "slack")) {
    response.status(403).json({ error: "Slack is unavailable for this workspace." });
    return null;
  }
  return { workspaceId: user.workspaceId, userId: user.id, canManage: member.role === "admin" };
}

function handleError(response: Response, error: unknown) {
  if (error instanceof SlackError) {
    if (error.code === "channel_list_ratelimited") {
      response.set("Retry-After", String(error.retryAfterSeconds));
    }
    response.status(error.code === "not_configured" ? 503 : 502).json({ error: error.message });
    return;
  }
  logger.error({ err: error }, "Workspace Slack request failed");
  response.status(500).json({ error: "Slack could not complete this request." });
}

router.get("/integrations/slack", async (request, response) => {
  try {
    const actor = await actorFor(request, response, false, false);
    if (actor) response.json(await getSlackStatus(actor.workspaceId, actor.canManage));
  } catch (error) { handleError(response, error); }
});

router.get("/integrations/slack/deliveries", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    response.set("Cache-Control", "no-store");
    const query = ListSlackDeliveryHistoryQueryParams.safeParse(request.query);
    if (!query.success) {
      response.status(400).json({ error: "Provide a valid Slack delivery-history cursor." });
      return;
    }
    const page = await listSlackDeliveryHistory(actor.workspaceId, query.data.cursor);
    if (!page) {
      response.status(400).json({ error: "Invalid Slack delivery-history cursor." });
      return;
    }
    response.json(ListSlackDeliveryHistoryResponse.parse(page));
  } catch (error) { handleError(response, error); }
});

router.post("/integrations/slack/deliveries/:id/retry", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    const params = RetrySlackTestDeliveryParams.safeParse(request.params);
    if (!params.success) {
      response.status(400).json({ error: "Provide a valid Slack delivery id." });
      return;
    }
    const result = await retrySlackTestDelivery(actor.workspaceId, params.data.id);
    if (result.outcome === "not_found") {
      response.status(404).json({ error: "Slack delivery not found." });
      return;
    }
    if (result.outcome === "not_ready") {
      response.status(409).json({ error: "Only a confirmed failed test delivery can be retried while Slack is connected." });
      return;
    }
    response.json(RetrySlackTestDeliveryResponse.parse(serializeSlackDelivery(result.delivery)));
  } catch (error) { handleError(response, error); }
});

router.get("/integrations/slack/updates", async (request, response) => {
  try {
    const actor = await actorFor(request, response, false, false);
    if (!actor) return;
    const integration = await getSlackIntegration(actor.workspaceId);
    response.set("Cache-Control", "no-store").json(GetSlackIntegrationUpdatesResponse.parse({
      updatedAt: integration?.updatedAt.toISOString() ?? null,
    }));
  } catch (error) { handleError(response, error); }
});

router.post("/integrations/slack/oauth/start", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    if (!isSlackConfigured()) throw new SlackError("not_configured");
    const origin = request.get("origin");
    if (!origin || !getVendorWatchAllowedOrigins().has(origin) || !origin.startsWith("https://")) {
      response.status(403).json({ error: "Start Slack connection from an allowed secure app origin." });
      return;
    }
    const state = randomBytes(32).toString("base64url");
    const redirectUri = `${origin}/api/integrations/slack/oauth/callback`;
    await db.delete(slackOAuthStatesTable).where(lt(slackOAuthStatesTable.expiresAt, new Date()));
    await db.insert(slackOAuthStatesTable).values({
      stateHash: hashSlackState(state), workspaceId: actor.workspaceId,
      userId: actor.userId, appOrigin: origin, redirectUri,
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });
    const url = new URL("https://slack.com/oauth/v2/authorize");
    url.searchParams.set("client_id", process.env.SLACK_CLIENT_ID!);
    url.searchParams.set("scope", SLACK_SCOPES.join(","));
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    response.json({ authorizationUrl: url.toString() });
  } catch (error) { handleError(response, error); }
});

router.get("/integrations/slack/oauth/callback", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    const state = typeof request.query.state === "string" ? request.query.state : "";
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(state)) {
      response.status(400).send("Slack authorization state is missing or invalid. Start the connection again.");
      return;
    }
    const result = await db.transaction(async tx => {
    // Serialize authorization completion with disconnect and membership
    // changes. A delayed OAuth response must not reinstall after disconnect.
    await tx.execute(sql`SELECT id FROM ${vendorWatchWorkspacesTable} WHERE id = ${actor.workspaceId} FOR UPDATE`);
    const [member] = await tx.select().from(vendorWatchMembersTable).where(and(
      eq(vendorWatchMembersTable.workspaceId, actor.workspaceId),
      eq(vendorWatchMembersTable.userId, actor.userId),
    ));
    if (member?.role !== "admin") return { badState: true as const };
    const [pending] = await tx.delete(slackOAuthStatesTable).where(and(
      eq(slackOAuthStatesTable.stateHash, hashSlackState(state)),
      eq(slackOAuthStatesTable.workspaceId, actor.workspaceId),
      eq(slackOAuthStatesTable.userId, actor.userId),
      gt(slackOAuthStatesTable.expiresAt, new Date()),
    )).returning();
    if (!pending || !getVendorWatchAllowedOrigins().has(pending.appOrigin)) {
      return { badState: true as const };
    }
    const redirect = (outcome: string) => ({
      badState: false as const, redirectUrl: `${pending.appOrigin}/app/settings/integrations?slack=${outcome}`,
    });
    if (request.query.error) {
      return redirect(request.query.error === "access_denied" ? "cancelled" : "error");
    }
    const code = typeof request.query.code === "string" ? request.query.code : "";
    if (!code) return redirect("error");
    try {
      const grant = await slackApi<{
        ok: boolean; error?: string; access_token?: string; bot_user_id?: string;
        scope?: string; team?: { id: string; name: string }; refresh_token?: string; expires_in?: number;
      }>("oauth.v2.access", null, {
        client_id: process.env.SLACK_CLIENT_ID!,
        client_secret: process.env.SLACK_CLIENT_SECRET!,
        code, redirect_uri: pending.redirectUri,
      });
      if (!grant.access_token || !grant.team?.id || !grant.team.name) throw new SlackError("invalid_auth");
      if (grant.refresh_token && (!grant.expires_in || grant.expires_in < 120)) throw new SlackError("invalid_auth");
      const scopes = new Set(grant.scope?.split(","));
      if (!SLACK_SCOPES.every(scope => scopes.has(scope))) throw new SlackError("missing_scope");
      const [previousIntegration] = await tx.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, actor.workspaceId)).for("update");
      const teamChanged = Boolean(previousIntegration?.teamId && previousIntegration.teamId !== grant.team.id);
      await tx.insert(slackIntegrationsTable).values({
        workspaceId: actor.workspaceId, teamId: grant.team.id, teamName: grant.team.name,
        botUserId: grant.bot_user_id ?? null, encryptedToken: encryptSlackToken(grant.access_token, actor.workspaceId),
        encryptedRefreshToken: grant.refresh_token ? encryptSlackToken(grant.refresh_token, `${actor.workspaceId}:refresh`) : null,
        tokenExpiresAt: grant.expires_in ? new Date(Date.now() + grant.expires_in * 1000) : null,
        status: "connected", appOrigin: pending.appOrigin, channelId: null, channelName: null,
        connectedBy: actor.userId, updatedAt: new Date(),
      }).onConflictDoUpdate({
        target: slackIntegrationsTable.workspaceId,
        set: {
          teamId: grant.team.id, teamName: grant.team.name, botUserId: grant.bot_user_id ?? null,
          encryptedToken: encryptSlackToken(grant.access_token, actor.workspaceId),
          encryptedRefreshToken: grant.refresh_token ? encryptSlackToken(grant.refresh_token, `${actor.workspaceId}:refresh`) : null,
          tokenExpiresAt: grant.expires_in ? new Date(Date.now() + grant.expires_in * 1000) : null,
          status: "connected", appOrigin: pending.appOrigin,
          ...(teamChanged ? { channelId: null, channelName: null } : {}),
          connectedBy: actor.userId, updatedAt: new Date(),
        },
      });
      if (teamChanged) {
        await tx.update(slackDeliveriesTable).set({
          status: "cancelled",
          failureReason: "Slack workspace changed before delivery.",
          updatedAt: new Date(),
        }).where(and(
          eq(slackDeliveriesTable.workspaceId, actor.workspaceId),
          inArray(slackDeliveriesTable.status, ["pending", "failed"]),
        ));
      }
      return redirect("connected");
    } catch (error) {
      logger.warn({ workspaceId: actor.workspaceId, code: error instanceof SlackError ? error.code : "callback_failure" }, "Slack OAuth installation failed");
      return redirect("error");
    }
    });
    if (result.badState) response.status(400).send("Slack authorization expired, was cancelled, or was already used. Start the connection again.");
    else response.redirect(302, result.redirectUrl);
  } catch (error) { handleError(response, error); }
});

router.get("/integrations/slack/channels", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    response.json({ channels: await listWorkspaceSlackChannels(actor.workspaceId) });
  } catch (error) { handleError(response, error); }
});

router.patch("/integrations/slack/settings", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    const parsed = SlackSettingsInput.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Choose a channel and valid Slack notification settings." }); return; }
    const integration = await getSlackIntegration(actor.workspaceId);
    if (integration?.status !== "connected" || !integration.encryptedToken) {
      response.status(409).json({ error: "Connect Slack before changing its settings." });
      return;
    }
    const channels = await listWorkspaceSlackChannels(actor.workspaceId);
    const channel = channels.find(candidate => candidate.id === parsed.data.channelId);
    if (!channel) { response.status(400).json({ error: "Select a channel the Slack bot can access." }); return; }
    const saved = await db.transaction(async tx => {
      const [current] = await tx.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, actor.workspaceId)).for("update");
      if (current?.status !== "connected" || current.teamId !== integration.teamId) return null;

      // Preserve a preference changed by another request while this form was validating its channel.
      // Values that differ from the original snapshot are this request's own intentional edits.
      const preserveConcurrentChange = <K extends
        "criticalEnabled" | "highEnabled" | "mediumEnabled" | "lowEnabled" | "weeklyDigestEnabled"
      >(key: K): boolean => current[key] !== integration[key] && parsed.data[key] === integration[key]
        ? current[key]
        : parsed.data[key];
      const preserveConcurrentChannel =
        current.channelId !== integration.channelId && parsed.data.channelId === integration.channelId;
      const [updated] = await tx.update(slackIntegrationsTable).set({
        ...parsed.data,
        channelId: preserveConcurrentChannel ? current.channelId : parsed.data.channelId,
        criticalEnabled: preserveConcurrentChange("criticalEnabled"),
        highEnabled: preserveConcurrentChange("highEnabled"),
        mediumEnabled: preserveConcurrentChange("mediumEnabled"),
        lowEnabled: preserveConcurrentChange("lowEnabled"),
        weeklyDigestEnabled: preserveConcurrentChange("weeklyDigestEnabled"),
        channelName: preserveConcurrentChannel ? current.channelName : channel.name,
        updatedAt: new Date(),
      }).where(and(
        eq(slackIntegrationsTable.workspaceId, actor.workspaceId),
        eq(slackIntegrationsTable.status, "connected"),
        // A refresh may have updated the token while channels were listed.
        eq(slackIntegrationsTable.teamId, integration.teamId!),
      )).returning();
      return updated ?? null;
    });
    if (!saved) { response.status(409).json({ error: "Slack connection changed while saving. Reload and try again." }); return; }
    response.json(await getSlackStatus(actor.workspaceId, actor.canManage));
  } catch (error) { handleError(response, error); }
});

router.post("/integrations/slack/test", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    const delivery = await sendSlackTest(actor.workspaceId);
    if (delivery) response.json(serializeSlackDelivery(delivery));
  } catch (error) { handleError(response, error); }
});

router.post("/integrations/slack/digest/send", async (request, response) => {
  try {
    const actor = await actorFor(request, response, true);
    if (!actor) return;
    const delivery = await sendSlackDigest(actor.workspaceId);
    if (delivery) response.json(serializeSlackDelivery(delivery));
    else response.status(409).json({ error: "Connect Slack, choose a channel and enable weekly digests first." });
  } catch (error) { handleError(response, error); }
});

router.delete("/integrations/slack", async (request, response) => {
  try {
    // Removing credentials must remain possible even if an entitlement is
    // disabled later.
    const actor = await actorFor(request, response, true, false);
    if (!actor) return;
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT id FROM ${vendorWatchWorkspacesTable} WHERE id = ${actor.workspaceId} FOR UPDATE`);
      await tx.delete(slackOAuthStatesTable).where(eq(slackOAuthStatesTable.workspaceId, actor.workspaceId));
      const [integration] = await tx.select().from(slackIntegrationsTable)
        .where(eq(slackIntegrationsTable.workspaceId, actor.workspaceId)).for("update");
      if (!integration) return;
      await tx.update(slackIntegrationsTable).set({
        status: "disconnected", encryptedToken: null, encryptedRefreshToken: null, tokenExpiresAt: null, teamId: null, teamName: null,
        botUserId: null, channelId: null, channelName: null, updatedAt: new Date(),
      }).where(eq(slackIntegrationsTable.workspaceId, actor.workspaceId));
      await tx.update(slackDeliveriesTable).set({
        status: "cancelled", failureReason: "Slack disconnected before delivery.", updatedAt: new Date(),
      }).where(and(eq(slackDeliveriesTable.workspaceId, actor.workspaceId), inArray(slackDeliveriesTable.status, ["pending", "failed"])));
    });
    response.json(await getSlackStatus(actor.workspaceId, actor.canManage));
  } catch (error) { handleError(response, error); }
});

export default router;
