import { Link } from 'wouter';
import { useEffect, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowRight,
  Activity,
  Bell,
  BookOpenCheck,
  BriefcaseBusiness,
  Check,
  CircleHelp,
  CreditCard,
  KeyRound,
  Layers3,
  Mail,
  MessageSquareText,
  Search,
  ShieldCheck,
  Slack,
  UsersRound,
} from 'lucide-react';

const helpTopics = [
  { id: 'first-setup', number: '01', label: 'First setup', icon: BookOpenCheck },
  { id: 'providers', number: '02', label: 'Monitor providers', icon: Layers3 },
  { id: 'review-changes', number: '03', label: 'Review a change', icon: Search },
  { id: 'sign-in-trouble', number: '04', label: 'Troubleshoot sign-in', icon: KeyRound },
  { id: 'email', number: '05', label: 'Configure email', icon: Bell },
  { id: 'slack', number: '06', label: 'Set up Slack', icon: Slack },
  { id: 'teammates', number: '07', label: 'Invite a teammate', icon: UsersRound },
  { id: 'billing', number: '08', label: 'Manage billing', icon: CreditCard },
  { id: 'monitoring-trouble', number: '09', label: 'Troubleshoot monitoring', icon: Activity },
  { id: 'contact', number: '10', label: 'Get help', icon: CircleHelp },
];

function StepNumber({ children }: { children: string }) {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-full border border-[#c9d9ce] bg-[#e8f0e9] font-mono text-[10px] font-bold text-[#397c70]">
      {children}
    </span>
  );
}

