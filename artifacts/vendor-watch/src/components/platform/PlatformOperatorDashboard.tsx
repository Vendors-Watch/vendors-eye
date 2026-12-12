import { useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Building2,
  Check,
  Clock3,
  CreditCard,
  MessageSquareText,
  RefreshCw,
  ShieldCheck,
  UsersRound,
} from 'lucide-react';
import { Link } from 'wouter';
import {
  getGetPlatformOverviewQueryKey,
  useGetPlatformOverview,
} from '@workspace/api-client-react';
import type { PlatformOverview } from '@workspace/api-client-react';

const numberFormat = new Intl.NumberFormat('en');

function formatCount(value: number) {
  return numberFormat.format(value);
}

function formatGeneratedAt(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function Metric({
  label,
  value,
  detail,
  testId,
  emphasis = false,
}: {
  label: string;
  value: number;
  detail: string;
  testId: string;
  emphasis?: boolean;
}) {
  return (
    <div className={`min-w-0 px-4 py-4 sm:px-5 ${emphasis ? 'bg-[#e8f0e8]' : ''}`}>
      <dt data-testid={`label-${testId}`} className="text-[12px] font-medium leading-5 text-[#687973]">
        {label}
      </dt>
      <dd
        data-testid={`value-${testId}`}
        aria-label={`${label}: ${formatCount(value)}`}
        className={`mt-2 font-display text-[clamp(27px,4vw,38px)] font-semibold leading-none tracking-[-.055em] tabular-nums ${emphasis ? 'text-[#216b5b]' : 'text-[#213d3a]'}`}
      >
        {formatCount(value)}
      </dd>
      <p data-testid={`detail-${testId}`} className="mt-2 text-[11px] leading-4 text-[#687973]">{detail}</p>
    </div>
  );
}

function SectionHeading({
  index,
  id,
  title,
  description,
  icon: Icon,
}: {
  index: string;
  id: string;
  title: string;
  description: string;
  icon: typeof UsersRound;
}) {
  return (
    <div className="flex items-start gap-3 border-b border-[#e3e4da] px-5 py-4 sm:px-6">
      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-[#d7e2d8] bg-[#edf3ec] text-[#34776a]">
        <Icon size={17} strokeWidth={1.8} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] tracking-[.12em] text-[#a27c48]">{index}</span>
          <h2 id={id} className="font-display text-[16px] font-semibold tracking-[-.025em] text-[#294541]">{title}</h2>
        </div>
        <p className="mt-1 text-[12px] leading-5 text-[#687973]">{description}</p>
      </div>
    </div>
  );
}

function LoadingState() {
  return (
    <div data-testid="state-platform-loading" role="status" aria-label="Loading platform overview" className="space-y-5">
      <div className="h-[124px] animate-pulse rounded-[14px] border border-[#e3e2d8] bg-[#ebece4]" />
      <div className="grid gap-4 lg:grid-cols-2">
        {[0, 1, 2, 3].map((item) => (
          <div key={item} className="h-[178px] animate-pulse rounded-[14px] border border-[#e3e2d8] bg-[#ebece4]" />
        ))}
      </div>
      <span className="sr-only">Aggregate platform counts are loading.</span>
    </div>
  );
}

function SubscriptionRow({
  label,
  value,
  testId,
  tone = 'default',
}: {
  label: string;
  value: number;
  testId: string;
  tone?: 'default' | 'warning' | 'muted';
}) {
  const valueTone = tone === 'warning'
    ? 'text-[#9a6630]'
    : tone === 'muted'
      ? 'text-[#798780]'
      : 'text-[#2d554d]';
  return (
    <div data-testid={`row-${testId}`} className="flex items-center justify-between gap-3 border-b border-[#ecece4] py-2.5 last:border-0">
      <span className="text-[12px] text-[#66766f]">{label}</span>
      <span data-testid={`value-${testId}`} aria-label={`${label}: ${formatCount(value)}`} className={`font-mono text-[12px] font-bold tabular-nums ${valueTone}`}>
        {formatCount(value)}
      </span>
    </div>
  );
}

function OverviewContent({ overview }: { overview: PlatformOverview }) {
  const allZero = overview.users.knownAccounts === 0
    && overview.users.activeWorkspaceMembers === 0
    && overview.users.newAccountsLast30Days === 0
    && overview.users.suspendedAccounts === 0
    && overview.workspaces.customerWorkspaces === 0
    && overview.workspaces.newLast30Days === 0
    && overview.onboarding.completedWorkspaces === 0
    && overview.onboarding.incompleteWorkspaces === 0
    && overview.onboarding.notStartedWorkspaces === 0
    && overview.subscriptions.active === 0
    && overview.subscriptions.trialing === 0
    && overview.subscriptions.pastDue === 0
    && overview.subscriptions.paused === 0
    && overview.subscriptions.canceled === 0
    && overview.subscriptions.refunded === 0
    && overview.subscriptions.pro === 0
    && overview.subscriptions.team === 0
    && overview.feedback.awaitingReview === 0;

  return (
    <div className="space-y-5">
      <section className="relative overflow-hidden rounded-[15px] border border-[#294e49] bg-[#244a45] px-5 py-5 text-[#edf2e7] shadow-[0_10px_28px_rgba(35,72,65,.10)] sm:px-7 sm:py-6">
        <div aria-hidden="true" className="pointer-events-none absolute -right-12 -top-24 size-64 rounded-full border border-[#90b5a0]/20 shadow-[0_0_0_25px_rgba(144,181,160,.035),0_0_0_52px_rgba(144,181,160,.03)]" />
        <div className="relative flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full border border-[#7d9e8f]/40 bg-[#183c39]/40 px-2.5 py-1 font-mono text-[9px] uppercase tracking-[.14em] text-[#b8d0c1]">
              <ShieldCheck size={12} />
              Operator view · aggregate only
            </div>
            <h1 data-testid="heading-platform-overview" className="mt-4 font-display text-[clamp(30px,5vw,45px)] font-semibold leading-[1.02] tracking-[-.055em]">
              Platform overview
            </h1>
            <p className="mt-2 max-w-[520px] text-[12px] leading-5 text-[#bed0c5]">
              A read-only pulse across Vendors Eye. Counts only—no customer or account records.
            </p>
          </div>
          <div className="relative shrink-0 border-l border-[#8baa9a]/30 pl-4 sm:text-right">
            <p className="font-mono text-[9px] uppercase tracking-[.13em] text-[#9ab7a8]">Snapshot generated</p>
            <p data-testid="text-platform-generated-at" className="mt-1.5 text-[12px] font-medium tabular-nums text-[#e0e9dd]">
              {formatGeneratedAt(overview.generatedAt)}
            </p>
          </div>
        </div>
      </section>

      {allZero && (
        <div data-testid="state-platform-zero" role="status" className="flex items-start gap-3 rounded-[11px] border border-[#e2d2ae] bg-[#f5efdf] px-4 py-3 text-[#735d37]">
          <Check size={16} className="mt-0.5 shrink-0 text-[#8a713f]" />
          <div>
            <p className="text-[12px] font-semibold">All reported counts are zero</p>
            <p className="mt-0.5 text-[11px] leading-4 text-[#887653]">The snapshot is available; each aggregate metric currently reports 0.</p>
          </div>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <section data-testid="section-platform-users" aria-labelledby="platform-users-title" className="overflow-hidden rounded-[14px] border border-[#dedfd5] bg-[#faf9f3]">
          <SectionHeading id="platform-users-title" index="01" title="People" description="Accounts and membership, kept distinct." icon={UsersRound} />
          <dl className="grid grid-cols-2 divide-x divide-[#e4e5db]">
            <Metric
              label="Registered accounts"
              value={overview.users.knownAccounts}
              detail="Known accounts across the platform"
              testId="registered-accounts"
              emphasis
            />
            <Metric
              label="Active workspace members"
              value={overview.users.activeWorkspaceMembers}
              detail="Active memberships; a person in multiple workspaces counts once per workspace"
              testId="active-workspace-members"
            />
          </dl>
          <div className="mx-5 flex items-center justify-between gap-4 border-t border-[#e7e7de] py-3 sm:mx-6">
            <span className="inline-flex items-center gap-2 text-[11px] text-[#697972]"><Clock3 size={13} className="text-[#9b824d]" />New accounts · last 30 days</span>
            <span data-testid="value-new-accounts-last-30-days" className="font-mono text-[12px] font-bold tabular-nums text-[#2d665a]">{formatCount(overview.users.newAccountsLast30Days)}</span>
          </div>
          <div className="mx-5 flex items-center justify-between gap-4 border-t border-[#e7e7de] py-3 sm:mx-6">
            <span className="inline-flex items-center gap-2 text-[11px] text-[#697972]"><ShieldCheck size={13} className="text-[#a15b45]" />Suspended accounts</span>
            <span data-testid="value-suspended-accounts" className="font-mono text-[12px] font-bold tabular-nums text-[#9a5742]">{formatCount(overview.users.suspendedAccounts)}</span>
          </div>
          <div className="mx-5 flex justify-end border-t border-[#e7e7de] py-2.5 sm:mx-6">
            <Link href="/platform/users" data-testid="link-dashboard-customer-accounts" className="inline-flex items-center gap-1.5 rounded-[7px] bg-[#e3eee8] px-2.5 py-1.5 text-[10px] font-semibold text-[#28685f] transition hover:bg-[#d5e5dc]">Open account directory <ArrowUpRight size={12} /></Link>
          </div>
        </section>

        <section data-testid="section-platform-workspaces" aria-labelledby="platform-workspaces-title" className="overflow-hidden rounded-[14px] border border-[#dedfd5] bg-[#faf9f3]">
          <SectionHeading id="platform-workspaces-title" index="02" title="Workspaces" description="Customer environments, separate from platform defaults." icon={Building2} />
          <dl className="grid grid-cols-2 divide-x divide-[#e4e5db]">
            <Metric
              label="Customer workspaces"
              value={overview.workspaces.customerWorkspaces}
              detail="Excludes the internal default workspace"
              testId="customer-workspaces"
              emphasis
            />
            <Metric
              label="New · last 30 days"
              value={overview.workspaces.newLast30Days}
              detail="New customer workspaces"
              testId="new-workspaces-last-30-days"
            />
          </dl>
          <div className="mx-5 flex items-center gap-2 border-t border-[#e7e7de] py-3 text-[10px] leading-4 text-[#8a948c] sm:mx-6">
            <span className="size-1.5 shrink-0 rounded-full bg-[#b99659]" />
            Internal default workspace is not included in customer totals.
          </div>
          <div className="mx-5 border-t border-[#e7e7de] py-3 sm:mx-6">
            <p className="mb-2 font-mono text-[9px] uppercase tracking-[.12em] text-[#9a855a]">Onboarding</p>
            <div className="grid grid-cols-3 gap-2">
              <div data-testid="metric-onboarding-completed" className="rounded-[7px] bg-[#eaf2eb] px-2 py-2"><p className="text-[9px] text-[#6b8175]">Complete</p><p data-testid="value-onboarding-completed" className="mt-1 font-mono text-[14px] font-bold tabular-nums text-[#34776a]">{formatCount(overview.onboarding.completedWorkspaces)}</p></div>
              <div data-testid="metric-onboarding-incomplete" className="rounded-[7px] bg-[#f7f0df] px-2 py-2"><p className="text-[9px] text-[#89764f]">Incomplete</p><p data-testid="value-onboarding-incomplete" className="mt-1 font-mono text-[14px] font-bold tabular-nums text-[#8b6a31]">{formatCount(overview.onboarding.incompleteWorkspaces)}</p></div>
              <div data-testid="metric-onboarding-not-started" className="rounded-[7px] bg-[#efefe8] px-2 py-2"><p className="text-[9px] text-[#78837c]">Not started</p><p data-testid="value-onboarding-not-started" className="mt-1 font-mono text-[14px] font-bold tabular-nums text-[#68776e]">{formatCount(overview.onboarding.notStartedWorkspaces)}</p></div>
            </div>
            <Link href="/platform/workspaces" data-testid="link-dashboard-customer-workspaces" className="mt-3 inline-flex items-center gap-1.5 rounded-[7px] bg-[#e3eee8] px-2.5 py-1.5 text-[10px] font-semibold text-[#28685f] transition hover:bg-[#d5e5dc]">Open workspace directory <ArrowUpRight size={12} /></Link>
          </div>
        </section>

        <section data-testid="section-platform-subscriptions" aria-labelledby="platform-subscriptions-title" className="overflow-hidden rounded-[14px] border border-[#dedfd5] bg-[#faf9f3]">
          <SectionHeading id="platform-subscriptions-title" index="03" title="Subscriptions" description="Stored subscription record status and plan totals." icon={CreditCard} />
          <div className="grid grid-cols-2 gap-x-7 px-5 py-2 sm:px-6">
            <div>
              <p className="mb-0.5 pt-2 font-mono text-[9px] uppercase tracking-[.12em] text-[#9a855a]">Status</p>
              <SubscriptionRow label="Active" value={overview.subscriptions.active} testId="subscription-active" />
              <SubscriptionRow label="Trialing" value={overview.subscriptions.trialing} testId="subscription-trialing" />
              <SubscriptionRow label="Past due" value={overview.subscriptions.pastDue} testId="subscription-past-due" tone="warning" />
              <SubscriptionRow label="Paused" value={overview.subscriptions.paused} testId="subscription-paused" />
              <SubscriptionRow label="Canceled" value={overview.subscriptions.canceled} testId="subscription-canceled" tone="muted" />
              <SubscriptionRow label="Refunded" value={overview.subscriptions.refunded} testId="subscription-refunded" tone="muted" />
            </div>
            <div>
              <p className="mb-0.5 pt-2 font-mono text-[9px] uppercase tracking-[.12em] text-[#9a855a]">Plan</p>
              <SubscriptionRow label="Pro" value={overview.subscriptions.pro} testId="subscription-pro" />
              <SubscriptionRow label="Team" value={overview.subscriptions.team} testId="subscription-team" />
              <div className="mt-4 border-t border-[#e6e6dd] pt-3">
                <p data-testid="text-platform-subscription-source-note" className="text-[10px] leading-4 text-[#8a958e]">Totals reflect stored app records. Webhook-synced means a provider event is recorded; this is not a live Paddle query.</p>
              </div>
            </div>
          </div>
        </section>

        <section data-testid="section-platform-feedback" aria-labelledby="platform-feedback-title" className="flex min-h-[230px] flex-col overflow-hidden rounded-[14px] border border-[#dedfd5] bg-[#faf9f3]">
          <SectionHeading id="platform-feedback-title" index="04" title="Feedback" description="Product feedback submitted by customer workspaces." icon={MessageSquareText} />
          <div className="flex flex-1 flex-col justify-between px-5 py-5 sm:px-6">
            <div className="flex items-end justify-between gap-4">
              <div>
                <p className="text-[11px] font-medium text-[#74817a]">Awaiting review</p>
                <p data-testid="value-feedback-awaiting-review" aria-label={`Feedback awaiting review: ${formatCount(overview.feedback.awaitingReview)}`} className="mt-2 font-display text-[clamp(36px,5vw,52px)] font-semibold leading-none tracking-[-.06em] tabular-nums text-[#286b5c]">
                  {formatCount(overview.feedback.awaitingReview)}
                </p>
              </div>
              <div className="grid size-12 place-items-center rounded-[13px] border border-[#d7e2d8] bg-[#edf3ec] text-[#438574]">
                <MessageSquareText size={21} strokeWidth={1.6} />
              </div>
            </div>
            <div className="mt-5 flex items-center justify-between gap-3 border-t border-[#e7e7de] pt-3">
              <Link href="/platform/feedback" data-testid="link-review-platform-feedback" className="inline-flex items-center gap-1.5 rounded-[7px] bg-[#e3eee8] px-2.5 py-1.5 text-[10px] font-semibold text-[#28685f] transition hover:bg-[#d5e5dc]">
                Review inbox <ArrowUpRight size={12} />
              </Link>
              <span className="inline-flex items-center gap-1 font-mono text-[9px] uppercase tracking-[.1em] text-[#829087]"><ShieldCheck size={12} />Private by design</span>
            </div>
          </div>
        </section>
      </div>

      <div className="flex flex-col gap-2 border-t border-[#dedfd5] pt-3 text-[10px] text-[#85918b] sm:flex-row sm:items-center sm:justify-between">
        <p data-testid="text-platform-data-scope" className="max-w-2xl leading-4">Aggregate metrics are read-only. Customer feedback is available only in the operator review inbox.</p>
        <span className="inline-flex items-center gap-1.5 font-mono uppercase tracking-[.09em] text-[#6f897c]"><ArrowUpRight size={12} />Snapshot only</span>
      </div>
    </div>
  );
}

export default function PlatformOperatorDashboard() {
  const [refreshPending, setRefreshPending] = useState(false);
  const { data, isLoading, isError, refetch } = useGetPlatformOverview({
    query: {
      queryKey: getGetPlatformOverviewQueryKey(),
      refetchInterval: 60000,
    },
  });

  const refresh = async () => {
    setRefreshPending(true);
    try {
      await refetch();
    } finally {
      setRefreshPending(false);
    }
  };

  return (
    <main data-testid="platform-operator-dashboard" className="min-h-[100dvh] bg-[#f2f1e9] px-4 py-5 text-[#263d39] sm:px-7 sm:py-7 lg:px-10">
      <div className="mx-auto w-full max-w-[1160px]">
        <header className="mb-5 flex justify-end">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={refreshPending || isLoading}
            aria-busy={refreshPending}
            data-testid="button-refresh-platform-overview"
            className="inline-flex min-h-9 items-center justify-center gap-2 rounded-[8px] border border-[#d3d7cd] bg-[#faf9f3] px-3 text-[11px] font-semibold text-[#45635a] transition-colors hover:border-[#a7c1b3] hover:bg-[#edf3ec] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4d8d78] focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-60"
          >
            <RefreshCw size={13} className={refreshPending ? 'animate-spin' : ''} />
            {refreshPending ? 'Refreshing' : 'Refresh'}
          </button>
        </header>

        {isLoading ? (
          <LoadingState />
        ) : isError || !data ? (
          <section data-testid="state-platform-error" role="alert" className="rounded-[14px] border border-[#e4c5b9] bg-[#fbf1eb] px-5 py-6 sm:px-7">
            <div className="flex items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-[#e6c9be] bg-[#f8e8df] text-[#a15642]"><AlertCircle size={17} /></span>
              <div className="min-w-0">
                <h1 className="font-display text-[19px] font-semibold tracking-[-.03em] text-[#6f3f34]">Platform overview unavailable</h1>
                <p data-testid="text-platform-error-description" className="mt-1 max-w-[530px] text-[12px] leading-5 text-[#90695d]">
                  Aggregate counts could not be loaded. No account or workspace records have been requested.
                </p>
                <button
                  type="button"
                  onClick={() => void refresh()}
                  disabled={refreshPending}
                  data-testid="button-retry-platform-overview"
                  className="mt-4 inline-flex min-h-9 items-center gap-2 rounded-[8px] border border-[#d7ad9f] bg-[#fffaf5] px-3 text-[11px] font-semibold text-[#854c3e] transition hover:bg-[#f8e4d9] disabled:opacity-60"
                >
                  <RefreshCw size={13} className={refreshPending ? 'animate-spin' : ''} />
                  {refreshPending ? 'Retrying' : 'Try again'}
                </button>
              </div>
            </div>
          </section>
        ) : (
          <OverviewContent overview={data} />
        )}

        <footer className="mt-7 flex items-center justify-between gap-3 border-t border-[#dedfd5] pt-3 font-mono text-[8px] uppercase tracking-[.11em] text-[#9aa39a]">
          <span>Operator workspace</span>
          <span data-testid="status-platform-refresh-cadence">Auto-refresh · 60 sec</span>
        </footer>
      </div>
    </main>
  );
}
