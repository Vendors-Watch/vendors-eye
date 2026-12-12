import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { JSDOM } from "jsdom";
import { publicPages } from "../../../scripts/public-site.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const publicRoot = path.join(repoRoot, "artifacts/vendor-watch/dist/public");
const outputRoot = path.join(repoRoot, "artifacts/vendor-watch/src/locales/drafts");
const locales = [
  { code: "fr", name: "French", variant: "French for a broad European audience" },
  { code: "es", name: "Spanish", variant: "Spanish for a broad European audience" },
  { code: "de", name: "German", variant: "German for a broad European audience" },
];
const runtimeCopy = [
  "Cookies and similar technologies",
  "We use essential cookies to keep the site secure and working. With your permission, Vendors Eye and its service providers may use optional cookies and similar technologies for analytics and other purposes described in our Privacy policy. You can reject optional technologies or change your choice later in Cookie settings. Read our Privacy policy.",
  "We use essential cookies to keep the site secure and working. With your permission, Vendors Eye and its service providers may use optional cookies and similar technologies for analytics and other purposes described in our Privacy policy. You can reject optional technologies or change your choice later in Cookie settings. Read our",
  "Reject optional",
  "Allow optional",
  "Close",
  "Cookie settings",
  "Language",
  "Suggest this language",
  "Dismiss language suggestion",
  "Draft translation — for review only. This page is not an approved legal translation and is not published.",
  "Open the English version",
  "Checking your sign-in…",
  "A Vendor model ID on a change identifies the provider’s model discussed in its announcement. It does not identify Vendors Eye’s internal analysis model.",
  "Checkout availability could not be checked. Refresh or contact support.",
  "Checkout is temporarily unavailable.",
  "Checking secure checkout availability…",
  "Checking your account. Please try again in a moment.",
  "Preparing checkout…",
  "New here? Create an account and workspace first; your plan choice will carry through to checkout.",
  "Sending inquiry…",
  "Send inquiry",
  "We’ll reply by email. No purchase is created.",
  "We use these details to respond to your request. Read our Privacy policy.",
  "Inquiry received. Our team will follow up by email.",
  "We couldn’t send your inquiry. Please try again or email contact@vendorseye.com.",
  "Sending message…",
  "Send message",
  "Your message will be sent securely to the Vendors Eye operator. Your email address is used to reply.",
  "Message sent. Our team will follow up by email.",
  "We couldn’t send your message. Please try again or email contact@vendorseye.com.",
];

function publicHtmlPath(route) {
  return path.join(publicRoot, route === "/" ? "index.html" : `${route.slice(1)}/index.html`);
}

async function collectSourceStrings() {
  const text = new Set(runtimeCopy);
  const attributes = new Set(runtimeCopy);
  const metadata = {};

  for (const [route, page] of Object.entries(publicPages)) {
    const html = await readFile(publicHtmlPath(route), "utf8");
    const dom = new JSDOM(html);
    const { document, NodeFilter } = dom.window;
    const root = document.querySelector("#root");
    if (!root) throw new Error(`Missing prerendered public content for ${route}`);

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue?.trim();
      if (value) text.add(value);
    }

    root.querySelectorAll("*").forEach((element) => {
      for (const name of ["aria-label", "title", "placeholder", "alt"]) {
        const value = element.getAttribute(name)?.trim();
        if (value) attributes.add(value);
      }
    });

    metadata[route] = {
      title: page.title,
      description: page.description,
      ogImageAlt: document.querySelector('meta[property="og:image:alt"]')?.content ?? "",
      twitterImageAlt: document.querySelector('meta[name="twitter:image:alt"]')?.content ?? "",
    };
    dom.window.close();
  }

  const entries = [...new Set([...text, ...attributes])].map((source, id) => ({ id, source }));
  const metadataEntries = Object.entries(metadata).flatMap(([route, page]) =>
    Object.entries(page).map(([field, source]) => ({
      id: `meta:${route}:${field}`,
      source,
    })),
  );
  return {
    entries: [...entries, ...metadataEntries],
    metadata,
  };
}

function parseJson(content, locale) {
  const clean = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (error) {
    throw new Error(`OpenAI returned invalid JSON for ${locale.code}: ${error.message}`);
  }
  if (!Array.isArray(parsed.translations)) {
    throw new Error(`OpenAI response for ${locale.code} omitted translations`);
  }
  return parsed.translations;
}

