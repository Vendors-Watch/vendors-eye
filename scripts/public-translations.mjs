const localizedPublicRoutes = new Set([
  "/",
  "/pricing",
  "/help",
  "/contact",
  "/privacy",
  "/terms",
  "/refunds",
]);

export function addUsdCurrencyCode(value) {
  return String(value)
    .replace(/\$([0-9]+)(?:\s*USD)?/g, "$1 USD")
    .replace(/\b([0-9]+)\s*\$US\b/gi, "$1 USD");
}

export function localizedPublicPath(pathname, locale) {
  const match = pathname.match(/^\/(fr|es|de)(?=\/|$)/);
  const routePath = match ? pathname.slice(match[0].length) || "/" : pathname || "/";
  const normalized = routePath.startsWith("/") ? routePath : `/${routePath}`;
  return locale === "en" ? normalized : `/${locale}${normalized === "/" ? "/" : normalized}`;
}

function translateAttribute(element, name, catalog) {
  const value = element.getAttribute(name);
  const translation = value ? catalog.attributes[value.trim()] : undefined;
  if (translation) {
    const start = value.indexOf(value.trim());
    element.setAttribute(name, `${value.slice(0, start)}${translation}${value.slice(start + value.trim().length)}`);
  }
}

function translateHref(element, locale) {
  if (element.tagName !== "A") return;
  const href = element.getAttribute("href");
  if (!href?.startsWith(`/${locale}`)) return;

  const url = new URL(href, "https://locale-preview.invalid");
  const pathMatch = url.pathname.match(/^\/(fr|es|de)(?=\/|$)/);
  if (!pathMatch) return;
  const routePath = url.pathname.slice(pathMatch[0].length) || "/";
  if (localizedPublicRoutes.has(routePath)) return;

  element.setAttribute("href", `${routePath}${url.search}${url.hash}`);
  element.setAttribute("data-locale-escape", "true");
}

function translateTextNode(textNode, catalog, translatedNodes) {
  const value = textNode.nodeValue ?? "";
  if (translatedNodes?.get(textNode) === value) return;
  const trimmed = value.trim();
  const translation = trimmed ? catalog.text[trimmed] : undefined;
  if (!translation) return;

  const start = value.indexOf(trimmed);
  const localized = addUsdCurrencyCode(translation);
  const localizedValue = localized === trimmed
    ? value
    : `${value.slice(0, start)}${localized}${value.slice(start + trimmed.length)}`;
  translatedNodes?.set(textNode, localizedValue);
  if (localizedValue !== value) textNode.nodeValue = localizedValue;
}

export function translatePublicDom(root, catalog, locale, translatedNodes) {
  if (root.nodeType === 3) {
    translateTextNode(root, catalog, translatedNodes);
    return;
  }
  const document = root.ownerDocument ?? root;
  const nodeFilter = document.defaultView?.NodeFilter ?? globalThis.NodeFilter;
  if (!nodeFilter) throw new Error("Public translation requires a DOM NodeFilter implementation");

  const walker = document.createTreeWalker(root, nodeFilter.SHOW_TEXT);
  let textNode;
  while ((textNode = walker.nextNode())) {
    translateTextNode(textNode, catalog, translatedNodes);
  }

  if (root.nodeType === 1) {
    for (const name of ["aria-label", "title", "placeholder", "alt"]) translateAttribute(root, name, catalog);
    translateHref(root, locale);
  }
  root.querySelectorAll?.("*").forEach((element) => {
    for (const name of ["aria-label", "title", "placeholder", "alt"]) translateAttribute(element, name, catalog);
    translateHref(element, locale);
  });
}

export function translatePublicAttribute(element, catalog, locale, name) {
  if (name === "href") {
    translateHref(element, locale);
    return;
  }
  if (["aria-label", "title", "placeholder", "alt"].includes(name)) {
    translateAttribute(element, name, catalog);
  }
}

export function translatePublicHtml(html, catalog, locale, document) {
  const fragment = document.createElement("template");
  fragment.innerHTML = html;
  translatePublicDom(fragment.content, catalog, locale);
  return fragment.innerHTML;
}
