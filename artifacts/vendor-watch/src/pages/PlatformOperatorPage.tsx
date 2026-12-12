import { useGetAuthSession } from "@workspace/api-client-react";
import { Activity, ArrowRight, Building2, FileText, Layers3, LogOut, MessageSquareText, Megaphone, ShieldCheck, SlidersHorizontal, UsersRound } from "lucide-react";
import { Link, useLocation } from "wouter";
import { BrandMark } from "@/components/BrandMark";
import { AiRoutingTab } from "@/components/admin/AiRoutingTab";
import PlatformOperatorDashboard from "@/components/platform/PlatformOperatorDashboard";
import PlatformFeedbackInbox from "@/components/platform/PlatformFeedbackInbox";
import PlatformAuditLog from "@/components/platform/PlatformAuditLog";
import PlatformSourceCatalog from "@/components/platform/PlatformSourceCatalog";
import PlatformAnnouncementsManager from "@/components/platform/PlatformAnnouncementsManager";
import { PlatformUsersDirectory, PlatformWorkspacesDirectory } from "@/components/platform/PlatformCustomerDirectories";
import SessionAccessGate from "@/components/SessionAccessGate";
import { useSignOutFlow } from "@/hooks/useSignOutFlow";
import { useAuthActions } from "@/lib/auth-context";

const publicBaseRoute = import.meta.env.BASE_URL;

function PlatformSignInPrompt() {
  const signInUrl = `/sign-in?returnTo=${encodeURIComponent("/platform")}`;
  const signUpUrl = `/sign-up?returnTo=${encodeURIComponent("/platform")}`;
  return (
    <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-5 py-10">
      <main className="w-full max-w-[480px] rounded-[18px] border border-[#dedbd1] bg-[#f8f7f2] p-7 shadow-[0_22px_50px_rgba(47,54,47,.12)] sm:p-9">
        <div className="flex items-center gap-3">
          <BrandMark />
          <div>
            <p className="font-display text-[17px] font-semibold text-[#263a40]">Vendors Eye</p>
            <p className="font-mono text-[9px] uppercase tracking-[.18em] text-[#82908a]">Platform operator</p>
          </div>
        </div>
        <div className="mt-9 grid size-11 place-items-center rounded-[13px] bg-[#e1ebe5] text-[#347b70]">
          <ShieldCheck size={20} />
        </div>
        <h1 className="mt-5 font-display text-[29px] font-semibold leading-tight tracking-[-.04em] text-[#1e3037]">Sign in to platform operations.</h1>
        <p className="mt-3 text-[13px] leading-6 text-[#6a7776]">This area is restricted to the configured Vendors Eye operator account. Workspace administrator access alone does not grant entry.</p>
        <div className="mt-7 grid gap-3 sm:grid-cols-2">
          <Link href={signInUrl} data-testid="link-platform-sign-in" className="inline-flex items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-3 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f]">
            Sign in <ArrowRight size={14} />
          </Link>
          <Link href={signUpUrl} data-testid="link-platform-sign-up" className="inline-flex items-center justify-center rounded-[8px] border border-[#b8d0c4] bg-[#e8f1eb] px-4 py-3 text-[12px] font-semibold text-[#28685f] transition hover:border-[#397c70]">
            Create operator account
          </Link>
        </div>
        <p className="mt-4 text-[11px] leading-5 text-[#82908a]">If you create an account, verify the operator email before signing in.</p>
      </main>
    </div>
  );
}

function PlatformAccessState() {
  const session = useGetAuthSession();
  const sessionData = session.data;

  if (session.isLoading) {
    return <div className="signal-shell flex min-h-[100dvh] items-center justify-center text-[13px] text-[#6a7776]" data-testid="state-platform-access-loading">Checking platform operator access…</div>;
  }
  if (session.isError) {
    return (
      <main className="signal-shell flex min-h-[100dvh] items-center justify-center px-5">
        <section className="w-full max-w-[460px] rounded-[14px] border border-[#e8c8bf] bg-[#fcf2ed] p-6">
          <h1 className="font-display text-[22px] font-semibold text-[#713c36]">Platform access could not be checked.</h1>
          <p className="mt-2 text-[13px] leading-5 text-[#8b5e56]">Retry the session check. No platform data is shown until access is confirmed.</p>
          <button type="button" onClick={() => void session.refetch()} data-testid="button-retry-platform-access" className="mt-4 rounded-lg bg-[#a74b3e] px-4 py-2.5 text-[12px] font-semibold text-white">Try again</button>
        </section>
      </main>
    );
  }
  if (!sessionData?.user.platformOperator) {
    return (
      <main className="signal-shell flex min-h-[100dvh] items-center justify-center px-5">
        <section className="w-full max-w-[460px] rounded-[14px] border border-[#e8c8bf] bg-[#fcf2ed] p-6" data-testid="state-platform-access-denied">
          <div className="flex items-center gap-2 text-[#8b5148]"><ShieldCheck size={17} /><p className="font-mono text-[10px] uppercase tracking-[.14em]">Restricted area</p></div>
          <h1 className="mt-3 font-display text-[22px] font-semibold text-[#713c36]">This account is not a Vendors Eye operator.</h1>
          <p className="mt-2 text-[13px] leading-5 text-[#8b5e56]">Workspace administrator access only applies to that workspace. Sign in with the configured operator account to view platform analytics.</p>
          <Link href={sessionData?.user.workspaceId ? "/app" : "/"} data-testid="link-platform-return" className="mt-5 inline-flex rounded-lg border border-[#d9aaa0] px-4 py-2.5 text-[12px] font-semibold text-[#8e4035]">Return to Vendors Eye</Link>
        </section>
      </main>
    );
  }

  return <PlatformOperatorShell email={sessionData.user.email ?? null} hasWorkspace={Boolean(sessionData.user.workspaceId)} />;
}

