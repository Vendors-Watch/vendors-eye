import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { AuthProvider, useAuth, useAuthActions, useUser } from '@/lib/auth-context';
import {
  Activity,
  AlertCircle,
  ArrowDownRight,
  ArrowLeft,
  ArrowRight,
  Bell,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleHelp,
  Clock3,
  Command,
  Database,
  Download,
  ExternalLink,
  Eye,
  FileSearch,
  Filter,
  Gauge,
  Globe2,
  Layers3,
  LayoutDashboard,
  LifeBuoy,
  LockKeyhole,
  LogOut,
  MailCheck,
  Menu,
  MessageSquareText,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  ToggleLeft,
  ToggleRight,
  TriangleAlert,
  UsersRound,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  getGetChangeQueryKey,
  getGetDashboardQueryKey,
  getGetExposureProfileQueryKey,
  getGetNotificationCenterQueryKey,
  getGetPaddleBillingSummaryQueryKey,
  getListPaddleCheckoutHistoryQueryKey,
  getListChangesQueryKey,
  getListSourcesQueryKey,
  getListProviderIncidentsQueryKey,
  getListVendorsQueryKey,
  getGetProviderWatchLimitQueryKey,
  useGetChange,
  useGetDashboard,
  useGetExposureProfile,
  useGetNotificationCenter,
  useListChanges,
  useListSources,
  useListVendors,
  useListProviderIncidents,
  useGetProviderWatchLimit,
  useUpdateProviderScanCoverage,
  useAnalyzeChange,
  useUpdateExposureProfile,
  useUpdateNotificationPreferences,
  useUpdateVendorMonitoring,
  useSendWeeklyDigest,
  useSendNotificationTestEmail,
  useGetAuthSession,
  useGetPaddleBillingSummary,
  useListPaddleCheckoutHistory,
  useImportLegacyExposureProfile,
  useCreatePaddlePortalSession,
  useCancelPaddlePendingCheckout,
  createPaddlePortalSession,
  getGetAuthSessionQueryKey,
} from '@workspace/api-client-react';
import type {
  ChangeDetail,
  ChangeSummary,
  DashboardSummary,
  ExposureProfile,
  ExposureProfileInput,
  ListChangesParams,
  NotificationCenter,
  NotificationPreferencesInput,
  Vendor,
  ProviderStatusIncident,
  PaddleCheckoutHistoryEntry,
} from '@workspace/api-client-react';
import { ErrorBoundary } from '@/components/error-boundary';
import { BrandMark } from '@/components/BrandMark';
import { PublicSiteHeader } from '@/components/PublicSiteHeader';
import { PublicSiteFooter } from '@/components/PublicSiteFooter';
import { AnalyticsConsentManager } from '@/components/AnalyticsConsentManager';
import { captureCampaignAttribution, consumeAuthIntent, trackCampaignEvent, trackEvent } from '@/lib/analytics';
import { useSignOutFlow } from '@/hooks/useSignOutFlow';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import CheckoutPage from '@/pages/CheckoutPage';
import CheckoutStartPage from '@/pages/CheckoutStartPage';
import ProductUpdatesPage from '@/pages/ProductUpdatesPage';
import { ContactPage, PageShell, PricingPage as PublicPricingPage, PrivacyPage, TermsPage, RefundsPage, isPublicPricingEnabled, usePageMeta } from '@/pages/PublicCommercialPages';
import { publicPages } from '../../../scripts/public-site.mjs';
import AdminConsole from '@/components/admin/AdminConsole';
import PlatformOperatorPage from '@/pages/PlatformOperatorPage';
import FeedbackPage from '@/components/FeedbackPage';
import HelpCenterPage from '@/components/HelpCenterPage';
import ServicesPage from '@/components/ServicesPage';
import ChangeImpactPanel from '@/components/ChangeImpactPanel';
import ChangeDetailBrief from '@/components/ChangeDetailBrief';
import SessionAccessGate from '@/components/SessionAccessGate';
import SessionVisibilityRecovery from '@/components/SessionVisibilityRecovery';
import WorkspaceAlertsSetupGuide from '@/components/WorkspaceAlertsSetupGuide';
import NotificationInboxControls from '@/components/NotificationInboxControls';
import ModelLifecycleReviewQueue from '@/components/ModelLifecycleReviewQueue';
import WorkspacePlanPicker from '@/components/billing/WorkspacePlanPicker';
import { sessionRecoveryOptions } from '@/lib/session-recovery';
import { ForgotPasswordPage, GoogleAuthPage, VerifyPasswordEmailPage } from '@/components/PasswordAuthPages';
import {
  captureMutationContext,
  isCurrentMutationContext,
  setCurrentClerkIdentity,
} from '@/lib/mutation-identity';
import { applyVendorMonitoringSuccessIfCurrent } from '@/lib/vendor-monitoring-cache';
import { CreateWorkspacePage, InvitationPage, WorkspaceGate, WorkspaceSwitcher, pendingInvitationAuthUrl, pendingInvitationReturnUrl } from '@/components/workspace/WorkspaceFlow';
import { getWorkspaceChangeRevision } from '@/components/workspace/workspaceChange';
import ProviderWatchLimitWarning from '@/components/workspace/ProviderWatchLimitWarning';
import SlackIntegrationPage from '@/components/SlackIntegrationPage';
import { Link, Route, Switch, Router as WouterRouter, useLocation, useParams } from 'wouter';
import { parsePublicLocalePath, type DraftLocale, type PublicLocale } from '@/lib/public-locale';
import { PublicLocaleLayer } from '@/components/PublicLocaleLayer';
import { PublicLocaleProvider } from '@/lib/public-locale-context';

const queryClient = new QueryClient();
queryClient.setQueryDefaults(getGetAuthSessionQueryKey(), sessionRecoveryOptions);
const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const publicBaseRoute = basePath ? `${basePath}/` : '/';

function protectSpreadsheetText(value: string): string {
  return /^[\u0000-\u0020\uFEFF]*[=+\-@]/u.test(value) ? `'${value}` : value;
}

const navItems: { href: string; label: string; icon: typeof LayoutDashboard; testId?: string }[] = [
  { href: '/app', label: 'Overview', icon: LayoutDashboard },
  { href: '/app/changes', label: 'Change log', icon: FileSearch },
  { href: '/app/status', label: 'Provider status', icon: Activity },
  { href: '/app/vendors', label: 'Vendors', icon: Layers3 },
  { href: '/app/services', label: 'Systems & services', icon: Database },
  { href: '/app/feedback', label: 'Feedback', icon: MessageSquareText },
  { href: '/app/help', label: 'Help center', icon: LifeBuoy },
  { href: '/app/settings', label: 'Settings', icon: Settings2 },
];

function formatDate(value?: string | null, withTime = false) {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    ...(withTime ? { hour: 'numeric', minute: '2-digit' } : { year: 'numeric' }),
  }).format(date);
}

function dateInputBoundary(value: string, nextDay = false) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  if (
    date.getFullYear() !== Number(year)
    || date.getMonth() !== Number(month) - 1
    || date.getDate() !== Number(day)
  ) return null;
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.getTime();
}

function relativeDate(value?: string | null) {
  if (!value) return 'unknown';
  const date = new Date(value).getTime();
  if (Number.isNaN(date)) return 'unknown';
  const hours = Math.max(0, Math.round((Date.now() - date) / 3600000));
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'The signal could not be loaded. Try again.';
}

function apiResponseErrorMessage(error: unknown, fallback: string) {
  if (
    error &&
    typeof error === 'object' &&
    'data' in error &&
    error.data &&
    typeof error.data === 'object' &&
    'error' in error.data &&
    typeof error.data.error === 'string'
  ) {
    return error.data.error;
  }
  return error instanceof Error ? error.message : fallback;
}

function billingPortalErrorMessage(error: unknown) {
  if (error instanceof BillingPortalTimeoutError) {
    return 'The billing portal request timed out. Please try again.';
  }
  if (error && typeof error === 'object' && 'status' in error) {
    if (error.status === 403 && 'data' in error && error.data && typeof error.data === 'object' && 'error' in error.data && typeof error.data.error === 'string') {
      return error.data.error;
    }
    if (error.status === 409) return 'This billing workspace does not have a paid subscription to manage.';
  }
  return 'Billing management could not be opened. Please try again.';
}

const BILLING_PORTAL_TIMEOUT_MS = 10_000;

class BillingPortalTimeoutError extends Error {
  constructor() {
    super('The billing portal request timed out.');
    this.name = 'BillingPortalTimeoutError';
  }
}

const BILLING_PORTAL_CROSS_TAB_CHANNEL = 'vendors-eye-paddle-portal-session';

async function createCoordinatedBillingPortalSession(
  workspaceId: string | null | undefined,
  signal: AbortSignal,
) {
  const createSession = () => createPaddlePortalSession({ signal });
  if (
    !workspaceId ||
    typeof BroadcastChannel === 'undefined' ||
    typeof navigator === 'undefined' ||
    !navigator.locks
  ) {
    return createSession();
  }

  const channelName = `${BILLING_PORTAL_CROSS_TAB_CHANNEL}:${encodeURIComponent(workspaceId)}`;
  const channel = new BroadcastChannel(channelName);
  let sharedPortalUrl: string | null = null;
  let peerRequestFailed = false;
  channel.addEventListener('message', (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (
      typeof message !== 'object' ||
      message === null ||
      !('workspaceId' in message) ||
      message.workspaceId !== workspaceId
    ) return;

    if (
      'type' in message &&
      message.type === 'completed' &&
      'portalUrl' in message &&
      typeof message.portalUrl === 'string'
    ) {
      sharedPortalUrl = message.portalUrl;
    } else if ('type' in message && message.type === 'failed') {
      peerRequestFailed = true;
    }
  });

  try {
    return await navigator.locks.request(
      `${channelName}:lock`,
      { mode: 'exclusive', signal },
      async () => {
        if (signal.aborted) {
          throw signal.reason ?? new DOMException('The request was aborted.', 'AbortError');
        }
        if (sharedPortalUrl) return { portalUrl: sharedPortalUrl };
        if (peerRequestFailed) {
          throw new Error('Billing management could not be opened. Please try again.');
        }
        try {
          const result = await createSession();
          if (signal.aborted) {
            throw signal.reason ?? new DOMException('The request was aborted.', 'AbortError');
          }
          channel.postMessage({
            type: 'completed',
            workspaceId,
            portalUrl: result.portalUrl,
          });
          return result;
        } catch (error) {
          channel.postMessage({ type: 'failed', workspaceId });
          throw error;
        }
      },
    );
  } finally {
    channel.close();
  }
}

function isWorkspaceProfileSetupConflict(error: unknown) {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 409) {
    return false;
  }
  if (!('data' in error) || !error.data || typeof error.data !== 'object' || !('error' in error.data)) {
    return false;
  }
  return typeof error.data.error === 'string'
    && /workspace profile (?:was configured by another setup action|has already been configured)/i.test(error.data.error);
}

function exposureProfileInput(profile: ExposureProfile): ExposureProfileInput {
  return {
    companyName: profile.companyName,
    environment: profile.environment,
    dataTypes: profile.dataTypes,
    trafficTier: profile.trafficTier,
  };
}

function ProfileSetupConflictNotice({
  profile,
  testIdPrefix,
  onUseSavedProfile,
  refreshFailed = false,
  onRetryRefresh,
}: {
  profile?: ExposureProfile;
  testIdPrefix: string;
  onUseSavedProfile: () => void;
  refreshFailed?: boolean;
  onRetryRefresh?: () => void;
}) {
  return (
    <section
      role="status"
      data-testid={`${testIdPrefix}-conflict`}
      className="rounded-[10px] border border-[#d8be8f] bg-[#fbf3df] p-4 text-[#594b31]"
    >
      <p className="text-[12px] font-semibold">Another member finished setting up this workspace first.</p>
      <p className="mt-1 text-[11px] leading-5">
        {profile?.onboardingComplete
          ? 'Your entries are still in the form. Compare them with the latest shared profile below, then edit and save to update it. You can also start from the saved values; that will replace your current entries.'
          : 'Your entries are still in the form while we load the latest shared profile. Once it appears, compare the values and save your edits to update the shared profile.'}
      </p>
      {refreshFailed && (
        <div className="mt-2 text-[11px] leading-5">
          <p>The latest shared profile could not be loaded yet. Your entries are still here.</p>
          {onRetryRefresh && <button type="button" onClick={onRetryRefresh} className="mt-1 font-semibold underline underline-offset-2">Try loading it again</button>}
        </div>
      )}
      {profile?.onboardingComplete && (
        <>
          <dl className="mt-3 grid gap-x-4 gap-y-2 rounded-[8px] border border-[#e7d7b5] bg-[#fffaf0] p-3 text-[11px] sm:grid-cols-2">
            <div><dt className="font-semibold text-[#85714c]">Company</dt><dd data-testid={`${testIdPrefix}-saved-company`} className="mt-0.5 break-words text-[#493f30]">{profile.companyName}</dd></div>
            <div><dt className="font-semibold text-[#85714c]">Environment</dt><dd className="mt-0.5 capitalize text-[#493f30]">{profile.environment}</dd></div>
            <div><dt className="font-semibold text-[#85714c]">Data types</dt><dd className="mt-0.5 text-[#493f30]">{profile.dataTypes.join(', ') || 'None selected'}</dd></div>
            <div><dt className="font-semibold text-[#85714c]">Traffic tier</dt><dd className="mt-0.5 capitalize text-[#493f30]">{profile.trafficTier}</dd></div>
          </dl>
          <button
            type="button"
            onClick={onUseSavedProfile}
            data-testid={`${testIdPrefix}-use-saved-profile`}
            className="mt-3 rounded-[8px] border border-[#cbb27e] bg-[#fffaf0] px-3 py-2 text-[11px] font-semibold text-[#594b31] hover:bg-white"
          >
            Start from the latest shared profile
          </button>
        </>
      )}
    </section>
  );
}

function analysisFailureMessage(
  analysisError: string | null | undefined,
) {
  if (analysisError && /\b(?:timed out|timeout|timed-out)\b/i.test(analysisError)) {
    return 'The AI analysis took too long to finish. Try again; if it continues, contact your workspace administrator.';
  }
  return 'The AI analysis could not be completed. Try again; if it continues, contact your workspace administrator.';
}

function analysisRetryFailureMessage(message: string) {
  if (/\balready in progress\b/i.test(message)) return message;
  return 'The analysis could not be completed. Try again; if it continues, contact your workspace administrator.';
}

function severityMeta(severity?: string) {
  const values: Record<string, { label: string; className: string; icon: typeof TriangleAlert }> = {
    critical: { label: 'Critical', className: 'bg-[#f7d9d2] text-[#9b352d] border-[#e9b7ad]', icon: AlertCircle },
    high: { label: 'High', className: 'bg-[#f5e3bd] text-[#8a5a12] border-[#e7c987]', icon: TriangleAlert },
    medium: { label: 'Medium', className: 'bg-[#dce9e4] text-[#2f766b] border-[#bfd6cd]', icon: Activity },
    low: { label: 'Low', className: 'bg-[#dce6e9] text-[#486872] border-[#c4d4d9]', icon: CheckCircle2 },
  };
  return values[severity ?? 'low'] ?? values.low;
}

function StatusBadge({ status }: { status: string }) {
  const resolved = status === 'resolved';
  return (
    <span
      data-testid={`status-change-${status}`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.11em] ${
        resolved
          ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]'
          : 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]'
      }`}
    >
      {resolved ? <Check size={12} /> : <Clock3 size={12} />}
      {resolved ? 'Resolved' : 'Needs review'}
    </span>
  );
}

function SeverityBadge({ severity }: { severity: string }) {
  const meta = severityMeta(severity);
  const Icon = meta.icon;
  return (
    <span
      data-testid={`badge-severity-${severity}`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.1em] ${meta.className}`}
    >
      <Icon size={12} />
      {meta.label}
    </span>
  );
}

function AnalysisBadge({ status }: { status: ChangeSummary['analysisStatus'] }) {
  const failed = status === 'failed';
  const complete = status === 'complete';
  return (
    <span
      data-testid={`status-analysis-${status}`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[.1em] ${
        failed
          ? 'border-[#e1b8ae] bg-[#f8e5df] text-[#9b463a]'
          : complete
            ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]'
            : 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]'
      }`}
    >
      {failed ? <XCircle size={12} /> : complete ? <Sparkles size={12} /> : <RefreshCw size={12} className={status === 'analyzing' ? 'animate-spin' : ''} />}
      {failed ? 'Analysis failed' : complete ? 'AI analyzed' : status === 'not_required' ? 'Source-only evidence' : status === 'analyzing' ? 'Analyzing' : 'Analysis pending'}
    </span>
  );
}

function AppShell({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const { signOutPending, signOutError, runSignOut } = useSignOutFlow();
  const profileMenuRef = useRef<HTMLDivElement>(null);
  const { user } = useUser();
  const { signOut } = useAuthActions();

  const { data: session } = useGetAuthSession();
  const isAdmin = session?.user?.role === 'admin';
  const isPlatformOperator = session?.user?.platformOperator === true;

  const visibleNavItems = useMemo(() => {
    const items = [...navItems];
    if (isAdmin) items.push({ href: '/app/admin', label: 'Workspace admin', icon: ShieldCheck, testId: 'link-nav-administration' });
    if (isPlatformOperator) items.push({ href: '/platform', label: 'Platform console', icon: Globe2 });
    return items;
  }, [isAdmin, isPlatformOperator]);

  const activeLabel = visibleNavItems.find((item) => item.href === location)?.label
    ?? ((location === '/changes' || location === '/app/changes')
      ? 'Change log'
      : (location.startsWith('/changes/') || location.startsWith('/app/changes/'))
        ? 'Change detail'
        : location.startsWith('/app/admin')
          ? 'Workspace admin'
          : location === '/app/status'
            ? 'Provider status'
          : location.startsWith('/platform')
            ? 'Platform console'
            : 'Vendors Eye');

  const initials = [user?.firstName?.[0], user?.lastName?.[0]].filter(Boolean).join('') || user?.primaryEmailAddress?.emailAddress.slice(0, 2).toUpperCase() || 'NW';
  const handleSignOut = () => {
    void runSignOut(async () => {
      await signOut({ redirectUrl: publicBaseRoute });
      trackEvent('account_signed_out');
      setProfileMenuOpen(false);
    });
  };

  useEffect(() => {
    if (!profileMenuOpen) return;

    const closeOnOutsideClick = (event: PointerEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(event.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setProfileMenuOpen(false);
    };

    document.addEventListener('pointerdown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [profileMenuOpen]);

  return (
    <div className="noise-layer signal-shell flex min-h-[100dvh]">
      {sidebarOpen && (
        <button
          type="button"
          aria-label="Close navigation"
          data-testid="button-close-navigation"
          className="fixed inset-0 z-30 bg-[#162b34]/30 backdrop-blur-[2px] md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside className={`mesh-bg fixed inset-y-0 left-0 z-40 flex w-[264px] flex-col border-r border-[#34505b] px-4 py-5 text-[#e6eee8] transition-transform duration-300 md:static md:translate-x-0 ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <div className="flex items-center gap-3 px-3">
          <BrandMark />
          <div>
            <p className="font-display text-[17px] font-semibold tracking-[-.025em]">Vendors Eye</p>
            <p className="font-mono text-[9px] uppercase tracking-[.18em] text-[#8eafb0]">Signal room / 01</p>
          </div>
          <button type="button" aria-label="Close navigation" data-testid="button-close-navigation-sidebar" className="ml-auto rounded-md p-1 text-[#8eafb0] hover:bg-[#31505b] md:hidden" onClick={() => setSidebarOpen(false)}>
            <X size={17} />
          </button>
        </div>
        <div className="my-7 h-px signal-line opacity-60" />
        <WorkspaceSwitcher />
        <p className="px-3 font-mono text-[9px] uppercase tracking-[.2em] text-[#739395]">Operations</p>
        <nav className="mt-3 space-y-1.5" aria-label="Primary navigation">
          {visibleNavItems.map((item) => {
            const active = item.href === location || (item.href === '/changes' && location.startsWith('/changes/')) || (item.href === '/app/admin' && location.startsWith('/app/admin'));
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                data-testid={item.testId ?? `link-nav-${item.label.toLowerCase().replace(' ', '-')}`}
                onClick={() => setSidebarOpen(false)}
                className={`group flex items-center gap-3 rounded-[10px] px-3 py-2.5 text-[13px] transition-colors ${active ? 'bg-[#d9ede4] font-semibold text-[#1e4d4a]' : 'text-[#b8ceca] hover:bg-[#294852] hover:text-[#eef5ee]'}`}
              >
                <Icon size={17} strokeWidth={active ? 2.3 : 1.7} />
                <span>{item.label}</span>
                {item.href === '/changes' && (
                  <span className="ml-auto rounded-full bg-[#d2a14a]/20 px-1.5 py-0.5 font-mono text-[9px] text-[#e7be6a]">live</span>
                )}
              </Link>
            );
          })}
        </nav>
        <div className="mt-auto">
          <div className="flex items-center gap-2 border-t border-[#34505b] px-2 pt-4 text-[11px] text-[#88a8a7]">
            <LifeBuoy size={14} />
            <span>Need a second set of eyes?</span>
            <Link href="/app/feedback" data-testid="link-share-feedback" className="ml-auto font-semibold text-[#d3e8df] hover:text-[#e8c16d]">Share feedback</Link>
          </div>
        </div>
      </aside>
      <main className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex h-[68px] items-center justify-between border-b border-[#dedbd1]/80 bg-[#f3f1eb]/90 px-5 backdrop-blur-md sm:px-8 lg:px-10">
          <div className="flex items-center gap-3">
            <button type="button" aria-label="Open navigation" data-testid="button-open-navigation" className="rounded-lg p-2 text-[#52636a] hover:bg-[#e6e3db] md:hidden" onClick={() => setSidebarOpen(true)}>
              <Menu size={20} />
            </button>
            <div className="hidden items-center gap-2 font-mono text-[10px] uppercase tracking-[.16em] text-[#7a8585] sm:flex">
              <span className="text-[#abb2ad]">{location.startsWith('/platform') ? 'Vendors Eye' : 'Workspace'}</span><ChevronRight size={12} /><span className="text-[#405b5d]">{activeLabel}</span>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <div className="hidden items-center gap-2 rounded-full border border-[#dbd8cf] bg-[#eeece6] px-3 py-1.5 text-[11px] text-[#657474] sm:flex">
              <Command size={13} /><span className="font-mono text-[10px]">K</span><span className="text-[#9ba4a0]">Quick search</span>
            </div>
            {session?.user?.workspaceId && !location.startsWith('/platform') && (
              <NotificationInboxControls
                key={session.user.workspaceId}
                workspaceId={session.user.workspaceId}
              />
            )}
            <Link href="/app/settings" data-testid="link-header-settings" className="grid size-9 place-items-center rounded-full border border-[#d8d5cc] bg-[#f8f7f2] text-[#58716f] transition hover:border-[#a9c9bd] hover:text-[#2b756f]">
              <Settings2 size={16} />
            </Link>
            <div ref={profileMenuRef} className="relative">
              <button
                type="button"
                title="Open account menu"
                aria-label="Open account menu"
                aria-expanded={profileMenuOpen}
                aria-haspopup="menu"
                aria-controls="profile-menu"
                data-testid="button-profile-menu"
                onClick={() => setProfileMenuOpen((open) => !open)}
                className="grid size-9 place-items-center rounded-full bg-[#d5e5de] font-display text-[12px] font-semibold text-[#28665d] transition hover:bg-[#f4dfb7] hover:text-[#8a5a12]"
              >
                {initials}
              </button>
              {profileMenuOpen && (
                <div
                  id="profile-menu"
                  role="menu"
                  aria-label="Account menu"
                  className="absolute right-0 top-[calc(100%+10px)] z-50 w-[250px] overflow-hidden rounded-[13px] border border-[#d8d5cc] bg-[#f8f7f2] p-2 shadow-[0_16px_35px_rgba(35,54,56,.16)]"
                >
                  <div className="border-b border-[#e5e2d9] px-3 pb-3 pt-2">
                    <p className="font-display text-[13px] font-semibold text-[#263a40]">{user?.fullName || 'Your account'}</p>
                    <p className="mt-1 truncate text-[11px] text-[#74817d]">{user?.primaryEmailAddress?.emailAddress || 'Signed-in account'}</p>
                  </div>
                  <Link
                    href="/app/settings"
                    role="menuitem"
                    data-testid="link-profile-settings"
                    onClick={() => setProfileMenuOpen(false)}
                    className="mt-1 flex items-center gap-2 rounded-[9px] px-3 py-2.5 text-[12px] text-[#48615f] transition hover:bg-[#e9f0eb] hover:text-[#28665d]"
                  >
                    <Settings2 size={14} />
                    Account settings
                  </Link>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="button-menu-sign-out"
                    onClick={() => void handleSignOut()}
                    disabled={signOutPending}
                    aria-busy={signOutPending}
                    className="mt-1 flex w-full items-center gap-2 rounded-[9px] px-3 py-2.5 text-left text-[12px] text-[#9b463a] transition hover:bg-[#f8e5df] disabled:cursor-wait disabled:opacity-60"
                  >
                    {signOutPending ? <RefreshCw size={14} className="animate-spin" /> : <LogOut size={14} />}
                    {signOutPending ? 'Signing out…' : 'Sign out'}
                  </button>
                  {signOutError && <p role="alert" data-testid="status-menu-sign-out-error" className="px-3 py-2 text-[11px] leading-4 text-[#9b463a]">{signOutError}</p>}
                </div>
              )}
            </div>
          </div>
        </header>
        <div className="page-enter px-5 py-7 sm:px-8 lg:px-10 lg:py-9">{children}</div>
      </main>
    </div>
  );
}