export default function HelpCenterPage() {
  useEffect(() => {
    let frame = 0;
    let secondFrame = 0;
    const scrollToHashTarget = () => {
      const targetId = decodeURIComponent(window.location.hash.slice(1));
      if (!targetId) return;

      cancelAnimationFrame(frame);
      cancelAnimationFrame(secondFrame);
      frame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => {
          document.getElementById(targetId)?.scrollIntoView({ block: 'start' });
        });
      });
    };

    scrollToHashTarget();
    window.addEventListener('hashchange', scrollToHashTarget);
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(secondFrame);
      window.removeEventListener('hashchange', scrollToHashTarget);
    };
  }, []);

  return (
    <div data-testid="page-help-center" className="mx-auto max-w-[1120px]">
      <section
        data-testid="panel-help-intro"
        className="relative overflow-hidden rounded-[18px] border border-[#cbd9cf] bg-[#e8efe8] px-5 py-7 sm:px-9 sm:py-9"
      >
        <div aria-hidden="true" className="pointer-events-none absolute -right-12 -top-20 size-64 rounded-full border border-[#b6cec0]/70 shadow-[0_0_0_26px_rgba(91,144,121,.055),0_0_0_54px_rgba(91,144,121,.045)]" />
        <div className="relative grid gap-7 lg:grid-cols-[minmax(0,1fr)_265px] lg:items-end">
          <div>
            <p data-testid="text-help-eyebrow" className="flex items-center gap-2 font-mono text-[10px] font-bold uppercase tracking-[.19em] text-[#a16d2d]">
              <span className="size-1.5 rounded-full bg-[#c18b3a]" />
              Help center / field guide
            </p>
            <h1 data-testid="heading-help-center" className="mt-3 max-w-[650px] font-display text-[clamp(34px,5vw,53px)] font-semibold leading-[1.02] tracking-[-.055em] text-[#20383d]">
              A clear path through your signal room.
            </h1>
            <p data-testid="text-help-summary" className="mt-4 max-w-[650px] text-[14px] leading-6 text-[#5f716c]">
              Practical steps for setting up a workspace, reviewing provider changes, and keeping the right people informed.
            </p>
          </div>
          <a
            href="#help-topics"
            data-testid="link-help-browse-topics"
            className="inline-flex w-fit items-center gap-2 rounded-[9px] border border-[#b8cec1] bg-[#f5f6ef] px-4 py-2.5 text-[12px] font-semibold text-[#356d63] transition hover:border-[#8fb5a3] hover:bg-[#fbfaf4]"
          >
            Browse all topics <ArrowDown size={14} />
          </a>
        </div>
        <div className="relative mt-7 flex flex-wrap gap-x-5 gap-y-2 border-t border-[#cad9ce] pt-4 font-mono text-[9px] uppercase tracking-[.1em] text-[#789088]">
          <span data-testid="text-help-topic-count">10 task guides</span>
          <span aria-hidden="true" className="text-[#c09a5a]">/</span>
          <span data-testid="text-help-no-live-data">Static help · no workspace data required</span>
        </div>
      </section>

      <div id="help-topics" data-testid="section-help-topic-list" className="mt-8 grid gap-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-10">
        <aside className="lg:sticky lg:top-[92px] lg:self-start" aria-label="Help topics">
          <div className="rounded-[13px] border border-[#dedbd1] bg-[#f8f7f2] p-4">
            <p className="px-2 font-mono text-[9px] font-bold uppercase tracking-[.17em] text-[#9a7337]">Find a task</p>
            <nav className="mt-3 grid grid-cols-2 gap-1 sm:grid-cols-4 lg:grid-cols-1" aria-label="Help topic navigation">
              {helpTopics.map(({ id, number, label, icon: Icon }) => (
                <a
                  key={id}
                  href={`#${id}`}
                  data-testid={`link-help-topic-${id}`}
                  className="group flex min-h-10 items-center gap-2 rounded-[8px] px-2 text-left text-[12px] font-medium text-[#647672] transition hover:bg-[#eaf0e9] hover:text-[#28685f] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#347b70]"
                >
                  <span aria-hidden="true" className="font-mono text-[9px] text-[#a58149]">{number}</span>
                  <Icon aria-hidden="true" size={13} className="shrink-0 text-[#6e9386]" />
                  <span>{label}</span>
                </a>
              ))}
            </nav>
          </div>
          <div data-testid="panel-help-safety-note" className="mt-3 rounded-[12px] border border-[#ead9b8] bg-[#f7f0df] p-4">
            <div className="flex items-center gap-2 text-[#946b2d]">
              <ShieldCheck size={15} />
              <p className="font-mono text-[9px] font-bold uppercase tracking-[.12em]">Keep it safe</p>
            </div>
            <p className="mt-2 text-[11px] leading-5 text-[#796b51]">Never send passwords, payment card data, API keys, or private customer data.</p>
          </div>
        </aside>

        <main aria-label="Help guides" className="min-w-0">
          <div className="mb-5 flex items-end justify-between gap-4 border-b border-[#dcd9cf] pb-3">
            <div>
              <p className="font-mono text-[9px] uppercase tracking-[.16em] text-[#9a7337]">Task guides</p>
              <h2 data-testid="heading-help-topics" className="mt-1 font-display text-[23px] font-semibold tracking-[-.035em] text-[#263d42]">What are you trying to do?</h2>
            </div>
            <span className="hidden items-center gap-1.5 font-mono text-[9px] uppercase tracking-[.08em] text-[#91a099] sm:flex"><Check size={12} /> Step by step</span>
          </div>

          <div className="space-y-3">
            <article id="first-setup" data-testid="section-help-first-setup" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="01" icon={<BriefcaseBusiness size={17} />} title="First setup" />
              <p className="mt-3 text-[13px] leading-6 text-[#687873]">Start with one shared workspace and a profile that gives change analysis useful context.</p>
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Create a workspace, or select the workspace your team already uses.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Complete its shared exposure profile: company, environment, data types, and traffic tier. Save the profile.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Choose the providers this workspace depends on and turn monitoring on in <RouteLink href="/app/vendors" testId="link-help-setup-vendors">Providers</RouteLink>.</span></li>
              </ol>
            </article>

            <article id="providers" data-testid="section-help-providers" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="02" icon={<Layers3 size={17} />} title="Monitor providers" />
              <p className="mt-3 text-[13px] leading-6 text-[#687873]">A workspace administrator chooses which providers the organization monitors from <RouteLink href="/app/vendors" testId="link-help-manage-providers">/app/vendors</RouteLink>. Vendors Eye operators maintain the official source catalog and can pause a source for all workspaces. The currently supported providers are OpenAI, Anthropic, Google Cloud, AWS Bedrock, and Azure OpenAI.</p>
              <div className="mt-4 grid gap-2 sm:grid-cols-3">
                <PlanNote name="Starter" detail="Up to 2 monitored providers." testId="note-help-plan-starter" />
                <PlanNote name="Pro" detail="All 5 providers in 1 workspace." testId="note-help-plan-pro" />
                <PlanNote name="Team" detail="All 5 providers in each of up to 2 dedicated workspaces." testId="note-help-plan-team" />
              </div>
              <p className="mt-4 text-[12px] leading-5 text-[#718079]">Compare plan details at <RouteLink href="/pricing" testId="link-help-provider-pricing">/pricing</RouteLink>.</p>
            </article>

            <article id="review-changes" data-testid="section-help-review-changes" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="03" icon={<Search size={17} />} title="Review a detected change" />
              <p className="mt-3 text-[13px] leading-6 text-[#687873]">Open the overview at <RouteLink href="/app" testId="link-help-change-overview">/app</RouteLink> or the change log at <RouteLink href="/app/changes" testId="link-help-change-log">/app/changes</RouteLink>, then select a change to inspect it.</p>
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Open the provider’s source and confirm what was published.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Compare the captured before-and-after evidence, then read the analysis and operational impact.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Consider the suggested next steps with your team and decide what applies to your environment.</span></li>
              </ol>
              <p data-testid="text-help-analysis-caveat" className="mt-4 rounded-[9px] border-l-[3px] border-[#c29349] bg-[#f6f0e2] px-3 py-2.5 text-[12px] leading-5 text-[#75694f]">Assessment confidence describes how strongly the captured evidence supports the analysis; it is not the likelihood that your services are affected. Analysis is decision support, not a guarantee and not a substitute for your team’s judgment.</p>
              <p data-testid="text-help-model-id" className="mt-3 text-[12px] leading-5 text-[#718079]">A Vendor model ID on a change identifies the provider’s model discussed in its announcement. It does not identify Vendors Eye’s internal analysis model.</p>
            </article>

            <article id="sign-in-trouble" data-testid="section-help-sign-in-trouble" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="04" icon={<KeyRound size={17} />} title="Troubleshoot sign-in" />
              <p className="mt-3 text-[13px] leading-6 text-[#687873]">If Vendors Eye cannot verify your session, protected workspace pages stay hidden until access is checked.</p>
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">If the page says it is waiting for a connection, reconnect to the internet. Verification resumes automatically.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">For a verification error, choose <b>Try again</b>. If your sign-in expired, choose <b>Sign out</b>, then sign in again at <RouteLink href="/sign-in" testId="link-help-retry-sign-in">Sign in</RouteLink>.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">If access needs approval, ask your workspace administrator to confirm you were invited with the email verified on your account.</span></li>
              </ol>
              <p className="mt-4 text-[12px] leading-5 text-[#718079]">If verification still fails, email <a href="mailto:contact@vendorseye.com" className="font-semibold text-[#347b70] underline decoration-[#b8d0c4] underline-offset-2">contact@vendorseye.com</a> with the message shown and when it happened. Never include a password, sign-in code, or session link.</p>
            </article>

            <article id="email" data-testid="section-help-email" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="05" icon={<Mail size={17} />} title="Configure email" />
              <p className="mt-3 text-[13px] leading-6 text-[#687873]">Go to <RouteLink href="/app/settings" testId="link-help-email-settings">/app/settings</RouteLink> and configure delivery for the active workspace.</p>
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Enter the team email address.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Choose the urgent threshold and whether to receive the weekly email digest and urgent email.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Save your choices. A test email confirms the address only; it does not send an alert or digest.</span></li>
              </ol>
              <p className="mt-4 text-[12px] leading-5 text-[#718079]">New workspaces start with email delivery off. Starter includes a weekly email digest but not urgent email; Pro and Team include both.</p>
              <div data-testid="panel-help-digest-content" className="mt-4 rounded-[10px] border border-[#cbdcd1] bg-[#edf4ed] p-4">
                <p className="text-[12px] font-semibold text-[#315b53]">What the weekly email digest includes</p>
                <p className="mt-1 text-[11px] leading-5 text-[#667b73]">It leads with up to five open changes, prioritizing completed assessments and upcoming effective dates. Documentation-only updates are grouped separately, with a link to the full change log. Each main item shows evidence-backed scope and conditions, potentially relevant mapped services, review status, and—when recorded—an owner and next step. Dates use the workspace timezone.</p>
              </div>
              <div data-testid="panel-help-email-troubleshooting" className="mt-4 rounded-[10px] border border-[#ead9b8] bg-[#f7f0df] p-4">
                <p className="text-[12px] font-semibold text-[#755117]">If a test email is missing or fails</p>
                <p className="mt-1 text-[11px] leading-5 text-[#796b51]">Save the routing first, confirm the saved address, then send a test and check spam or quarantine. “Accepted” means the email provider accepted it, not that it reached the inbox. On the same settings page, review <b>Recent sends</b> for a failed attempt and its recorded reason before trying the test again.</p>
                <p className="mt-2 text-[11px] leading-5 text-[#796b51]">If it still fails, email <a href="mailto:contact@vendorseye.com" className="font-semibold text-[#347b70] underline decoration-[#b8d0c4] underline-offset-2">contact@vendorseye.com</a> with the approximate send time and displayed failure reason—never include credentials or private customer data.</p>
              </div>
            </article>

            <article id="slack" data-testid="section-help-slack" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="06" icon={<MessageSquareText size={17} />} title="Set up Slack" />
              <p className="mt-3 text-[13px] leading-6 text-[#687873]">Slack delivery requires an active Pro or Team plan. Begin at <RouteLink href="/app/settings/integrations" testId="link-help-slack-settings">/app/settings/integrations</RouteLink>.</p>
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Ask a Vendors Eye workspace administrator to authorize the Slack workspace your organization uses.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Select a channel and save it, then choose the delivery toggles your team wants.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Use the test option to send a confirmation to the saved channel.</span></li>
              </ol>
              <p data-testid="text-help-slack-billing" className="mt-4 rounded-[9px] border-l-[3px] border-[#c29349] bg-[#f6f0e2] px-3 py-2.5 text-[12px] leading-5 text-[#75694f]">Your Vendors Eye Pro or Team plan unlocks this integration; it does not pay for or change your organization’s Slack plan. Your organization manages its Slack billing, members, and channel permissions in Slack.</p>
              <p className="mt-4 text-[12px] leading-5 text-[#718079]">Teammates need access to that Slack workspace and channel. Private channels may require inviting the Vendors Eye app.</p>
              <div data-testid="panel-help-slack-troubleshooting" className="mt-4 rounded-[10px] border border-[#ead9b8] bg-[#f7f0df] p-4">
                <p className="text-[12px] font-semibold text-[#755117]">If Slack will not connect or messages fail</p>
                <ul className="mt-1 space-y-1 text-[11px] leading-5 text-[#796b51]">
                  <li>• If status or channels fail to load, use the page’s <b>Try again</b> or channel <b>Retry</b> control.</li>
                  <li>• If reauthorization is needed, a workspace administrator must choose <b>Reauthorize Slack</b>. Messages stay paused until access is renewed.</li>
                  <li>• If a channel is missing, confirm it is in the connected Slack workspace; invite the Vendors Eye app to a private channel.</li>
                  <li>• For a failed test, check Delivery history and its recorded reason, then use <b>Retry test</b>. For an unknown outcome, check the channel before resending to avoid duplicates.</li>
                </ul>
                <p className="mt-2 text-[11px] leading-5 text-[#796b51]">If the issue continues, email <a href="mailto:contact@vendorseye.com" className="font-semibold text-[#347b70] underline decoration-[#b8d0c4] underline-offset-2">contact@vendorseye.com</a> with the workspace, channel, and approximate time. Do not send Slack tokens or credentials.</p>
              </div>
            </article>

            <article id="teammates" data-testid="section-help-teammates" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="07" icon={<UsersRound size={17} />} title="Invite a teammate" />
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">A workspace admin opens <RouteLink href="/app/admin/members" testId="link-help-members-admin">/app/admin/members</RouteLink> and sends an invitation to the teammate’s email.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">The invitee accepts using an account where that invited email address is verified.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">New invitees join as members. An admin can promote them later.</span></li>
              </ol>
              <p className="mt-4 text-[12px] leading-5 text-[#718079]">Only admins can invite or manage workspace members.</p>
            </article>

            <article id="billing" data-testid="section-help-billing" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="08" icon={<CreditCard size={17} />} title="Manage billing" />
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">A workspace admin can compare plans and purchase from <RouteLink href="/pricing" testId="link-help-billing-pricing">/pricing</RouteLink>.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Manage an existing subscription from <RouteLink href="/app/settings" testId="link-help-billing-settings">/app/settings</RouteLink>; subscription management opens through Paddle.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Use Paddle for payment details and invoices.</span></li>
              </ol>
              <p className="mt-4 text-[12px] leading-5 text-[#718079]">Child workspaces with inherited billing must be managed from their billing workspace.</p>
            </article>

            <article id="monitoring-trouble" data-testid="section-help-monitoring-trouble" className="scroll-mt-24 rounded-[14px] border border-[#dcd9cf] bg-[#f8f7f2] p-5 sm:p-6">
              <TopicHeading number="09" icon={<Activity size={17} />} title="Troubleshoot provider monitoring" />
              <ol className="mt-4 space-y-3">
                <li className="flex gap-3"><StepNumber>1</StepNumber><span className="text-[13px] leading-6 text-[#536761]">Open <RouteLink href="/app/vendors" testId="link-help-monitoring-recovery">Providers</RouteLink>, search for the provider, and confirm its monitoring switch is on. The active-watch count reflects the selected workspace.</span></li>
                <li className="flex gap-3"><StepNumber>2</StepNumber><span className="text-[13px] leading-6 text-[#536761]">If the provider list did not load, use its retry control. If a monitoring change failed, the previous setting remains active; check the switch before trying again.</span></li>
                <li className="flex gap-3"><StepNumber>3</StepNumber><span className="text-[13px] leading-6 text-[#536761]">If monitoring is on but an expected public update is missing, tell Vendors Eye which provider and update you expected, and when you noticed it. Our product team will review the report.</span></li>
              </ol>
              <p className="mt-4 text-[12px] leading-5 text-[#718079]">Email <a href="mailto:contact@vendorseye.com" className="font-semibold text-[#347b70] underline decoration-[#b8d0c4] underline-offset-2">contact@vendorseye.com</a> if the issue persists. Do not include API keys, passwords, or private customer data.</p>
            </article>

            <article id="contact" data-testid="section-help-contact" className="scroll-mt-24 rounded-[14px] border border-[#cbd9cf] bg-[#edf3ec] p-5 sm:p-6">
              <TopicHeading number="10" icon={<CircleHelp size={17} />} title="Get help" />
              <p className="mt-3 text-[13px] leading-6 text-[#687873]">Choose the contact route that fits what you need.</p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div className="rounded-[10px] border border-[#d1ded4] bg-[#f8f8f1] p-4">
                  <p className="font-display text-[14px] font-semibold text-[#315c53]">Product feedback</p>
                  <p className="mt-1 text-[12px] leading-5 text-[#718079]">Use feedback for product quality comments and requests.</p>
                  <RouteLink href="/app/feedback" testId="link-help-feedback" className="mt-3 inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#347b70]">Open feedback <ArrowRight size={13} /></RouteLink>
                </div>
                <div className="rounded-[10px] border border-[#d1ded4] bg-[#f8f8f1] p-4">
                  <p className="font-display text-[14px] font-semibold text-[#315c53]">Account or delivery issue</p>
                  <p className="mt-1 text-[12px] leading-5 text-[#718079]">Email support about account, setup, or delivery problems.</p>
                  <a href="mailto:contact@vendorseye.com" data-testid="link-help-support-email" className="mt-3 inline-flex items-center gap-1.5 break-all text-[11px] font-semibold text-[#347b70]">contact@vendorseye.com <ArrowRight size={13} /></a>
                </div>
              </div>
              <p data-testid="text-help-sensitive-data-warning" className="mt-4 flex items-start gap-2 border-t border-[#d2ded3] pt-4 text-[11px] leading-5 text-[#768077]"><ShieldCheck size={13} className="mt-0.5 shrink-0 text-[#a77935]" />Do not send passwords, payment card data, API keys, or private customer data.</p>
            </article>
          </div>

          <div className="mt-5 flex justify-end">
            <a href="#help-topics" data-testid="link-help-back-to-top" className="inline-flex items-center gap-1.5 rounded-[8px] px-2 py-2 text-[10px] font-semibold text-[#74847c] transition hover:text-[#347b70]">Back to topics <ArrowDown size={12} className="rotate-180" /></a>
          </div>
        </main>
      </div>
    </div>
  );
}