function PlatformOperatorShell({ email, hasWorkspace }: { email: string | null; hasWorkspace: boolean }) {
  const [location] = useLocation();
  const { signOut } = useAuthActions();
  const { signOutPending, signOutError, runSignOut } = useSignOutFlow();
  return (
    <div className="noise-layer signal-shell min-h-[100dvh]">
      <header className="sticky top-0 z-20 border-b border-[#d8d5cb] bg-[#f8f7f2]/95 backdrop-blur">
        <div className="mx-auto flex min-h-[68px] max-w-[1320px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <Link href="/platform" data-testid="link-platform-brand" className="inline-flex items-center gap-3">
            <BrandMark />
            <span>
              <span className="block font-display text-[16px] font-semibold text-[#263a40]">Vendors Eye</span>
              <span className="block font-mono text-[9px] uppercase tracking-[.15em] text-[#70807a]">Platform operations</span>
            </span>
          </Link>
          <div className="flex items-center gap-3">
            {email && <span className="hidden text-[11px] text-[#687873] sm:inline" data-testid="text-platform-operator-email">{email}</span>}
            {hasWorkspace && <Link href="/app" data-testid="link-platform-workspace" className="rounded-lg border border-[#c9d8d0] px-3 py-2 text-[11px] font-semibold text-[#347b70]">Open workspace</Link>}
            <button
              type="button"
              data-testid="button-platform-sign-out"
              disabled={signOutPending}
              onClick={() => void runSignOut(async () => signOut({ redirectUrl: publicBaseRoute }))}
              className="inline-flex items-center gap-2 rounded-lg border border-[#d8d5cb] px-3 py-2 text-[11px] font-semibold text-[#566762] disabled:opacity-60"
            >
              <LogOut size={13} /> {signOutPending ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </div>
        {signOutError && <p className="mx-auto max-w-[1320px] px-4 pb-3 text-[12px] text-[#a5483c]" role="alert">{signOutError}</p>}
      </header>
      <div className="mx-auto max-w-[1320px] px-4 pb-10 sm:px-6 lg:px-8" data-testid="page-platform-operator">
        <nav aria-label="Platform operations" className="mb-6 flex gap-1 overflow-x-auto border-b border-[#dedbd1]">
          <Link href="/platform" data-testid="link-platform-overview" aria-current={location === "/platform" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <Activity size={16} /> Overview
          </Link>
          <Link href="/platform/users" data-testid="link-platform-users" aria-current={location === "/platform/users" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform/users" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <UsersRound size={16} /> Accounts
          </Link>
          <Link href="/platform/workspaces" data-testid="link-platform-workspaces" aria-current={location === "/platform/workspaces" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform/workspaces" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <Building2 size={16} /> Workspaces
          </Link>
          <Link href="/platform/ai-routing" data-testid="link-platform-ai-routing" aria-current={location === "/platform/ai-routing" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform/ai-routing" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <SlidersHorizontal size={16} /> AI routing
          </Link>
          <Link href="/platform/providers" data-testid="link-platform-providers" aria-current={location === "/platform/providers" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform/providers" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <Layers3 size={16} /> Source catalog
          </Link>
          <Link href="/platform/feedback" data-testid="link-platform-feedback" aria-current={location === "/platform/feedback" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform/feedback" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <MessageSquareText size={16} /> Feedback
          </Link>
          <Link href="/platform/announcements" data-testid="link-platform-announcements" aria-current={location === "/platform/announcements" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform/announcements" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <Megaphone size={16} /> Product updates
          </Link>
          <Link href="/platform/audit" data-testid="link-platform-audit" aria-current={location === "/platform/audit" ? "page" : undefined} className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-[13px] font-semibold ${location === "/platform/audit" ? "border-[#397c70] text-[#1e3037]" : "border-transparent text-[#6a7776] hover:text-[#397c70]"}`}>
            <FileText size={16} /> Platform audit
          </Link>
        </nav>
        {location === "/platform/users"
          ? <PlatformUsersDirectory />
          : location === "/platform/workspaces"
            ? <PlatformWorkspacesDirectory />
          : location === "/platform/ai-routing"
          ? <AiRoutingTab />
          : location === "/platform/providers"
            ? <PlatformSourceCatalog />
            : location === "/platform/feedback"
              ? <PlatformFeedbackInbox />
              : location === "/platform/announcements"
                ? <PlatformAnnouncementsManager />
            : location === "/platform/audit"
              ? <PlatformAuditLog />
              : <PlatformOperatorDashboard />}
      </div>
    </div>
  );
}

export default function PlatformOperatorPage() {
  return (
    <SessionAccessGate
      signedOutContent={<PlatformSignInPrompt />}
      signOutRedirect={publicBaseRoute}
    >
      <PlatformAccessState />
    </SessionAccessGate>
  );
}
