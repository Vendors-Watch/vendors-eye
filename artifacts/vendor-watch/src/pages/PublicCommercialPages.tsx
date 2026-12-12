import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import { ArrowRight, Check, ChevronRight, FileCheck2, ShieldCheck } from 'lucide-react';
import { getGetPaddleCheckoutConfigQueryKey, useGetPaddleCheckoutConfig, useSubmitContactMessage, useSubmitEnterpriseInquiry } from '@workspace/api-client-react';
import type { ContactMessageInput, EnterpriseInquiryInput } from '@workspace/api-client-react';
import { PublicSiteHeader } from '@/components/PublicSiteHeader';
import { useAuth } from '@/lib/auth-context';
import { openAnalyticsPreferences } from '@/lib/google-tag-manager';
import { publicPages, metadataHtml } from '../../../../scripts/public-site.mjs';
export { isPublicPricingEnabled } from '../../../../scripts/public-site.mjs';
import { isPublicPricingEnabled } from '../../../../scripts/public-site.mjs';
import { PublicSiteFooter } from '@/components/PublicSiteFooter';

const contactEmail = 'contact@vendorseye.com';
type BillingCadence = 'monthly' | 'yearly';
const paidPlanPrices = {
  pro: { monthly: '$19', yearly: '$199' },
  team: { monthly: '$39', yearly: '$399' },
} as const;
// The server reports purchase readiness; showing prices never enables billing.
const enterpriseSheetUrl = `${import.meta.env.BASE_URL}documents/vendors-eye-enterprise-offer.pdf`;

export function usePageMeta(title: string, description: string) {
  useEffect(() => {
    const base = import.meta.env.BASE_URL.replace(/\/$/, '');
    const pathname = window.location.pathname.slice(base.length).replace(/\/$/, '') || '/';
    const page = publicPages[pathname];
    const previousSocial = Array.from(document.head.querySelectorAll(
      'meta[property^="og:"], meta[name^="twitter:"], link[rel="canonical"], link[rel="alternate"][hreflang]',
    ));
    const inserted: Element[] = [];
    if (page) {
      const container = document.createElement('template');
      container.innerHTML = metadataHtml(page, pathname);
      previousSocial.forEach((element) => element.remove());
      container.content.querySelectorAll(
        'meta[property^="og:"], meta[name^="twitter:"], link[rel="canonical"], link[rel="alternate"][hreflang]',
      ).forEach((element) => {
        document.head.appendChild(element);
        inserted.push(element);
      });
    }
    const previousTitle = document.title;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    const previousDescription = meta?.content;
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'description';
      document.head.appendChild(meta);
    }
    document.title = page?.title ?? title;
    meta.content = page?.description ?? description;
    return () => {
      inserted.forEach((element) => element.remove());
      previousSocial.forEach((element) => document.head.appendChild(element));
      document.title = previousTitle;
      if (meta && previousDescription !== undefined) meta.content = previousDescription;
    };
  }, [title, description]);
}

export function PageShell({ children, active }: { children: ReactNode; active?: string }) {
  return <div className="public-pages"><PublicSiteHeader active={active} isLandingPage={false} showPricing={isPublicPricingEnabled} />{children}<PublicSiteFooter /></div>;
}

