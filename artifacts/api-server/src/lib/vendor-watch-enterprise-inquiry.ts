import { ReplitConnectors } from "@replit/connectors-sdk";

const connectors = new ReplitConnectors();
const DEFAULT_OPERATOR_EMAIL = "abdelaziz-slimani@outlook.com";
const DEFAULT_EMAIL_FROM = "Vendors Eye <onboarding@resend.dev>";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export type EnterpriseInquiry = {
  name: string;
  email: string;
  organization: string;
  teamSize: string;
  providerInterests?: string;
  timeline?: string;
  requirements: string;
};

export type PublicContactMessage = {
  name: string;
  email: string;
  subject: string;
  message: string;
};

async function sendOperatorEmail(input: {
  replyTo: string;
  subject: string;
  text: string;
  html: string;
}): Promise<void> {
  const operatorEmail = process.env.VENDOR_EYE_OPERATOR_EMAIL?.trim() || DEFAULT_OPERATOR_EMAIL;
  const from = process.env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
  const timeoutMs = 15_000;
  let timeout: NodeJS.Timeout | undefined;

  try {
    const response = await Promise.race([
      connectors.proxy("resend", "/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to: [operatorEmail],
          reply_to: input.replyTo,
          subject: input.subject,
          html: input.html,
          text: input.text,
        }),
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Contact email delivery timed out")),
          timeoutMs,
        );
      }),
    ]);

    if (!response.ok) {
      throw new Error(`Resend returned HTTP ${response.status}`);
    }
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function sendEnterpriseInquiry(input: EnterpriseInquiry): Promise<void> {
  const details = [
    ["Name", input.name],
    ["Work email", input.email],
    ["Organization", input.organization],
    ["Team size", input.teamSize],
    ["Providers of interest", input.providerInterests || "Not specified"],
    ["Target timeline", input.timeline || "Not specified"],
    ["Requirements", input.requirements],
  ];
  const text = details.map(([label, value]) => `${label}: ${value}`).join("\n\n");
  const html = details
    .map(([label, value]) => `<p><strong>${label}:</strong><br>${escapeHtml(value)}</p>`)
    .join("");
  await sendOperatorEmail({
    replyTo: input.email,
    subject: `Enterprise inquiry from ${input.organization}`,
    text,
    html,
  });
}

export async function sendPublicContactMessage(input: PublicContactMessage): Promise<void> {
  const details = [
    ["Name", input.name],
    ["Email", input.email],
    ["Subject", input.subject],
    ["Message", input.message],
  ];
  await sendOperatorEmail({
    replyTo: input.email,
    subject: `Vendors Eye contact: ${input.subject}`,
    text: details.map(([label, value]) => `${label}: ${value}`).join("\n\n"),
    html: details
      .map(([label, value]) => `<p><strong>${label}:</strong><br>${escapeHtml(value)}</p>`)
      .join(""),
  });
}
