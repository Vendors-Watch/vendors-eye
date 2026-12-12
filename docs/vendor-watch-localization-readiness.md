# Vendors Eye localization readiness

**Status:** assessment and proposed plan only. No translations, language selector, localization framework, or product behavior changes are included.

## Recommendation

Prepare English, French, Spanish, and German as the initial supported languages, but ship them in reviewed stages rather than translating every surface at once. Keep English as the default and fallback. Do not add regional variants or additional languages until customer, usage, or sales evidence supports them.

The first release should cover the public discovery and conversion path, account access and setup, core workspace review flows, and the messages needed to use those flows. A language is not ready to launch merely because the main page is translated: its checkout, safety caveats, date/number presentation, emails, and linked policy content must meet the relevant acceptance checks below.

## Current surface inventory

| Surface | Current state and notable gaps | Priority |
| --- | --- | --- |
| Public landing page, header, footer, navigation, metadata | English copy in the landing page and `PublicSiteHeader.tsx` / `PublicSiteFooter.tsx`. `scripts/public-site.mjs` defines English title, description, canonical and social metadata for public pages. No locale routes or alternate-language metadata were found. | 1 |
| Pricing, contact, enterprise inquiry | `PublicCommercialPages.tsx` contains English copy and USD values written as strings (`$19`, `$199`, `$39`, `$399`). Billing intervals, plan descriptions, inquiry forms, price/legal notes, and the enterprise-offer PDF need coordinated treatment. Prices currently state US dollars. | 1 |
| Public help and policy pages | Help content is English in `HelpCenterPage.tsx`; Privacy, Terms, and Refund pages are in `PublicCommercialPages.tsx`. Legal dates and content are static. Policy text is high-risk and needs jurisdiction-aware fluent/legal review, not machine-only translation. | 1 for launch path; legal approval is a release gate |
| Signup, sign-in, verification, password reset, invitations | English strings and fallback errors in `PasswordAuthPages.tsx` and `WorkspaceFlow.tsx`; verification/reset/invitation emails are English. Google’s hosted authentication screens are external and require a separate locale behavior check. | 2 |
| Checkout and subscription management | `CheckoutStartPage.tsx`, `CheckoutPage.tsx`, pricing actions, and billing/settings copy are English. Paddle overlay locale is explicitly set to `en`. Pricing is USD; Paddle shows the final payable total/taxes. Do not imply that choosing a UI language changes billing currency or tax jurisdiction. Verify Paddle-supported checkout locales and merchant-of-record behavior before promising a localized checkout. | 1–2; conversion-critical |
| First workspace and onboarding | `App.tsx` onboarding, workspace creation/invitation flows, profile conflict messages, and setup guidance are English. Provider names and stored organization/profile values are user/provider data, not translation strings. | 2 |
| Authenticated product | Navigation, overview, change history/detail, provider status, services, feedback, notifications, Slack integration, workspace admin, and operator tools are English throughout `App.tsx` and the component tree. Risk caveats, statuses, review actions, and errors are especially important. | 3; prioritize core review before admin/operator |
| Product updates | `ProductUpdatesPage.tsx` is an additional customer-facing surface. Its date display uses the browser default locale, unlike several other app surfaces. It needs an explicit decision whether each update is authored separately per language or shown in English until reviewed. | 3 |
| Transactional and notification emails | `vendor-watch-transactional-email-templates.ts` uses `<html lang="en">`; callers provide English verification, reset, invitation, setup-reminder, and access-request text. `vendor-watch-email-templates.ts` produces English urgent-alert and weekly-digest HTML and plain text. Digest dates use `en-US` and a workspace timezone. The shared notification address makes recipient-language choice unresolved for team digests. | 2 for account-critical emails; 4 for alerts/digests |
| Formatting and locale state | No user language/locale preference or translation catalog was found in the reviewed application/API paths. `App.tsx` formats dates with `Intl.DateTimeFormat('en', ...)` and has hand-built relative dates. Other places use the runtime locale (`undefined`), including billing dates and audit timestamps; platform directories use `en`/`en-US`; emails use `en-US`. Pricing is hard-coded USD. | Cross-cutting prerequisite |
| Provider evidence and analysis | Source titles, excerpts, before/after evidence, model IDs, links, and provider-supplied terms are presented in the product and emails. Collection requests explicitly prefer `en-US` in `vendor-watch-collector.ts`, preserving a stable English source baseline. Analysis and recommendations are explanatory content, but can affect operational risk decisions. | Keep evidence immutable; localize with traceable separation |

### Surface boundary

Treat interface instructions, navigation, status labels, help, policy text, and explanatory analysis as localizable content. Treat provider-authored titles, quotes, code examples, model identifiers, source URLs, and captured before/after evidence as original evidence: do not silently replace them with translated text. Organization names, workspace names, user-entered feedback, service names, and other customer data must remain unchanged.