function TopicHeading({ number, icon, title }: { number: string; icon: ReactNode; title: string }) {
  return (
    <div className="flex items-center gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-[#cbdcd0] bg-[#eaf1e9] text-[#397c70]">{icon}</span>
      <div className="min-w-0">
        <p className="font-mono text-[9px] uppercase tracking-[.13em] text-[#a17a3d]">Guide {number}</p>
        <h3 className="mt-0.5 font-display text-[18px] font-semibold tracking-[-.03em] text-[#2b4246]">{title}</h3>
      </div>
    </div>
  );
}

function PlanNote({ name, detail, testId }: { name: string; detail: string; testId: string }) {
  return (
    <div data-testid={testId} className="rounded-[9px] border border-[#e0ded4] bg-[#f1f1e9] px-3 py-2.5">
      <p className="font-mono text-[9px] font-bold uppercase tracking-[.1em] text-[#4c746a]">{name}</p>
      <p className="mt-1 text-[11px] leading-5 text-[#718079]">{detail}</p>
    </div>
  );
}

function RouteLink({ href, testId, children, className = '' }: { href: string; testId: string; children: ReactNode; className?: string }) {
  return (
    <Link href={href} data-testid={testId} className={`font-semibold text-[#347b70] underline decoration-[#b8d0c4] underline-offset-2 transition hover:text-[#a16d2d] ${className}`}>
      {children}
    </Link>
  );
}