function PlanCadenceOptions({
  plan,
  cadence,
  onChange,
}: {
  plan: 'pro' | 'team';
  cadence: BillingCadence;
  onChange: (cadence: BillingCadence) => void;
}) {
  return (
    <fieldset className="plan-billing-options">
      <legend>Choose billing frequency</legend>
      {(['monthly', 'yearly'] as const).map((option) => (
        <label
          className={`plan-billing-option${cadence === option ? ' is-selected' : ''}`}
          key={option}
        >
          <input
            type="radio"
            name={`pricing-billing-cadence-${plan}`}
            value={option}
            checked={cadence === option}
            onChange={() => onChange(option)}
            data-testid={`radio-pricing-${plan}-${option}`}
          />
          <span className="plan-billing-option-copy">
            <span className="plan-billing-option-price">
              <strong>{paidPlanPrices[plan][option]}</strong>
              <span>/ {option === 'monthly' ? 'month' : 'year'}</span>
            </span>
            <small>{option === 'monthly' ? 'Billed and renews monthly' : 'Billed and renews yearly'}</small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function PlanAction({
  plan,
  label,
  testId,
  cadence,
}: {
  plan: 'pro' | 'team';
  label: string;
  testId: string;
  cadence: BillingCadence;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { isLoaded, isSignedIn } = useAuth();
  const [, navigate] = useLocation();
  const checkoutConfig = useGetPaddleCheckoutConfig({
    query: { queryKey: getGetPaddleCheckoutConfigQueryKey(), enabled: !import.meta.env.SSR, retry: false, staleTime: 30_000 },
  });
  const checkoutStartUrl = `/checkout/start?plan=${plan}&cadence=${cadence}`;

  if (!checkoutConfig.data?.enabled) {
    return <>
      <button type="button" className="commercial-button commercial-button-dark" disabled
        aria-describedby={`${testId}-availability`} data-testid={testId}>
        {label}
      </button>
      <small className="plan-footnote" id={`${testId}-availability`}>
        {checkoutConfig.isError
          ? 'Checkout availability could not be checked. Refresh or contact support.'
          : checkoutConfig.data ? 'Checkout is temporarily unavailable.' : 'Checking secure checkout availability…'}
      </small>
    </>;
  }

  const startCheckout = () => {
    if (pending) return;
    setError(null);
    if (!isLoaded) {
      setError('Checking your account. Please try again in a moment.');
      return;
    }
    setPending(true);
    navigate(isSignedIn
      ? checkoutStartUrl
      : `/sign-up?returnTo=${encodeURIComponent(checkoutStartUrl)}`);
  };

  return (
    <>
      <button
        type="button"
        className="commercial-button commercial-button-dark"
        onClick={startCheckout}
        disabled={pending}
        aria-describedby={error ? `${testId}-error` : undefined}
        data-testid={testId}
      >
        {pending ? 'Preparing checkout…' : `${label} · ${cadence}`}<ArrowRight size={15} />
      </button>
      <small className="plan-footnote">New here? Create an account and workspace first; your plan choice will carry through to checkout.</small>
      {error && <small className="plan-footnote" id={`${testId}-error`} role="alert">{error} <Link href={`/sign-in?returnTo=${encodeURIComponent(checkoutStartUrl)}`}>Sign in</Link></small>}
    </>
  );
}

function EnterpriseForm() {
  const inquiry = useSubmitEnterpriseInquiry();
  const [submitted, setSubmitted] = useState(false);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(false);
    const form = event.currentTarget;
    const data = new FormData(form);
    const payload: EnterpriseInquiryInput = {
      name: String(data.get('name') ?? '').trim(),
      email: String(data.get('email') ?? '').trim(),
      organization: String(data.get('organization') ?? '').trim(),
      teamSize: String(data.get('teamSize') ?? '1-10') as EnterpriseInquiryInput['teamSize'],
      providerInterests: String(data.get('providerInterests') ?? '').trim(),
      timeline: String(data.get('timeline') ?? '').trim(),
      requirements: String(data.get('requirements') ?? '').trim(),
      website: String(data.get('website') ?? '').trim(),
    };
    inquiry.mutate({ data: payload }, {
      onSuccess: () => {
        form.reset();
        setSubmitted(true);
      },
      onError: () => setSubmitted(false),
    });
  };

  return (
    <form className="enterprise-form" onSubmit={handleSubmit} data-testid="form-enterprise-inquiry">
      <div className="enterprise-form-heading">
        <span className="commercial-kicker">A conversation, not a commitment</span>
        <h3>Tell us what your team needs.</h3>
        <p>We’ll use these details to understand your organization’s provider coverage and workflow.</p>
      </div>
      <div className="enterprise-fields">
        <label className="enterprise-honeypot" aria-hidden="true">Website<input name="website" tabIndex={-1} autoComplete="off" /></label>
        <label>Name<input name="name" autoComplete="name" required maxLength={120} data-testid="input-enterprise-name" /></label>
        <label>Work email<input name="email" type="email" autoComplete="email" required maxLength={320} data-testid="input-enterprise-email" /></label>
        <label>Organization<input name="organization" autoComplete="organization" required maxLength={180} data-testid="input-enterprise-organization" /></label>
        <label>Team size<select name="teamSize" defaultValue="11-50" data-testid="select-enterprise-team-size"><option value="1-10">1–10</option><option value="11-50">11–50</option><option value="51-200">51–200</option><option value="201-500">201–500</option><option value="500+">500+</option></select></label>
        <label>Provider interests <span className="field-optional">optional</span><input name="providerInterests" maxLength={500} placeholder="OpenAI, Anthropic, Azure OpenAI…" data-testid="input-enterprise-providers" /></label>
        <label>Target timeline <span className="field-optional">optional</span><select name="timeline" defaultValue="" data-testid="select-enterprise-timeline"><option value="">Choose a timeframe</option><option value="Within 30 days">Within 30 days</option><option value="1–3 months">1–3 months</option><option value="3–6 months">3–6 months</option><option value="Exploring">Exploring</option></select></label>
        <label className="enterprise-requirements">Requirements<textarea name="requirements" required minLength={20} maxLength={3000} rows={4} placeholder="What should we understand about your monitoring or review workflow?" data-testid="textarea-enterprise-requirements" /></label>
      </div>
      <div className="enterprise-submit-row">
        <button className="commercial-button commercial-button-dark" type="submit" disabled={inquiry.isPending} data-testid="button-enterprise-submit">{inquiry.isPending ? 'Sending inquiry…' : 'Send inquiry'}<ArrowRight size={15} /></button>
        <span>We’ll reply by email. No purchase is created.</span>
      </div>
      <p className="enterprise-privacy-note">We use these details to respond to your request. Read our <Link href="/privacy" data-testid="link-enterprise-privacy">Privacy policy</Link>.</p>
      {submitted && <p className="enterprise-feedback enterprise-success" role="status" data-testid="status-enterprise-success"><Check size={16} /> Inquiry received. Our team will follow up by email.</p>}
      {inquiry.isError && <p className="enterprise-feedback enterprise-error" role="alert" data-testid="status-enterprise-error">We couldn’t send your inquiry. Please try again or email <a href={`mailto:${contactEmail}`} data-testid="link-enterprise-error-contact">{contactEmail}</a>.</p>}
    </form>
  );
}

export function ContactPage() {
  usePageMeta('Contact | Vendors Eye', 'Contact the Vendors Eye team about the product, support, partnerships, or your account.');
  const contact = useSubmitContactMessage();
  const [submitted, setSubmitted] = useState(false);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(false);
    const form = event.currentTarget;
    const data = new FormData(form);
    const payload: ContactMessageInput = {
      name: String(data.get('name') ?? '').trim(),
      email: String(data.get('email') ?? '').trim(),
      subject: String(data.get('subject') ?? '').trim(),
      message: String(data.get('message') ?? '').trim(),
      website: String(data.get('website') ?? '').trim(),
    };
    contact.mutate({ data: payload }, {
      onSuccess: () => {
        form.reset();
        setSubmitted(true);
      },
      onError: () => setSubmitted(false),
    });
  };

  return (
    <PageShell active="contact">
      <main className="legal-main">
        <section className="legal-hero">
          <div className="commercial-wrap">
            <div className="commercial-overline"><span /> VENDORS EYE / CONTACT</div>
            <div className="legal-title-row"><div><span className="commercial-kicker">PRODUCT, SUPPORT, OR GENERAL QUESTIONS</span><h1>How can we help?</h1></div></div>
            <p className="legal-intro">Send a message to our team. We’ll reply to the email address you provide.</p>
          </div>
        </section>
        <section className="commercial-wrap contact-form-wrap">
          <div className="legal-email"><span>DIRECT EMAIL</span><a href={`mailto:${contactEmail}`}>{contactEmail}</a></div>
          <form className="enterprise-form" onSubmit={handleSubmit} data-testid="form-contact-message">
            <div className="enterprise-form-heading">
              <span className="commercial-kicker">PRODUCT, SUPPORT, OR GENERAL QUESTIONS</span>
              <h3>Send us a message.</h3>
              <p>Your message will be sent securely to the Vendors Eye operator. Your email address is used to reply.</p>
            </div>
            <div className="enterprise-fields">
              <label className="enterprise-honeypot" aria-hidden="true">Website<input name="website" tabIndex={-1} autoComplete="off" /></label>
              <label>Name<input name="name" autoComplete="name" required maxLength={120} data-testid="input-contact-name" /></label>
              <label>Email<input name="email" type="email" autoComplete="email" required maxLength={320} data-testid="input-contact-email" /></label>
              <label className="enterprise-requirements">Subject<input name="subject" required maxLength={180} data-testid="input-contact-subject" /></label>
              <label className="enterprise-requirements">Message<textarea name="message" required minLength={10} maxLength={5000} rows={6} placeholder="Tell us how we can help…" data-testid="textarea-contact-message" /></label>
            </div>
            <div className="enterprise-submit-row">
              <button className="commercial-button commercial-button-dark" type="submit" disabled={contact.isPending} data-testid="button-contact-submit">
                {contact.isPending ? 'Sending message…' : 'Send message'}<ArrowRight size={15} />
              </button>
              <span>We’ll reply by email. No purchase is created.</span>
            </div>
            <p className="enterprise-privacy-note">We use these details to respond to your request. Read our <Link href="/privacy" data-testid="link-contact-privacy">Privacy policy</Link>.</p>
            {submitted && <p className="enterprise-feedback enterprise-success" role="status" data-testid="status-contact-success"><Check size={16} /> Message sent. Our team will follow up by email.</p>}
            {contact.isError && <p className="enterprise-feedback enterprise-error" role="alert" data-testid="status-contact-error">We couldn’t send your message. Please try again or email <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.</p>}
          </form>
        </section>
      </main>
    </PageShell>
  );
}

const planComparisonRows = [
  { feature: 'Workspaces', values: ['1', '1', 'Up to 2 dedicated workspaces', 'Custom'] },
  { feature: 'Monitored providers', values: ['Up to 2', 'All 5 currently supported providers', 'All 5 in each workspace (up to 10 provider-workspace slots)', 'Custom'] },
  { feature: 'Weekly email digest', values: ['Included', 'Included', 'Included per workspace', 'Custom'] },
  { feature: 'Urgent email alerts', values: ['Not included', 'Included', 'Included per workspace', 'Custom'] },
  { feature: 'Slack alerts', values: ['Not included', 'Included', 'Included per workspace', 'Custom'] },
  { feature: 'Visible change history', values: ['30 days', '90 days', '365 days', 'Agreed scope'] },
  { feature: 'AI analysis and recommendations', values: ['Evidence-backed analysis', 'Evidence-backed analysis', 'Evidence-backed analysis', 'Agreed scope'] },
  { feature: 'Review and roles', values: ['Shared review; admin/member roles', 'Shared review; admin/member roles', 'Separate review per workspace; admin/member roles', 'Agreed scope'] },
];

function PricingComparison() {
  const plans = [
    { name: 'Free Starter', price: 'Free' },
    { name: 'Pro', price: '$19 / month or $199 / year' },
    { name: 'Team', price: '$39 / month or $399 / year' },
    { name: 'Enterprise', price: 'Custom' },
  ];

  return (
    <section className="commercial-comparison" aria-labelledby="pricing-comparison-title">
      <div className="commercial-comparison-heading">
        <div>
          <span className="commercial-kicker">SIDE-BY-SIDE</span>
          <h2 id="pricing-comparison-title">Choose the room<br /><span>your team needs.</span></h2>
        </div>
        <p>Compare workspace capacity, alerts, and history before choosing a plan.</p>
      </div>
      <p className="comparison-scroll-hint">Scroll horizontally to compare all plans.</p>
      <div className="comparison-table-scroll" role="region" aria-label="Pricing plan comparison" tabIndex={0}>
        <table className="comparison-table">
          <thead>
            <tr>
              <th scope="col">Included</th>
              {plans.map((plan, index) => (
                <th scope="col" key={plan.name} className={index === 2 ? 'comparison-team-column' : undefined}>
                  <span>{plan.name}</span>
                  <small>{plan.price}</small>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {planComparisonRows.map((row) => (
              <tr key={row.feature}>
                <th scope="row">{row.feature}</th>
                {row.values.map((value, index) => (
                  <td key={`${row.feature}-${index}`} className={index === 2 ? 'comparison-team-column' : undefined}>{value}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="comparison-footnote">
        History means how far back changes are visible in the product; it does not mean older data is deleted.
        Advanced approval workflows and a complete workspace activity log are not included in these plans.
      </p>
    </section>
  );
}

export function PricingPage() {
  usePageMeta('Pricing | Vendors Eye', 'Compare Vendors Eye plans for engineering and risk teams, including monitored providers, workspace capacity, alerts, and history.');
  const [cadence, setCadence] = useState<BillingCadence>('monthly');
  return (
    <PageShell active="pricing">
      <main className="commercial-main">
        <section className="commercial-hero">
          <div className="commercial-hero-grid" aria-hidden="true" />
          <div className="commercial-wrap commercial-hero-inner">
            <div className="commercial-overline"><span /> PLANS FOR TEAMS / SIMPLE BY DESIGN</div>
            <h1>Know what changed.<br /><em>Know what it costs.</em></h1>
            <p>One shared price for the people who build with AI and the people who govern its risk. Evidence, exposure context, and team review belong in the same room.</p>
            <div className="commercial-principles"><span><ShieldCheck size={15} /> One price for engineering and risk</span><i /><span>Monthly or yearly billing</span><i /><span>Cancel anytime</span></div>
          </div>
          <div className="commercial-hero-side" aria-hidden="true"><span>OFFICIAL SOURCES</span><b /><span>YOUR EXPOSURE</span><b /><span>TEAM DECISION</span></div>
        </section>

        <section className="commercial-price-section" id="plans">
          <div className="commercial-wrap">
            <div className="commercial-section-heading">
              <div><span className="commercial-kicker">PLANS / BILLING OPTIONS</span><h2>Start with a signal.<br /><span>Scale with your team.</span></h2></div>
              <p>Pro includes one workspace. Team includes up to two dedicated workspaces. Choose monthly or yearly billing; each price renews at the interval shown.</p>
            </div>
            <div className="commercial-plan-grid">
              <article className="commercial-plan">
                <div className="commercial-plan-top"><span className="plan-index">01</span><span className="plan-status">START HERE</span></div>
                <h3>Free Starter</h3><p className="plan-description">A focused first workspace for teams beginning to monitor provider changes.</p>
                <div className="plan-price"><strong>Free</strong><span>to get started</span></div>
                <div className="plan-divider" />
                <ul>
                  <li><Check /> 1 workspace and up to 2 monitored providers</li>
                  <li><Check /> Evidence-backed analysis and recommendations</li>
                  <li><Check /> Weekly email digest</li>
                  <li><Check /> 30 days of visible change history</li>
                  <li><Check /> No urgent email alerts or Slack alerts</li>
                </ul>
                <Link href="/sign-up" className="commercial-button commercial-button-light" data-testid="link-pricing-free-signup">Create a free workspace <ArrowRight size={15} /></Link>
                <small className="plan-footnote">No payment details required to sign up.</small>
              </article>
              <article className="commercial-plan commercial-plan-featured">
                <div className="commercial-plan-top"><span className="plan-index">02</span><span className="plan-status">MOST POPULAR</span></div>
                <h3>Pro</h3><p className="plan-description">Full provider-change intelligence for one team operating in one workspace.</p>
                <PlanCadenceOptions plan="pro" cadence={cadence} onChange={setCadence} />
                <p className="plan-unit">Includes one workspace; choose Team for two dedicated workspaces.</p>
                <div className="plan-divider" />
                <ul>
                  <li><Check /> 1 workspace with all 5 currently supported providers</li>
                  <li><Check /> Evidence-backed analysis and recommendations</li>
                  <li><Check /> Weekly email digest and urgent email alerts</li>
                  <li><Check /> Customer-authorized Slack alerts</li>
                  <li><Check /> 90 days of visible change history</li>
                </ul>
                <PlanAction plan="pro" label="Choose Pro" testId="button-pricing-pro" cadence={cadence} />
              </article>
              <article className="commercial-plan">
                <div className="commercial-plan-top"><span className="plan-index">03</span><span className="plan-status">SHARED WORK</span></div>
                <h3>Team</h3><p className="plan-description">Give two dedicated teams, products, or environments their own signal space under one plan.</p>
                <PlanCadenceOptions plan="team" cadence={cadence} onChange={setCadence} />
                <p className="plan-unit">Includes up to 2 dedicated workspaces.</p>
                <div className="plan-divider" />
                <ul>
                  <li><Check /> Up to 2 workspaces, each with separate provider lists and exposure profiles</li>
                  <li><Check /> Separate review queues and alert settings</li>
                  <li><Check /> All 5 currently supported providers in each workspace</li>
                  <li><Check /> Weekly email digest, urgent email, and Slack alerts per workspace</li>
                  <li><Check /> 365 days of visible change history</li>
                </ul>
                <PlanAction plan="team" label="Choose Team" testId="button-pricing-team" cadence={cadence} />
              </article>
            </div>
            <PricingComparison />
            <div className="commercial-enterprise-band">
              <div className="enterprise-band-mark"><FileCheck2 size={19} /></div>
              <div><span className="commercial-kicker">FOR COMPLEX REQUIREMENTS</span><h3>Enterprise</h3><p>Need more than two workspaces or a tailored arrangement? Share your provider interests, team size, timeline, and requirements so we can discuss a suitable scope.</p><p><a href={enterpriseSheetUrl} download="vendors-eye-enterprise-offer.pdf" className="enterprise-band-link" data-testid="link-enterprise-offer-download">Download Enterprise offer sheet (PDF) <FileCheck2 size={14} /></a></p></div>
              <a href="#enterprise-inquiry" className="enterprise-band-link" data-testid="link-enterprise-inquiry">Start an inquiry <ChevronRight size={16} /></a>
            </div>
          </div>
        </section>

        <section className="commercial-enterprise-section" id="enterprise-inquiry">
          <div className="commercial-wrap commercial-enterprise-layout">
            <div className="commercial-enterprise-copy">
              <span className="commercial-kicker">04 / ENTERPRISE INQUIRY</span>
              <h2>Tell us where<br />the signal needs to go.</h2>
              <p>We’ll use your inquiry to understand your organization and determine whether Vendors Eye is a fit. Sending it does not create an order or subscription.</p>
              <div className="enterprise-assurance"><span><ShieldCheck size={16} /></span><div><strong>Handled as an inquiry</strong><p>Your details are used to respond to this request, not to start billing.</p></div></div>
            </div>
            <EnterpriseForm />
          </div>
        </section>
        <section className="commercial-note">
          <div className="commercial-wrap">
            <span className="note-marker">BILLING STATUS</span>
            <div>
              <p>Prices are in US dollars and renew at the selected interval until canceled. Secure checkout is handled by Paddle, our merchant of record. Any applicable taxes and the total payable are disclosed before you confirm payment. Enterprise inquiries do not create an order or subscription.</p>
              {import.meta.env.DEV && <p className="commercial-preview-note">Sandbox only: use Paddle test payment details. No live charge will be made.</p>}
            </div>
          <Link href="/contact" data-testid="link-pricing-billing-contact">Questions? Contact us <ArrowRight size={14} /></Link>
          </div>
        </section>
      </main>
    </PageShell>
  );
}

type LegalSection = { title: string; content: ReactNode };

function LegalPage({ title, label, intro, updated, active, sections }: { title: string; label: string; intro: string; updated: string; active: string; sections: LegalSection[] }) {
  usePageMeta(`${title} | Vendors Eye`, `${title} for Vendors Eye customers and website visitors.`);
  return (
    <PageShell active={active}>
      <main className="legal-main">
        <section className="legal-hero">
          <div className="commercial-wrap">
            <div className="commercial-overline"><span /> VENDORS EYE / LEGAL INFORMATION</div>
            <div className="legal-title-row"><div><span className="commercial-kicker">{label}</span><h1>{title}</h1></div><div className="legal-updated"><span>LAST UPDATED</span><strong>{updated}</strong></div></div>
            <p className="legal-intro">{intro}</p>
          </div>
        </section>
        <div className="commercial-wrap legal-layout">
           <aside className="legal-index"><span>ON THIS PAGE</span>{sections.map((section, index) => <a key={section.title} href={`#legal-section-${index}`} data-testid={`link-legal-index-${index}`}>{String(index + 1).padStart(2, '0')} <b>{section.title}</b></a>)}<Link className="legal-contact-link" href="/contact" data-testid="link-legal-contact">Contact Vendors Eye <ArrowRight size={13} /></Link></aside>
          <div className="legal-content">
            {sections.map((section, index) => <section className="legal-section" id={`legal-section-${index}`} key={section.title}><span className="legal-section-number">{String(index + 1).padStart(2, '0')}</span><div><h2>{section.title}</h2><div className="legal-copy">{section.content}</div></div></section>)}
            <div className="legal-email"><span>POLICY CONTACT</span><a href={`mailto:${contactEmail}`} data-testid="link-policy-email">{contactEmail}</a></div>
          </div>
        </div>
      </main>
    </PageShell>
  );
}

export function PrivacyPage() {
  return <LegalPage active="privacy" title="Privacy policy" label="HOW INFORMATION IS HANDLED" updated="November 10, 2026" intro="This policy describes how Vendors Eye handles information when you use our website, workspaces, monitoring, and support channels." sections={[
    { title: 'Information we handle', content: <><p>Depending on how you use Vendors Eye, the service may process:</p><ul><li>Account and workspace details, including workspace name, organization size or level, and sign-in identity details. If you choose email and password, we store your email address and a one-way password hash, not your plain-text password.</li><li>Your exposure profile, including environment, data types, traffic tier, and company name.</li><li>Monitored sources and provider changes, together with source evidence and change reviews, decisions, notes, and assigned review context.</li><li>Notification email addresses and notification preferences.</li><li>For customer-authorized Slack alerts: Slack identifiers, selected channel details, and encrypted credentials needed to deliver those alerts.</li><li>Contact form details: name, email address, subject, and message. Enterprise inquiries may also include organization, team size, provider interests, target timeline, and requirements.</li></ul><p>Vendors Eye does not collect or store full payment-card numbers or card security codes. Paddle acts as merchant of record for purchases through its secure checkout and processes payment information under its published GDPR and PCI DSS compliance program. Paddle may securely share buyer details such as name, email address, country, and transaction or subscription status with Vendors Eye for software fulfilment and customer support. See <a href="https://www.paddle.com/legal/privacy" target="_blank" rel="noreferrer" data-testid="link-privacy-paddle-policy">Paddle’s privacy policy</a>, <a href="https://www.paddle.com/legal/gdpr" target="_blank" rel="noreferrer" data-testid="link-privacy-paddle-gdpr">GDPR information</a>, and <a href="https://trust.paddle.com/" target="_blank" rel="noreferrer" data-testid="link-privacy-paddle-trust">Trust Center</a>.</p></> },
    { title: 'Why we use information', content: <><p>We use these details to provide sign-in and workspace access, maintain exposure profiles, monitor and review provider changes, deliver notifications selected by a workspace, respond to contact and enterprise inquiries, maintain service security, and support the operation of Vendors Eye.</p><p>Provider-change analysis may use Replicate or OpenAI to help produce analysis from monitored change material and selected exposure context. Customer-authorized Slack settings are used to deliver requested alerts, and email preferences are used for configured notifications.</p></> },
    { title: 'Service providers', content: <><p>Vendors Eye uses the following processors or service providers for the current product:</p><ul><li><strong>Google</strong> for sign-in when you choose Google authentication and, if you allow optional analytics, Google Tag Manager and the analytics tags configured in our container.</li><li><strong>Replit</strong> for hosting, database, and, if enabled, site analytics services.</li><li><strong>Resend</strong> for transactional email, including account verification, password reset, enterprise inquiries, and contact-message delivery.</li><li><strong>Replicate and OpenAI</strong> for provider-change analysis.</li><li><strong>Slack</strong> for alerts authorized by a customer.</li><li><strong>Paddle</strong> as merchant of record for checkout, payments, and subscription billing.</li></ul><p>Information shared with a provider is limited to what is needed for the relevant service function. Each provider may process information under its own terms and privacy documentation.</p></> },
    { title: 'Retention and security', content: <><p>We retain workspace and review information while it is needed to provide the service, support its security, and honor applicable obligations. Retention periods may depend on the type of information and the operational context.</p><p>We use access controls and technical safeguards appropriate to the service, including encryption for Slack credentials. No method of storage or transmission can be described as perfectly secure.</p></> },
    { title: 'Cookies and similar technologies', content: <><p>Vendors Eye and its sign-in provider use essential browser storage for authentication, sessions, security, and basic site operation. Optional cookies and similar technologies may be used by Vendors Eye or its service providers for analytics and other purposes described in this policy. You can reject optional technologies or change your choice at any time using <button type="button" className="legal-inline-button" onClick={openAnalyticsPreferences} data-testid="button-privacy-cookie-settings">Cookie settings</button> in the site footer.</p><p>At present, optional analytics are delivered through Google Tag Manager only after you allow them. The configured analytics tags may process pages visited, browser or device details, and referral information, and may use cookies or similar storage. If you withdraw consent, the site stops loading Google Tag Manager on the next page load and clears common Google Analytics cookies where available. Vendors Eye does not use these analytics for behavioral advertising.</p></> },
    { title: 'Your choices and requests', content: <><p>You can update notification preferences and workspace details through available product controls. To ask a question, request access, correction, or deletion, contact us at <a href={`mailto:${contactEmail}`} data-testid="link-privacy-contact-requests">{contactEmail}</a>. We may need to verify the request and consider applicable legal or operational requirements.</p><p>Your rights can vary based on where you live. This policy does not limit rights that apply under local law.</p></> },
    { title: 'Policy updates and contact', content: <><p>We may revise this policy as the product and its processing change. The current version will be published on this page with its update date. Material changes may also be communicated through the service where appropriate.</p><p>Questions about privacy can be sent to <a href={`mailto:${contactEmail}`} data-testid="link-privacy-contact-updates">{contactEmail}</a>.</p></> },
  ]} />;
}

export function TermsPage() {
  return <LegalPage active="terms" title="Terms of service" label="THE SERVICE AND ITS USE" updated="November 5, 2026" intro="These terms apply to your use of Vendors Eye, a service that monitors official AI-provider changes and helps teams turn evidence into operational decisions." sections={[
    { title: 'Agreement and service', content: <><p>By accessing or using Vendors Eye, you agree to these terms. If you use the service for an organization, you confirm that you are authorized to accept these terms for that organization.</p><p>Vendors Eye provides workspace-based monitoring, exposure profiles, change reviews, and configurable notifications. Features may change as the service develops. Monitoring and analysis are aids to review, not a guarantee that every provider change will be detected or interpreted.</p></> },
    { title: 'Accounts and workspaces', content: <><p>You are responsible for keeping your sign-in credentials secure and for activity under your account. Keep workspace details accurate and only invite people you are authorized to include.</p><p>You are responsible for selecting monitored sources, setting an appropriate exposure profile, reviewing changes, and deciding what action to take. Do not use Vendors Eye as a substitute for your own security, legal, or operational judgment.</p></> },
    { title: 'Acceptable use and customer-authorized integrations', content: <><p>Use the service lawfully and do not attempt to disrupt, reverse engineer, gain unauthorized access to, or misuse Vendors Eye or its providers.</p><p>If you connect Slack or configure alerts, you authorize Vendors Eye to use the identifiers, channel details, and encrypted credentials needed to deliver those alerts. You may manage or remove an integration through available product controls.</p></> },
    { title: 'Pricing, billing, and cancellation', content: <><p>Available paid offers are Pro at $19 billed monthly or $199 billed yearly for one workspace and all five currently supported providers; Team at $39 billed monthly or $399 billed yearly for up to two dedicated workspaces, with all five currently supported providers in each; and custom pricing for Enterprise. Free Starter includes a weekly digest but not urgent email or Slack alerts. Pro and Team include weekly digests, urgent email alerts, and customer-authorized Slack alerts. Visible change history is 30 days for Free Starter, 90 days for Pro, and 365 days for Team. These are visible-history periods, not data-deletion promises. The same offers apply to engineering and risk teams. Paid subscriptions renew at the selected monthly or yearly interval until canceled. Checkout shows the price, applicable taxes, and renewal terms before purchase.</p><p>Our order process is conducted by our online reseller Paddle.com, which acts as merchant of record. Paddle handles payment processing and order/refund requests; Vendors Eye handles product access and service support. You may cancel a subscription at any time through the available billing controls or by contacting us. Paid access is granted only after Paddle confirms the subscription.</p><p>Cancellation does not create a prorated refund, except where applicable law requires one. See the <Link href="/refunds" data-testid="link-terms-refunds">Refund policy</Link> for details.</p></> },
    { title: 'Your information and service providers', content: <><p>Our <Link href="/privacy" data-testid="link-terms-privacy">Privacy policy</Link> describes the information the current service supports and the providers used to operate it, including Google for sign-in, Replit, Resend, Replicate, OpenAI, Slack for customer-authorized alerts, and Paddle for payments.</p><p>You retain responsibility for the information you enter and for having authority to provide it for the purposes of using the service.</p></> },
    { title: 'Service availability, recommendations, and responsibility', content: <><p>The service is provided on an evolving basis and may be unavailable, delayed, or contain errors. To the extent permitted by applicable law, Vendors Eye does not warrant uninterrupted monitoring, complete source coverage, or that analysis will be error-free or suitable for a particular decision.</p><p>Provider-change analysis and recommendations are decision-support information, not legal, security, compliance, financial, or other professional advice. You remain responsible for evaluating changes and deciding what action to take. No uptime commitment applies unless a separate written agreement says otherwise.</p><p>Nothing in these terms excludes or limits liability where doing so is not permitted by applicable law. Mandatory local consumer rights remain unaffected.</p></> },
    { title: 'Customer information and intellectual property', content: <><p>You retain your rights in the information you submit and your workspace review content. You give Vendors Eye permission to process that information only as needed to provide, secure, and support the service, subject to the Privacy policy.</p><p>Vendors Eye and its licensors retain rights in the service, software, brand, and documentation. You may not copy or resell the service except as permitted by law or a separate written agreement.</p></> },
    { title: 'Suspension, termination, and changes', content: <><p>You may stop using Vendors Eye and request account or workspace deletion through available controls or by contacting us. We may restrict or suspend access if needed to protect the service, comply with law, or address a material violation of these terms. We will retain or delete information according to the Privacy policy and applicable obligations.</p><p>We may update these terms when the service or applicable requirements change. The latest version will be available here with its update date. Continued use after an update means the revised terms apply to future use, subject to rights under applicable law.</p><p>For questions, contact <a href={`mailto:${contactEmail}`} data-testid="link-terms-contact">{contactEmail}</a>.</p></> },
  ]} />;
}

export function RefundsPage() {
  return <LegalPage active="refunds" title="Refund policy" label="CANCELLATION AND PAYMENTS" updated="November 5, 2026" intro="This policy applies to Vendors Eye paid subscriptions purchased through Paddle." sections={[
    { title: 'Payments through Paddle', content: <><p>Paddle acts as merchant of record for purchases processed through its secure checkout. The selected plan, billing interval, total payable, and renewal terms are shown before you confirm payment.</p><p>Vendors Eye does not collect or store full payment-card numbers or card security codes. Paddle processes payment information under its own privacy and security documentation.</p></> },
    { title: 'Cancel any time', content: <><p>Workspace admins can open the secure Paddle billing portal from workspace Settings to review, change, or cancel a paid subscription. Child workspaces must use their billing workspace. Cancellation stops future renewals according to the subscription’s disclosed billing terms; contact <a href={`mailto:${contactEmail}`} data-testid="link-refunds-cancel-contact">{contactEmail}</a> if you need help.</p></> },
    { title: 'Refunds', content: <><p>Fees are not prorated or refunded for unused time after cancellation, except where applicable law requires a refund. This does not affect any non-waivable statutory rights you may have.</p><p>If a purchase is processed by Paddle, Paddle handles payment and refund requests as merchant of record. Follow the support instructions in your Paddle order confirmation. For Vendors Eye access or service questions, contact us at <a href={`mailto:${contactEmail}`} data-testid="link-refunds-question-contact">{contactEmail}</a> with the account email and relevant transaction details. Do not send full payment-card numbers by email.</p></> },
    { title: 'Policy updates and contact', content: <><p>We may update this policy if the billing arrangements or legal requirements change. Any terms shown during checkout will explain the applicable plan and payment arrangement.</p><p>For refund questions, contact <a href={`mailto:${contactEmail}`} data-testid="link-refunds-policy-contact">{contactEmail}</a>.</p></> },
  ]} />;
}