The captured evidence is currently intentionally normalized from English-language provider documentation. Keep that collection behavior stable during UI localization; do not vary fetch language by a viewer’s locale, because it could create different source captures and false changes. If translated evidence is later offered, make it an optional, visibly labeled aid next to the original, retain the source link and original text, and record the translation provenance. Translation must never alter the evidence used for fingerprints, scoring, audit, or review.

## Proposed language and locale behavior

1. **Supported language tags:** start with `en`, `fr`, `es`, and `de`. Use language names displayed in their own language in the selector. Defer country-specific variants until pricing, legal, support, or audience evidence requires them.
2. **Selection precedence:** an explicit signed-in account preference wins; otherwise use an explicit language choice retained in a first-party preference cookie; otherwise suggest a match from `Accept-Language`; otherwise use English. Map supported regional tags to the supported base language (for example, `fr-CA` to `fr`). Never infer language from IP location.
3. **Suggestion, not forced redirect:** on a first visit, offer a small dismissible suggestion when the browser’s preferred language is supported. Do not redirect a visitor away from an English URL without consent. Keep the manual selector available on public and authenticated pages.
4. **Persistence and URL:** save a signed-in person’s preference to their account, not to a workspace, because language is personal while workspaces are shared. Before sign-in, retain an explicit choice in a first-party cookie and carry it through signup, verification, invitation, and checkout return links. Use stable locale-prefixed URLs for localized public pages (`/fr/...`, `/es/...`, `/de/...`) with English’s existing URLs retained as the default; preserve the selected locale when navigating through account flows. Avoid storing a browser-detected suggestion as if it were a user choice.
5. **Public discoverability:** provide translated page titles/descriptions, canonical URLs, and `hreflang` alternate links for reviewed public pages. Keep each language’s URL stable and do not index pages that are merely English fallback under a translated URL.
6. **Formatting:** pass the resolved locale explicitly to `Intl.DateTimeFormat`, `Intl.NumberFormat`, and plural-aware messages; do not rely on the visitor’s device default. Preserve existing timezone semantics: a timestamp uses the viewer’s chosen locale and the relevant user/workspace timezone; a provider date-only value remains a calendar date and must not shift across timezones. Localize relative time and plural forms rather than retaining hand-built English strings.
7. **Currency:** continue to state USD wherever the current catalog is USD. Format amounts from numeric amount + ISO currency code rather than hand-built `$` strings. A locale change alone must not convert currency. If localized prices or currencies are introduced later, require approved market-specific price data and confirm final price/tax presentation with Paddle before launch.
8. **Emails:** use the recipient’s saved language for verification, reset, and invitation mail. For shared workspace digests and urgent alerts, decide and document whether the workspace administrator selects one delivery language or each recipient gets a separate message. Until recipient-level delivery exists, a single shared inbox cannot reliably follow each teammate’s account preference; English fallback or an explicit workspace setting is safer than guessing.

## Architecture recommendation

- Use one maintained catalog strategy shared by the React client and Node email/API rendering. A React-compatible i18n library with ICU-style plural/select formatting is appropriate; keep language resources separated by namespaces (public, auth, app, billing, help, email, legal) and keep English as the source catalog.
- Resolve locale once at the application boundary and make it available to client rendering, server-rendered public metadata, and email generation. Avoid implicit global locale changes; pass locale into formatters and email render functions.
- Extract visible copy into stable message keys rather than building sentences by concatenating translated fragments. Use ICU plural/select patterns for counts, dates, and grammar. Keep status/API codes language-neutral where practical and translate user-facing messages at the presentation boundary.
- Track catalog completeness and translation review state in the delivery process. A missing non-English key should be visible in development/CI and should not silently present English copy as if the page were fully localized.
- Do not translate arbitrary provider or customer strings as part of UI rendering. For any optional AI-assisted translation of analysis, preserve the original, mark the translation as such, retain provenance, and allow review. Machine assistance may prepare low-risk UI/help drafts, but a fluent reviewer must approve all customer-visible language.

## Review policy

- **Risk and analysis:** fluent product/domain reviewer checks severity, confidence, uncertainty, recommendations, model/version scope, dates, and the distinction between evidence and inference. Review scenarios with high-impact changes, missing/failed analysis, and localized email rendering. Do not machine-publish risk recommendations.
- **Billing and checkout:** fluent billing reviewer checks plan entitlements, cadence, renewal/cancellation wording, USD labels, tax statements, Paddle handoff, pending checkout behavior, and any locale the Paddle UI can actually support. Legal/finance owner approves market-specific price or currency claims.
- **Legal and privacy:** qualified legal reviewer approves each translated privacy, terms, refund, cookie/consent, and jurisdiction-specific statement before it is published. Identify the controlling language/version and make clear whether a translation is informational or legally controlling; do not infer legal equivalence from machine translation.
- **Accessibility and layout:** fluent reviewer checks text expansion, keyboard labels, screen-reader names, date/time ambiguity, long German strings, and mobile email layout.

## Phased rollout and acceptance checks

### Phase 0 — foundation and scope lock