function PageHeading({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: ReactNode }) {
  return (
    <div className="mb-7 flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
      <div>
        <p className="font-mono text-[10px] uppercase tracking-[.2em] text-[#ad7830]">{eyebrow}</p>
        <h1 data-testid="heading-page-title" className="mt-2 font-display text-[clamp(30px,4vw,46px)] font-semibold leading-[1.03] tracking-[-.045em] text-[#1e3037]">{title}</h1>
        <p className="mt-3 max-w-[650px] text-[14px] leading-6 text-[#6a7776]">{description}</p>
      </div>
      {action}
    </div>
  );
}

function RefreshButton({ onClick, pending = false, label = 'Refresh' }: { onClick: () => void; pending?: boolean; label?: string }) {
  return (
    <button type="button" onClick={onClick} disabled={pending} data-testid="button-refresh-data" className="inline-flex items-center gap-2 rounded-[9px] border border-[#cfcbc1] bg-[#f8f7f2] px-3.5 py-2.5 text-[12px] font-semibold text-[#4d6262] transition hover:border-[#96bbb0] hover:bg-[#edf4ef] disabled:cursor-wait disabled:opacity-60">
      <RefreshCw size={14} className={pending ? 'animate-spin' : ''} /> {label}
    </button>
  );
}

function SkeletonBlock({ className = '' }: { className?: string }) {
  return <div className={`skeleton rounded-lg ${className}`} aria-label="Loading" />;
}

function LoadingPanel({ rows = 3 }: { rows?: number }) {
  return (
    <div className="rounded-[15px] border border-[#dfdcd2] bg-[#f8f7f2] p-5" data-testid="state-loading">
      <div className="flex items-center justify-between"><SkeletonBlock className="h-4 w-32" /><SkeletonBlock className="h-7 w-20" /></div>
      <div className="mt-5 space-y-3">{Array.from({ length: rows }).map((_, index) => <SkeletonBlock key={index} className="h-14 w-full" />)}</div>
    </div>
  );
}