async function translateChunk(client, locale, chunk, attempt = 1) {
  try {
    const response = await client.chat.completions.create({
      model: "gpt-5.6-terra",
      max_completion_tokens: 8192,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: [
            `Translate public SaaS website copy into ${locale.variant}.`,
            "Return exactly one JSON object with a translations array. Each item must preserve its input id and contain a translation field.",
            "Translate naturally and consistently for native readers; use polite, professional address and the appropriate grammar.",
            "Preserve every product/provider name, email address, URL, markup-like placeholder, number, plan entitlement, date, and legal meaning.",
            "Keep all prices explicitly in US dollars; include USD when the source states US dollars. Never convert currencies.",
            "These are unreviewed drafts. Do not add, remove, soften, or reinterpret policy terms, refund limits, privacy rights, or billing conditions.",
            "For each entry, translate the source as a standalone visible string. Do not add quotation marks.",
          ].join(" "),
        },
        {
          role: "user",
          content: JSON.stringify({
            locale: locale.code,
            entries: chunk.map(({ id, source }) => ({ id, source })),
          }),
        },
      ],
    });
    const result = parseJson(response.choices[0]?.message?.content ?? "", locale);
    const expected = new Map(chunk.map(({ id }) => [id, true]));
    if (result.length !== chunk.length) throw new Error(`Expected ${chunk.length} translations, got ${result.length}`);
    for (const entry of result) {
      if (!expected.has(entry.id) || typeof entry.translation !== "string" || !entry.translation.trim()) {
        throw new Error("A translated item was missing its id or translation");
      }
      expected.delete(entry.id);
    }
    if (expected.size) throw new Error(`OpenAI omitted ${expected.size} translation ids`);
    return result;
  } catch (error) {
    if (attempt >= 4) throw error;
    await new Promise((resolve) => setTimeout(resolve, 750 * (2 ** (attempt - 1))));
    return translateChunk(client, locale, chunk, attempt + 1);
  }
}

async function translateLocale(client, locale, source) {
  const translated = new Map();
  const batchSize = 70;
  for (let start = 0; start < source.entries.length; start += batchSize) {
    const chunk = source.entries.slice(start, start + batchSize);
    const result = await translateChunk(client, locale, chunk);
    for (const item of result) translated.set(item.id, item.translation.trim());
    console.log(`${locale.code}: translated ${Math.min(start + chunk.length, source.entries.length)}/${source.entries.length}`);
  }

  const text = {};
  const attributes = {};
  for (const sourceText of runtimeCopy) {
    const id = source.entries.find((entry) => entry.source === sourceText)?.id;
    if (id !== undefined) text[sourceText] = translated.get(id);
  }

  const allHtml = await Promise.all(Object.keys(publicPages).map(async (route) => {
    const dom = new JSDOM(await readFile(publicHtmlPath(route), "utf8"));
    const { document, NodeFilter } = dom.window;
    const root = document.querySelector("#root");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const texts = new Set();
    let node;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue?.trim();
      if (value) texts.add(value);
    }
    root.querySelectorAll("*").forEach((element) => {
      for (const name of ["aria-label", "title", "placeholder", "alt"]) {
        const value = element.getAttribute(name)?.trim();
        if (value) attributes[value] = translated.get(source.entries.find((entry) => entry.source === value)?.id) ?? value;
      }
    });
    for (const value of texts) {
      const entry = source.entries.find((candidate) => candidate.source === value);
      if (entry) text[value] = translated.get(entry.id) ?? value;
    }
    dom.window.close();
  }));
  void allHtml;

  const metadata = {};
  for (const route of Object.keys(source.metadata)) {
    metadata[route] = {};
    for (const field of Object.keys(source.metadata[route])) {
      metadata[route][field] = translated.get(`meta:${route}:${field}`) ?? source.metadata[route][field];
    }
  }
  const catalog = {
    locale: locale.code,
    status: "draft_machine_translated_unreviewed",
    sourceLocale: "en",
    text,
    attributes,
    metadata,
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(path.join(outputRoot, `${locale.code}.json`), `${JSON.stringify(catalog, null, 2)}\n`);
}

if (!process.env.AI_INTEGRATIONS_OPENAI_BASE_URL || !process.env.AI_INTEGRATIONS_OPENAI_API_KEY) {
  throw new Error("OpenAI AI Integration environment is unavailable; translation was not started.");
}
const source = await collectSourceStrings();
const client = new OpenAI({
  apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY,
  baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL,
});
for (const locale of locales) await translateLocale(client, locale, source);
console.log(`Wrote three unreviewed locale drafts from ${source.entries.length} source strings.`);