**Boundary:** no translation of all product copy yet. Agree language tags, locale precedence, account-vs-workspace preference ownership, public URL approach, supported Paddle checkout languages, the shared-email language policy, and legal review owners.

**Accept when:**
- Product, engineering, support, billing, and legal owners approve the decisions above.
- A complete route/template inventory and string-ownership rules are agreed, including what remains original provider/customer content.
- French, Spanish, and German fluent reviewers and legal review capacity are identified.
- English behavior remains the baseline and current URLs remain reachable.

### Phase 1 — public discovery and purchase

**Scope:** landing page, global header/footer, pricing and comparison, public help, contact/enterprise inquiry, public SEO/social metadata, public cookie-consent controls, and policy pages after legal review. Include the language chooser/suggestion and locale URLs. Keep the enterprise PDF English until separately reviewed and replaced.

**Accept when:**
- All four languages have complete, fluent-reviewed content for every in-scope public route, including accessible labels, error/success states, title/description/social metadata, and links.
- Localized URLs return matching language, correct canonical/alternate metadata, and no untranslated fallback indexed as a translation.
- Browser suggestion is dismissible, manual choice works, and URL/cookie precedence behaves as specified without a forced redirect.
- USD is explicit and consistent; localized copy does not imply currency conversion. Paddle’s final total and taxes remain authoritative.
- Forms, analytics-consent settings, navigation, responsive layouts, and signup/pricing links still work in each language.
- Privacy, Terms, Refunds, and consent wording have documented legal sign-off for each published translation.

### Phase 2 — account access and workspace onboarding

**Scope:** signup/sign-in, Google-auth handoff check, verification and password reset pages/emails, invitations, workspace creation/switching, and first-run onboarding.

**Accept when:**
- Language selection survives signup, email verification, invitation acceptance, sign-in, password reset, checkout return, and workspace switching.
- Account preference is saved per user and takes precedence over browser preference; another user sharing a workspace does not inherit it.
- Email subject, preheader, HTML, plain-text, buttons, and `lang` metadata match the selected supported language.
- Authentication and authorization behavior, token links, error states, and security warnings are unchanged except for approved wording.

### Phase 3 — core authenticated review experience

**Scope:** workspace navigation, overview, change list/detail, source/evidence display, provider status, services and impact assessment, decision/review states, notifications, and core settings.

**Accept when:**
- Each supported language covers primary flows and all empty/loading/error/success states, not just the happy path.
- Original provider evidence, source titles, model identifiers, code examples, URLs, and customer-entered values remain intact and distinguishable from localized explanation.
- Localized analysis does not overstate certainty or change recommendations, scope, affected versions, dates, or risk meaning; risk review is signed off.
- Counts, percentages, confidence/impact scores, timestamps, effective dates, and relative-time strings use the intended locale and timezone, while date-only evidence remains stable.
- Keyboard navigation, accessible names, text expansion, and mobile layouts pass in all four languages.

### Phase 4 — recurring notification and operational surfaces

**Scope:** urgent alerts, weekly digests, Slack-facing notification copy where applicable, product updates, advanced workspace administration, and platform/operator-only surfaces if these users need them.

**Accept when:**
- The delivery-language rule for workspace notifications is implemented and tested, including workspace timezone and each supported locale.
- HTML and plain-text versions agree; subject/preheader, plural counts, formatted dates, links, and evidence labels are correct.
- Risk caveats, uncertainty, recommendations, recipient configuration, retry behavior, and original evidence links survive localization.
- Operator-only material is either explicitly kept English with a reason or included in the approved scope; there are no mixed-language user-facing flows in a claimed localized experience.

### Phase 5 — additional languages or regional variants

Add a language/region only when support demand, qualified pipeline, customer geography, or usage supports the ongoing translation and review cost. Repeat the legal, billing, evidence, email, and quality gates rather than translating catalogs mechanically.

## Cross-phase release checks and risks

- Maintain a route and message-key inventory with ownership, translation status, and reviewer sign-off; fail CI for missing required keys and invalid locale resources.
- Test locale precedence, unsupported browser locales, explicit choice persistence, user/workspace isolation, deep links, refresh, SSR/hydration consistency, and English fallback.
- Run representative date/number/plural tests (including date-only boundaries, timezone changes, percentages, long counts, and currency formatting) for all four languages.
- Review translated screenshots at mobile and desktop widths and exercise forms, auth callbacks, Paddle handoff, and email HTML/plain-text output.
- Keep providers’ collection locale and normalization stable. Localization is display-only unless a separate data-quality decision explicitly approves a change.
- Main risks are incorrect risk/legal meaning, mismatch between email language and shared recipients, stale localized pricing/plan entitlements, unsupported Paddle UI language, search-index duplication, layout expansion, untranslated server/API errors, and false claims caused by translating provider evidence.

## Approval requested

Approve or amend the language/persistence and URL recommendations, the order and boundaries of the phases, and the proposed owners for risk, billing, and legal review. Implementation and translation should begin only after those decisions are accepted.
