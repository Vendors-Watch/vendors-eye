import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

export const SLACK_SCOPES = ["chat:write", "chat:write.public", "channels:read", "groups:read"];

export class SlackError extends Error {
  constructor(readonly code: string, readonly outcome: "rejected" | "unknown" = "rejected", readonly retryAfterSeconds = 300) {
    super(slackErrorMessage(code, retryAfterSeconds));
    this.name = "SlackError";
  }
}

export function slackErrorMessage(code: string, retryAfterSeconds = 300): string {
  const messages: Record<string, string> = {
    not_configured: "Slack is not configured on this server yet.",
    invalid_auth: "Slack authorization expired. Reconnect Slack.",
    token_revoked: "Slack authorization was revoked. Reconnect Slack.",
    account_inactive: "The Slack installation is inactive. Reconnect Slack.",
    not_in_channel: "Invite the Vendors Eye bot to this channel, then try again.",
    channel_not_found: "Slack cannot access this channel. Choose another channel or invite the bot.",
    missing_scope: "Slack permissions have changed. Reconnect Slack.",
    ratelimited: "Slack is temporarily rate-limiting messages. Delivery will be retried.",
    channel_list_ratelimited: `Slack is temporarily rate-limiting channel browsing. Wait at least ${retryAfterSeconds} seconds, then retry loading the channel list.`,
    unknown_outcome: "Slack did not confirm delivery. Check the channel before sending again.",
    token_rotation_enabled: "Use a Slack app without token rotation for this integration.",
    token_persistence_failed: "Slack rotated its credentials, but Vendors Eye could not save them. Reauthorize Slack before sending messages.",
    channel_list_incomplete: "Slack returned an incomplete channel list. Try again.",
  };
  return messages[code] ?? "Slack could not complete this request. Check the connection and try again.";
}

function encryptionKey(): Buffer {
  const key = Buffer.from(process.env.SLACK_TOKEN_ENCRYPTION_KEY ?? "", "base64");
  if (key.length !== 32) throw new SlackError("not_configured");
  return key;
}

export function isSlackConfigured(): boolean {
  try {
    encryptionKey();
    return Boolean(process.env.SLACK_CLIENT_ID?.trim() && process.env.SLACK_CLIENT_SECRET?.trim()
      && process.env.SLACK_SIGNING_SECRET?.trim());
  } catch { return false; }
}

// Versioned authenticated encryption. The workspace binding prevents moving a
// ciphertext from one workspace installation to another.
export function encryptSlackToken(token: string, workspaceId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(workspaceId));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ciphertext.toString("base64")].join(".");
}

export function decryptSlackToken(encrypted: string, workspaceId: string): string {
  const [version, iv, tag, ciphertext] = encrypted.split(".");
  if (version !== "v1" || !iv || !tag || !ciphertext) throw new SlackError("invalid_auth");
  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
    decipher.setAAD(Buffer.from(workspaceId));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch { throw new SlackError("invalid_auth"); }
}

export function hashSlackState(state: string): string {
  const signingSecret = process.env.SLACK_SIGNING_SECRET?.trim();
  if (!signingSecret) throw new SlackError("not_configured");
  // OAuth does not use Slack's request signatures. A keyed, one-time state
  // digest (plus the user's authenticated session) protects this callback.
  return createHmac("sha256", signingSecret).update(state).digest("hex");
}

export async function slackApi<T extends { ok: boolean; error?: string }>(
  method: string, token: string | null, body: Record<string, unknown>, timeoutMs = 15_000,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: token
        ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
        : { "Content-Type": "application/x-www-form-urlencoded" },
      body: token ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // A lost response may follow a successful POST. Do not blindly resend.
    throw new SlackError("unknown_outcome", "unknown");
  }
  if (response.status === 429) {
    throw new SlackError("ratelimited", "rejected", Math.max(60, Number(response.headers.get("retry-after")) || 300));
  }
  if (!response.ok) throw new SlackError("unknown_outcome", "unknown");
  let result: T;
  try { result = await response.json() as T; }
  catch { throw new SlackError("unknown_outcome", "unknown"); }
  if (!result.ok) throw new SlackError(typeof result.error === "string" ? result.error : "api_error");
  return result;
}

export type SlackChannel = { id: string; name: string; isPrivate: boolean };

const MAX_CHANNEL_LIST_PAGES = 100;
const MAX_CHANNEL_LIST_DURATION_MS = 30_000;
const MAX_SLACK_API_REQUEST_DURATION_MS = 15_000;

export async function listSlackChannels(token: string): Promise<SlackChannel[]> {
  const channels: SlackChannel[] = [];
  let cursor = "";
  const deadline = Date.now() + MAX_CHANNEL_LIST_DURATION_MS;
  const seenCursors = new Set<string>();
  const seenChannels = new Set<string>();
  for (let page = 0; page < MAX_CHANNEL_LIST_PAGES; page++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new SlackError("channel_list_incomplete");
    if (seenCursors.has(cursor)) throw new SlackError("channel_list_incomplete");
    seenCursors.add(cursor);
    let result: {
      ok: boolean;
      error?: string;
      channels?: { id: string; name: string; is_private?: boolean; is_member?: boolean; is_archived?: boolean }[];
      response_metadata?: { next_cursor?: string };
    };
    try {
      result = await slackApi("conversations.list", token, {
        types: "public_channel,private_channel", exclude_archived: true, limit: 200, cursor,
      }, Math.max(1, Math.min(MAX_SLACK_API_REQUEST_DURATION_MS, Math.floor(remainingMs))));
    } catch (error) {
      if (Date.now() >= deadline) throw new SlackError("channel_list_incomplete");
      if (error instanceof SlackError && error.code === "ratelimited") {
        throw new SlackError("channel_list_ratelimited", "rejected", error.retryAfterSeconds);
      }
      throw error;
    }
    if (!Array.isArray(result.channels)) throw new SlackError("channel_list_incomplete");
    for (const channel of result.channels) {
      const isAccessible = channel.is_private === false
        || (channel.is_private === true && channel.is_member === true);
      if (!channel.is_archived && isAccessible && !seenChannels.has(channel.id)) {
        seenChannels.add(channel.id);
        channels.push({ id: channel.id, name: channel.name, isPrivate: Boolean(channel.is_private) });
      }
    }
    const next = result.response_metadata?.next_cursor?.trim() ?? "";
    if (!next) return channels.sort((a, b) => a.name.localeCompare(b.name));
    cursor = next;
  }
  throw new SlackError("channel_list_incomplete");
}
