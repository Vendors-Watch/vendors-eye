// Primary policy documents, not blog summaries or third-party interpretations.
export const officialPolicySources = {
  openai: [{ name: "OpenAI Usage Policies", url: "https://openai.com/policies/usage-policies/", sourceType: "policy" }],
  anthropic: [{ name: "Anthropic Usage Policy", url: "https://www.anthropic.com/legal/aup", sourceType: "policy" }],
  googleCloud: [{ name: "Google Cloud Acceptable Use Policy", url: "https://cloud.google.com/terms/aup?hl=en", sourceType: "policy" }],
  awsBedrock: [
    { name: "AWS Responsible AI Policy", url: "https://aws.amazon.com/ai/responsible-ai/policy/", sourceType: "policy" },
    { name: "AWS Acceptable Use Policy", url: "https://aws.amazon.com/aup/", sourceType: "policy" },
  ],
  azureOpenai: [{ name: "Microsoft Enterprise AI Services Code of Conduct", url: "https://learn.microsoft.com/en-us/legal/ai-code-of-conduct", sourceType: "policy" }],
} as const;

function elementContent(html: string, openingPattern: RegExp): string | null {
  const opening = openingPattern.exec(html);
  if (!opening) return null;
  const tag = opening[0].match(/^<([a-z]+)/i)?.[1];
  if (!tag) return null;
  const start = opening.index + opening[0].length;
  const tags = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
  tags.lastIndex = start;
  let depth = 1;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    depth += /^<\//.test(match[0]) ? -1 : 1;
    if (depth === 0) return html.slice(start, match.index);
  }
  throw new Error("Could not extract the complete policy document");
}

export function policyDocumentHtml(raw: string, url: string): string {
  const host = new URL(url).hostname;
  const html = raw.replace(/<script\b[\s\S]*?<\/script>/gi, " ");
  const heading = html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i)?.[0] ?? "";
  if (host === "learn.microsoft.com") {
    const main = elementContent(html, /<main\b[^>]*>/i) ?? html;
    // Learn uses one content container for the title and another for the body.
    const sections = [...main.matchAll(/<div\b[^>]*\bclass=["']content["'][^>]*>/gi)]
      .map(match => elementContent(main.slice(match.index), /^<div\b[^>]*>/i))
      .filter((section): section is string => section !== null);
    if (sections.length) {
      if (!sections.some(section => /<(?:p|li|table)\b/i.test(section))) {
        throw new Error("No readable policy document body was found");
      }
      return `<main>${sections.join("\n")}</main>`;
    }
  }
  // These provider pages put the policy in a specific content container.
  // Isolate it so changes to the surrounding site do not create policy alerts.
  const body = host === "cloud.google.com"
    ? elementContent(html, /<div\b[^>]*\bdata-is-cws-richtext=["']true["'][^>]*>/i)
    : null;
  if (body !== null) return `<main>${heading}${body}</main>`;
  if (host === "www.anthropic.com") {
    const main = elementContent(html, /<main\b[^>]*>/i);
    // Anthropic's effective-date notice is outside the article, in its header.
    if (main !== null) return `<main>${main.replace(/<(\/?)(?:article|header)\b/gi, "<$1div")}</main>`;
  }
  if (!/<(?:main|article)\b/i.test(html)) {
    throw new Error("No readable policy document body was found");
  }
  return html;
}

export function assertOfficialPolicyResponse(sourceUrl: string, responseUrl: string): void {
  if (!responseUrl) return; // Synthetic Response objects in collection tests.
  const source = new URL(sourceUrl);
  const response = new URL(responseUrl);
  const allowed = source.hostname.endsWith("openai.com")
    ? ["openai.com", "www.openai.com", "developers.openai.com", "platform.openai.com"]
    : source.hostname === "cloud.google.com"
      ? ["cloud.google.com", "docs.cloud.google.com"]
      : [source.hostname];
  if (response.protocol !== "https:" || !allowed.includes(response.hostname)) {
    throw new Error("Policy source redirected outside its official provider");
  }
}
