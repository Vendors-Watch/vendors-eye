export type VendorWatchTransactionalEmailInput = {
  subject: string;
  preheader: string;
  heading: string;
  introduction: string;
  actionLabel: string;
  actionUrl: string;
  details?: string[];
  footnote?: string;
};

export type VendorWatchTransactionalEmail = {
  subject: string;
  html: string;
  text: string;
};

const colors = {
  ink: "#20383d",
  muted: "#5f716f",
  paper: "#f4f2eb",
  card: "#ffffff",
  line: "#dedfd7",
  teal: "#2e786c",
  deep: "#173f44",
  mint: "#a9d8c7",
  gold: "#e9b957",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function renderVendorWatchTransactionalEmail(
  input: VendorWatchTransactionalEmailInput,
): VendorWatchTransactionalEmail {
  const preheader = escapeHtml(input.preheader);
  const paragraphs = [input.introduction, ...(input.details ?? [])]
    .map((paragraph) => `<p style="margin:0 0 16px;color:${colors.muted};font:16px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">${escapeHtml(paragraph)}</p>`)
    .join("");
  const footnote = input.footnote
    ? `<p style="margin:20px 0 0;color:${colors.muted};font:13px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">${escapeHtml(input.footnote)}</p>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(input.subject)}</title></head>
<body style="margin:0;padding:0;background:${colors.paper};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${colors.paper};">
    <tr><td align="center" style="padding:28px 14px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:100%;max-width:600px;border:1px solid ${colors.line};border-radius:14px;overflow:hidden;background:${colors.card};">
        <tr><td style="padding:22px 28px;background:${colors.deep};">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
            <td valign="middle" width="38" height="38" style="width:38px;height:38px;border-radius:10px;background:#245f58;text-align:center;font:bold 17px/38px Arial,sans-serif;letter-spacing:-3px;"><span style="color:${colors.gold};">●</span><span style="color:${colors.mint};">╱</span><span style="color:${colors.mint};">●</span></td>
            <td valign="middle" style="padding-left:12px;color:#f4f4ee;font:bold 18px/1.2 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">Vendors Eye</td>
          </tr></table>
        </td></tr>
        <tr><td style="padding:32px 28px 28px;">
          <p style="margin:0 0 10px;color:${colors.teal};font:700 11px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;letter-spacing:1.8px;text-transform:uppercase;">VENDORS EYE</p>
          <h1 style="margin:0 0 18px;color:${colors.ink};font:700 26px/1.25 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">${escapeHtml(input.heading)}</h1>
          ${paragraphs}
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px;">
            <tr><td bgcolor="${colors.teal}" style="border-radius:8px;">
              <a href="${escapeHtml(input.actionUrl)}" style="display:inline-block;padding:14px 22px;border:1px solid ${colors.teal};border-radius:8px;color:#ffffff;text-decoration:none;font:700 15px/1.2 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">${escapeHtml(input.actionLabel)}</a>
            </td></tr>
          </table>
          ${footnote}
        </td></tr>
        <tr><td style="padding:18px 28px;border-top:1px solid ${colors.line};background:#fbfaf6;">
          <p style="margin:0;color:${colors.muted};font:13px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">Questions? <a href="mailto:contact@vendorseye.com" style="color:${colors.teal};font-weight:700;text-decoration:underline;">contact@vendorseye.com</a></p>
          <p style="margin:7px 0 0;color:#82908a;font:12px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">Vendors Eye · <a href="https://vendorseye.com" style="color:#627773;text-decoration:underline;">vendorseye.com</a></p>
        </td></tr>
      </table>
      <p style="margin:14px 0 0;color:#82908a;font:11px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">This is an account-related email from Vendors Eye.</p>
    </td></tr>
  </table>
</body>
</html>`;

  const textDetails = (input.details ?? []).map((detail) => `\n${detail}`).join("\n");
  const text = `${input.heading}\n\n${input.introduction}${textDetails}\n\n${input.actionLabel}: ${input.actionUrl}${input.footnote ? `\n\n${input.footnote}` : ""}\n\nQuestions? contact@vendorseye.com\nVendors Eye — https://vendorseye.com`;

  return { subject: input.subject, html, text };
}