function ErrorPanel({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-[15px] border border-[#e8c8bf] bg-[#fcf2ed] p-7" data-testid="state-error">
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-full bg-[#f2d8cf] text-[#a74b3e]"><XCircle size={18} /></div>
        <div><h2 className="font-display text-[17px] font-semibold text-[#713c36]">Signal interrupted</h2><p className="mt-1 text-[13px] leading-5 text-[#8b5e56]">{message}</p></div>
      </div>
      <button type="button" data-testid="button-retry-data" onClick={onRetry} className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#a74b3e] px-3.5 py-2 text-[12px] font-semibold text-[#fff6f0] transition hover:bg-[#8e3f35]"><RefreshCw size={14} /> Try again</button>
    </div>
  );
}

function AccessPanel({ returnTo }: { returnTo?: string }) {
  const authHref = (path: string) => returnTo
    ? `${path}?returnTo=${encodeURIComponent(returnTo)}`
    : path;
  return (
    <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-5 py-10">
      <main className="w-full max-w-[470px] rounded-[18px] border border-[#dedbd1] bg-[#f8f7f2] p-7 shadow-[0_22px_50px_rgba(47,54,47,.12)] sm:p-9">
        <div className="flex items-center gap-3">
          <BrandMark />
          <div>
            <p className="font-display text-[17px] font-semibold tracking-[-.025em] text-[#263a40]">Vendors Eye</p>
            <p className="font-mono text-[9px] uppercase tracking-[.18em] text-[#82908a]">Protected signal room</p>
          </div>
        </div>
        <div className="mt-9 grid size-11 place-items-center rounded-[13px] bg-[#e1ebe5] text-[#347b70]"><LockKeyhole size={20} /></div>
        <h1 className="mt-5 font-display text-[30px] font-semibold leading-[1.05] tracking-[-.045em] text-[#1e3037]">Your signal room is ready.</h1>
        <p className="mt-3 text-[13px] leading-6 text-[#6a7776]">Create an account or sign in to monitor provider changes, protect your exposure profile, and keep operational decisions moving.</p>
        <div className="mt-7 grid gap-3 sm:grid-cols-2">
          <Link href={authHref("/sign-in")} data-testid="link-sign-in" className="inline-flex items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-3 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f]"><LockKeyhole size={14} /> Sign in</Link>
          <Link href={authHref("/sign-up")} data-testid="link-sign-up" className="inline-flex items-center justify-center gap-2 rounded-[8px] border border-[#b8d0c4] bg-[#e8f1eb] px-4 py-3 text-[12px] font-semibold text-[#28685f] transition hover:border-[#397c70]"><UsersRound size={14} /> Create account</Link>
        </div>
        <p className="mt-5 text-center font-mono text-[10px] uppercase tracking-[.12em] text-[#929c95]">Secure sign-in powered by Vendors Eye</p>
      </main>
    </div>
  );
}

function AuthGate({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const returnTo = location === "/checkout/start" && typeof window !== "undefined"
    ? `${location}${window.location.search}`
    : undefined;
  return <SessionAccessGate signedOutContent={<AccessPanel returnTo={returnTo} />} signOutRedirect={publicBaseRoute}>
    {children}
  </SessionAccessGate>;
}

const onboardingSteps = [
  { label: 'Company', title: 'Tell us who we are protecting.' },
  { label: 'Environment', title: 'Where does your most important workload run?' },
  { label: 'Data types', title: 'What kind of data could be exposed?' },
  { label: 'Traffic', title: 'How much traffic should shape urgency?' },
  { label: 'Providers', title: 'Choose the providers your team depends on.' },
];

const dataTypeOptions = [
  'Customer prompts',
  'Source code',
  'Internal documents',
  'Personal data',
  'Financial data',
  'Health data',
  'Credentials and secrets',
  'Analytics and telemetry',
] as const;

function dataTypeTestId(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function DataTypeSelector({
  value,
  onChange,
  testIdPrefix,
  autoFocus = false,
  className = '',
}: {
  value: string[];
  onChange: (value: string[]) => void;
  testIdPrefix: string;
  autoFocus?: boolean;
  className?: string;
}) {
  const options = [...dataTypeOptions, ...value.filter((item) => !dataTypeOptions.includes(item as typeof dataTypeOptions[number]))];
  const toggle = (dataType: string) => {
    onChange(value.includes(dataType)
      ? value.filter((item) => item !== dataType)
      : [...value, dataType]);
  };

  return (
    <fieldset className={className}>
      <legend className="text-[11px] font-semibold text-[#5d706d]">Data types handled</legend>
      <p className="mt-1 text-[10px] font-normal text-[#929c95]">Select all that apply.</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {options.map((dataType, index) => {
          const selected = value.includes(dataType);
          return (
            <label
              key={dataType}
              className={`flex cursor-pointer items-center gap-2.5 rounded-[9px] border px-3 py-2.5 text-[12px] font-medium transition ${
                selected
                  ? 'border-[#397c70] bg-[#e1eee8] text-[#28685f]'
                  : 'border-[#d8d5cb] bg-[#fbfaf6] text-[#5d706d] hover:border-[#a9c9bd]'
              }`}
            >
              <input
                type="checkbox"
                autoFocus={autoFocus && index === 0}
                checked={selected}
                onChange={() => toggle(dataType)}
                data-testid={`${testIdPrefix}-${dataTypeTestId(dataType)}`}
                className="sr-only"
              />
              <span className={`grid size-4 shrink-0 place-items-center rounded-[4px] border ${selected ? 'border-[#397c70] bg-[#397c70] text-white' : 'border-[#b9beb8] bg-white'}`}>
                {selected && <Check size={11} strokeWidth={3} />}
              </span>
              <span>{dataType}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function OnboardingPage({
  onComplete,
  onProfileConflict,
  sharedProfile,
  profileRefreshFailed,
  canImportLegacyProfile,
}: {
  onComplete: () => void;
  onProfileConflict: () => void;
  sharedProfile?: ExposureProfile;
  profileRefreshFailed: boolean;
  canImportLegacyProfile: boolean;
}) {
  const { userId } = useAuth();
  const mutationIdentity = userId ?? null;
  const session = useGetAuthSession();
  const activeWorkspaceId = session.data?.user.workspaceId ?? null;
  const billingSummary = useGetPaddleBillingSummary({
    query: {
      queryKey: [...getGetPaddleBillingSummaryQueryKey(), activeWorkspaceId],
      enabled: activeWorkspaceId !== null && session.data?.user.role === 'admin',
      staleTime: 0,
    },
  });
  const paidPlanIsActive = billingSummary.data?.workspaceId === activeWorkspaceId
    && (billingSummary.data.plan === 'pro' || billingSummary.data.plan === 'team')
    && (billingSummary.data.status === 'active' || billingSummary.data.status === 'trialing')
    && Boolean(billingSummary.data.currentPeriodEndsAt)
    && new Date(billingSummary.data.currentPeriodEndsAt!).getTime() > Date.now();
  const maxSelectableProviders = paidPlanIsActive ? 5 : 2;
  const vendors = useListVendors();
  const monitoringMutation = useUpdateVendorMonitoring();
  const update = useUpdateExposureProfile();
  const importLegacy = useImportLegacyExposureProfile();
  const queryClientInstance = useQueryClient();
  const [step, setStep] = useState(0);
  const [selectedProviderIds, setSelectedProviderIds] = useState<number[]>([]);
  const [providerSelectionInitialized, setProviderSelectionInitialized] = useState(false);
  const [form, setForm] = useState<ExposureProfileInput>({
    companyName: '',
    environment: 'production',
    dataTypes: [],
    trafficTier: 'medium',
  });
  const [error, setError] = useState('');
  const [setupConflict, setSetupConflict] = useState(false);
  const [savingProviders, setSavingProviders] = useState(false);
  const [pendingLegacyImport, setPendingLegacyImport] = useState(false);

  useEffect(() => {
    if (providerSelectionInitialized || vendors.isLoading || vendors.isError || !vendors.data) return;
    const activeProviderIds = vendors.data.filter((vendor) => vendor.monitored).map((vendor) => vendor.id);
    if (activeProviderIds.length <= maxSelectableProviders) {
      setSelectedProviderIds(activeProviderIds);
    }
    setProviderSelectionInitialized(true);
  }, [maxSelectableProviders, providerSelectionInitialized, vendors.data, vendors.isError, vendors.isLoading]);

  const setField = <K extends keyof ExposureProfileInput>(key: K, value: ExposureProfileInput[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const handleProfileConflict = () => {
    setSetupConflict(true);
    onProfileConflict();
  };

  const next = () => {
    if (step === 0 && !form.companyName.trim()) {
      setError('Add your company name before continuing.');
      return;
    }
    if (step === 2 && form.dataTypes.length === 0) {
      setError('Select at least one data type so impact can be weighted correctly.');
      return;
    }
    if (step === 4 && selectedProviderIds.length === 0) {
      setError('Choose at least one provider to monitor.');
      return;
    }
    setError('');
    setStep((current) => Math.min(onboardingSteps.length - 1, current + 1));
  };

  const toggleProviderSelection = (providerId: number) => {
    setSelectedProviderIds((current) => {
      if (current.includes(providerId)) return current.filter((id) => id !== providerId);
      if (current.length >= maxSelectableProviders) return current;
      return [...current, providerId];
    });
    setError('');
  };

  const saveProviderSelection = async (
    mutationContext: ReturnType<typeof captureMutationContext>,
  ): Promise<boolean> => {
    if (selectedProviderIds.length === 0) {
      setError('Choose at least one provider to monitor.');
      return false;
    }
    if (!vendors.data || vendors.isError) {
      setError('The provider catalog is unavailable. Retry the provider list before finishing setup.');
      return false;
    }
    setSavingProviders(true);
    try {
      const selected = new Set(selectedProviderIds);
      const providersToUpdate = [
        ...vendors.data.filter((vendor) => vendor.monitored && !selected.has(vendor.id)),
        ...vendors.data.filter((vendor) => !vendor.monitored && selected.has(vendor.id)),
      ];
      for (const vendor of providersToUpdate) {
        const updated = await monitoringMutation.mutateAsync({
          vendorId: vendor.id,
          data: { monitored: selected.has(vendor.id) },
        });
        applyVendorMonitoringSuccessIfCurrent(queryClientInstance, mutationContext, updated);
      }
      return isCurrentMutationContext(mutationContext);
    } catch {
      if (isCurrentMutationContext(mutationContext)) {
        setError('We couldn’t save your provider choices. Your selection is still here—try finishing setup again.');
      }
      return false;
    } finally {
      setSavingProviders(false);
    }
  };

  const save = async () => {
    const payload = { ...form, companyName: form.companyName.trim() };
    if (!payload.companyName || payload.dataTypes.length === 0) {
      setError('Complete the required company and data type details first.');
      return;
    }
    if (selectedProviderIds.length === 0) {
      setError('Choose at least one provider to monitor.');
      return;
    }
    if (!vendors.data || vendors.isError) {
      setError('The provider catalog is unavailable. Retry the provider list before finishing setup.');
      return;
    }
    setError('');
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    if (!await saveProviderSelection(mutationContext)) return;
    update.mutate({ data: payload }, {
      onSuccess: (profile) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClientInstance.setQueryData(getGetExposureProfileQueryKey(), profile);
        setSetupConflict(false);
        trackCampaignEvent('onboarding_completed');
        onComplete();
      },
      onError: (mutationError) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        if (isWorkspaceProfileSetupConflict(mutationError)) handleProfileConflict();
      },
    });
  };
  const importSavedProfile = async () => {
    if (!pendingLegacyImport) {
      setPendingLegacyImport(true);
      setStep(onboardingSteps.length - 1);
      setError('');
      return;
    }
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    if (!await saveProviderSelection(mutationContext)) return;
    importLegacy.mutate(undefined, {
      onSuccess: (profile) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClientInstance.setQueryData(getGetExposureProfileQueryKey(), profile);
        setSetupConflict(false);
        trackCampaignEvent('onboarding_completed');
        onComplete();
      },
      onError: (mutationError) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        if (isWorkspaceProfileSetupConflict(mutationError)) handleProfileConflict();
      },
    });
  };
  const useLatestSharedProfile = () => {
    if (!sharedProfile?.onboardingComplete) return;
    setForm(exposureProfileInput(sharedProfile));
    setStep(0);
    setError('');
  };

  const current = onboardingSteps[step];
  return (
    <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-5 py-10">
      <main className="w-full max-w-[660px] rounded-[18px] border border-[#dedbd1] bg-[#f8f7f2] p-6 shadow-[0_22px_50px_rgba(47,54,47,.12)] sm:p-9" data-testid="page-onboarding">
        <div className="flex items-center gap-3">
          <BrandMark />
          <div>
            <p className="font-display text-[17px] font-semibold tracking-[-.025em] text-[#263a40]">Vendors Eye</p>
            <p className="font-mono text-[9px] uppercase tracking-[.18em] text-[#82908a]">First-run setup</p>
          </div>
          <span className="ml-auto font-mono text-[10px] uppercase tracking-[.12em] text-[#8c9891]">{step + 1} / {onboardingSteps.length}</span>
        </div>
        <div className="mt-8 flex gap-1.5" aria-label="Onboarding progress">
          {onboardingSteps.map((item, index) => <div key={item.label} className={`h-1.5 flex-1 rounded-full ${index <= step ? 'bg-[#397c70]' : 'bg-[#e2e0d7]'}`} />)}
        </div>
        <p className="mt-8 font-mono text-[10px] uppercase tracking-[.18em] text-[#ad7830]">Workspace profile / {current.label}</p>
        <h1 className="mt-2 font-display text-[clamp(28px,5vw,40px)] font-semibold leading-[1.05] tracking-[-.045em] text-[#1e3037]">{current.title}</h1>
        <p className="mt-3 text-[13px] leading-6 text-[#6a7776]">Your organization shares one exposure profile for provider-change scoring. You can update it later in Settings.</p>
        <section className="mt-5 rounded-[10px] border border-[#c9dcd1] bg-[#edf4ed] p-4" data-testid="panel-onboarding-systems-services">
          <p className="text-[12px] font-semibold text-[#315b53]">Next: map your systems &amp; services</p>
          <p className="mt-1 text-[11px] leading-5 text-[#667b73]">After this shared profile, list the applications, workflows, or services your company relies on and link each to its monitored vendors. When a vendor changes, these links suggest possible impacts for your team to confirm on the change details page, where a member can own the review.</p>
        </section>

        {setupConflict && <div className="mt-5"><ProfileSetupConflictNotice profile={sharedProfile} testIdPrefix="status-onboarding" onUseSavedProfile={useLatestSharedProfile} refreshFailed={profileRefreshFailed} onRetryRefresh={onProfileConflict} /></div>}
        {canImportLegacyProfile && <section className="mt-5 rounded-[10px] border border-[#c9dcd1] bg-[#edf4ed] p-4" data-testid="panel-import-legacy-profile"><p className="text-[12px] font-semibold text-[#315b53]">Use your saved profile</p><p className="mt-1 text-[11px] leading-5 text-[#667b73]">Copy your completed personal profile into this shared workspace profile. Your saved personal copy will remain unchanged.</p>{pendingLegacyImport && <p className="mt-2 text-[11px] leading-5 text-[#315b53]" data-testid="status-onboarding-pending-legacy-import">Choose your providers below, then use “Use my saved profile” to finish setup.</p>}<button type="button" onClick={() => void importSavedProfile()} disabled={importLegacy.isPending || savingProviders} data-testid="button-import-legacy-profile" className="mt-3 inline-flex items-center gap-2 rounded-[8px] border border-[#91b9a8] bg-[#f8fbf6] px-3 py-2 text-[11px] font-semibold text-[#28685f] disabled:opacity-60">{importLegacy.isPending || savingProviders ? <RefreshCw size={13} className="animate-spin" /> : <ArrowRight size={13} />}{importLegacy.isPending ? 'Copying saved profile…' : savingProviders ? 'Saving provider choices…' : pendingLegacyImport ? 'Use my saved profile' : 'Use my saved profile'}</button>{importLegacy.isError && !setupConflict && <p role="alert" data-testid="status-import-legacy-profile-error" className="mt-2 text-[11px] text-[#a5483c]">The saved profile could not be copied. Your original profile is unchanged; try again.</p>}</section>}
        <div className="mt-7 min-h-[150px]">
          {step === 0 && <label className="block text-[11px] font-semibold text-[#5d706d]">Company name<input autoFocus required value={form.companyName} onChange={(event) => setField('companyName', event.target.value)} data-testid="input-onboarding-company" placeholder="Northstar AI" className="mt-2 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-3 text-[14px] text-[#3d5558] placeholder:text-[#a1aaa3]" /></label>}
          {step === 1 && <fieldset><legend className="sr-only">Primary environment</legend><div className="grid gap-3 sm:grid-cols-3">{(['production', 'staging', 'experimental'] as const).map((environment) => <button type="button" key={environment} aria-pressed={form.environment === environment} onClick={() => setField('environment', environment)} data-testid={`button-onboarding-environment-${environment}`} className={`rounded-[10px] border p-4 text-left transition ${form.environment === environment ? 'border-[#397c70] bg-[#e1eee8] text-[#28685f]' : 'border-[#dedbd1] bg-[#fbfaf6] text-[#6a7776] hover:border-[#a9c9bd]'}`}><span className="block text-[13px] font-semibold capitalize">{environment}</span><span className="mt-1 block text-[10px] leading-4 opacity-75">{environment === 'production' ? 'Customer-facing systems' : environment === 'staging' ? 'Pre-release validation' : 'Experiments and prototypes'}</span></button>)}</div></fieldset>}
          {step === 2 && <DataTypeSelector autoFocus value={form.dataTypes} onChange={(dataTypes) => setField('dataTypes', dataTypes)} testIdPrefix="checkbox-onboarding-data-type" />}
          {step === 3 && <fieldset><legend className="sr-only">Traffic tier</legend><div className="grid gap-3 sm:grid-cols-3">{(['low', 'medium', 'high'] as const).map((trafficTier) => <button type="button" key={trafficTier} aria-pressed={form.trafficTier === trafficTier} onClick={() => setField('trafficTier', trafficTier)} data-testid={`button-onboarding-traffic-${trafficTier}`} className={`rounded-[10px] border p-4 text-left transition ${form.trafficTier === trafficTier ? 'border-[#397c70] bg-[#e1eee8] text-[#28685f]' : 'border-[#dedbd1] bg-[#fbfaf6] text-[#6a7776] hover:border-[#a9c9bd]'}`}><span className="block text-[13px] font-semibold capitalize">{trafficTier}</span><span className="mt-1 block text-[10px] leading-4 opacity-75">{trafficTier === 'low' ? 'Early or limited adoption' : trafficTier === 'medium' ? 'Growing production usage' : 'High-volume critical paths'}</span></button>)}</div></fieldset>}
          {step === 4 && <section aria-labelledby="onboarding-provider-legend" data-testid="section-onboarding-providers">
            <div className="flex items-baseline justify-between gap-3">
              <h2 id="onboarding-provider-legend" className="text-[12px] font-semibold text-[#5d706d]">Providers to monitor</h2>
              <span className="font-mono text-[10px] uppercase tracking-[.1em] text-[#687a75]" data-testid="text-onboarding-provider-count">{selectedProviderIds.length} / {maxSelectableProviders} selected</span>
            </div>
            <p className="mt-2 rounded-[9px] border border-[#c9dcd1] bg-[#edf4ed] p-3 text-[12px] leading-5 text-[#315b53]" data-testid="note-onboarding-provider-limit">
              {maxSelectableProviders === 2
                ? 'Starter includes monitoring for up to 2 providers. Choose or confirm the providers your systems depend on; you can change your selection later.'
                : 'Your paid plan supports monitoring up to 5 providers. Choose or confirm the providers your systems depend on; you can change your selection later.'}
            </p>
            <p className="mt-2 text-[11px] leading-5 text-[#74817d]">Only the providers selected here will stay monitored. Any other active watches will be paused when you finish setup.</p>
            {vendors.isLoading ? <div className="mt-3 rounded-[9px] border border-[#dedbd1] bg-[#fbfaf6] p-4 text-[12px] text-[#74817d]" data-testid="state-onboarding-provider-loading">Loading providers…</div>
              : vendors.isError ? <div className="mt-3 rounded-[9px] border border-[#e4c9c2] bg-[#fbefeb] p-4" data-testid="state-onboarding-provider-error"><p className="text-[12px] text-[#8d5145]">The provider list could not be loaded. Retry before choosing.</p><button type="button" onClick={() => void vendors.refetch()} className="mt-2 text-[12px] font-semibold text-[#397c70] underline">Retry provider list</button></div>
                : <div className="mt-3 grid gap-2 sm:grid-cols-2">{(vendors.data ?? []).map((vendor) => {
                  const selected = selectedProviderIds.includes(vendor.id);
                  const limitReached = selectedProviderIds.length >= maxSelectableProviders;
                  return <button
                    type="button"
                    key={vendor.id}
                    aria-pressed={selected}
                    onClick={() => toggleProviderSelection(vendor.id)}
                    disabled={!selected && limitReached}
                    data-testid={`button-onboarding-provider-${vendor.id}`}
                    className={`flex min-h-[74px] items-center justify-between gap-3 rounded-[9px] border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${selected ? 'border-[#397c70] bg-[#e1eee8] text-[#28685f]' : 'border-[#dedbd1] bg-[#fbfaf6] text-[#5d706d] hover:border-[#a9c9bd]'}`}
                  >
                    <span><span className="block text-[12px] font-semibold">{vendor.name}</span><span className="mt-1 block text-[10px] capitalize text-[#82908a]">{vendor.category}</span></span>
                    <span className={`grid size-5 shrink-0 place-items-center rounded-full border ${selected ? 'border-[#397c70] bg-[#397c70] text-white' : 'border-[#b9beb8] bg-white'}`}>{selected && <Check size={12} strokeWidth={3} />}</span>
                  </button>;
                })}</div>}
          </section>}
        </div>
        {(error || (update.isError && !setupConflict)) && <p data-testid="status-onboarding-error" className="mt-4 text-[12px] text-[#a5483c]">{error || 'Your profile could not be saved. Your entries are still here — try again.'}</p>}
        <div className="mt-7 flex items-center justify-between border-t border-[#e5e2d9] pt-5">
          <button type="button" disabled={step === 0 || update.isPending} onClick={() => { setError(''); setStep((current) => current - 1); }} className="inline-flex items-center gap-2 rounded-[8px] border border-[#d2d0c7] px-4 py-2.5 text-[12px] font-semibold text-[#5d706d] disabled:invisible"><ArrowLeft size={14} /> Back</button>
          {step < onboardingSteps.length - 1 ? <button type="button" onClick={next} data-testid="button-onboarding-next" className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1]">Continue <ArrowRight size={14} /></button> : <button type="button" onClick={() => void (pendingLegacyImport ? importSavedProfile() : save())} disabled={update.isPending || importLegacy.isPending || savingProviders || vendors.isLoading || vendors.isError} data-testid="button-complete-onboarding" className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] disabled:opacity-60">{savingProviders ? <RefreshCw size={14} className="animate-spin" /> : update.isPending || importLegacy.isPending ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}{savingProviders ? 'Saving provider choices…' : importLegacy.isPending ? 'Copying saved profile…' : pendingLegacyImport ? 'Use my saved profile' : update.isPending ? 'Saving profile…' : setupConflict ? 'Update shared profile' : 'Enter signal room'}</button>}
        </div>
      </main>
    </div>
  );
}

function OnboardingGate({ children }: { children: ReactNode }) {
  const session = useGetAuthSession();
  const profile = useGetExposureProfile();
  const [location] = useLocation();
  const [keepOnboardingAfterConflict, setKeepOnboardingAfterConflict] = useState(false);
  const [completedWorkspaceId, setCompletedWorkspaceId] = useState<string | null>(null);
  const activeWorkspaceId = session.data?.user.workspaceId ?? null;
  if (session.isLoading) return <div className="signal-shell flex min-h-[100dvh] items-center justify-center text-[12px] text-[#6a7776]" data-testid="state-session-loading">Loading your workspace access…</div>;
  const isWorkspaceEntry = location.replace(/\/+$/, '') === '/app';
  if (session.data?.user?.role === 'admin' && !isWorkspaceEntry) {
    return <>{children}</>;
  }
  if (profile.isLoading) return <div className="signal-shell flex min-h-[100dvh] items-center justify-center text-[12px] text-[#6a7776]" data-testid="state-profile-loading">Loading your workspace profile…</div>;
  if ((profile.isError && !keepOnboardingAfterConflict) || !profile.data) return <ErrorPanel message="Your workspace profile could not be loaded. Try again to continue." onRetry={() => profile.refetch()} />;
  if ((!profile.data.onboardingComplete && !(activeWorkspaceId && completedWorkspaceId === activeWorkspaceId)) || keepOnboardingAfterConflict) return <OnboardingPage
    canImportLegacyProfile={profile.data.canImportLegacyProfile}
    sharedProfile={profile.data}
    profileRefreshFailed={profile.isError}
    onProfileConflict={() => {
      setKeepOnboardingAfterConflict(true);
      void profile.refetch();
    }}
    onComplete={() => {
      setKeepOnboardingAfterConflict(false);
      setCompletedWorkspaceId(activeWorkspaceId);
      void profile.refetch();
    }}
  />;
  return <>{children}</>;
}

function EmptyPanel({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-[225px] flex-col items-center justify-center rounded-[15px] border border-dashed border-[#cdcac0] bg-[#f8f7f2] px-5 text-center" data-testid="state-empty">
      <div className="grid size-11 place-items-center rounded-[13px] bg-[#e1ebe5] text-[#438176]"><Sparkles size={19} /></div>
      <h2 className="mt-4 font-display text-[18px] font-semibold text-[#30454a]">{title}</h2>
      <p className="mt-1.5 max-w-[360px] text-[13px] leading-5 text-[#788481]">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

function ChangeRow({ change, compact = false }: { change: ChangeSummary; compact?: boolean }) {
  const advisory = change.securityAdvisory;
  const analysisComplete = change.analysisStatus === 'complete';
  const isAdvisory = change.sourceType === 'security_advisory';
  const hasAssessment = !isAdvisory && (analysisComplete || change.summary !== null);
  const analysisPlaceholder =
    change.analysisStatus === 'failed'
      ? 'Analysis failed. The captured evidence is still available to review and retry.'
      : 'Evidence captured. The operational analysis is still pending.';
  return (
    <Link
      href={`/changes/${change.id}`}
      data-testid={`link-change-${change.id}`}
      className={`group block rounded-[12px] border border-[#e1ded5] bg-[#faf9f5] p-4 transition duration-200 hover:-translate-y-px hover:border-[#aac8bb] hover:bg-[#f3f8f4] hover:shadow-[0_8px_20px_rgba(57,89,81,.07)] ${compact ? '' : 'sm:p-5'}`}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-[10px] bg-[#e1ebe5] font-display text-[12px] font-semibold uppercase text-[#36756c]">{change.vendorName.slice(0, 2)}</div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span data-testid={`text-vendor-${change.id}`} className="font-mono text-[10px] uppercase tracking-[.12em] text-[#7c8984]">{change.vendorName}</span>
            {change.modelId?.trim() && <span className="db-model-pill" data-testid={`text-model-id-${change.id}`}><span>Vendor model ID</span><code>{change.modelId}</code></span>}
            {hasAssessment && change.severity ? <SeverityBadge severity={change.severity} /> : null}
            {advisory && <span className="inline-flex items-center rounded-full border border-[#d2c4a6] bg-[#f4eddf] px-2.5 py-1 font-mono text-[10px] uppercase tracking-[.1em] text-[#725b31]">Security advisory</span>}
            {isAdvisory && <span className={`inline-flex items-center rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[.1em] ${advisory?.applicability === 'mapped' ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]' : 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]'}`}>{advisory?.applicability === 'mapped' ? 'Mapped product' : 'Applicability unknown'}</span>}
            {!isAdvisory && !analysisComplete && <AnalysisBadge status={change.analysisStatus} />}
            <StatusBadge status={change.status} />
          </div>
          <h3 data-testid={`text-change-title-${change.id}`} className="mt-2 font-display text-[16px] font-semibold leading-[1.18] tracking-[-.018em] text-[#2c4146] group-hover:text-[#236f65]">{change.title}</h3>
          <p className="truncate-2 mt-1.5 max-w-[650px] text-[12px] leading-5 text-[#71807e]">{advisory?.description ?? (hasAssessment && change.summary ? change.summary : analysisPlaceholder)}</p>
          {hasAssessment && change.score === 0 && <p className="mt-2 text-[11px] leading-4 text-[#61736d]">No operational impact is confirmed for this workspace from the available evidence. This is not a guarantee of no risk.</p>}
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[10px] uppercase tracking-[.08em] text-[#9a9f96]">
            <span className="inline-flex items-center gap-1.5"><Clock3 size={12} />{relativeDate(change.detectedAt)}</span>
            <span className="inline-flex items-center gap-1.5"><Gauge size={12} />{advisory ? (advisory.applicability === 'mapped' ? 'Mapped product evidence' : 'Applicability unknown') : `Impact ${hasAssessment ? (change.score ?? 'unavailable') : 'pending'}`}</span>
            <span className="inline-flex items-center gap-1.5"><FileSearch size={12} />{isAdvisory ? 'Security advisory' : change.sourceType}</span>
          </div>
        </div>
        <ChevronRight size={17} className="mt-1 shrink-0 text-[#a9b1aa] transition-transform group-hover:translate-x-0.5 group-hover:text-[#3c877b]" />
      </div>
    </Link>
  );
}

function MetricCard({ label, value, note, icon: Icon, accent = 'teal' }: { label: string; value: string | number; note: string; icon: typeof Activity; accent?: 'teal' | 'amber' | 'coral' | 'blue' }) {
  const accents = { teal: 'bg-[#dcece5] text-[#347b70]', amber: 'bg-[#f4e8c9] text-[#9a691d]', coral: 'bg-[#f4dcd5] text-[#a5483c]', blue: 'bg-[#dce8eb] text-[#4b7180]' };
  return (
    <div className="rounded-[14px] border border-[#dedbd1] bg-[#f8f7f2] p-4 transition hover:border-[#c4d4ca] sm:p-5">
      <div className="flex items-start justify-between"><span className="font-mono text-[10px] uppercase tracking-[.14em] text-[#7c8984]">{label}</span><div className={`grid size-8 place-items-center rounded-[9px] ${accents[accent]}`}><Icon size={15} /></div></div>
      <div data-testid={`metric-${label.toLowerCase().replace(' ', '-')}`} className="mt-4 font-display text-[29px] font-semibold tracking-[-.045em] text-[#263a40]">{value}</div>
      <p className="mt-1 text-[11px] text-[#82908a]">{note}</p>
    </div>
  );
}

function RiskDistribution({ summary }: { summary: DashboardSummary }) {
  const risk = summary.riskDistribution;
  const total = Math.max(1, risk.critical + risk.high + risk.medium + risk.low);
  const entries = [
    { key: 'critical', label: 'Critical', color: '#ad4c3e', value: risk.critical },
    { key: 'high', label: 'High', color: '#c79232', value: risk.high },
    { key: 'medium', label: 'Medium', color: '#55998c', value: risk.medium },
    { key: 'low', label: 'Low', color: '#7895a0', value: risk.low },
  ];
  return (
    <div className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-risk-distribution">
      <div className="flex items-start justify-between"><div><p className="font-mono text-[10px] uppercase tracking-[.16em] text-[#8b948d]">Signal shape</p><h2 className="mt-1 font-display text-[19px] font-semibold tracking-[-.025em] text-[#2a3e44]">Risk distribution</h2></div><div className="grid size-9 place-items-center rounded-[10px] bg-[#e6ebe5] text-[#51736f]"><Activity size={17} /></div></div>
      <div className="mt-6 flex items-center gap-6">
        <div className="relative size-[112px] shrink-0 rounded-full" style={{ background: `conic-gradient(#ad4c3e 0 ${(risk.critical / total) * 100}%, #c79232 ${(risk.critical / total) * 100}% ${((risk.critical + risk.high) / total) * 100}%, #55998c ${((risk.critical + risk.high) / total) * 100}% ${((risk.critical + risk.high + risk.medium) / total) * 100}%, #7895a0 ${((risk.critical + risk.high + risk.medium) / total) * 100}% 100%)` }}>
          <div className="absolute inset-[13px] grid place-items-center rounded-full bg-[#f8f7f2]"><span className="font-display text-[24px] font-semibold text-[#2d4247]">{total}</span></div>
        </div>
        <div className="min-w-0 flex-1 space-y-2.5">
          {entries.map((entry) => <div key={entry.key} className="flex items-center justify-between gap-3"><span className="flex items-center gap-2 text-[12px] text-[#71807d]"><span className="size-2 rounded-full" style={{ backgroundColor: entry.color }} />{entry.label}</span><span className="font-mono text-[11px] text-[#3f5559]">{entry.value}</span></div>)}
        </div>
      </div>
      <div className="mt-6 border-t border-[#e5e2d9] pt-4 text-[11px] leading-5 text-[#84918b]">Impact is weighted against your exposure profile, not just the provider's release notes.</div>
    </div>
  );
}

function OverviewPage() {
  const dashboard = useGetDashboard();
  const session = useGetAuthSession();
  const queryClientInstance = useQueryClient();
  const summary = dashboard.data;
  const refresh = () => queryClientInstance.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
  return (
    <div data-testid="page-overview">
      <PageHeading
        eyebrow="Operational overview / today"
        title="Know what changed before it reaches prod."
        description="Vendors Eye turns provider movement into a short list of evidence-backed decisions for the people keeping AI systems dependable."
        action={<RefreshButton onClick={refresh} pending={dashboard.isFetching} label={dashboard.isFetching ? 'Scanning' : 'Refresh scan'} />}
      />
      {session.data?.user.role === 'admin' && <WorkspaceAlertsSetupGuide key={session.data.user.workspaceId ?? 'no-workspace'} workspaceId={session.data.user.workspaceId} />}
      {session.data?.user.role === 'admin' && <ProviderWatchLimitWarning workspaceId={session.data.user.workspaceId} />}
      <ModelLifecycleReviewQueue />
      {dashboard.isLoading ? <LoadingPanel rows={2} /> : dashboard.isError ? <ErrorPanel message={errorMessage(dashboard.error)} onRetry={refresh} /> : summary ? (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
            <MetricCard label="Monitored vendors" value={`${summary.monitoredVendors}/${summary.totalVendors}`} note="providers in your watchlist" icon={Eye} />
            <MetricCard label="Needs review" value={summary.needsReview} note="decisions waiting on team" icon={FileSearch} accent="amber" />
            <MetricCard label="High impact" value={summary.highImpact} note="changes with prod exposure" icon={TriangleAlert} accent="coral" />
            <MetricCard label="Upcoming" value={summary.upcoming} note="effective dates ahead" icon={CalendarDays} accent="blue" />
          </div>
          <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(0,1.55fr)_minmax(300px,.85fr)]">
            <section className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-recent-changes">
              <div className="flex items-end justify-between gap-3"><div><p className="font-mono text-[10px] uppercase tracking-[.16em] text-[#8b948d]">The signal feed</p><h2 className="mt-1 font-display text-[20px] font-semibold tracking-[-.028em] text-[#2a3e44]">Recent provider changes</h2></div><Link href="/app/changes" data-testid="link-view-all-changes" className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#347b70] hover:text-[#9a691d]">View all <ArrowRight size={14} /></Link></div>
              <div className="mt-5 space-y-2.5">{summary.recentChanges.length ? summary.recentChanges.slice(0, 5).map((change) => <ChangeRow key={change.id} change={change} compact />) : <EmptyPanel title="No provider movement yet" description="New provider changes appear here as they become available." />}</div>
            </section>
            <RiskDistribution summary={summary} />
          </div>
          <section className="mt-5 overflow-hidden rounded-[15px] border border-[#dedbd1] bg-[#203a42] text-[#eff5ed]" data-testid="panel-next-action">
            <div className="grid gap-0 lg:grid-cols-[1.15fr_.85fr]">
              <div className="p-6 sm:p-7"><p className="font-mono text-[10px] uppercase tracking-[.17em] text-[#9ac9b7]">Recommended operating rhythm</p><h2 className="mt-3 max-w-[530px] font-display text-[clamp(24px,3vw,34px)] font-semibold leading-[1.05] tracking-[-.04em]">Review the signal. Route the work. Keep shipping.</h2><p className="mt-3 max-w-[500px] text-[13px] leading-6 text-[#adc1bc]">A clear review note becomes shared context for platform, security, and product teams. Close the loop while the change is still cheap to absorb.</p><Link href="/app/changes" data-testid="link-open-review-queue" className="mt-5 inline-flex items-center gap-2 rounded-[9px] bg-[#d5ebe1] px-4 py-2.5 text-[12px] font-semibold text-[#24584f] transition hover:bg-[#f0d18c]">Open review queue <ArrowRight size={14} /></Link></div>
              <div className="relative min-h-[205px] overflow-hidden border-t border-[#39565c] bg-[#1a3239] p-6 lg:border-l lg:border-t-0"><div className="absolute -right-12 -top-10 size-48 rounded-full border border-[#4f857b]/30" /><div className="absolute -right-1 top-1 size-28 rounded-full border border-[#4f857b]/20" /><div className="relative flex h-full flex-col justify-between"><div className="flex items-center gap-2 text-[#95bcb2]"><Zap size={17} /><span className="font-mono text-[10px] uppercase tracking-[.16em]">Signal principle</span></div><p className="max-w-[260px] font-display text-[24px] leading-[1.1] tracking-[-.03em] text-[#dbe9df]">“Evidence should arrive with the action.”</p><span className="font-mono text-[10px] uppercase tracking-[.14em] text-[#719892]">Vendors Eye / field note 004</span></div></div>
            </div>
          </section>
        </>
      ) : <EmptyPanel title="Your signal room is ready" description="Once the first scan completes, the operational overview will take shape here." />}
    </div>
  );
}

function ChangesPage() {
  const [status, setStatus] = useState<ListChangesParams['status']>('all');
  const [severity, setSeverity] = useState<ListChangesParams['severity']>('all');
  const [changeType, setChangeType] = useState<ListChangesParams['changeType']>('all');
  const [modelId, setModelId] = useState('');
  const [vendorId, setVendorId] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const exactModelId = modelId.trim();
  const params = useMemo<ListChangesParams>(() => ({
    status,
    severity,
    changeType,
    ...(exactModelId ? { modelId: exactModelId } : {}),
  }), [status, severity, changeType, exactModelId]);
  const changes = useListChanges(params);
  const vendors = useListVendors();
  const sources = useListSources({
    query: { queryKey: getListSourcesQueryKey(), refetchInterval: 60_000 },
  });
  const queryClientInstance = useQueryClient();
  const refresh = () => {
    void queryClientInstance.invalidateQueries({ queryKey: getListChangesQueryKey(params) });
    void queryClientInstance.invalidateQueries({ queryKey: getListSourcesQueryKey() });
  };
  const securityCoverage = [
    {
      vendorSlug: 'google-cloud',
      name: 'Google Cloud',
      sourceType: 'google_cloud_security_advisories',
      officialUrl: 'https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/security-bulletins',
      description: 'Dedicated Gemini Enterprise Agent Platform and Vertex AI bulletin feed.',
    },
    {
      vendorSlug: 'aws-bedrock',
      name: 'AWS',
      sourceType: 'aws_security_advisories',
      archiveSourceType: 'aws_security_advisories_archive',
      officialUrl: 'https://aws.amazon.com/security/security-bulletins/',
      description: 'RSS covers the last 30 days; the official archive is paginated across available bulletins from 2009 onward. Only bulletins naming supported AI products enter the queue.',
    },
    {
      vendorSlug: 'azure-openai',
      name: 'Microsoft',
      sourceType: 'microsoft_security_advisories',
      officialUrl: 'https://msrc.microsoft.com/update-guide/',
      description: 'Broad MSRC feed; only records naming specific Microsoft AI products enter the queue.',
    },
    {
      vendorSlug: 'openai',
      name: 'OpenAI',
      sourceType: null,
      officialUrl: null,
      description: 'No dedicated public security-advisory feed has been verified.',
    },
    {
      vendorSlug: 'anthropic',
      name: 'Anthropic',
      sourceType: null,
      officialUrl: null,
      description: 'No dedicated public security-advisory feed has been verified.',
    },
  ].map((provider) => {
    const source = provider.sourceType
      ? sources.data?.find((item) => item.vendorSlug === provider.vendorSlug && item.sourceType === provider.sourceType)
      : null;
    const archiveSource = 'archiveSourceType' in provider
      ? sources.data?.find((item) => item.vendorSlug === provider.vendorSlug && item.sourceType === provider.archiveSourceType)
      : null;
    const sourceState = (candidate: typeof source) => !candidate
      ? 'Not checked'
      : !candidate.enabled
        ? 'Disabled'
        : candidate.lastError
          ? 'Unavailable'
          : candidate.lastChecked
            ? 'Source responding'
            : 'Not checked';
    const state = !provider.sourceType
      ? 'Not verified'
      : sourceState(source);
    return { ...provider, source, archiveSource, archiveState: sourceState(archiveSource), state };
  });
  const vendorOptions = useMemo(() => {
    const names = new Map<number, string>();
    for (const vendor of vendors.data ?? []) names.set(vendor.id, vendor.name);
    for (const change of changes.data ?? []) {
      if (!names.has(change.vendorId)) names.set(change.vendorId, change.vendorName);
    }
    return [...names.entries()].sort(([, nameA], [, nameB]) => nameA.localeCompare(nameB));
  }, [vendors.data, changes.data]);
  const filteredChanges = useMemo(() => {
    const start = fromDate ? dateInputBoundary(fromDate) : null;
    const endExclusive = toDate ? dateInputBoundary(toDate, true) : null;
    if ((fromDate && start === null) || (toDate && endExclusive === null)) return [];
    if (start !== null && endExclusive !== null && start >= endExclusive) return [];
    return (changes.data ?? []).filter((change) => {
      if (exactModelId && change.modelId !== exactModelId) return false;
      if (vendorId && String(change.vendorId) !== vendorId) return false;
      if (start !== null || endExclusive !== null) {
        const detectedAt = new Date(change.detectedAt).getTime();
        if (Number.isNaN(detectedAt)) return false;
        if (start !== null && detectedAt < start) return false;
        if (endExclusive !== null && detectedAt >= endExclusive) return false;
      }
      return true;
    });
  }, [changes.data, exactModelId, vendorId, fromDate, toDate]);
  const clearFilters = () => {
    setStatus('all');
    setSeverity('all');
    setChangeType('all');
    setModelId('');
    setVendorId('');
    setFromDate('');
    setToDate('');
  };
  const hasActiveFilters = status !== 'all' || severity !== 'all' || changeType !== 'all' || Boolean(exactModelId || vendorId || fromDate || toDate);
  return (
    <div data-testid="page-changes">
      <PageHeading eyebrow="Change log / evidence queue" title="Every signal, in context." description="Filter changes by model, vendor, date, type, and review state. Open a change to see source evidence, available analysis, and action context." action={<RefreshButton onClick={refresh} pending={changes.isFetching} />} />
      <section className="mb-5 rounded-[13px] border border-[#dedbd1] bg-[#f8f7f2] p-4 sm:p-5" data-testid="panel-security-advisory-coverage">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Security advisory coverage</p>
            <h2 className="mt-1 font-display text-[17px] font-semibold text-[#2a3e44]">Official sources, with clear limits</h2>
            <p className="mt-1 max-w-[760px] text-[11px] leading-5 text-[#74817d]">These provider bulletins do not scan your infrastructure or confirm exposure. Product matches use source text and explicit workspace mappings; uncertain applicability stays unknown.</p>
          </div>
          {sources.isFetching && <span className="font-mono text-[10px] text-[#7c8984]">Refreshing coverage…</span>}
        </div>
        {sources.isError ? <p className="mt-3 text-[11px] text-[#a5483c]" role="status">Provider advisory source health could not be loaded. The change queue remains available.</p>
          : <div className="mt-4 grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
            {securityCoverage.map((provider) => (
              <div key={provider.vendorSlug} className="rounded-[9px] border border-[#e3e0d7] bg-[#fbfaf6] p-3" data-testid={`coverage-advisory-${provider.vendorSlug}`}>
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-[11px] text-[#415653]">{provider.name}</strong>
                  <span className={`rounded-full px-2 py-1 font-mono text-[9px] uppercase tracking-[.08em] ${provider.state === 'Source responding' ? 'bg-[#e2eee7] text-[#2f766b]' : provider.state === 'Unavailable' ? 'bg-[#f8e5df] text-[#9b463a]' : provider.state === 'Disabled' ? 'bg-[#e8e6df] text-[#737c75]' : 'bg-[#f3ecd9] text-[#80632d]'}`}>{provider.state}</span>
                </div>
                <p className="mt-1.5 text-[10px] leading-4 text-[#77847e]">{provider.description}</p>
                {provider.source?.lastError && <p className="mt-2 text-[10px] leading-4 text-[#9b463a]">RSS failure: {provider.source.lastError}</p>}
                {provider.source?.lastChecked && <p className="mt-2 font-mono text-[9px] text-[#8b948d]">RSS last checked {formatDate(provider.source.lastChecked, true)}</p>}
                {'archiveSourceType' in provider && (
                  <div className="mt-2 border-t border-[#e8e4da] pt-2" data-testid="aws-archive-health">
                    <p className={`font-mono text-[9px] uppercase tracking-[.08em] ${provider.archiveState === 'Unavailable' ? 'text-[#9b463a]' : 'text-[#8b6d32]'}`}>Archive {provider.archiveState}</p>
                    {provider.archiveSource?.lastError && <p className="mt-1 text-[10px] leading-4 text-[#9b463a]" role="status">Archive failure: {provider.archiveSource.lastError}</p>}
                    {provider.archiveSource?.lastChecked && <p className="mt-1 font-mono text-[9px] text-[#8b948d]">Archive last checked {formatDate(provider.archiveSource.lastChecked, true)}</p>}
                  </div>
                )}
                {provider.officialUrl && <a href={provider.officialUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex text-[10px] font-semibold text-[#39776e] underline decoration-[#b3c7bf] underline-offset-2">Official source</a>}
              </div>
            ))}
          </div>}
      </section>
      <div className="mb-5 flex flex-col gap-3 rounded-[13px] border border-[#dedbd1] bg-[#eeece5] p-3 sm:flex-row sm:items-center">
        <div className="flex items-center gap-2 px-2 text-[#6e7b76]"><Filter size={15} /><span className="font-mono text-[10px] uppercase tracking-[.14em]">Filters</span></div>
        <div className="flex flex-1 flex-wrap gap-2">
          <label className="relative"><span className="sr-only">Review status</span><select value={status} data-testid="select-filter-status" onChange={(event) => setStatus(event.target.value as ListChangesParams['status'])} className="appearance-none rounded-[8px] border border-[#d7d4ca] bg-[#f8f7f2] py-2 pl-3 pr-8 text-[12px] font-medium text-[#506361]"><option value="all">All states</option><option value="needs_review">Needs review</option><option value="resolved">Resolved</option></select><ChevronRight size={13} className="pointer-events-none absolute right-2 top-2.5 rotate-90 text-[#7f8c87]" /></label>
          <label className="relative"><span className="sr-only">Change type</span><select value={changeType} data-testid="select-filter-change-type" onChange={(event) => setChangeType(event.target.value as ListChangesParams['changeType'])} className="appearance-none rounded-[8px] border border-[#d7d4ca] bg-[#f8f7f2] py-2 pl-3 pr-8 text-[12px] font-medium text-[#506361]"><option value="all">All change types</option><option value="provider_changes">Provider changes</option><option value="security_advisory">Security advisories</option></select><ChevronRight size={13} className="pointer-events-none absolute right-2 top-2.5 rotate-90 text-[#7f8c87]" /></label>
          <label className="relative"><span className="sr-only">Severity</span><select value={severity} data-testid="select-filter-severity" onChange={(event) => setSeverity(event.target.value as ListChangesParams['severity'])} className="appearance-none rounded-[8px] border border-[#d7d4ca] bg-[#f8f7f2] py-2 pl-3 pr-8 text-[12px] font-medium text-[#506361]"><option value="all">All impact levels</option><option value="critical">Critical</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select><ChevronRight size={13} className="pointer-events-none absolute right-2 top-2.5 rotate-90 text-[#7f8c87]" /></label>
          <label><span className="sr-only">Exact vendor model ID</span><input type="text" value={modelId} data-testid="input-filter-model-id" aria-label="Exact vendor model ID" onChange={(event) => setModelId(event.target.value)} placeholder="Exact vendor model ID" className="w-full min-w-44 rounded-[8px] border border-[#d7d4ca] bg-[#f8f7f2] px-3 py-2 text-[12px] font-medium text-[#506361] placeholder:text-[#8c9993] sm:w-auto" /></label>
          <label className="relative"><span className="sr-only">Vendor</span><select value={vendorId} data-testid="select-filter-vendor" onChange={(event) => setVendorId(event.target.value)} className="appearance-none rounded-[8px] border border-[#d7d4ca] bg-[#f8f7f2] py-2 pl-3 pr-8 text-[12px] font-medium text-[#506361]"><option value="">All vendors</option>{vendorOptions.map(([id, name]) => <option key={id} value={String(id)}>{name}</option>)}</select><ChevronRight size={13} className="pointer-events-none absolute right-2 top-2.5 rotate-90 text-[#7f8c87]" /></label>
          <label className="flex items-center gap-2 rounded-[8px] border border-[#d7d4ca] bg-[#f8f7f2] px-3 py-1.5 text-[11px] font-medium text-[#6e7b76]"><span>From</span><input aria-label="From date" data-testid="input-filter-from-date" type="date" value={fromDate} max={toDate || undefined} onChange={(event) => setFromDate(event.target.value)} className="min-w-0 bg-transparent text-[12px] text-[#506361] outline-none" /></label>
          <label className="flex items-center gap-2 rounded-[8px] border border-[#d7d4ca] bg-[#f8f7f2] px-3 py-1.5 text-[11px] font-medium text-[#6e7b76]"><span>To</span><input aria-label="To date" data-testid="input-filter-to-date" type="date" value={toDate} min={fromDate || undefined} onChange={(event) => setToDate(event.target.value)} className="min-w-0 bg-transparent text-[12px] text-[#506361] outline-none" /></label>
        </div>
        <div className="flex items-center justify-between gap-3 sm:justify-end"><span data-testid="text-change-count" className="px-2 font-mono text-[10px] uppercase tracking-[.1em] text-[#8b948d]">{filteredChanges.length} signals</span>{hasActiveFilters && <button type="button" data-testid="button-clear-filters" onClick={clearFilters} className="shrink-0 rounded-lg border border-[#c5d8ce] bg-[#e6f1eb] px-3 py-2 text-[11px] font-semibold text-[#347b70]">Clear filters</button>}</div>
      </div>
      {changes.isLoading ? <LoadingPanel rows={5} /> : changes.isError ? <ErrorPanel message={errorMessage(changes.error)} onRetry={refresh} /> : filteredChanges.length ? <div className="space-y-2.5">{filteredChanges.map((change) => <ChangeRow key={change.id} change={change} />)}</div> : <EmptyPanel title="No signals match those filters" description="Try widening the model, vendor, date, impact, or review filters. A quiet queue is good; an empty filtered queue is normal." action={hasActiveFilters ? <button type="button" data-testid="button-clear-empty-filters" onClick={clearFilters} className="rounded-lg border border-[#c5d8ce] bg-[#e6f1eb] px-3.5 py-2 text-[12px] font-semibold text-[#347b70]">Clear filters</button> : undefined} />}
    </div>
  );
}

function ProviderStatusPage() {
  const incidents = useListProviderIncidents({
    query: { queryKey: getListProviderIncidentsQueryKey(), refetchInterval: 60_000 },
  });
  const queryClientInstance = useQueryClient();
  const refresh = () => queryClientInstance.invalidateQueries({
    queryKey: getListProviderIncidentsQueryKey(),
  });
  const records = incidents.data ?? [];
  const activeCount = records.filter((incident) => incident.lifecycle !== 'resolved').length;
  const maintenanceCount = records.filter((incident) => incident.kind === 'maintenance').length;
  const resolvedCount = records.filter((incident) => incident.lifecycle === 'resolved').length;

  const eventLabel = (incident: ProviderStatusIncident) => {
    if (incident.lifecycle === 'resolved') return 'Resolved';
    if (incident.kind === 'maintenance') return 'Planned maintenance';
    if (incident.eventType === 'new') return 'New incident';
    if (incident.eventType === 'update') return 'Incident update';
    return 'Provider incident';
  };
  const lifecycleLabel = (lifecycle: string) =>
    lifecycle.replaceAll('_', ' ').replace(/\b\w/gu, (letter) => letter.toUpperCase());

  return (
    <div data-testid="page-provider-status">
      <PageHeading
        eyebrow="Availability / provider status"
        title="Outages, separate from changes."
        description="Official service incidents and maintenance from provider status pages. This feed is separate from policy and product changes, so routine status updates do not create duplicate change alerts."
        action={<RefreshButton onClick={refresh} pending={incidents.isFetching} />}
      />
      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <MetricCard label="Active incidents" value={activeCount} note="Across monitored providers" icon={Activity} accent={activeCount ? 'coral' : 'teal'} />
        <MetricCard label="Planned maintenance" value={maintenanceCount} note="Scheduled provider work" icon={CalendarDays} accent="amber" />
        <MetricCard label="Recently resolved" value={resolvedCount} note="Resolution evidence retained" icon={CheckCircle2} accent="blue" />
      </div>
      <div className="mb-5 flex items-start gap-3 rounded-[12px] border border-[#cbdad3] bg-[#eaf1eb] p-4 text-[12px] leading-5 text-[#506761]">
        <ShieldCheck size={16} className="mt-0.5 shrink-0 text-[#438176]" />
        <p><strong className="text-[#315b53]">Availability signal.</strong> Each item is tied to a provider incident ID and its lifecycle updates. Open the provider source for the original evidence; product and policy changes remain in the Change log.</p>
      </div>
      {incidents.isLoading ? <LoadingPanel rows={4} /> : incidents.isError ? (
        <ErrorPanel message={errorMessage(incidents.error)} onRetry={refresh} />
      ) : records.length ? (
        <div className="space-y-3">
          {records.map((incident) => {
            const active = incident.lifecycle !== 'resolved';
            return (
              <article key={incident.id} data-testid={`card-provider-incident-${incident.id}`} className="rounded-[14px] border border-[#dedbd1] bg-[#f8f7f2] p-4 sm:p-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                  <div className={`grid size-10 shrink-0 place-items-center rounded-[11px] ${active ? 'bg-[#f4dfd9] text-[#a5483c]' : 'bg-[#e1eee7] text-[#347b70]'}`}>
                    {active ? <TriangleAlert size={18} /> : <CheckCircle2 size={18} />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[10px] uppercase tracking-[.12em] text-[#7c8984]">{incident.vendorName}</span>
                      <span className={`rounded-full border px-2 py-1 font-mono text-[9px] uppercase tracking-[.08em] ${active ? 'border-[#e3c5b8] bg-[#fbebe6] text-[#9b4a3e]' : 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]'}`}>{eventLabel(incident)}</span>
                      <span className="rounded-full border border-[#d9d6cc] bg-[#f0eee7] px-2 py-1 font-mono text-[9px] uppercase tracking-[.08em] text-[#65736e]">{lifecycleLabel(incident.lifecycle)}</span>
                    </div>
                    <h2 className="mt-2 font-display text-[17px] font-semibold leading-tight text-[#2b4146]">{incident.title}</h2>
                    <p className="mt-2 whitespace-pre-line text-[12px] leading-5 text-[#687974]">{incident.summary}</p>
                    <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] uppercase tracking-[.07em] text-[#929b92]">
                      <span>{incident.kind === 'maintenance' ? 'Maintenance' : 'Incident'} ID {incident.incidentIdentity}</span>
                      {incident.startedAt && <span>Started {formatDate(incident.startedAt, true)}</span>}
                      {(incident.providerUpdatedAt || incident.detectedAt) && <span>Updated {formatDate(incident.providerUpdatedAt ?? incident.detectedAt, true)}</span>}
                      {incident.impact && <span>Impact: {incident.impact}</span>}
                    </div>
                    {incident.updates.length > 1 && (
                      <details className="mt-4 border-t border-[#e5e2d9] pt-3">
                        <summary className="cursor-pointer text-[11px] font-semibold text-[#397c70]">View {incident.updates.length} provider updates</summary>
                        <ol className="mt-3 space-y-3 border-l border-[#d7dfd7] pl-4">
                          {incident.updates.map((update) => (
                            <li key={update.id} className="relative text-[11px] leading-5 text-[#687974]">
                              <span className="absolute -left-[21px] top-1.5 size-2 rounded-full bg-[#6a9d8d]" />
                              <div className="flex flex-wrap gap-x-3 font-mono text-[9px] uppercase tracking-[.08em] text-[#909a91]">
                                <span>{lifecycleLabel(update.status)}</span>
                                {update.createdAt && <time>{formatDate(update.createdAt, true)}</time>}
                              </div>
                              <p className="mt-1 whitespace-pre-line">{update.body}</p>
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                  </div>
                  <a href={incident.sourceUrl} target="_blank" rel="noreferrer" data-testid={`link-provider-incident-source-${incident.id}`} className="inline-flex shrink-0 items-center gap-1.5 rounded-[8px] border border-[#cfd9d1] bg-[#f4f6f0] px-3 py-2 text-[11px] font-semibold text-[#397c70] hover:bg-[#e8f0e9]">
                    Source evidence <ExternalLink size={12} />
                  </a>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <EmptyPanel title="No recent provider incidents" description="When an official status page reports an outage or planned maintenance, it will appear here without entering the policy and product change log." />
      )}
    </div>
  );
}

function VendorCard({ vendor, onToggle, pending }: { vendor: Vendor; onToggle: (vendor: Vendor) => void; pending: boolean }) {
  return (
    <div className="group rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 transition hover:-translate-y-0.5 hover:border-[#b4cec2] hover:shadow-[0_12px_25px_rgba(57,89,81,.07)]" data-testid={`card-vendor-${vendor.id}`}>
      <div className="flex items-start justify-between gap-3"><div className="grid size-11 place-items-center rounded-[13px] font-display text-[15px] font-semibold uppercase" style={{ backgroundColor: `${vendor.accent}1a`, color: vendor.accent }}>{vendor.name.slice(0, 2)}</div><button type="button" data-testid={`button-toggle-vendor-${vendor.id}`} aria-label={`${vendor.monitored ? 'Disable' : 'Enable'} monitoring for ${vendor.name}`} disabled={pending} onClick={() => onToggle(vendor)} className={`relative inline-flex items-center gap-2 rounded-full border px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-[.08em] transition disabled:opacity-50 ${vendor.monitored ? 'border-[#b9d6c9] bg-[#e4f0e9] text-[#34786c]' : 'border-[#d4d2ca] bg-[#eeece6] text-[#84908a]'}`}>{vendor.monitored ? <ToggleRight size={16} /> : <ToggleLeft size={16} />}{vendor.monitored ? 'Watching' : 'Paused'}</button></div>
      <h2 className="mt-5 font-display text-[21px] font-semibold tracking-[-.035em] text-[#2a4045]">{vendor.name}</h2>
      <p className="mt-1 font-mono text-[10px] uppercase tracking-[.13em] text-[#a07638]">{vendor.category}</p>
      <p className="mt-3 min-h-[44px] text-[12px] leading-5 text-[#74817d]">{vendor.description}</p>
      <div className="mt-5 border-t border-[#e5e2d9] pt-4"><p className="font-mono text-[10px] uppercase tracking-[.08em] text-[#9a9f96]">Changes found</p><p data-testid={`text-vendor-changes-${vendor.id}`} className="mt-1 font-display text-[18px] font-semibold text-[#3c5559]">{vendor.changeCount}</p></div>
    </div>
  );
}

function VendorsPage() {
  const { userId } = useAuth();
  const mutationIdentity = userId ?? null;
  const session = useGetAuthSession();
  const activeWorkspaceId = session.data?.user.workspaceId ?? null;
  const vendors = useListVendors();
  const providerWatchLimit = useGetProviderWatchLimit({
    query: {
      queryKey: [...getGetProviderWatchLimitQueryKey(), activeWorkspaceId],
      enabled: activeWorkspaceId !== null,
      staleTime: 0,
    },
  });
  const mutation = useUpdateVendorMonitoring();
  const coverageMutation = useUpdateProviderScanCoverage();
  const queryClientInstance = useQueryClient();
  const lastMutationContext = useRef<ReturnType<typeof captureMutationContext> | null>(null);
  const [search, setSearch] = useState('');
  const [selectedCoverageIds, setSelectedCoverageIds] = useState<number[]>([]);
  const coverageSelectionEdited = useRef(false);
  const coverageWorkspaceId = useRef<string | null>(activeWorkspaceId);
  const limit = providerWatchLimit.data;
  const limitMatchesWorkspace = limit?.workspaceId === activeWorkspaceId;
  const currentScannedIds = limitMatchesWorkspace
    ? limit.scannedProviders.map((provider) => provider.id)
    : [];
  const coverageSelectionIsDirty = selectedCoverageIds.length !== currentScannedIds.length
    || selectedCoverageIds.some((id) => !currentScannedIds.includes(id));
  useEffect(() => {
    if (coverageWorkspaceId.current !== activeWorkspaceId) {
      coverageWorkspaceId.current = activeWorkspaceId;
      coverageSelectionEdited.current = false;
    }
    if (limitMatchesWorkspace && limit && !coverageSelectionEdited.current) {
      setSelectedCoverageIds(limit.scannedProviders.map((provider) => provider.id));
    } else if (!limitMatchesWorkspace) {
      setSelectedCoverageIds([]);
    }
  }, [activeWorkspaceId, limit, limitMatchesWorkspace]);
  const filtered = useMemo(() => vendors.data?.filter((vendor) => `${vendor.name} ${vendor.category} ${vendor.description}`.toLowerCase().includes(search.toLowerCase())) ?? [], [vendors.data, search]);
  const mutationBelongsToActiveWorkspace = Boolean(
    lastMutationContext.current
      && lastMutationContext.current.clerkIdentity === mutationIdentity
      && lastMutationContext.current.workspaceId === activeWorkspaceId
      && isCurrentMutationContext(lastMutationContext.current),
  );
  const toggleVendor = (vendor: Vendor) => {
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    lastMutationContext.current = mutationContext;
    mutation.mutate({ vendorId: vendor.id, data: { monitored: !vendor.monitored } }, {
      onSuccess: (updated) => {
        applyVendorMonitoringSuccessIfCurrent(queryClientInstance, mutationContext, updated);
        coverageSelectionEdited.current = false;
        void queryClientInstance.invalidateQueries({
          queryKey: [...getGetProviderWatchLimitQueryKey(), mutationContext.workspaceId],
        });
      },
    });
  };
  const toggleCoverageProvider = (providerId: number) => {
    coverageSelectionEdited.current = true;
    setSelectedCoverageIds((current) => current.includes(providerId)
      ? current.filter((id) => id !== providerId)
      : current.length < (limit?.maxMonitoredProviders ?? 0)
        ? [...current, providerId]
        : current);
  };
  const saveCoverageSelection = () => {
    if (!limitMatchesWorkspace || !activeWorkspaceId) return;
    coverageMutation.mutate({ data: { providerIds: selectedCoverageIds } }, {
      onSuccess: (updated) => {
        coverageSelectionEdited.current = false;
        queryClientInstance.setQueryData(
          [...getGetProviderWatchLimitQueryKey(), activeWorkspaceId],
          updated,
        );
        setSelectedCoverageIds(updated.scannedProviders.map((provider) => provider.id));
      },
    });
  };
  return (
    <div data-testid="page-vendors">
      <PageHeading eyebrow="Provider catalog / curated sources" title="Choose your watch surface." description="A focused catalog of AI infrastructure providers. Turn monitoring on for the vendors your production systems actually depend on." action={<div className="flex items-center gap-2 rounded-[9px] border border-[#d5d2c8] bg-[#f8f7f2] px-3.5 py-2.5 text-[11px] text-[#687a75]"><ShieldCheck size={14} className="text-[#468b7e]" /> Curated catalog</div>} />
      <p className="mb-5 -mt-2 text-[12px] text-[#74817d]">If a provider watch or expected update looks wrong, <Link href="/app/help#monitoring-trouble" data-testid="link-vendors-troubleshooting" className="font-semibold text-[#397c70] underline decoration-[#b8d0c4] underline-offset-2">read monitoring troubleshooting</Link>.</p>
      {session.data?.user.role === 'admin'
        && limit?.overLimit
        && limitMatchesWorkspace
        && <section role="status" data-testid="notice-provider-watch-limit" className="mb-5 rounded-[11px] border border-[#e6c790] bg-[#fff6e5] p-4">
          <h2 className="text-[13px] font-semibold text-[#72501f]">Choose which providers stay in scan coverage</h2>
          <p className="mt-1 text-[12px] leading-5 text-[#725a34]">
            This workspace has {limit.monitoredProviders} active watches; your current plan allows {limit.maxMonitoredProviders}. Choose exactly {limit.maxMonitoredProviders} providers for scan coverage. Other active watches remain on your watchlist but are excluded from scans until selected. Pausing a watch keeps its existing provider history.
          </p>
          <fieldset className="mt-3">
            <legend className="mb-2 text-[11px] font-semibold text-[#72501f]">
              {selectedCoverageIds.length} of {limit.maxMonitoredProviders} scan slots selected
            </legend>
            <div className="flex flex-wrap gap-2">
              {(vendors.data ?? []).filter((vendor) => vendor.monitored).map((vendor) => {
                const checked = selectedCoverageIds.includes(vendor.id);
                return (
                  <label
                    key={vendor.id}
                    data-testid={`option-scan-provider-${vendor.id}`}
                    className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-[12px] ${
                      checked
                        ? 'border-[#8eb5a7] bg-[#e8f2ec] text-[#315f56]'
                        : 'border-[#d8d3c7] bg-[#fbfaf6] text-[#61716a]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      data-testid={`checkbox-scan-provider-${vendor.id}`}
                      checked={checked}
                      disabled={!checked && selectedCoverageIds.length >= limit.maxMonitoredProviders}
                      onChange={() => toggleCoverageProvider(vendor.id)}
                      className="accent-[#397c70]"
                    />
                    {vendor.name}
                  </label>
                );
              })}
            </div>
          </fieldset>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              data-testid="button-save-scan-coverage"
              disabled={
                !coverageSelectionIsDirty
                || selectedCoverageIds.length !== limit.maxMonitoredProviders
                || coverageMutation.isPending
              }
              onClick={saveCoverageSelection}
              className="rounded-lg bg-[#8d642a] px-3.5 py-2 text-[11px] font-semibold text-white hover:bg-[#72501f] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {coverageMutation.isPending ? 'Saving…' : 'Save scan selection'}
            </button>
            {coverageMutation.isError && (
              <p role="alert" data-testid="status-scan-coverage-error" className="text-[11px] text-[#a5483c]">
                Scan coverage could not be saved. Your previous selection remains active.
              </p>
            )}
            <p data-testid="status-scan-coverage-current" className="text-[11px] text-[#397c70]">
              Currently scanned: {limit.scannedProviders.map((provider) => provider.name).join(', ')}.
              {limit.excludedProviders.length > 0
                ? ` Excluded from scans: ${limit.excludedProviders.map((provider) => provider.name).join(', ')}.`
                : ''}
            </p>
          </div>
        </section>}
      <div className="mb-5 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"><div className="relative w-full max-w-[360px]"><Search size={15} className="absolute left-3 top-2.5 text-[#89948e]" /><input value={search} onChange={(event) => setSearch(event.target.value)} data-testid="input-search-vendors" placeholder="Search providers or categories" className="w-full rounded-[9px] border border-[#d7d4ca] bg-[#f8f7f2] py-2.5 pl-9 pr-3 text-[12px] text-[#3e5558] placeholder:text-[#9ba39d]" /></div><span className="font-mono text-[10px] uppercase tracking-[.13em] text-[#8b948d]">{vendors.data?.filter((vendor) => vendor.monitored).length ?? 0} active watches / {vendors.data?.length ?? 0} providers</span></div>
      {vendors.isLoading ? <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{Array.from({ length: 6 }).map((_, index) => <div className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5" key={index}><SkeletonBlock className="size-11" /><SkeletonBlock className="mt-5 h-6 w-32" /><SkeletonBlock className="mt-3 h-10 w-full" /><SkeletonBlock className="mt-5 h-8 w-full" /></div>)}</div> : vendors.isError ? <ErrorPanel message={errorMessage(vendors.error)} onRetry={() => queryClientInstance.invalidateQueries({ queryKey: getListVendorsQueryKey() })} /> : filtered.length ? <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{filtered.map((vendor) => <VendorCard key={vendor.id} vendor={vendor} onToggle={toggleVendor} pending={mutationBelongsToActiveWorkspace && mutation.isPending && mutation.variables?.vendorId === vendor.id} />)}</div> : <EmptyPanel title="No providers found" description="That search did not match the curated catalog. Try a provider name or category." action={<button type="button" data-testid="button-clear-vendor-search" onClick={() => setSearch('')} className="rounded-lg border border-[#c5d8ce] bg-[#e6f1eb] px-3.5 py-2 text-[12px] font-semibold text-[#347b70]">Clear search</button>} />}
      {mutationBelongsToActiveWorkspace && mutation.isError && <p data-testid="status-vendor-mutation-error" className="mt-4 text-[12px] text-[#a5483c]">{apiResponseErrorMessage(mutation.error, 'Monitoring could not be updated. The previous state is still active.')}</p>}
      {mutationBelongsToActiveWorkspace && mutation.isSuccess && <p data-testid="status-vendor-mutation-success" className="mt-4 inline-flex items-center gap-1.5 text-[12px] text-[#347b70]"><CheckCircle2 size={14} /> Monitoring state updated.</p>}
    </div>
  );
}

function ScoreBar({ label, value, color = '#4f9d8d' }: { label: string; value: number; color?: string }) {
  return <div><div className="mb-1.5 flex justify-between text-[11px]"><span className="text-[#74817d]">{label}</span><span className="font-mono text-[#40575a]">{value}/100</span></div><div className="h-2 overflow-hidden rounded-full bg-[#e5e3dc]"><div className="h-full rounded-full transition-all duration-500" style={{ width: `${Math.min(100, value)}%`, backgroundColor: color }} /></div></div>;
}

function EvidenceExcerpt({ text, tone }: { text: string; tone: 'before' | 'after' }) {
  const visiblyTruncated = text.length >= 4_000;
  return (
    <p
      data-testid={`text-${tone}-change`}
      className={`custom-scrollbar mt-3 max-h-[420px] overflow-y-auto whitespace-pre-wrap pr-1 text-[13px] leading-6 [overflow-wrap:anywhere] ${
        tone === 'before' ? 'text-[#6c5c58]' : 'text-[#4d6962]'
      }`}
    >
      {visiblyTruncated && !text.startsWith('…') ? '…' : ''}
      {text}
      {visiblyTruncated && !text.endsWith('…') ? '…' : ''}
    </p>
  );
}

function ChangeDetailPage() {
  const session = useGetAuthSession();
  const { userId } = useAuth();
  const mutationIdentity = userId ?? null;
  const params = useParams<{ id: string }>();
  const changeId = Number(params.id);
  const detail = useGetChange(changeId, { query: { queryKey: getGetChangeQueryKey(changeId), enabled: Number.isFinite(changeId) && changeId > 0, refetchInterval: 15_000 } });
  const analysis = useAnalyzeChange();
  const queryClientInstance = useQueryClient();
  const [analysisRetryError, setAnalysisRetryError] = useState<string | null>(null);
  const [analysisNow, setAnalysisNow] = useState(() => Date.now());
  useEffect(() => {
    if (detail.data?.analysisStatus !== 'analyzing') return;
    const interval = window.setInterval(() => setAnalysisNow(Date.now()), 15_000);
    return () => window.clearInterval(interval);
  }, [detail.data?.analysisStatus, detail.data?.analysisStartedAt]);
  const retryAnalysis = () => {
    setAnalysisRetryError(null);
    const mutationContext = captureMutationContext(mutationIdentity, session.data?.user.workspaceId ?? null);
    analysis.mutate({ changeId }, {
      onSuccess: (updated) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClientInstance.setQueryData<ChangeDetail>(getGetChangeQueryKey(changeId), updated);
        queryClientInstance.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
        queryClientInstance.invalidateQueries({ queryKey: getListChangesQueryKey() });
      },
      onError: (error) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        setAnalysisRetryError(errorMessage(error));
        void detail.refetch();
      },
    });
  };
  const refreshCompletedAnalysis = () => {
    const confirmed = window.confirm(
      `Refresh the assessment for "${detail.data?.title ?? 'this change'}"? The new result will replace the current analysis and may queue urgent email or Slack alerts.`,
    );
    if (confirmed) retryAnalysis();
  };
  if (detail.isLoading) return <div data-testid="page-change-detail"><PageHeading eyebrow="Change detail / loading" title="Opening signal…" description="Retrieving source evidence and impact context." /><LoadingPanel rows={4} /></div>;
  if (!detail.data) return <div data-testid="page-change-detail"><PageHeading eyebrow="Change detail / unavailable" title="Signal not found." description="This change may have moved out of the active feed or the source is temporarily unavailable." /><ErrorPanel message={detail.error ? errorMessage(detail.error) : 'No change detail returned.'} onRetry={() => detail.refetch()} /></div>;
  const change = detail.data;
  const isSecurityAdvisory = change.sourceType === 'security_advisory';
  const analysisAttempts = change.analysisAttempts ?? [];
  const canViewAnalysisAttempts =
    session.data?.user.role === 'admin' || session.data?.user.platformOperator === true;
  const analysisUnavailable = !isSecurityAdvisory && change.analysisStatus !== 'complete';
  const hasCompletedAnalysis = change.analysisStatus === 'complete';
  const hasAssessment = hasCompletedAnalysis || (change.analyzedAt !== null && change.summary !== null);
  const analysisCanBeRecovered = change.analysisStatus === 'analyzing' &&
    change.analysisStartedAt &&
    analysisNow - new Date(change.analysisStartedAt).getTime() >= 5 * 60_000;
  return (
    <ChangeDetailBrief change={change}
      badges={<>{hasAssessment && change.severity ? <SeverityBadge severity={change.severity} /> : null}{analysisUnavailable && <AnalysisBadge status={change.analysisStatus} />}<StatusBadge status={change.status} /></>}
      analysisPanel={<>{detail.isError && <p role="alert" className="db-conflict" data-testid="status-change-refresh-error">Source details could not be refreshed. Loaded evidence and your unsaved decision are still available. <button type="button" data-testid="button-retry-change-details" onClick={() => { void detail.refetch(); }}>Try again</button></p>}{(analysisUnavailable || change.analysisRecoveryReason || analysisRetryError || hasCompletedAnalysis) && <section data-testid="panel-analysis-status" className={`mt-5 flex flex-col gap-4 rounded-[13px] border p-4 sm:flex-row sm:items-center sm:justify-between ${change.analysisStatus === 'failed' ? 'border-[#e3bdb3] bg-[#fbebe6]' : 'border-[#d6d3c8] bg-[#eeece5]'}`}>
        <div>
          <div className="flex flex-wrap items-center gap-2"><AnalysisBadge status={change.analysisStatus} /><span className="font-mono text-[10px] uppercase tracking-[.11em] text-[#7d8884]">{change.analyzedAt ? `Last analyzed ${formatDate(change.analyzedAt, true)}` : 'Evidence-backed assessment'}</span></div>
          <p className={`mt-2 text-[12px] leading-5 ${change.analysisStatus === 'failed' ? 'text-[#8b5148]' : 'text-[#6f7c78]'}`}>{change.analysisStatus === 'failed' ? `${analysisFailureMessage(change.analysisError)}${hasAssessment ? ' Your last completed assessment remains visible below.' : ''}` : change.analysisStatus === 'complete' ? 'Generated from the captured before/after evidence. Operational decision support only; not legal advice.' : hasAssessment ? 'A new assessment is running. Your last completed assessment remains visible below.' : 'The evidence is preserved while the operational analysis runs. No placeholder score or recommendation is shown.'}</p>
            {analysisRetryError && <p data-testid="status-analysis-retry-error" className="mt-2 text-[12px] text-[#a5483c]">{analysisRetryFailureMessage(analysisRetryError)}</p>}
        </div>
        {hasAssessment
          ? <button type="button" data-testid="button-refresh-analysis" disabled={analysis.isPending || (change.analysisStatus === 'analyzing' && !analysisCanBeRecovered)} onClick={change.analysisStatus === 'failed' || analysisCanBeRecovered ? retryAnalysis : refreshCompletedAnalysis} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:cursor-wait disabled:opacity-60"><RefreshCw size={14} className={analysis.isPending || change.analysisStatus === 'analyzing' ? 'animate-spin' : ''} />{analysis.isPending ? 'Refreshing assessment…' : analysisCanBeRecovered ? 'Recover analysis' : change.analysisStatus === 'failed' ? 'Retry assessment' : change.analysisStatus === 'analyzing' ? 'Refreshing assessment…' : 'Refresh assessment'}</button>
          : (change.analysisStatus === 'failed' || change.analysisStatus === 'pending' || analysisCanBeRecovered) && <button type="button" data-testid="button-retry-analysis" disabled={analysis.isPending} onClick={retryAnalysis} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:cursor-wait disabled:opacity-60"><RefreshCw size={14} className={analysis.isPending ? 'animate-spin' : ''} />{analysis.isPending ? 'Analyzing evidence…' : change.analysisStatus === 'analyzing' ? 'Recover analysis' : change.analysisStatus === 'failed' ? 'Retry analysis' : 'Run analysis'}</button>}
      </section>}
      {canViewAnalysisAttempts && analysisAttempts.length > 0 && <section data-testid="panel-analysis-attempt-history" className="rounded-[13px] border border-[#d6d3c8] bg-[#f5f3ed] p-4">
        <h2 className="text-[12px] font-semibold text-[#40575a]">AI refresh history</h2>
        <ol className="mt-3 space-y-2">
          {[...analysisAttempts].reverse().map((attempt, index) => <li key={`${attempt.startedAt}-${index}`} className="flex flex-col gap-1 border-t border-[#e4e1d8] pt-2 text-[11px] sm:flex-row sm:items-start sm:justify-between">
            <span className="text-[#61716d]">{formatDate(attempt.startedAt, true)}</span>
            <span className="font-medium text-[#40575a]">{attempt.outcome === 'succeeded' ? 'Completed' : attempt.outcome === 'running' ? 'In progress' : attempt.outcome === 'abandoned' ? 'Interrupted' : 'Failed'}</span>
            {(!attempt.providerAttempts || attempt.providerAttempts.length === 0) && attempt.provider && attempt.model && <span className="text-[#61716d]">{attempt.provider} · {attempt.model}</span>}
            {attempt.failureSummary && <span className="text-[#8b5148] sm:max-w-[55%] sm:text-right">{attempt.failureSummary}</span>}
            {attempt.providerAttempts?.map((providerAttempt, providerIndex) => <span key={`${providerAttempt.provider}-${providerIndex}`} className={`sm:ml-auto ${providerAttempt.outcome === 'failed' ? 'text-[#8b5148]' : 'text-[#61716d]'}`}>
              {providerAttempt.provider && providerAttempt.model ? `${providerAttempt.provider} · ${providerAttempt.model}` : 'Provider details unavailable'} — {providerAttempt.outcome === 'succeeded' ? 'succeeded' : providerAttempt.outcome === 'running' ? 'in progress' : providerAttempt.outcome === 'abandoned' ? 'interrupted' : 'failed'}
              {providerAttempt.failureSummary ? ` · ${providerAttempt.failureSummary}` : ''}
            </span>)}
          </li>)}
        </ol>
      </section>}</>}>
      <ChangeImpactPanel changeId={changeId} variant="decision" />
    </ChangeDetailBrief>
  );
}

export function NotificationSettingsPanel() {
  const { userId } = useAuth();
  const mutationIdentity = userId ?? null;
  const session = useGetAuthSession();
  const activeWorkspaceId = session.data?.user.workspaceId ?? null;
  const center = useGetNotificationCenter();
  const update = useUpdateNotificationPreferences();
  const sendTest = useSendNotificationTestEmail();
  const sendDigest = useSendWeeklyDigest();
  const queryClientInstance = useQueryClient();
  const [form, setForm] = useState<NotificationPreferencesInput>({
    notificationEmail: '',
    urgentAlertsEnabled: true,
    weeklyDigestEnabled: true,
    analysisFallbackAlertsEnabled: false,
    urgentThreshold: 75,
  });
  const [saved, setSaved] = useState(false);
  const [saveContext, setSaveContext] = useState<ReturnType<typeof captureMutationContext> | null>(null);

  useEffect(() => {
    if (!center.data) return;
    const preferences = center.data.preferences;
    setForm({
      notificationEmail: preferences.notificationEmail,
      urgentAlertsEnabled: preferences.urgentAlertsEnabled,
      weeklyDigestEnabled: preferences.weeklyDigestEnabled,
      analysisFallbackAlertsEnabled: preferences.analysisFallbackAlertsEnabled,
      urgentThreshold: preferences.urgentThreshold,
    });
  }, [center.data]);

  useEffect(() => {
    setSaved(false);
    setSaveContext(null);
  }, [activeWorkspaceId]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    setSaved(false);
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    setSaveContext(mutationContext);
    update.mutate(
      { data: { ...form, notificationEmail: form.notificationEmail.trim() } },
      {
        onSuccess: (preferences) => {
          if (!isCurrentMutationContext(mutationContext)) return;
          queryClientInstance.setQueryData<NotificationCenter>(
            getGetNotificationCenterQueryKey(),
            (current) => current ? { ...current, preferences } : current,
          );
          setForm({
            notificationEmail: preferences.notificationEmail,
            urgentAlertsEnabled: preferences.urgentAlertsEnabled,
            weeklyDigestEnabled: preferences.weeklyDigestEnabled,
            analysisFallbackAlertsEnabled: preferences.analysisFallbackAlertsEnabled,
            urgentThreshold: preferences.urgentThreshold,
          });
          setSaved(true);
        },
      },
    );
  };

  const deliverDigest = () => {
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    sendDigest.mutate(undefined, {
      onSuccess: ({ digest, delivery }) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClientInstance.setQueryData<NotificationCenter>(
          getGetNotificationCenterQueryKey(),
          (current) => current
            ? { ...current, digest, deliveries: [delivery, ...current.deliveries] }
            : current,
        );
      },
    });
  };

  const deliverTestEmail = () => {
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    sendTest.mutate(undefined, {
      onSuccess: ({ delivery }) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClientInstance.setQueryData<NotificationCenter>(
          getGetNotificationCenterQueryKey(),
          (current) => current
            ? { ...current, deliveries: [delivery, ...current.deliveries] }
            : current,
        );
      },
    });
  };

  if (center.isLoading) return <LoadingPanel rows={4} />;
  if (center.isError || !center.data) {
    return <ErrorPanel message={errorMessage(center.error)} onRetry={() => center.refetch()} />;
  }

  const preferenceRows = [
    {
      key: 'urgentAlertsEnabled' as const,
      label: 'Urgent high-impact alerts',
      note: `Send immediately when a score reaches ${form.urgentThreshold}`,
    },
    {
      key: 'weeklyDigestEnabled' as const,
      label: 'Weekly signal digest',
      note: 'Summarize unresolved and upcoming changes every Monday',
    },
    {
      key: 'analysisFallbackAlertsEnabled' as const,
      label: 'Repeated analysis fallback',
      note: 'Email after 3 fallback analyses in 24 hours; limited to once daily per provider',
    },
  ];
  const savedPreferences = center.data.preferences;
  const saveBelongsToActiveWorkspace =
    saveContext !== null && isCurrentMutationContext(saveContext);
  const isDirty =
    form.notificationEmail.trim() !== savedPreferences.notificationEmail ||
    form.urgentAlertsEnabled !== savedPreferences.urgentAlertsEnabled ||
    form.weeklyDigestEnabled !== savedPreferences.weeklyDigestEnabled ||
    form.analysisFallbackAlertsEnabled !== savedPreferences.analysisFallbackAlertsEnabled ||
    form.urgentThreshold !== savedPreferences.urgentThreshold;

  return (
    <div className="space-y-5">
      <form onSubmit={save} className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-7" data-testid="panel-alert-preferences">
        <div className="flex items-start justify-between">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Signal routing</p>
            <h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">Team notifications</h2>
          </div>
          <Bell size={18} className="text-[#b47d2f]" />
        </div>
        <p className="mt-2 text-[12px] leading-5 text-[#7b8882]">Choose what reaches the team and where delivery updates should go.</p>
        <label className="mt-5 block text-[11px] font-semibold text-[#5d706d]">
          Team notification email
          <input
            required
            type="email"
            value={form.notificationEmail}
            onChange={(event) => setForm((current) => ({ ...current, notificationEmail: event.target.value }))}
            data-testid="input-notification-email"
            className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[13px] text-[#3d5558]"
          />
        </label>
        <label className="mt-4 block text-[11px] font-semibold text-[#5d706d]">
          Urgent score threshold
          <input
            type="number"
            min={50}
            max={100}
            value={form.urgentThreshold}
            onChange={(event) => setForm((current) => ({ ...current, urgentThreshold: Number(event.target.value) }))}
            data-testid="input-urgent-threshold"
            className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[13px] text-[#3d5558]"
          />
        </label>
        <div className="mt-5 space-y-2">
          {preferenceRows.map((item) => {
            const on = form[item.key];
            return (
              <button
                type="button"
                key={item.key}
                data-testid={`button-alert-${item.key}`}
                aria-pressed={on}
                onClick={() => setForm((current) => ({ ...current, [item.key]: !current[item.key] }))}
                className="flex w-full items-center justify-between rounded-[10px] border border-[#e5e2d9] bg-[#fbfaf6] px-3.5 py-3 text-left transition hover:border-[#bad1c4]"
              >
                <span>
                  <span className="block text-[12px] font-semibold text-[#4b6260]">{item.label}</span>
                  <span className="mt-0.5 block text-[10px] text-[#929c95]">{item.note}</span>
                </span>
                <span className={`relative h-5 w-9 rounded-full transition ${on ? 'bg-[#4f9d8d]' : 'bg-[#d7d8d1]'}`}>
                  <span className={`absolute top-1 size-3 rounded-full bg-[#f8f7f2] shadow-sm transition-transform ${on ? 'translate-x-5' : 'translate-x-1'}`} />
                </span>
              </button>
            );
          })}
        </div>
        <button type="submit" disabled={update.isPending && saveBelongsToActiveWorkspace} data-testid="button-save-notifications" className="mt-5 inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:opacity-60">
          {update.isPending && saveBelongsToActiveWorkspace ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}
          {update.isPending && saveBelongsToActiveWorkspace ? 'Saving routing…' : 'Save notification routing'}
        </button>
        {saveBelongsToActiveWorkspace && update.isError && <p data-testid="status-notifications-error" className="mt-3 text-[11px] text-[#a5483c]">Notification preferences could not be saved.</p>}
        {saved && <p data-testid="status-notifications-success" className="mt-3 inline-flex items-center gap-1.5 text-[11px] text-[#347b70]"><CheckCircle2 size={13} /> Notification routing saved.</p>}
        <div className="mt-5 border-t border-[#e5e2d9] pt-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-[12px] font-semibold text-[#4b6260]">Verify email delivery</p>
              <p className="mt-1 text-[10px] leading-4 text-[#929c95]">Send a confirmation message to the saved team email without triggering a digest or alert.</p>
            </div>
            <button
              type="button"
              onClick={deliverTestEmail}
              disabled={sendTest.isPending || update.isPending || isDirty}
              data-testid="button-send-test-email"
              className="inline-flex shrink-0 items-center justify-center gap-2 rounded-[8px] border border-[#b8d0c4] bg-[#e8f1eb] px-3.5 py-2.5 text-[11px] font-semibold text-[#28685f] transition hover:border-[#397c70] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sendTest.isPending ? <RefreshCw size={14} className="animate-spin" /> : <MailCheck size={14} />}
              {sendTest.isPending ? 'Sending test…' : 'Send test email'}
            </button>
          </div>
          {isDirty && <p data-testid="status-test-email-unsaved" className="mt-3 text-[10px] text-[#9a691d]">Save notification routing before testing the new address or preferences.</p>}
          {sendTest.isSuccess && sendTest.data.delivery.status === 'accepted' && <p data-testid="status-test-email-success" className="mt-3 text-[11px] text-[#347b70]">Test email accepted by the provider for {sendTest.data.delivery.recipientEmail}.</p>}
          {sendTest.isSuccess && sendTest.data.delivery.status === 'failed' && <p data-testid="status-test-email-error" className="mt-3 text-[11px] text-[#a5483c]">The test email could not be delivered. The provider response is recorded in recent sends.</p>}
          {sendTest.isError && <p data-testid="status-test-email-error" className="mt-3 text-[11px] text-[#a5483c]">The test email request failed. Check the saved address and try again.</p>}
          <Link href="/app/help#email" data-testid="link-email-troubleshooting" className="mt-3 inline-flex text-[11px] font-semibold text-[#397c70] underline decoration-[#b8d0c4] underline-offset-2">Troubleshoot email delivery</Link>
        </div>
      </form>

      <section className="rounded-[15px] border border-[#dedbd1] bg-[#203a42] p-5 text-[#edf5ee] sm:p-7" data-testid="panel-weekly-digest">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#98c5b7]">Next digest preview</p>
            <h2 className="mt-1 font-display text-[20px] font-semibold">Monday signal brief</h2>
          </div>
          <CalendarDays size={18} className="text-[#e1bd70]" />
        </div>
        <div className="mt-5 grid grid-cols-2 gap-2">
          <div className="rounded-[9px] border border-[#3b5960] bg-[#1b333a] p-3">
            <p data-testid="text-digest-unresolved" className="font-display text-[26px] font-semibold text-[#d9eee2]">{center.data.digest.unresolvedCount}</p>
            <p className="mt-1 font-mono text-[9px] uppercase tracking-[.1em] text-[#82a49e]">unresolved</p>
          </div>
          <div className="rounded-[9px] border border-[#3b5960] bg-[#1b333a] p-3">
            <p data-testid="text-digest-upcoming" className="font-display text-[26px] font-semibold text-[#f0cf87]">{center.data.digest.upcomingCount}</p>
            <p className="mt-1 font-mono text-[9px] uppercase tracking-[.1em] text-[#82a49e]">upcoming</p>
          </div>
        </div>
        <button
          type="button"
          onClick={deliverDigest}
          disabled={sendDigest.isPending || !center.data.preferences.weeklyDigestEnabled}
          data-testid="button-send-weekly-digest"
          className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-[8px] bg-[#d3a44e] px-4 py-2.5 text-[12px] font-semibold text-[#263a40] transition hover:bg-[#e0b65f] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {sendDigest.isPending ? <RefreshCw size={14} className="animate-spin" /> : <Bell size={14} />}
          {sendDigest.isPending ? 'Sending digest…' : 'Send digest now'}
        </button>
        {sendDigest.isSuccess && sendDigest.data.delivery.status === 'accepted' && <p data-testid="status-digest-success" className="mt-3 text-[11px] text-[#a9d7c8]">Digest accepted by the email provider for {center.data.preferences.notificationEmail}.</p>}
        {sendDigest.isSuccess && sendDigest.data.delivery.status === 'failed' && <p data-testid="status-digest-error" className="mt-3 text-[11px] text-[#f0b5a8]">Digest could not be delivered. The provider error is recorded below.</p>}
        {sendDigest.isError && <p data-testid="status-digest-error" className="mt-3 text-[11px] text-[#f0b5a8]">Digest request failed. Check the routing settings and retry.</p>}
      </section>

      <section className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-7" data-testid="panel-delivery-history">
        <div className="flex items-start justify-between">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Delivery health</p>
            <h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">Recent sends</h2>
          </div>
          <ShieldCheck size={18} className="text-[#4f8c80]" />
        </div>
        {center.data.deliveries.length === 0 ? (
          <p data-testid="state-deliveries-empty" className="mt-4 rounded-[10px] border border-dashed border-[#d5d2c8] p-4 text-[11px] leading-5 text-[#7b8882]">No deliveries yet. High-impact changes and weekly digests will appear here.</p>
        ) : (
          <div className="mt-4 space-y-2">
            {center.data.deliveries.slice(0, 6).map((delivery) => (
              <div key={delivery.id} data-testid={`delivery-${delivery.id}`} className="rounded-[10px] border border-[#e2dfd5] bg-[#fbfaf6] p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-[12px] font-semibold text-[#425b5b]">{delivery.subject}</p>
                    <p className="mt-1 text-[10px] text-[#8b9691]">{delivery.recipientEmail} · {formatDate(delivery.sentAt, true)}</p>
                  </div>
                  <span className={`rounded-full px-2 py-1 font-mono text-[9px] uppercase ${delivery.status === 'accepted' ? 'bg-[#e1efe8] text-[#347b70]' : 'bg-[#f7dfd8] text-[#a5483c]'}`}>{delivery.status}</span>
                </div>
                {delivery.type === 'urgent_alert' && (
                  <div className="mt-3 border-t border-[#e8e5dc] pt-3 text-[10px] leading-5 text-[#6f7d78]">
                    Score {delivery.score ?? '—'} · Effective {formatDate(delivery.effectiveDate)}
                    {delivery.recommendation && <p className="mt-1">{delivery.recommendation}</p>}
                    {delivery.evidenceUrl && <a href={delivery.evidenceUrl} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 font-semibold text-[#39776e]">Open evidence <ExternalLink size={11} /></a>}
                  </div>
                )}
                {delivery.failureReason && <p className="mt-2 text-[10px] text-[#a5483c]">{delivery.failureReason}</p>}
                <p className="mt-2 font-mono text-[9px] text-[#929c95]">Attempt {delivery.attemptCount}{delivery.providerMessageId ? ` · Provider ID ${delivery.providerMessageId}` : ''}</p>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function ManagedAiAnalysisPanel() {
  return (
    <section
      className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-7"
      data-testid="panel-managed-ai-analysis"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Managed analysis</p>
          <h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">AI analysis is handled for you</h2>
        </div>
        <ShieldCheck size={18} className="text-[#5e8580]" />
      </div>
      <p className="mt-2 text-[12px] leading-5 text-[#7b8882]">
        Vendors Eye selects and monitors the analysis service behind the scenes so your team can focus on provider changes, risk, and the next action.
      </p>
      <div className="mt-5 rounded-[10px] border border-[#e2dfd5] bg-[#fbfaf6] p-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-[#e1efe8] text-[#347b70]">
            <Sparkles size={14} />
          </div>
          <div>
            <p className="text-[12px] font-semibold text-[#425b5b]">Evidence-backed provider analysis</p>
            <p className="mt-1 text-[10px] leading-4 text-[#89958f]">
              Summaries, impact scores, confidence, and recommendations are generated from the source evidence and your exposure profile.
            </p>
          </div>
        </div>
      </div>
      <p className="mt-4 text-[10px] leading-4 text-[#929c95]">
        Provider routing, fallback behavior, credentials, and availability are managed securely by Vendors Eye.
      </p>
    </section>
  );
}

function SettingsPage() {
  const { userId } = useAuth();
  const mutationIdentity = userId ?? null;
  const profile = useGetExposureProfile();
  const session = useGetAuthSession();
  const update = useUpdateExposureProfile();
  const importLegacy = useImportLegacyExposureProfile();
  const billingPortalRequestLocked = useRef(false);
  const billingPortalAttemptId = useRef(0);
  const [billingPortalRequestActive, setBillingPortalRequestActive] = useState(false);
  const pendingCheckoutCancelLocked = useRef(false);
  const pendingCheckoutCancelAttemptId = useRef(0);
  const pendingCheckoutConflictRefresh = useRef<{
    workspaceId: string | null | undefined;
    refreshStarted: boolean;
  } | null>(null);
  const [pendingCheckoutCancelError, setPendingCheckoutCancelError] = useState<{
    workspaceId: string | null | undefined;
    message: string;
  } | null>(null);
  const [checkoutIdCopyStatus, setCheckoutIdCopyStatus] = useState<{
    entryId: number;
    message: string;
    copied: boolean;
  } | null>(null);
  const cancelPendingCheckout = useCancelPaddlePendingCheckout();
  const billingPortal = useCreatePaddlePortalSession({
    mutation: {
      mutationFn: async () => {
        const controller = new AbortController();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            createCoordinatedBillingPortalSession(
              session.data?.user.workspaceId,
              controller.signal,
            ),
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(() => {
                const error = new BillingPortalTimeoutError();
                controller.abort(error);
                reject(error);
              }, BILLING_PORTAL_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      },
    },
  });
  const activeWorkspaceId = session.data?.user.workspaceId ?? null;
  const isActiveAdmin = session.data?.user.role === 'admin' && session.data.user.status === 'active';
  const billingSummary = useGetPaddleBillingSummary({
    query: {
      queryKey: [...getGetPaddleBillingSummaryQueryKey(), activeWorkspaceId],
      enabled: isActiveAdmin && activeWorkspaceId !== null,
      staleTime: 0,
      refetchOnMount: 'always',
      refetchInterval: 60_000,
      refetchIntervalInBackground: false,
    },
  });
  const billingSummaryData = activeWorkspaceId !== null &&
    billingSummary.data?.workspaceId === activeWorkspaceId
    ? billingSummary.data
    : undefined;
  type PendingCheckout = NonNullable<NonNullable<typeof billingSummaryData>["pendingCheckout"]>;
  const [pendingCheckoutCancelConfirmation, setPendingCheckoutCancelConfirmation] = useState<{
    workspaceId: string;
    checkout: PendingCheckout;
    workspaceChangeRevision: number;
  } | null>(null);
  const billingSummaryReady = activeWorkspaceId !== null &&
    billingSummary.isSuccess &&
    !billingSummary.isPlaceholderData &&
    !billingSummary.isFetching &&
    !billingSummary.isError &&
    billingSummaryData !== undefined &&
    !billingSummaryData.inherited;
  const pendingCheckoutConfirmationMatches = Boolean(
    activeWorkspaceId &&
    billingSummaryReady &&
    billingSummaryData?.pendingCheckout &&
    pendingCheckoutCancelConfirmation?.workspaceId === activeWorkspaceId &&
    pendingCheckoutCancelConfirmation.workspaceChangeRevision === getWorkspaceChangeRevision() &&
    pendingCheckoutCancelConfirmation.checkout.reservationId === billingSummaryData.pendingCheckout.reservationId &&
    pendingCheckoutCancelConfirmation.checkout.plan === billingSummaryData.pendingCheckout.plan &&
    pendingCheckoutCancelConfirmation.checkout.cadence === billingSummaryData.pendingCheckout.cadence &&
    pendingCheckoutCancelConfirmation.checkout.environment === billingSummaryData.pendingCheckout.environment
  );
  useEffect(() => {
    if (
      pendingCheckoutCancelConfirmation &&
      (billingSummary.isFetching ||
        (billingSummaryReady && !pendingCheckoutConfirmationMatches))
    ) {
      setPendingCheckoutCancelConfirmation(null);
    }
  }, [
    billingSummary.isFetching,
    billingSummaryReady,
    pendingCheckoutCancelConfirmation,
    pendingCheckoutConfirmationMatches,
  ]);
  useEffect(() => {
    const conflictRefresh = pendingCheckoutConflictRefresh.current;
    if (!conflictRefresh || conflictRefresh.workspaceId !== activeWorkspaceId) return;
    if (billingSummary.isFetching) {
      conflictRefresh.refreshStarted = true;
      return;
    }
    if (
      !conflictRefresh.refreshStarted ||
      !billingSummary.isSuccess ||
      billingSummary.isError ||
      billingSummary.isPlaceholderData ||
      billingSummaryData?.workspaceId !== activeWorkspaceId ||
      billingSummaryData.inherited
    ) return;
    setPendingCheckoutCancelError((current) =>
      current?.workspaceId === activeWorkspaceId ? null : current
    );
    pendingCheckoutConflictRefresh.current = null;
  }, [
    activeWorkspaceId,
    billingSummary.isError,
    billingSummary.isFetching,
    billingSummary.isPlaceholderData,
    billingSummary.isSuccess,
    billingSummaryData,
  ]);
  const checkoutHistory = useListPaddleCheckoutHistory(
    { workspaceId: activeWorkspaceId ?? '' },
    {
      query: {
        queryKey: getListPaddleCheckoutHistoryQueryKey({ workspaceId: activeWorkspaceId ?? '' }),
        enabled: isActiveAdmin &&
          activeWorkspaceId !== null &&
          billingSummaryData !== undefined &&
          !billingSummaryData.inherited,
        staleTime: 0,
        refetchOnMount: 'always',
      },
    },
  );
  const checkoutHistoryQueryKey = getListPaddleCheckoutHistoryQueryKey({
    workspaceId: activeWorkspaceId ?? '',
  });
  const checkoutHistoryQueryParams = checkoutHistory.queryKey[1] as
    { workspaceId?: string } | undefined;
  const checkoutHistoryWorkspaceMatches =
    checkoutHistory.queryKey[0] === checkoutHistoryQueryKey[0] &&
    checkoutHistoryQueryParams?.workspaceId === activeWorkspaceId;
  const checkoutHistoryReady = billingSummaryReady &&
    checkoutHistoryWorkspaceMatches &&
    checkoutHistory.isSuccess &&
    !checkoutHistory.isPlaceholderData &&
    !checkoutHistory.isLoading &&
    !checkoutHistory.isFetching &&
    !checkoutHistory.isError;
  const confirmedCheckoutHistory = checkoutHistoryReady ? checkoutHistory.data : undefined;
  const copyCheckoutTransactionId = async (entryId: number, transactionId: string) => {
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        throw new Error('Clipboard API is unavailable');
      }
      await clipboard.writeText(transactionId);
      setCheckoutIdCopyStatus({ entryId, message: 'Checkout ID copied.', copied: true });
    } catch {
      setCheckoutIdCopyStatus({
        entryId,
        message: 'Could not copy the checkout ID. Select and copy the full value above.',
        copied: false,
      });
    }
  };
  const queryClientInstance = useQueryClient();
  const [form, setForm] = useState<ExposureProfileInput>({ companyName: '', environment: 'production', dataTypes: [], trafficTier: 'medium' });
  const [saved, setSaved] = useState(false);
  const [formEdited, setFormEdited] = useState(false);
  const [setupConflict, setSetupConflict] = useState(false);
  const [billingError, setBillingError] = useState<{
    workspaceId: string | null | undefined;
    message: string;
  } | null>(null);
  const previousWorkspaceId = useRef(activeWorkspaceId);
  useEffect(() => {
    if (previousWorkspaceId.current === activeWorkspaceId) return;
    previousWorkspaceId.current = activeWorkspaceId;
    pendingCheckoutConflictRefresh.current = null;
    billingPortalAttemptId.current += 1;
    billingPortalRequestLocked.current = false;
    setBillingPortalRequestActive(false);
    billingPortal.reset();
    pendingCheckoutCancelAttemptId.current += 1;
    pendingCheckoutCancelLocked.current = false;
    cancelPendingCheckout.reset();
    setPendingCheckoutCancelConfirmation(null);
    setPendingCheckoutCancelError(null);
    setCheckoutIdCopyStatus(null);
    setBillingError(null);
    setForm({ companyName: '', environment: 'production', dataTypes: [], trafficTier: 'medium' });
    setFormEdited(false);
    setSaved(false);
    setSetupConflict(false);
  }, [activeWorkspaceId]);
  useEffect(() => {
    if (profile.data && !formEdited) setForm(exposureProfileInput(profile.data));
  }, [profile.data, formEdited]);
  const setField = <K extends keyof ExposureProfileInput>(key: K, value: ExposureProfileInput[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setFormEdited(true);
    setSaved(false);
  };
  const handleProfileConflict = (mutationError: unknown) => {
    if (!isWorkspaceProfileSetupConflict(mutationError)) return;
    setSetupConflict(true);
    void profile.refetch();
  };
  const useLatestSharedProfile = () => {
    if (!profile.data?.onboardingComplete) return;
    setForm(exposureProfileInput(profile.data));
    setFormEdited(false);
    setSaved(false);
  };
  const checkoutOutcomeLabel = (entry: PaddleCheckoutHistoryEntry) => {
    if (entry.outcome === 'cleanup_failed' && entry.terminalState) {
      const providerState = entry.terminalState === 'missing_transaction'
        ? 'transaction missing'
        : entry.terminalState;
      return `Local cleanup failed · Paddle confirmed ${providerState}`;
    }
    if (entry.outcome === 'missing_transaction') return 'Paddle transaction no longer exists';
    if (entry.outcome === 'reconciled') return 'Retry resolved the local reservation';
    return entry.outcome.charAt(0).toUpperCase() + entry.outcome.slice(1);
  };
  const downloadCheckoutHistory = () => {
    if (
      !isActiveAdmin ||
      !billingSummaryReady ||
      !checkoutHistoryReady ||
      !confirmedCheckoutHistory?.length
    ) return;

    const rows = [
      ['time', 'outcome', 'plan', 'cadence', 'environment', 'transaction_id'],
      ...confirmedCheckoutHistory.map((entry) => [
        entry.createdAt,
        checkoutOutcomeLabel(entry),
        entry.plan,
        entry.cadence,
        entry.environment === 'production' ? 'Live' : 'Sandbox',
        protectSpreadsheetText(entry.transactionId),
      ]),
    ];
    const csv = rows
      .map((row) => row.map((value) => `"${value.replaceAll('"', '""')}"`).join(','))
      .join('\r\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `checkout-history-${new Date().toISOString().slice(0, 10)}.csv`;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  };
  const saveProfile = (event: React.FormEvent) => {
    event.preventDefault();
    setSaved(false);
    const data = { ...form, companyName: form.companyName.trim() };
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    update.mutate({ data }, {
      onSuccess: (next) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClientInstance.setQueryData<ExposureProfile>(getGetExposureProfileQueryKey(), next);
        setFormEdited(false);
        setSetupConflict(false);
        setSaved(true);
      },
      onError: (mutationError) => {
        if (isCurrentMutationContext(mutationContext)) handleProfileConflict(mutationError);
      },
    });
  };
  const importSavedProfile = () => {
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    importLegacy.mutate(undefined, {
      onSuccess: (next) => {
        if (!isCurrentMutationContext(mutationContext)) return;
        queryClientInstance.setQueryData<ExposureProfile>(getGetExposureProfileQueryKey(), next);
        setForm(exposureProfileInput(next));
        setFormEdited(false);
        setSetupConflict(false);
        setSaved(true);
      },
      onError: (mutationError) => {
        if (isCurrentMutationContext(mutationContext)) handleProfileConflict(mutationError);
      },
    });
  };
  const submitPendingCheckoutCancellation = () => {
    if (
      !pendingCheckoutConfirmationMatches ||
      pendingCheckoutCancelConfirmation?.workspaceChangeRevision !== getWorkspaceChangeRevision()
    ) return;
    if (pendingCheckoutCancelLocked.current) return;
    pendingCheckoutCancelLocked.current = true;
    setPendingCheckoutCancelError(null);
    const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
    const attemptId = ++pendingCheckoutCancelAttemptId.current;
    cancelPendingCheckout.mutate({
      data: { reservationId: pendingCheckoutCancelConfirmation.checkout.reservationId },
    }, {
      onSuccess: (result) => {
        if (
          attemptId !== pendingCheckoutCancelAttemptId.current ||
          !isCurrentMutationContext(mutationContext)
        ) return;
        if (result.cancelled !== true) {
          setPendingCheckoutCancelError({
            workspaceId: mutationContext.workspaceId,
            message: 'Paddle did not confirm cancellation. The checkout remains reserved.',
          });
          return;
        }
        void queryClientInstance.invalidateQueries({
          queryKey: getGetPaddleBillingSummaryQueryKey(),
        });
        void queryClientInstance.invalidateQueries({
          queryKey: getListPaddleCheckoutHistoryQueryKey(),
        });
      },
      onError: (mutationError) => {
        if (
          attemptId !== pendingCheckoutCancelAttemptId.current ||
          !isCurrentMutationContext(mutationContext)
        ) return;
        const data = mutationError && typeof mutationError === 'object'
          ? (mutationError as { data?: unknown }).data
          : null;
        const status = mutationError && typeof mutationError === 'object'
          ? (mutationError as { status?: unknown }).status
          : null;
        const message = data && typeof data === 'object'
          ? (data as Record<string, unknown>).error
          : null;
        const responseError = typeof message === 'string'
          ? message
          : 'Paddle could not confirm cancellation. The checkout remains reserved; try again.';
        setPendingCheckoutCancelError({
          workspaceId: mutationContext.workspaceId,
          message: responseError,
        });
        if (status === 409) {
          pendingCheckoutConflictRefresh.current = {
            workspaceId: mutationContext.workspaceId,
            refreshStarted: false,
          };
          void queryClientInstance.invalidateQueries({
            queryKey: getGetPaddleBillingSummaryQueryKey(),
          });
        }
      },
      onSettled: () => {
        if (attemptId === pendingCheckoutCancelAttemptId.current) {
          pendingCheckoutCancelLocked.current = false;
        }
      },
    });
  };
  if (profile.isLoading || profile.isFetching) return <div data-testid="page-settings"><PageHeading eyebrow="Settings / workspace exposure profile" title="Set your organization's scoring context." description="One shared profile guides provider-change assessments for everyone in this workspace." /><LoadingPanel rows={4} /></div>;
  if (profile.isError && !setupConflict) return <div data-testid="page-settings"><PageHeading eyebrow="Settings / workspace exposure profile" title="Set your organization's scoring context." description="One shared profile guides provider-change assessments for everyone in this workspace." /><ErrorPanel message={errorMessage(profile.error)} onRetry={() => profile.refetch()} /></div>;
  const subscriptionStatus = billingSummaryData?.status?.toLowerCase();
  const cancellationCompleted = subscriptionStatus === 'canceled' || subscriptionStatus === 'cancelled';
  const cancellationScheduled = Boolean(billingSummaryData?.cancelAtPeriodEnd && !cancellationCompleted);
  return (
    <div data-testid="page-settings">
      <PageHeading eyebrow="Settings / workspace exposure profile" title="Set your organization's scoring context." description="Tell Vendors Eye what your organization runs in production. The active workspace profile guides assessments for everyone on your team." />
      <Link href="/app/settings/integrations" data-testid="link-slack-integrations" className="mb-5 inline-flex items-center gap-2 rounded-[9px] border border-[#bad1c4] bg-[#e8f1eb] px-4 py-2.5 text-[12px] font-semibold text-[#28685f] hover:border-[#397c70]">
        <Bell size={14} /> Manage Slack notifications <ArrowRight size={14} />
      </Link>
      {isActiveAdmin && <section className="mb-5 rounded-[15px] border border-[#d9d5c9] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-settings-billing">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Workspace billing</p>
            <h2 className="mt-1 font-display text-[17px] font-semibold text-[#2a3e44]">Plan and billing details</h2>
            {billingSummaryData ? <>
              <dl className="mt-3 grid gap-x-6 gap-y-2 text-[12px] sm:grid-cols-2">
                <div><dt className="text-[#89958f]">Plan</dt><dd className="mt-0.5 font-semibold capitalize text-[#425b5b]">{billingSummaryData.plan}</dd></div>
                <div><dt className="text-[#89958f]">Subscription status</dt><dd className="mt-0.5 font-semibold capitalize text-[#425b5b]">{billingSummaryData.status?.replaceAll('_', ' ') ?? 'No paid subscription'}</dd></div>
                {billingSummaryData.currentPeriodEndsAt && <div><dt className="text-[#89958f]">Current period ends</dt><dd className="mt-0.5 font-semibold text-[#425b5b]">{new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(billingSummaryData.currentPeriodEndsAt))}</dd></div>}
                {(cancellationScheduled || cancellationCompleted) && <div><dt className="text-[#89958f]">Cancellation</dt><dd className="mt-0.5 font-semibold text-[#a5483c]">{cancellationCompleted ? billingSummaryData.canceledAt ? `Canceled on ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(billingSummaryData.canceledAt))}` : 'Canceled' : billingSummaryData.currentPeriodEndsAt ? `Scheduled for ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(billingSummaryData.currentPeriodEndsAt))}` : 'Scheduled at the end of the current period'}</dd></div>}
              </dl>
              {billingSummaryData.inherited
                ? <p className="mt-3 text-[12px] leading-5 text-[#74827c]">Billing is managed by <strong>{billingSummaryData.billingWorkspaceName}</strong>. Purchase, plan changes, and billing details must be handled from that billing workspace.</p>
                : <p className="mt-3 max-w-2xl text-[12px] leading-5 text-[#74827c]">Subscription access changes only after Paddle confirms the transaction. Paddle securely manages payment details and invoices.</p>}
              {billingSummary.isError && <p role="alert" data-testid="status-settings-billing-summary-error" className="mt-3 text-[12px] text-[#a5483c]">The latest billing refresh failed. Showing the last available details. <button type="button" className="underline" onClick={() => { void billingSummary.refetch(); }}>Try again</button></p>}
              {!billingSummaryData.inherited && billingSummaryData.pendingCheckout && <div className="mt-4 rounded-[10px] border border-[#e3cda4] bg-[#fbf5e8] p-4" data-testid="panel-settings-pending-checkout">
              <p className="text-[12px] font-semibold text-[#685333]">Pending {billingSummaryData.pendingCheckout.plan} checkout</p>
              <p className="mt-1 text-[11px] leading-5 text-[#806d4e]">
                A {billingSummaryData.pendingCheckout.cadence} checkout is still open in {billingSummaryData.pendingCheckout.environment === 'production' ? 'Live' : 'Sandbox'}.
                It reserves this workspace for that plan until Paddle confirms payment, cancellation, or expiration.
              </p>
              {!pendingCheckoutConfirmationMatches
                ? <button type="button" onClick={() => {
                  if (!activeWorkspaceId || !billingSummaryReady || !billingSummaryData.pendingCheckout) return;
                  setPendingCheckoutCancelError(null);
                  setPendingCheckoutCancelConfirmation({
                    workspaceId: activeWorkspaceId,
                    checkout: billingSummaryData.pendingCheckout,
                    workspaceChangeRevision: getWorkspaceChangeRevision(),
                  });
                }} disabled={!billingSummaryReady} data-testid="button-settings-cancel-and-switch" className="mt-3 inline-flex items-center gap-2 rounded-[8px] border border-[#c9a46a] bg-[#fffaf0] px-3.5 py-2 text-[11px] font-semibold text-[#725628] hover:bg-[#fff3d9] disabled:cursor-not-allowed disabled:opacity-60">
                  Cancel checkout and switch plans <ArrowRight size={13} />
                </button>
                : <div className="mt-3">
                  <p className="text-[11px] leading-5 text-[#806d4e]">If Paddle confirms this checkout was canceled, expired, or is missing, it can no longer be paid. If its local reservation cannot be cleared, try again here to reconcile it before choosing another plan.</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button type="button" onClick={submitPendingCheckoutCancellation} disabled={cancelPendingCheckout.isPending} data-testid="button-settings-confirm-cancel-checkout" className="inline-flex items-center gap-2 rounded-[8px] bg-[#8d553b] px-3.5 py-2 text-[11px] font-semibold text-white disabled:cursor-wait disabled:opacity-60">
                      {cancelPendingCheckout.isPending ? <RefreshCw size={13} className="animate-spin" /> : <XCircle size={13} />}
                      {cancelPendingCheckout.isPending ? 'Waiting for Paddle…' : 'Confirm cancellation and choose a plan'}
                    </button>
                    {!cancelPendingCheckout.isPending && <button type="button" onClick={() => setPendingCheckoutCancelConfirmation(null)} data-testid="button-settings-keep-checkout" className="rounded-[8px] border border-[#d8c9a9] px-3 py-2 text-[11px] font-semibold text-[#725628]">Keep checkout</button>}
                  </div>
                </div>}
              {pendingCheckoutCancelError?.workspaceId === activeWorkspaceId && <p role="alert" data-testid="status-settings-cancel-checkout-error" className="mt-2 text-[11px] text-[#a5483c]">{pendingCheckoutCancelError.message}</p>}
            </div>}
            </> : billingSummary.isError
              ? <p role="alert" data-testid="status-settings-billing-summary-error" className="mt-2 text-[12px] text-[#a5483c]">Billing details could not be loaded. <button type="button" className="underline" onClick={() => { void billingSummary.refetch(); }}>Try again</button></p>
              : <p role="status" className="mt-2 text-[12px] text-[#74827c]">{billingSummary.isFetching ? 'Loading current billing details…' : 'Current billing details are not available.'}</p>}
          </div>
          {billingSummaryData?.canManageSubscription && <div className="shrink-0 sm:pt-6">
          <button type="button" disabled={billingPortal.isPending || billingPortalRequestActive} onClick={() => {
            if (billingPortalRequestLocked.current) return;
            billingPortalRequestLocked.current = true;
            setBillingPortalRequestActive(true);
            setBillingError(null);
            const mutationContext = captureMutationContext(mutationIdentity, activeWorkspaceId);
            const attemptId = ++billingPortalAttemptId.current;
            billingPortal.mutate(undefined, {
              onSuccess: ({ portalUrl }) => {
                if (
                  attemptId === billingPortalAttemptId.current
                  && isCurrentMutationContext(mutationContext)
                ) {
                  window.location.assign(portalUrl);
                }
              },
              onError: (mutationError) => {
                if (
                  attemptId === billingPortalAttemptId.current
                  && isCurrentMutationContext(mutationContext)
                ) {
                  setBillingError({
                    workspaceId: mutationContext.workspaceId,
                    message: billingPortalErrorMessage(mutationError),
                  });
                }
              },
              onSettled: () => {
                if (attemptId === billingPortalAttemptId.current) {
                  billingPortalRequestLocked.current = false;
                  setBillingPortalRequestActive(false);
                }
              },
            });
          }} data-testid="button-settings-manage-billing" className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] hover:bg-[#28685f] disabled:cursor-wait disabled:opacity-60">{billingPortal.isPending || billingPortalRequestActive ? <RefreshCw size={14} className="animate-spin" /> : <ExternalLink size={14} />}{billingPortal.isPending || billingPortalRequestActive ? 'Opening secure portal…' : billingError?.workspaceId === activeWorkspaceId ? 'Try again' : 'Manage subscription in Paddle'}</button>
          {billingError?.workspaceId === activeWorkspaceId && <p role="alert" data-testid="status-settings-billing-error" className="mt-2 max-w-64 text-[11px] text-[#a5483c]">{billingError.message}</p>}
            <p className="mt-2 max-w-64 text-[11px] leading-4 text-[#74827c]">Open Paddle for payment details, invoices, cancellation, and plan changes available for this subscription.</p>
          </div>}
        </div>
        {billingSummaryData &&
          !billingSummaryData.inherited &&
          !billingSummaryData.canManageSubscription && (
            <WorkspacePlanPicker
              currentPlan={billingSummaryData.plan}
              pendingCheckout={Boolean(billingSummaryData.pendingCheckout)}
            />
          )}
      </section>}
      {isActiveAdmin &&
        billingSummaryData &&
        !billingSummaryData.inherited && <section className="mb-5 rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-settings-checkout-history">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Billing history</p>
            <h2 className="mt-1 font-display text-[17px] font-semibold text-[#2a3e44]">Checkout recovery</h2>
            <p className="mt-1 text-[12px] leading-5 text-[#74827c]">Recent cancellation, expiration, and checkout-recovery outcomes for this workspace. This is not your invoice history; billing documents are in Paddle.</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {checkoutHistoryReady &&
              confirmedCheckoutHistory?.length
              ? <button type="button" onClick={downloadCheckoutHistory} data-testid="button-settings-export-checkout-history" className="inline-flex items-center gap-2 rounded-[8px] border border-[#bad1c4] bg-[#edf4ed] px-3 py-2 text-[11px] font-semibold text-[#28685f] hover:border-[#397c70]">
                <Download size={13} /> Download CSV
              </button>
              : null}
            {checkoutHistory.isError && <button type="button" onClick={() => { void checkoutHistory.refetch(); }} className="rounded-[8px] border border-[#d8d5cb] px-3 py-2 text-[11px] font-semibold text-[#425b5b]">Try again</button>}
          </div>
        </div>
        {!checkoutHistoryReady && !checkoutHistory.isError
          ? <p role="status" className="mt-4 text-[11px] text-[#74827c]">Loading checkout history…</p>
          : checkoutHistory.isError
            ? <p role="alert" data-testid="status-settings-checkout-history-error" className="mt-4 text-[11px] text-[#a5483c]">Checkout history could not be loaded.</p>
            : confirmedCheckoutHistory?.length
              ? <ol className="mt-4 max-h-80 space-y-2 overflow-y-auto" data-testid="list-settings-checkout-history">
                {confirmedCheckoutHistory.map((entry) => (
                  <li key={entry.id} className="flex flex-col gap-1 rounded-[9px] border border-[#e5e2d9] bg-[#fbfaf6] px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className={`text-[11px] font-semibold ${entry.outcome === 'cleanup_failed' ? 'text-[#a5483c]' : entry.outcome === 'reconciled' ? 'text-[#347b70]' : 'text-[#425b5b]'}`}>
                        {checkoutOutcomeLabel(entry)}
                      </p>
                      <p className="mt-0.5 truncate text-[10px] text-[#89958f]">
                        {entry.plan} · {entry.cadence} · {entry.environment === 'production' ? 'Live' : 'Sandbox'} · {entry.transactionId}
                      </p>
                      <details className="mt-1" data-testid={`details-settings-checkout-transaction-id-${entry.id}`}>
                        <summary
                          data-testid={`summary-settings-checkout-transaction-id-${entry.id}`}
                          className="w-fit cursor-pointer text-[10px] font-semibold text-[#397c70] underline decoration-[#bad1c4] underline-offset-2"
                        >
                          Inspect full checkout ID
                        </summary>
                        <div className="mt-2 flex flex-wrap items-start gap-2">
                          <code
                            data-testid={`text-settings-checkout-transaction-id-${entry.id}`}
                            className="max-h-32 min-w-0 max-w-full overflow-auto select-text whitespace-pre-wrap break-all rounded-[7px] border border-[#e5e2d9] bg-white px-2 py-1.5 font-mono text-[10px] text-[#425b5b]"
                          >
                            {entry.transactionId}
                          </code>
                          <button
                            type="button"
                            onClick={() => { void copyCheckoutTransactionId(entry.id, entry.transactionId); }}
                            data-testid={`button-settings-copy-checkout-id-${entry.id}`}
                            className="shrink-0 rounded-[7px] border border-[#bad1c4] bg-[#edf4ed] px-2.5 py-1.5 text-[10px] font-semibold text-[#28685f] hover:border-[#397c70]"
                          >
                            Copy ID
                          </button>
                        </div>
                        {checkoutIdCopyStatus && checkoutIdCopyStatus.entryId === entry.id && (
                          <p
                            role={checkoutIdCopyStatus.copied ? 'status' : 'alert'}
                            data-testid={`status-settings-copy-checkout-id-${entry.id}`}
                            className={`mt-1 text-[10px] ${checkoutIdCopyStatus.copied ? 'text-[#347b70]' : 'text-[#a5483c]'}`}
                          >
                            {checkoutIdCopyStatus.message}
                          </p>
                        )}
                      </details>
                    </div>
                    <time className="shrink-0 text-[10px] text-[#89958f]" dateTime={entry.createdAt}>
                      {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(entry.createdAt))}
                    </time>
                  </li>
                ))}
              </ol>
              : <p data-testid="text-settings-checkout-history-empty" className="mt-4 text-[11px] text-[#74827c]">No checkout recovery activity has been recorded for this Paddle environment.</p>}
      </section>}
      {profile.data?.canImportLegacyProfile && <section className="mb-5 rounded-[12px] border border-[#c9dcd1] bg-[#edf4ed] p-4" data-testid="panel-settings-import-legacy-profile"><p className="text-[12px] font-semibold text-[#315b53]">A saved personal profile is available</p><p className="mt-1 text-[11px] leading-5 text-[#667b73]">Copy it into the shared workspace profile without deleting the original.</p><button type="button" onClick={importSavedProfile} disabled={importLegacy.isPending} data-testid="button-settings-import-legacy-profile" className="mt-3 inline-flex items-center gap-2 rounded-[8px] border border-[#91b9a8] bg-[#f8fbf6] px-3 py-2 text-[11px] font-semibold text-[#28685f] disabled:opacity-60">{importLegacy.isPending ? <RefreshCw size={13} className="animate-spin" /> : <ArrowRight size={13} />}{importLegacy.isPending ? 'Copying saved profile…' : 'Use my saved profile'}</button>{importLegacy.isError && !setupConflict && <p role="alert" data-testid="status-settings-import-legacy-profile-error" className="mt-2 text-[11px] text-[#a5483c]">The profile could not be copied. Your original remains unchanged; try again.</p>}</section>}
      {setupConflict && <div className="mb-5"><ProfileSetupConflictNotice profile={profile.data} testIdPrefix="status-settings" onUseSavedProfile={useLatestSharedProfile} refreshFailed={profile.isError} onRetryRefresh={() => { void profile.refetch(); }} /></div>}
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.1fr)_minmax(320px,.9fr)]">
        <form onSubmit={saveProfile} className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-7" data-testid="form-exposure-profile">
          <div className="flex items-start justify-between gap-3 border-b border-[#e5e2d9] pb-5"><div><p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Shared team context</p><h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">Workspace exposure profile</h2></div><Database size={18} className="text-[#5e8580]" /></div>
          <label className="mt-6 block text-[11px] font-semibold text-[#5d706d]">Company or team name<input required minLength={1} value={form.companyName} onChange={(event) => setField('companyName', event.target.value)} data-testid="input-company-name" className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[13px] text-[#3d5558]" /></label>
          <div className="mt-5 grid gap-4 sm:grid-cols-2"><label className="block text-[11px] font-semibold text-[#5d706d]">Primary environment<select value={form.environment} onChange={(event) => setField('environment', event.target.value as ExposureProfileInput['environment'])} data-testid="select-environment" className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558]"><option value="production">Production</option><option value="staging">Staging</option><option value="experimental">Experimental</option></select></label><label className="block text-[11px] font-semibold text-[#5d706d]">Traffic tier<select value={form.trafficTier} onChange={(event) => setField('trafficTier', event.target.value as ExposureProfileInput['trafficTier'])} data-testid="select-traffic-tier" className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558]"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label></div>
          <DataTypeSelector className="mt-5" value={form.dataTypes} onChange={(dataTypes) => setField('dataTypes', dataTypes)} testIdPrefix="checkbox-data-type" />
          <div className="mt-7 flex flex-col-reverse items-start justify-between gap-3 border-t border-[#e5e2d9] pt-5 sm:flex-row sm:items-center"><p className="text-[11px] text-[#89958f]">{profile.data?.onboardingComplete ? 'Profile is active and weighting your signal.' : 'Complete your profile to sharpen impact scoring.'}</p><button type="submit" disabled={update.isPending} data-testid="button-save-profile" className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:opacity-60">{update.isPending ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}{update.isPending ? 'Saving profile…' : 'Save profile'}</button></div>
          {update.isError && !setupConflict && <p data-testid="status-profile-error" className="mt-3 text-[12px] text-[#a5483c]">Profile could not be saved. Your current values remain in the form.</p>}{saved && <p data-testid="status-profile-success" className="mt-3 inline-flex items-center gap-1.5 text-[12px] text-[#347b70]"><CheckCircle2 size={14} /> Profile saved and scoring updated.</p>}
        </form>
        <div className="space-y-5">
          <ManagedAiAnalysisPanel />
          <NotificationSettingsPanel />
          <section className="rounded-[15px] border border-[#dedbd1] bg-[#203a42] p-5 text-[#edf5ee] sm:p-7" data-testid="panel-profile-preview"><div className="flex items-center gap-2 text-[#98c5b7]"><SlidersHorizontal size={15} /><span className="font-mono text-[10px] uppercase tracking-[.15em]">Current weighting</span></div><div className="mt-5 grid grid-cols-2 gap-2 text-center"><div className="rounded-[9px] border border-[#3b5960] bg-[#1b333a] p-3"><p className="font-display text-[20px] font-semibold text-[#d9eee2]">{form.trafficTier}</p><p className="mt-1 font-mono text-[9px] uppercase tracking-[.1em] text-[#82a49e]">traffic</p></div><div className="rounded-[9px] border border-[#3b5960] bg-[#1b333a] p-3"><p className="font-display text-[20px] font-semibold text-[#d9eee2]">{form.dataTypes.length}</p><p className="mt-1 font-mono text-[9px] uppercase tracking-[.1em] text-[#82a49e]">data types</p></div></div><p className="mt-5 text-[11px] leading-5 text-[#9bb5ae]">A production profile with high traffic raises the urgency of availability and lead-time changes.</p></section>
        </div>
      </div>
    </div>
  );
}

function Router() {
  return (
    <ErrorBoundary resetKey={useLocation()[0]}>
      <AppShell>
        <Switch>
          <Route path="/checkout/start" component={CheckoutStartPage} />
          <Route path="/app" component={OverviewPage} />
          <Route path="/app/updates" component={ProductUpdatesPage} />
          <Route path="/app/changes" component={ChangesPage} />
          <Route path="/app/status" component={ProviderStatusPage} />
          <Route path="/app/changes/:id" component={ChangeDetailPage} />
          <Route path="/app/vendors" component={VendorsPage} />
          <Route path="/app/services" component={ServicesPage} />
          <Route path="/app/feedback" component={FeedbackPage} />
          <Route path="/app/help" component={HelpCenterPage} />
          <Route path="/app/settings" component={SettingsPage} />
          <Route path="/app/settings/integrations" component={SlackIntegrationPage} />
          <Route path="/app/workspaces/new"><CreateWorkspacePage /></Route>
          <Route path="/app/admin" component={AdminConsole} />
          <Route path="/app/admin/:tab" component={AdminConsole} />
          {/* Legacy paths remain reachable so bookmarks and shared change links do not break. */}
          <Route path="/changes" component={ChangesPage} />
          <Route path="/changes/:id" component={ChangeDetailPage} />
          <Route path="/vendors" component={VendorsPage} />
          <Route path="/settings" component={SettingsPage} />
          <Route component={NotFound} />
        </Switch>
      </AppShell>
    </ErrorBoundary>
  );
}

function SignInPage() {
  return <GoogleAuthPage mode="sign_in" basePath={basePath} />;
}

function SignUpPage() {
  return <GoogleAuthPage mode="sign_up" basePath={basePath} />;
}

function AuthQueryClientCacheInvalidator() {
  const { userId } = useAuth();
  const queryClientInstance = useQueryClient();
  const previousUserId = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    setCurrentClerkIdentity(userId ?? null);
    if (previousUserId.current !== undefined && previousUserId.current !== userId) {
      queryClientInstance.clear();
    }
    previousUserId.current = userId;
  }, [userId, queryClientInstance]);

  return null;
}

function AuthAnalytics() {
  const { isLoaded, isSignedIn } = useAuth();
  const previousSignedIn = useRef<boolean | null>(null);

  useEffect(() => {
    if (!isLoaded) return;

    const signedIn = Boolean(isSignedIn);
    const wasSignedIn = previousSignedIn.current;
    previousSignedIn.current = signedIn;

    if (wasSignedIn !== false || !signedIn) return;

    const intent = consumeAuthIntent();
    if (intent === 'sign_in') trackCampaignEvent('account_signed_in');
    if (intent === 'sign_up') trackCampaignEvent('account_signed_up');
  }, [isLoaded, isSignedIn]);

  return null;
}

const landingProviders = [
  { name: 'OpenAI', mark: 'O', color: '#2d766c', detail: 'Models, pricing, deprecations' },
  { name: 'Anthropic', mark: 'A', color: '#a96f37', detail: 'Models, limits, availability' },
  { name: 'Google Cloud', mark: 'G', color: '#5d7e9b', detail: 'Vertex AI and platform shifts' },
  { name: 'AWS Bedrock', mark: 'B', color: '#9b5144', detail: 'Regions, quotas, model access' },
  { name: 'Azure OpenAI', mark: 'AZ', color: '#557c88', detail: 'Deployments, versions, policy' },
];

function SignalDiagram() {
  return (
    <div className="landing-signal-card" aria-label="Illustration of a provider change becoming an actionable signal">
      <div className="landing-signal-top">
        <span className="landing-kicker">ILLUSTRATIVE SIGNAL</span>
        <span className="landing-live"><span className="landing-live-dot" /> evidence attached</span>
      </div>
      <div className="landing-signal-grid">
        <div className="landing-source-node">
          <div className="landing-node-icon"><FileSearch size={17} /></div>
          <span className="landing-node-label">provider<br />sources</span>
          <i className="landing-node-tick" />
          <i className="landing-node-tick landing-node-tick-two" />
        </div>
        <div className="landing-signal-rail">
          <span className="landing-rail-dot" />
          <span className="landing-rail-line" />
          <span className="landing-rail-dot landing-rail-dot-two" />
        </div>
        <div className="landing-change-node">
          <div className="landing-change-meta"><span>OPENAI</span><span>CHANGE DETECTED</span></div>
          <h3>GPT-4.1 model retirement window</h3>
          <p>Captured from official model lifecycle documentation</p>
          <div className="landing-change-footer"><span className="landing-risk-pill">HIGH IMPACT</span><span className="font-mono">example</span></div>
        </div>
      </div>
      <div className="landing-signal-footer">
        <div className="landing-footer-check"><Check size={13} /> evidence attached</div>
        <div className="landing-footer-action"><span>recommended action</span><strong>Route to platform</strong><ArrowRight size={14} /></div>
      </div>
    </div>
  );
}

function LandingSectionLabel({ number, children }: { number: string; children: ReactNode }) {
  return <div className="landing-section-label"><span>{number}</span><i /><strong>{children}</strong></div>;
}

export function LandingPage() {
  usePageMeta(publicPages['/'].title, publicPages['/'].description);
  const [activeProvider, setActiveProvider] = useState(0);

  useEffect(() => {
    const elements = document.querySelectorAll<HTMLElement>('.landing-scroll-reveal');
    const prefersReducedMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReducedMotion || typeof IntersectionObserver === 'undefined') {
      elements.forEach((element) => element.classList.add('is-visible'));
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12 });
    elements.forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, []);

  return (
    <div className="landing-page noise-layer">
      <PublicSiteHeader isLandingPage showPricing={isPublicPricingEnabled} />

      <main>
        <section className="landing-hero">
          <div className="landing-hero-grid" />
          <div className="landing-hero-inner">
            <div className="landing-hero-copy">
              <div className="landing-eyebrow reveal-on-load"><span className="landing-eyebrow-mark" />Change intelligence for AI infrastructure</div>
              <h1 className="landing-title reveal-on-load delay-1">The provider changed.<br /><em>Your team already knows.</em></h1>
              <p className="landing-hero-description reveal-on-load delay-2">Vendors Eye watches the AI providers your product depends on, attaches the evidence, and turns movement into a clear next step before it becomes a production incident.</p>
              <div className="landing-hero-actions reveal-on-load delay-3">
                <div className="landing-hero-primary-group">
                  <Link href="/sign-up" data-testid="link-landing-hero-sign-up" className="landing-primary-cta">Create a free workspace <ArrowRight size={16} /></Link>
                  <p className="landing-offer-note">Monitor up to 2 providers. No payment details required.</p>
                </div>
                <a href="#how-it-works" data-testid="link-landing-hero-learn" className="landing-text-cta">See how the signal works <ChevronRight size={15} /></a>
              </div>
              <a
                className="landing-product-hunt-badge reveal-on-load delay-4"
                data-testid="link-product-hunt-badge"
                href="https://www.producthunt.com/products/vendors-eye?embed=true&utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-vendors-eye"
                target="_blank"
                rel="noopener noreferrer"
              >
                <img
                  alt="Vendors Eye - AI Provider Change Intelligence | Product Hunt"
                  width={250}
                  height={54}
                  src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1311316&theme=neutral&t=1794309327567"
                />
              </a>
              <div className="landing-proof-line reveal-on-load delay-4"><ShieldCheck size={15} /><span>Evidence first</span><i /><span>Profile-weighted impact</span><i /><span>Built for production teams</span></div>
            </div>
            <div className="landing-hero-visual reveal-on-load delay-2">
              <div className="landing-visual-orbit landing-orbit-one" />
              <div className="landing-visual-orbit landing-orbit-two" />
              <SignalDiagram />
              <div className="landing-visual-caption"><span>01</span><span>from source to decision</span><span className="landing-caption-line" /></div>
            </div>
          </div>
          <div className="landing-scroll-cue"><span>Scroll to read the signal</span><i /></div>
        </section>

        <section className="landing-trust-strip" aria-label="Vendors Eye product principles">
          <div className="landing-trust-inner">
            <span className="landing-trust-intro">For the people on call<br />when the docs move</span>
            <div className="landing-trust-item"><span className="landing-trust-number">01</span><strong>See it early</strong><span>Continuous source monitoring</span></div>
            <div className="landing-trust-item"><span className="landing-trust-number">02</span><strong>Know the cost</strong><span>Impact against your profile</span></div>
            <div className="landing-trust-item"><span className="landing-trust-number">03</span><strong>Move with context</strong><span>Evidence and action together</span></div>
          </div>
        </section>

        <section id="how-it-works" className="landing-section landing-process-section">
          <div className="landing-section-inner">
            <div className="landing-section-heading">
              <LandingSectionLabel number="01">The operating model</LandingSectionLabel>
              <h2>Less alert noise.<br /><span>More useful mornings.</span></h2>
              <p>Provider release notes are written for everyone. Vendors Eye is tuned for the person who has to decide whether a change belongs in a ticket, a test plan, or an incident channel.</p>
            </div>
            <div className="landing-process-list landing-scroll-reveal">
              <div className="landing-process-step">
                <span className="landing-step-number">01</span>
                <div className="landing-step-icon"><Eye size={18} /></div>
                <div><h3>Watch the sources that matter</h3><p>We monitor official pricing, lifecycle, limits, and usage-policy documents—not just announcements. Each recommendation links back to the evidence behind it.</p></div>
                <span className="landing-step-arrow"><ArrowDownRight size={19} /></span>
              </div>
              <div className="landing-process-step">
                <span className="landing-step-number">02</span>
                <div className="landing-step-icon"><FileSearch size={18} /></div>
                <div><h3>Keep the evidence attached</h3><p>Every change carries its source, timestamp, and captured context. No black-box summary asking you to take it on faith.</p></div>
                <span className="landing-step-arrow"><ArrowDownRight size={19} /></span>
              </div>
              <div className="landing-process-step">
                <span className="landing-step-number">03</span>
                <div className="landing-step-icon landing-step-icon-accent"><Zap size={18} /></div>
                <div><h3>Decide what to do next</h3><p>Impact is weighted against your environment, data, traffic, and fallback posture—so urgency reflects your reality.</p></div>
                <span className="landing-step-arrow"><Check size={19} /></span>
              </div>
            </div>
          </div>
        </section>

        <section id="operational-signal" className="landing-section landing-signal-section">
          <div className="landing-section-inner landing-signal-layout">
            <div className="landing-signal-copy landing-scroll-reveal">
              <LandingSectionLabel number="02">The useful part</LandingSectionLabel>
              <h2>A change log<br /><span>with a point of view.</span></h2>
              <p>Not everything a provider publishes deserves the same response. Vendors Eye translates technical movement into operational signal: what changed, why it matters to you, and who should look next.</p>
              <div className="landing-signal-notes">
                <div><span className="landing-note-icon"><Gauge size={15} /></span><div><strong>Impact, not drama</strong><span>Profile-weighted severity keeps the loudest update from becoming the loudest priority.</span></div></div>
                <div><span className="landing-note-icon"><Database size={15} /></span><div><strong>Context that travels</strong><span>Share one review note across platform, security, and product without rewriting the evidence.</span></div></div>
              </div>
              <Link href="/sign-up" data-testid="link-landing-signal-sign-up" className="landing-inline-cta">Create a free workspace <ArrowRight size={15} /></Link>
            </div>
            <div className="landing-dashboard-preview landing-scroll-reveal" aria-label="Example Vendors Eye change review">
              <div className="landing-preview-bar"><span className="landing-preview-brand"><BrandMark /> <b>Signal room</b></span><span className="font-mono">workspace / today</span></div>
              <div className="landing-preview-head"><div><span className="landing-kicker">ILLUSTRATIVE REVIEW QUEUE</span><h3>Changes worth your attention</h3></div><span className="landing-preview-date">representative signals</span></div>
              <div className="landing-preview-row landing-preview-row-hot"><div className="landing-preview-provider">O<span /></div><div className="landing-preview-row-copy"><div><b>Model retirement window announced</b><span className="landing-risk-pill">HIGH</span></div><p>OpenAI · lifecycle notice captured from official docs</p><small><Clock3 size={11} /> effective date identified <i /> <FileSearch size={11} /> evidence attached</small></div><ChevronRight size={17} /></div>
              <div className="landing-preview-row"><div className="landing-preview-provider provider-azure">AZ<span /></div><div className="landing-preview-row-copy"><div><b>Deployment API enters support window</b><span className="landing-risk-pill landing-risk-pill-med">MEDIUM</span></div><p>Azure OpenAI · versioning guidance updated</p><small><Clock3 size={11} /> timeline captured <i /> <FileSearch size={11} /> evidence attached</small></div><ChevronRight size={17} /></div>
              <div className="landing-preview-row"><div className="landing-preview-provider provider-anthropic">A<span /></div><div className="landing-preview-row-copy"><div><b>Rate limit tiers updated</b><span className="landing-risk-pill landing-risk-pill-low">LOW</span></div><p>Anthropic · capacity documentation changed</p><small><Clock3 size={11} /> change detected <i /> <FileSearch size={11} /> evidence attached</small></div><ChevronRight size={17} /></div>
              <div className="landing-preview-bottom"><span><span className="landing-live-dot" /> official sources monitored</span><span>evidence stays attached <ArrowRight size={13} /></span></div>
            </div>
          </div>
        </section>

        <section id="coverage" className="landing-section landing-coverage-section">
          <div className="landing-section-inner">
            <div className="landing-coverage-heading">
              <LandingSectionLabel number="03">Coverage you can defend</LandingSectionLabel>
              <h2>Five providers.<br /><span>One operating picture.</span></h2>
              <p>Start with the providers already in your stack. Add your exposure profile once; let every future change arrive with the right amount of urgency.</p>
            </div>
            <div className="landing-provider-layout landing-scroll-reveal">
              <div className="landing-provider-list" role="tablist" aria-label="Monitored providers">
                {landingProviders.map((provider, index) => (
                  <button type="button" key={provider.name} id={`landing-provider-tab-${index}`} role="tab" aria-controls="landing-provider-panel" aria-selected={activeProvider === index} data-testid={`button-provider-${provider.mark.toLowerCase()}`} className={`landing-provider-tab ${activeProvider === index ? 'is-active' : ''}`} onClick={() => setActiveProvider(index)}>
                    <span className="landing-provider-mark" style={{ color: provider.color, borderColor: `${provider.color}55` }}>{provider.mark}</span>
                    <span><strong>{provider.name}</strong><small>{provider.detail}</small></span>
                    <ChevronRight size={15} />
                  </button>
                ))}
              </div>
              <div id="landing-provider-panel" className="landing-provider-detail" role="tabpanel" aria-labelledby={`landing-provider-tab-${activeProvider}`}>
                <div className="landing-detail-top"><span className="landing-kicker">PROVIDER COVERAGE / 0{activeProvider + 1}</span><span className="landing-source-status"><span className="landing-live-dot" /> curated source set</span></div>
                <div className="landing-detail-mark" style={{ color: landingProviders[activeProvider].color }}>{landingProviders[activeProvider].mark}</div>
                <h3>{landingProviders[activeProvider].name}</h3>
                <p>{landingProviders[activeProvider].detail} are checked against official source material and surfaced with the operational context your team has configured.</p>
                <div className="landing-detail-metrics"><div><span>source class</span><strong>official docs</strong></div><div><span>coverage</span><strong>policy + lifecycle</strong></div><div><span>output</span><strong>evidence attached</strong></div></div>
                <div className="landing-detail-line"><span /> <span /> <span /> <span /> <span /> <span /> <span /> <span /></div>
              </div>
            </div>
          </div>
        </section>

        <section className="landing-section landing-cta-section">
          <div className="landing-cta-grid" />
          <div className="landing-section-inner landing-cta-inner landing-scroll-reveal">
            <div>
              <LandingSectionLabel number="04">Start with the next change</LandingSectionLabel>
              <h2>Be early enough<br /><em>to choose.</em></h2>
            </div>
            <div className="landing-cta-side">
              <p>Give your team a calmer way to handle provider movement. Set up a profile, see the signal room, and make the next decision with the source right there.</p>
              <Link href="/sign-up" data-testid="link-landing-final-sign-up" className="landing-primary-cta landing-primary-cta-light">Create a free workspace <ArrowRight size={16} /></Link>
              <p className="landing-offer-note landing-offer-note-light">Monitor up to 2 providers. No payment details required.</p>
            </div>
          </div>
        </section>
      </main>

      <PublicSiteFooter />
    </div>
  );
}

function PublicHomeGate() {
  return <><LandingPage /><PublicHomeRedirect /></>;
}

function PublicHelpPage() {
  const page = publicPages['/help'];
  usePageMeta(page.title, page.description);
  return (
    <PageShell>
      <main className="mx-auto w-full max-w-[1440px] px-5 py-8 sm:px-8 lg:px-10 lg:py-12">
        <HelpCenterPage />
      </main>
    </PageShell>
  );
}

function PublicHomeRedirect() {
  const { isLoaded, isSignedIn } = useAuth();
  const [, navigate] = useLocation();
  const session = useGetAuthSession({
    query: {
      queryKey: getGetAuthSessionQueryKey(),
      enabled: Boolean(isLoaded && isSignedIn),
    },
  });
  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    if (session.isError) {
      navigate('/app', { replace: true });
      return;
    }
    if (!session.data?.authenticated) return;
    const isUnassignedOperator = session.data.user.platformOperator === true
      && !session.data.user.workspaceId;
    navigate(isUnassignedOperator ? '/platform' : '/app', { replace: true });
  }, [isLoaded, isSignedIn, navigate, session.data, session.isError]);
  return null;
}

function ProtectedApp() {
  return (
    <AuthGate>
      <WorkspaceGate>
        <OnboardingGate>
          <Router />
        </OnboardingGate>
      </WorkspaceGate>
    </AuthGate>
  );
}

function AuthRoutes() {
  return <>
    <AuthQueryClientCacheInvalidator />
    <AuthAnalytics />
    <Switch>
      <Route path="/platform/ai-routing" component={PlatformOperatorPage} />
      <Route path="/platform/users" component={PlatformOperatorPage} />
      <Route path="/platform/workspaces" component={PlatformOperatorPage} />
      <Route path="/platform/providers" component={PlatformOperatorPage} />
      <Route path="/platform/feedback" component={PlatformOperatorPage} />
      <Route path="/platform/announcements" component={PlatformOperatorPage} />
      <Route path="/platform/audit" component={PlatformOperatorPage} />
      <Route path="/platform" component={PlatformOperatorPage} />
      <Route path="/invite" component={InvitationPage} />
      <Route path="/sign-in/*?" component={SignInPage} />
      <Route path="/sign-up/*?" component={SignUpPage} />
      <Route path="/forgot-password"><ForgotPasswordPage basePath={basePath} /></Route>
      <Route path="/verify-email"><VerifyPasswordEmailPage basePath={basePath} /></Route>
      <Route component={ProtectedApp} />
    </Switch>
  </>;
}

function App({ ssrPath }: { ssrPath?: string } = {}) {
  useEffect(() => {
    captureCampaignAttribution();
  }, []);

  const requestedPath = ssrPath ?? (typeof window === 'undefined' ? "/" : window.location.pathname);
  const appPath = basePath && requestedPath.startsWith(`${basePath}/`)
    ? requestedPath.slice(basePath.length)
    : requestedPath === basePath ? "/" : requestedPath;
  const parsedPublicPath = parsePublicLocalePath(appPath);
  const locale: PublicLocale = parsedPublicPath.locale;
  const localizedPagePath = parsedPublicPath.isPrefixed
    ? `/${locale}${parsedPublicPath.routePath === "/" ? "" : parsedPublicPath.routePath}`
    : parsedPublicPath.routePath;
  const localizedLocale: DraftLocale | null = parsedPublicPath.isPrefixed
    ? locale as DraftLocale
    : null;

  if (localizedLocale && !publicPages[localizedPagePath]) return <NotFound />;

  const routes = localizedLocale
    ? [
        <Route key="landing" path="/" component={LandingPage} />,
        <Route key="help" path="/help" component={PublicHelpPage} />,
        <Route key="contact" path="/contact" component={ContactPage} />,
        <Route key="pricing" path="/pricing" component={isPublicPricingEnabled ? PublicPricingPage : NotFound} />,
        <Route key="privacy" path="/privacy" component={PrivacyPage} />,
        <Route key="terms" path="/terms" component={TermsPage} />,
        <Route key="refunds" path="/refunds" component={RefundsPage} />,
        <Route key="not-found" component={NotFound} />,
      ]
    : [
        <Route key="landing" path="/" component={PublicHomeGate} />,
        <Route key="help" path="/help" component={PublicHelpPage} />,
        <Route key="contact" path="/contact" component={ContactPage} />,
        <Route key="pricing" path="/pricing" component={isPublicPricingEnabled ? PublicPricingPage : NotFound} />,
        <Route key="checkout" path="/checkout" component={CheckoutPage} />,
        <Route key="privacy" path="/privacy" component={PrivacyPage} />,
        <Route key="terms" path="/terms" component={TermsPage} />,
        <Route key="refunds" path="/refunds" component={RefundsPage} />,
        <Route key="auth-routes" component={AuthRoutes} />,
      ];

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthProvider>
          <SessionVisibilityRecovery />
          <PublicLocaleProvider locale={locale}>
            <WouterRouter
              base={localizedLocale ? `${basePath}/${localizedLocale}` : basePath}
              ssrPath={ssrPath && basePath ? `${basePath}${ssrPath}` : ssrPath}
            >
              {localizedLocale && <PublicLocaleLayer locale={localizedLocale} />}
              <Switch>{routes}</Switch>
            </WouterRouter>
            <AnalyticsConsentManager />
          </PublicLocaleProvider>
        </AuthProvider>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;