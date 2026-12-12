import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useAuth, useAuthActions } from '@/lib/auth-context';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ArrowRight, Building2, Check, ChevronDown, LogOut, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { Link, useLocation } from 'wouter';
import {
  useAcceptWorkspaceInvitation,
  useCreateWorkspace,
  getGetDashboardQueryKey,
  getGetMyWorkspaceAccessRequestQueryKey,
  getGetAuthSessionQueryKey,
  getListVendorsQueryKey,
  useGetAuthSession,
  useGetMyWorkspaceAccessRequest,
  useListMyWorkspaces,
  useSelectActiveWorkspace,
  useSubmitWorkspaceAccessRequest,
} from '@workspace/api-client-react';
import { Form } from '@/components/ui/form';
import { useForm } from 'react-hook-form';
import { useSignOutFlow } from '@/hooks/useSignOutFlow';
import { invalidateCurrentWorkspaceMutations } from '@/lib/mutation-identity';
import { trackCampaignEvent } from '@/lib/analytics';
import { announceWorkspaceChange, listenForWorkspaceChanges } from './workspaceChange';

const invitationStorageKey = 'vendors-eye-pending-invitation';
const acceptedInvitationStorageKey = 'vendors-eye-accepted-invitation';

type AcceptedInvitation = { token: string; workspaceId: string; userId: string };

function invitationTokenFromHash(hash: string): string | null {
  return new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('token');
}

export function pendingInvitationToken(excludedUrlToken?: string): string | null {
  const tokenFromUrl = invitationTokenFromHash(window.location.hash);
  if (tokenFromUrl && tokenFromUrl !== excludedUrlToken) return tokenFromUrl;
  try { return sessionStorage.getItem(invitationStorageKey); } catch { return null; }
}

export function pendingInvitation(): boolean {
  return Boolean(pendingInvitationToken());
}

export function pendingInvitationAuthUrl(path: string): string {
  const token = pendingInvitationToken();
  return token ? `${path}#token=${encodeURIComponent(token)}` : path;
}

export function pendingInvitationReturnUrl(basePath: string, excludedUrlToken?: string): string | undefined {
  const token = pendingInvitationToken(excludedUrlToken);
  return token ? `${basePath}/invite#token=${encodeURIComponent(token)}` : undefined;
}

function clearAcceptedInvitation() {
  try { sessionStorage.removeItem(acceptedInvitationStorageKey); } catch { /* Storage may be restricted. */ }
}

function acceptedWorkspaceForInvitation(token: string | null, userId: string | null): string | null {
  if (!token || !userId) return null;
  try {
    const saved = sessionStorage.getItem(acceptedInvitationStorageKey);
    if (!saved) return null;
    const accepted = JSON.parse(saved) as Partial<AcceptedInvitation> | null;
    return accepted?.token === token
      && accepted.userId === userId
      && typeof accepted.workspaceId === 'string'
      && accepted.workspaceId.trim().length > 0
      ? accepted.workspaceId
      : null;
  } catch { return null; }
}

function saveAcceptedInvitation(token: string, workspaceId: string, userId: string) {
  try {
    sessionStorage.setItem(acceptedInvitationStorageKey, JSON.stringify({ token, workspaceId, userId } satisfies AcceptedInvitation));
  } catch { /* Storage may be restricted. */ }
}

function captureInvitation(): string | null {
  const hash = window.location.hash;
  const token = invitationTokenFromHash(hash);
  if (hash) history.replaceState(history.state, '', window.location.pathname + window.location.search);
  if (token) {
    try {
      if (sessionStorage.getItem(invitationStorageKey) !== token) clearAcceptedInvitation();
      sessionStorage.setItem(invitationStorageKey, token);
    } catch { /* Keep token in component memory. */ }
    return token;
  }
  try { return sessionStorage.getItem(invitationStorageKey); } catch { return null; }
}

function clearInvitation() {
  try { sessionStorage.removeItem(invitationStorageKey); } catch { /* Storage may be restricted. */ }
  clearAcceptedInvitation();
}

/** A hard navigation prevents mounted queries from refetching against the previous tenant. */
function currentWorkspaceContinuationPath(): string {
  if (typeof window === 'undefined') return '/app';
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
  const pathname = basePath && window.location.pathname.startsWith(basePath)
    ? window.location.pathname.slice(basePath.length) || '/'
    : window.location.pathname;
  return pathname === '/checkout/start'
    ? `${pathname}${window.location.search}`
    : '/app';
}

export async function enterWorkspace(queryClient: ReturnType<typeof useQueryClient>, path?: string) {
  announceWorkspaceChange();
  await queryClient.cancelQueries();
  queryClient.clear();
  const destination = path ?? currentWorkspaceContinuationPath();
  window.location.replace(`${import.meta.env.BASE_URL.replace(/\/$/, '')}${destination}`);
}

/** Refresh a stale tab's workspace context after a server rejects a confirmed action. */
export async function refreshWorkspaceAfterConflict(
  queryClient: QueryClient,
  expectedWorkspaceId: string,
): Promise<boolean> {
  const sessionQueryKey = getGetAuthSessionQueryKey();
  await queryClient.refetchQueries({ queryKey: sessionQueryKey, exact: true });
  const refreshedSession = queryClient.getQueryData<{
    user?: { workspaceId?: string | null };
  }>(sessionQueryKey);
  const refreshedWorkspaceId = refreshedSession?.user?.workspaceId ?? null;

  if (refreshedWorkspaceId === expectedWorkspaceId) return false;

  await queryClient.invalidateQueries({
    predicate: ({ queryKey }) => queryKey[0] !== sessionQueryKey[0],
  });
  return true;
}

function WorkspaceFrame({ children, eyebrow }: { children: ReactNode; eyebrow: string }) {
  return <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-5 py-10">
    <main className="w-full max-w-[610px] rounded-[18px] border border-[#dedbd1] bg-[#f8f7f2] p-6 shadow-[0_22px_50px_rgba(47,54,47,.12)] sm:p-10">
      <div className="flex items-center gap-3 border-b border-[#e5e2d9] pb-6">
        <div className="grid size-10 place-items-center rounded-[11px] bg-[#245f58] text-[#d7eee5]"><Building2 size={19} /></div>
        <div><p className="font-display text-[17px] font-semibold text-[#263a40]">Vendors Eye</p><p className="font-mono text-[9px] uppercase tracking-[.18em] text-[#82908a]">{eyebrow}</p></div>
      </div>
      {children}
    </main>
  </div>;
}

type WorkspaceFields = { name: string; organizationSize: string; organizationLevel: string };

type WorkspaceCreationError = {
  message: string;
  planBlocked: boolean;
};

function workspaceCreationError(error: unknown): WorkspaceCreationError {
  const errorRecord = error && typeof error === 'object'
    ? error as { status?: unknown; data?: unknown }
    : null;
  const responseData = errorRecord?.data && typeof errorRecord.data === 'object'
    ? errorRecord.data as { error?: unknown }
    : null;
  const responseMessage = typeof responseData?.error === 'string'
    ? responseData.error
    : '';

  if (errorRecord?.status === 403 && responseMessage.includes('This plan cannot add another workspace')) {
    return {
      message: 'This billing workspace cannot add another workspace right now. The Team plan allows up to two workspaces total—one billing workspace and one linked workspace—and must be active or trialing. No workspace was created.',
      planBlocked: true,
    };
  }

  if (errorRecord?.status === 403) {
    return {
      message: 'Only an active administrator of the current workspace can create another workspace. Ask an administrator to create it or invite your team to the existing workspace.',
      planBlocked: false,
    };
  }

  return {
    message: 'We could not create the workspace. Please try again; your entries are still here.',
    planBlocked: false,
  };
}

export function CreateWorkspacePage({ first = false }: { first?: boolean }) {
  const { signOut } = useAuthActions();
  const { signOutPending, signOutError, runSignOut } = useSignOutFlow();
  const queryClient = useQueryClient();
  const session = useGetAuthSession();
  const create = useCreateWorkspace();
  const select = useSelectActiveWorkspace();
  const form = useForm<WorkspaceFields>({ defaultValues: { name: '', organizationSize: '', organizationLevel: '' } });
  const [error, setError] = useState<WorkspaceCreationError | null>(null);
  const [createdWorkspaceId, setCreatedWorkspaceId] = useState<string | null>(null);
  const hasActiveWorkspace = Boolean(session.data?.user.workspaceId);
  const isActiveWorkspaceAdmin = session.data?.user.role === 'admin' &&
    session.data.user.status === 'active';
  const handleSignOut = () => {
    void runSignOut(async () => {
      await signOut({ redirectUrl: import.meta.env.BASE_URL });
    });
  };
  const submit = form.handleSubmit(async (values) => {
    setError(null);
    let workspaceWasCreated = Boolean(createdWorkspaceId);
    try {
      let workspaceId = createdWorkspaceId;
      if (!workspaceId) {
        let created: Awaited<ReturnType<typeof create.mutateAsync>>;
        try {
          created = await create.mutateAsync({ data: {
            name: values.name.trim(),
            ...(values.organizationSize.trim() ? { organizationSize: values.organizationSize.trim() } : {}),
            ...(values.organizationLevel.trim() ? { organizationLevel: values.organizationLevel.trim() } : {}),
          } });
        } catch (createError) {
          setError(workspaceCreationError(createError));
          return;
        }
        workspaceId = created.workspace.id;
        workspaceWasCreated = true;
        trackCampaignEvent('workspace_created');
      }
      setCreatedWorkspaceId(workspaceId);
      invalidateCurrentWorkspaceMutations();
      await select.mutateAsync({ data: { workspaceId } });
      await enterWorkspace(queryClient);
    } catch {
      setError({
        message: workspaceWasCreated
          ? 'The workspace already exists, but could not be opened yet. Try again; we will not create a duplicate.'
          : 'We could not open the workspace. Please try again; your entries are still here.',
        planBlocked: false,
      });
    }
  });
  if (!first && hasActiveWorkspace && !isActiveWorkspaceAdmin) {
    return <div className="mx-auto max-w-[690px] rounded-[18px] border border-[#dedbd1] bg-[#f8f7f2] p-6 sm:p-9" data-testid="page-create-workspace">
      <p className="font-mono text-[10px] uppercase tracking-[.2em] text-[#ad7830]">Workspace access</p>
      <h1 className="mt-3 font-display text-[clamp(27px,5vw,38px)] font-semibold leading-[1.08] tracking-[-.045em] text-[#1e3037]">An administrator needs to create this workspace.</h1>
      <p data-testid="text-create-workspace-admin-requirement" className="mt-3 text-[13px] leading-6 text-[#6a7776]">Only an active administrator of the current workspace can add another one. If this is another department in the same organization, ask an administrator to invite your teammates to the existing shared workspace.</p>
      <Link href="/app" data-testid="link-create-workspace-return" className="mt-5 inline-flex items-center gap-2 text-[12px] font-semibold text-[#397c70]">Return to workspace <ArrowRight size={14} /></Link>
    </div>;
  }
  const content = <>
    <p className="mt-8 font-mono text-[10px] uppercase tracking-[.2em] text-[#ad7830]">01 / Organization workspace</p>
    <h1 data-testid="heading-create-workspace" className="mt-3 font-display text-[clamp(27px,5vw,38px)] font-semibold leading-[1.08] tracking-[-.045em] text-[#1e3037]">Give your team one place to see what changed.</h1>
    <p className="mt-3 text-[13px] leading-6 text-[#6a7776]">Create one shared workspace for your organization. Departments work from the same evidence, services, and decisions. You will be its first admin.</p>
    {!first && <section data-testid="panel-create-workspace-requirements" aria-labelledby="heading-create-workspace-requirements" className="mt-6 rounded-[11px] border border-[#d7dfd5] bg-[#f0f4ed] p-4 sm:p-5">
      <h2 id="heading-create-workspace-requirements" className="text-[13px] font-semibold text-[#34574e]">Before adding another workspace</h2>
      <p className="mt-2 text-[12px] leading-5 text-[#60746a]">If this is another department in the same organization, invite teammates to your current workspace instead. A separate workspace is best when the team needs independent provider selections, exposure settings, alerts, and review history.</p>
      <ul className="mt-3 space-y-1.5 text-[11px] leading-5 text-[#60746a]">
        <li><strong className="text-[#405b50]">Who can create:</strong> an active administrator of the current workspace.</li>
        <li><strong className="text-[#405b50]">Plan required:</strong> an active or trialing Team subscription on its billing workspace.</li>
        <li><strong className="text-[#405b50]">Included capacity:</strong> up to two workspaces total—one billing workspace and one linked workspace—under the same subscription.</li>
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-[#dce4d9] pt-3">
        <Link href="/app/settings" data-testid="link-create-workspace-billing" className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#28685f] hover:underline">Review plan and billing <ArrowRight size={12} /></Link>
        <span className="text-[10px] leading-4 text-[#829087]">Starter and Pro cover one workspace. If the Team limit is already used, nothing new will be created.</span>
      </div>
    </section>}
    <Form {...form}><form onSubmit={submit} className="mt-7 space-y-5">
      <label className="block text-[12px] font-semibold text-[#405b5d]">Organization name <span aria-hidden="true">*</span>
        <input autoFocus required maxLength={160} {...form.register('name', { required: true, validate: value => Boolean(value.trim()) })} data-testid="input-workspace-name" placeholder="e.g. Meridian Systems" className="mt-2 block w-full rounded-[9px] border border-[#d8d5cb] bg-[#fbfaf6] px-4 py-3 text-[14px] text-[#263a40] outline-none focus:border-[#397c70]" />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-[12px] font-semibold text-[#405b5d]">Organization size <span className="font-normal text-[#8a9994]">optional</span>
          <input maxLength={80} {...form.register('organizationSize')} data-testid="input-organization-size" placeholder="e.g. 100–250 people" className="mt-2 block w-full rounded-[9px] border border-[#d8d5cb] bg-[#fbfaf6] px-4 py-3 text-[14px] text-[#263a40] outline-none focus:border-[#397c70]" />
        </label>
        <label className="block text-[12px] font-semibold text-[#405b5d]">Organization level <span className="font-normal text-[#8a9994]">optional</span>
          <input maxLength={80} {...form.register('organizationLevel')} data-testid="input-organization-level" placeholder="e.g. Growth stage" className="mt-2 block w-full rounded-[9px] border border-[#d8d5cb] bg-[#fbfaf6] px-4 py-3 text-[14px] text-[#263a40] outline-none focus:border-[#397c70]" />
        </label>
      </div>
      <p className="text-[11px] leading-5 text-[#81908a]">These details are descriptive only. They do not limit your team or its data.</p>
      {error && <div role="alert" data-testid="status-workspace-create-error" className="rounded-[9px] border border-[#e4c5b9] bg-[#fbf1eb] px-3 py-2.5 text-[12px] leading-5 text-[#8b5148]">{error.message}{error.planBlocked && <> <Link href="/app/settings" data-testid="link-workspace-create-error-billing" className="font-semibold underline underline-offset-2">Review plan and billing.</Link></>}</div>}
      <button type="submit" disabled={create.isPending || select.isPending} data-testid="button-create-workspace" className="inline-flex w-full items-center justify-center gap-2 rounded-[9px] bg-[#397c70] px-5 py-3 text-[13px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:opacity-60">{create.isPending || select.isPending ? 'Opening workspace…' : createdWorkspaceId ? 'Open workspace' : 'Create workspace'} <ArrowRight size={15} /></button>
    </form></Form>
    <div className="mt-6 flex flex-wrap items-center gap-4 border-t border-[#e5e2d9] pt-5 text-[12px]">
      {first ? <><Link href="/invite" data-testid="link-join-workspace" className="font-semibold text-[#397c70] hover:underline">Have an invitation? Join instead</Link><button type="button" data-testid="button-workspace-sign-out" onClick={() => void handleSignOut()} disabled={signOutPending} aria-busy={signOutPending} className="inline-flex items-center gap-1 text-[#6a7776] hover:underline disabled:cursor-wait disabled:opacity-60">{signOutPending && <RefreshCw size={12} className="animate-spin" />}{signOutPending ? 'Signing out…' : signOutError ? 'Try sign out again' : 'Sign out'}</button></> : <Link href="/app" data-testid="link-cancel-create-workspace" className="text-[#6a7776] hover:underline">Back to workspace</Link>}
      {first && signOutError && <p role="alert" data-testid="status-workspace-sign-out-error" className="basis-full text-[12px] text-[#a5483c]">{signOutError}</p>}
    </div>
  </>;
  return first ? <WorkspaceFrame eyebrow="Set up your signal room">{content}</WorkspaceFrame> : <div className="mx-auto max-w-[690px] rounded-[18px] border border-[#dedbd1] bg-[#f8f7f2] p-6 sm:p-9" data-testid="page-create-workspace">{content}</div>;
}

function WorkspaceAccessRecovery({
  onSignOut,
  signOutPending,
  signOutError,
}: {
  onSignOut: () => void;
  signOutPending: boolean;
  signOutError: string | null;
}) {
  const queryClient = useQueryClient();
  const accessRequest = useGetMyWorkspaceAccessRequest();
  const submitRequest = useSubmitWorkspaceAccessRequest();
  const [email, setEmail] = useState('');
  const [submitError, setSubmitError] = useState('');

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitError('');
    try {
      const result = await submitRequest.mutateAsync({ data: { email: email.trim() } });
      queryClient.setQueryData(getGetMyWorkspaceAccessRequestQueryKey(), result);
    } catch (error) {
      const responseError = error && typeof error === 'object' && 'data' in error
        ? error.data
        : null;
      const message = responseError && typeof responseError === 'object'
        && 'error' in responseError && typeof responseError.error === 'string'
        ? responseError.error
        : '';
      setSubmitError(message.includes('verified')
        ? 'Use an email address verified on your sign-in account.'
        : 'Your request could not be submitted. Check your connection and try again.');
    }
  };

  const currentRequest = accessRequest.data?.request;
  return <WorkspaceFrame eyebrow="Workspace access changed">
    <h1 data-testid="heading-workspace-access-removed" className="mt-8 font-display text-[28px] font-semibold tracking-[-.04em] text-[#1e3037]">You no longer have access to this workspace.</h1>
    <p className="mt-3 text-[13px] leading-6 text-[#6a7776]">Your sign-in is still active. Request access to the workspace you last used, or join another workspace with an invitation. An administrator must invite you; this request will not restore access by itself.</p>
    {accessRequest.isLoading ? (
      <div data-testid="state-access-request-loading" className="skeleton mt-6 h-24 rounded" />
    ) : accessRequest.isError ? (
      <p data-testid="status-access-request-load-error" role="alert" className="mt-6 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
        We could not check your existing request. <button type="button" className="font-semibold underline" onClick={() => void accessRequest.refetch()}>Try again</button>
      </p>
    ) : currentRequest ? (
      <div data-testid="status-access-request-saved" role="status" className="mt-6 rounded-lg border border-[#b8d0c4] bg-[#eef6ef] p-4 text-[12px] leading-5 text-[#28685f]">
        {currentRequest.status === 'invited'
          ? 'An administrator reviewed your request and sent an invitation. Open the invitation email to restore access.'
          : 'Your access request is saved for workspace administrators to review. Access will not change unless an administrator invites you.'}
      </div>
    ) : (
      <form onSubmit={submit} className="mt-6 space-y-3" data-testid="form-workspace-access-request">
        <label className="block text-[11px] font-semibold text-[#405b5d]">Verified email on your account
          <input type="email" autoComplete="email" required maxLength={320} value={email} onChange={(event) => setEmail(event.target.value)} data-testid="input-workspace-access-request-email" placeholder="you@organization.com" className="mt-2 block w-full rounded-[9px] border border-[#d8d5cb] bg-[#fbfaf6] px-4 py-3 text-[14px] text-[#263a40] outline-none focus:border-[#397c70]" />
        </label>
        {submitError && <p role="alert" data-testid="status-access-request-error" className="text-[12px] text-[#a5483c]">{submitError}</p>}
        <button type="submit" disabled={submitRequest.isPending || !email.trim()} data-testid="button-submit-workspace-access-request" className="inline-flex w-full items-center justify-center gap-2 rounded-[9px] bg-[#397c70] px-4 py-3 text-[12px] font-semibold text-[#eff7f1] disabled:opacity-60">
          {submitRequest.isPending ? <><RefreshCw size={13} className="animate-spin" /> Sending request…</> : 'Request workspace access'}
        </button>
      </form>
    )}
    <div className="mt-6 flex flex-wrap items-center gap-4">
      <Link href="/invite" data-testid="link-request-workspace-invitation" className="inline-flex items-center gap-2 rounded-lg border border-[#b8d0c4] px-4 py-2.5 text-[12px] font-semibold text-[#28685f]">Have an invitation? Join</Link>
      <button type="button" data-testid="button-workspace-sign-out" onClick={onSignOut} disabled={signOutPending} aria-busy={signOutPending} className="inline-flex items-center gap-1 text-[12px] font-semibold text-[#6a7776] hover:underline disabled:cursor-wait disabled:opacity-60">
        {signOutPending && <RefreshCw size={12} className="animate-spin" />}{signOutPending ? 'Signing out…' : 'Sign out'}
      </button>
    </div>
    {signOutError && <p role="alert" data-testid="status-workspace-sign-out-error" className="mt-3 text-[12px] text-[#a5483c]">{signOutError}</p>}
  </WorkspaceFrame>;
}

export function WorkspaceGate({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const { signOut } = useAuthActions();
  const session = useGetAuthSession();
  const workspaces = useListMyWorkspaces();
  const select = useSelectActiveWorkspace();
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  const [workspaceRefreshPending, setWorkspaceRefreshPending] = useState(false);
  const [recoveryRefreshCompleteFor, setRecoveryRefreshCompleteFor] = useState<string | null>(null);
  const lastRecoveryRefreshKey = useRef<string | null>(null);
  const { signOutPending, signOutError, runSignOut } = useSignOutFlow();
  const workspaceAccessRevoked = session.data?.workspaceAccessRevoked === true
    && session.data.user.workspaceId == null;
  const recoveryRefreshKey = workspaceAccessRevoked ? session.data?.user.id ?? null : null;
  const recoveryRefreshing = recoveryRefreshKey !== null && recoveryRefreshCompleteFor !== recoveryRefreshKey;

  useEffect(() => {
    if (!workspaceAccessRevoked) return;

    invalidateCurrentWorkspaceMutations();
    const providerQueryKeys = [getListVendorsQueryKey(), getGetDashboardQueryKey()];
    const isProviderQuery = ({ queryKey }: { queryKey: readonly unknown[] }) =>
      providerQueryKeys.some(([key]) => queryKey[0] === key);
    // Drop protected data before waiting for cancellation so it cannot remain
    // available during the gap between access revocation and request cleanup.
    queryClient.removeQueries({ predicate: isProviderQuery });
    void (async () => {
      await queryClient.cancelQueries({ predicate: isProviderQuery });
      // Remove again in case a response completed while cancellation settled.
      queryClient.removeQueries({ predicate: isProviderQuery });
    })();
  }, [queryClient, workspaceAccessRevoked]);

  useEffect(() => {
    if (!recoveryRefreshKey) {
      lastRecoveryRefreshKey.current = null;
      return;
    }
    if (lastRecoveryRefreshKey.current === recoveryRefreshKey) return;
    lastRecoveryRefreshKey.current = recoveryRefreshKey;
    let mounted = true;
    void workspaces.refetch().finally(() => {
      if (mounted) setRecoveryRefreshCompleteFor(recoveryRefreshKey);
    });
    return () => { mounted = false; };
  }, [recoveryRefreshKey, workspaces.refetch]);

  useEffect(() => {
    const sessionQueryKey = getGetAuthSessionQueryKey();
    let changeRevision = 0;
    let refreshInFlight = false;

    const refreshWorkspace = async () => {
      if (refreshInFlight) return;
      refreshInFlight = true;
      let processedRevision = 0;
      let failed = false;
      try {
        while (processedRevision !== changeRevision) {
          const revisionBeingProcessed = changeRevision;
          setWorkspaceRefreshPending(true);
          await queryClient.cancelQueries();
          await queryClient.refetchQueries({
            queryKey: sessionQueryKey,
            exact: true,
          });
          if (queryClient.getQueryState(sessionQueryKey)?.status !== 'success') {
            throw new Error('Could not refresh the active workspace session');
          }
          await queryClient.cancelQueries({
            predicate: ({ queryKey }) => queryKey[0] !== sessionQueryKey[0],
          });
          await queryClient.invalidateQueries({
            predicate: ({ queryKey }) => queryKey[0] !== sessionQueryKey[0],
          });
          processedRevision = revisionBeingProcessed;
        }
        setWorkspaceRefreshPending(false);
      } catch {
        // Keep the page mounted; a later workspace signal can retry the refresh.
        failed = true;
      } finally {
        refreshInFlight = false;
        setWorkspaceRefreshPending(false);
        if (!failed && processedRevision !== changeRevision) {
          void refreshWorkspace();
        }
      }
    };

    return listenForWorkspaceChanges(() => {
      changeRevision += 1;
      setWorkspaceRefreshPending(true);
      void refreshWorkspace();
    });
  }, [queryClient]);

  if (workspaceRefreshPending) return <>
    <div hidden inert>{children}</div>
    <WorkspaceFrame eyebrow="Checking workspace access">
      <p data-testid="state-workspace-access-checking" role="status" aria-live="polite" className="mt-8 flex items-center gap-2 text-[13px] text-[#6a7776]">
        <RefreshCw size={15} className="animate-spin" /> Confirming your workspace access…
      </p>
    </WorkspaceFrame>
  </>;
  if (session.isLoading || workspaces.isLoading || recoveryRefreshing) return <WorkspaceFrame eyebrow="Loading access"><div data-testid="state-workspace-loading" className="mt-8 space-y-3" aria-label="Loading workspaces"><div className="skeleton h-8 w-2/3 rounded" /><div className="skeleton h-16 rounded" /><div className="skeleton h-16 rounded" /></div></WorkspaceFrame>;
  if (session.isError || workspaces.isError) return <WorkspaceFrame eyebrow="Connection interrupted"><h1 className="mt-8 font-display text-[26px] text-[#1e3037]">{workspaceAccessRevoked ? "We could not confirm your remaining workspace access." : "We could not load your workspaces."}</h1><p data-testid="status-workspace-error" className="mt-3 text-[13px] text-[#a5483c]">{workspaceAccessRevoked ? "Your previous workspace remains protected. Check your connection and retry to find any other workspaces you can access." : "Check your connection and retry."}</p><button type="button" data-testid="button-retry-workspaces" disabled={workspaces.isFetching} className="mt-5 rounded-lg bg-[#397c70] px-4 py-2.5 text-[12px] text-[#eff7f1] disabled:opacity-60" onClick={() => { if (workspaceAccessRevoked) { void workspaces.refetch(); return; } void session.refetch(); void workspaces.refetch(); }}>{workspaces.isFetching ? "Checking access…" : "Try again"}</button></WorkspaceFrame>;
  if (!session.data?.user.workspaceId) {
    const active = workspaces.data?.filter(item => item.status === 'active') ?? [];
    if (workspaceAccessRevoked && active.length === 0) {
      return <WorkspaceAccessRecovery
        signOutPending={signOutPending}
        signOutError={signOutError}
        onSignOut={() => void runSignOut(async () => {
            await signOut({ redirectUrl: import.meta.env.BASE_URL });
          })}
      />;
    }
    if (location === '/app/workspaces/new') return <CreateWorkspacePage first />;
    if (active.length === 0) return <CreateWorkspacePage first />;
    return <WorkspaceFrame eyebrow={workspaceAccessRevoked ? "Workspace access changed" : "Choose a workspace"}><h1 className="mt-8 font-display text-[30px] font-semibold tracking-[-.04em] text-[#1e3037]">{workspaceAccessRevoked ? "Choose a workspace you can still access." : "Pick up where your team left off."}</h1><p className="mt-2 text-[13px] leading-6 text-[#6a7776]">{workspaceAccessRevoked ? "Your sign-in is still active, but your previous workspace is no longer available. Choose another organization where your membership is active." : "Choose an organization to open its shared signal room."}</p><div className="mt-6 space-y-2">{active.map(item => <button type="button" key={item.workspace.id} data-testid={`button-select-workspace-${item.workspace.id}`} disabled={select.isPending} onClick={async () => { setError(''); try { invalidateCurrentWorkspaceMutations(); await select.mutateAsync({ data: { workspaceId: item.workspace.id } }); await enterWorkspace(queryClient); } catch { setError('Unable to open this workspace. Try again.'); } }} className="flex w-full items-center justify-between rounded-[10px] border border-[#d8d5cb] bg-[#fbfaf6] px-4 py-4 text-left hover:border-[#397c70]"><span className="font-semibold text-[#263a40]">{item.workspace.name}</span><ArrowRight size={16} /></button>)}</div>{error && <p role="alert" data-testid="status-workspace-select-error" className="mt-3 text-[12px] text-[#a5483c]">{error}</p>}{!workspaceAccessRevoked && <Link href="/app/workspaces/new" data-testid="link-create-another-workspace" className="mt-5 inline-flex items-center gap-2 text-[12px] font-semibold text-[#397c70]"><Plus size={14} /> Create another workspace</Link>}</WorkspaceFrame>;
  }
  return <>{children}</>;
}

export function WorkspaceSwitcher() {
  const session = useGetAuthSession();
  const memberships = useListMyWorkspaces();
  const select = useSelectActiveWorkspace();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const current = memberships.data?.find(item => item.workspace.id === session.data?.user.workspaceId);
  return <div className="relative mt-5 px-1" data-testid="workspace-switcher">
    <button type="button" data-testid="button-workspace-switcher" aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(!open)} className="flex w-full items-center gap-3 rounded-[10px] border border-[#40606a] bg-[#1d3b45] p-3 text-left text-[#e6eee8] hover:border-[#6caaa0]"><span className="grid size-8 shrink-0 place-items-center rounded-lg bg-[#397c70] text-[#e9f4ed]"><Building2 size={16} /></span><span className="min-w-0 flex-1"><span className="block truncate text-[12px] font-semibold" data-testid="text-active-workspace">{current?.workspace.name ?? (memberships.isLoading ? 'Loading workspace…' : 'Workspace')}</span><span className="font-mono text-[9px] uppercase tracking-[.12em] text-[#8eafb0]">{current?.role ?? 'Organization'}</span></span><ChevronDown size={14} /></button>
    {open && <div className="absolute left-1 right-1 top-full z-50 mt-2 rounded-[10px] border border-[#45616a] bg-[#203b44] p-2 shadow-xl">
      {memberships.isError ? <div className="p-2 text-[11px] text-[#eac4bd]">Could not load workspaces. <button type="button" data-testid="button-retry-switcher" onClick={() => void memberships.refetch()} className="underline">Retry</button></div> : memberships.isLoading ? <div className="skeleton m-2 h-9 rounded" /> : <>
        {memberships.data?.filter(item => item.status === 'active').map(item => <button key={item.workspace.id} type="button" disabled={select.isPending} data-testid={`button-switch-workspace-${item.workspace.id}`} onClick={async () => { if (item.workspace.id === session.data?.user.workspaceId) { setOpen(false); return; } setError(''); try { invalidateCurrentWorkspaceMutations(); await select.mutateAsync({ data: { workspaceId: item.workspace.id } }); await enterWorkspace(queryClient); } catch { setError('Switch failed. Try again.'); } }} className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-[12px] text-[#e6eee8] hover:bg-[#34545b]"><span className="truncate">{item.workspace.name}</span>{item.workspace.id === session.data?.user.workspaceId && <Check size={14} />}</button>)}
        <Link href="/app/workspaces/new" data-testid="link-new-workspace" onClick={() => setOpen(false)} className="mt-1 flex items-center gap-2 border-t border-[#45616a] px-3 py-2.5 text-[12px] text-[#a8dbc9] hover:text-[#eef5ee]"><Plus size={14} /> New workspace</Link>
      </>}
      {error && <p role="alert" data-testid="status-switch-workspace-error" className="px-3 py-2 text-[11px] text-[#eac4bd]">{error}</p>}
    </div>}
  </div>;
}

export function InvitationPage() {
  const [token, setToken] = useState(captureInvitation);
  const { isLoaded, isSignedIn, userId } = useAuth();
  const { signOut } = useAuthActions();
  const { signOutPending, signOutError, runSignOut } = useSignOutFlow();
  const accept = useAcceptWorkspaceInvitation();
  const select = useSelectActiveWorkspace();
  const queryClient = useQueryClient();
  const [invitationError, setInvitationError] = useState<{ userId: string | null; code: string | null } | null>(null);
  const invitationErrorCode = invitationError?.userId === (userId ?? null) ? invitationError.code : null;
  const error = invitationErrorCode === 'INVITATION_EMAIL_UNVERIFIED'
    ? 'The invited email address is on this account but is not verified. Open account settings, verify that address, then return here and accept again. Your invitation link is saved.'
    : invitationErrorCode === 'INVITATION_EMAIL_MISMATCH'
      ? 'This invitation was sent to an email address that is not on this account. Switch to the account that received it; this invitation link will be kept.'
      : invitationErrorCode === 'INVITATION_UNAVAILABLE'
        ? 'This invitation is unavailable. It may have expired, already been accepted, or been revoked. Contact the workspace administrator for a new link.'
        : invitationErrorCode === 'MEMBERSHIP_EXISTS'
          ? 'This account already has a membership in this workspace; an invitation cannot change its access.'
          : invitationErrorCode === 'WORKSPACE_OPEN_FAILED'
            ? 'Your invitation was accepted, but the workspace could not be opened. Try again.'
          : invitationErrorCode
            ? 'We could not complete the invitation. Check that the invitation is still valid and try again.'
            : '';
  const identityResolved = isLoaded && isSignedIn && Boolean(userId);
  const [acceptedInvitation, setAcceptedInvitation] = useState(() => ({
    userId,
    workspaceId: acceptedWorkspaceForInvitation(token, userId ?? null),
  }));
  const acceptedWorkspaceId = identityResolved
    ? acceptedInvitation.userId === userId
      ? acceptedInvitation.workspaceId
      : acceptedWorkspaceForInvitation(token, userId ?? null)
    : null;
  const [joining, setJoining] = useState(false);
  const handleSignOut = () => {
    void runSignOut(async () => {
      await signOut({
        redirectUrl: `${import.meta.env.BASE_URL.replace(/\/$/, '')}/invite#token=${encodeURIComponent(token ?? '')}`,
      });
    });
  };
  const acceptInvite = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setInvitationError(null);
    setJoining(true);
    let workspaceId = acceptedWorkspaceId;
    try {
      workspaceId ??= (await accept.mutateAsync({ data: { token } })).workspace.id;
      if (userId) saveAcceptedInvitation(token, workspaceId, userId);
      setAcceptedInvitation({ userId, workspaceId });
      invalidateCurrentWorkspaceMutations();
      await select.mutateAsync({ data: { workspaceId } });
      clearInvitation();
      setToken(null);
      await enterWorkspace(queryClient);
    } catch (error) {
      const code = typeof error === 'object' && error !== null
        && 'data' in error
        && typeof error.data === 'object'
        && error.data !== null
        && 'code' in error.data
        && typeof error.data.code === 'string'
        ? error.data.code
        : null;
      setInvitationError({
        userId: userId ?? null,
        code: workspaceId ? 'WORKSPACE_OPEN_FAILED' : code ?? 'UNKNOWN',
      });
      setJoining(false);
    }
  };
  return <WorkspaceFrame eyebrow="Workspace invitation">
    <div className="mt-8 grid size-11 place-items-center rounded-[12px] bg-[#e1ebe5] text-[#347b70]"><ShieldCheck size={21} /></div>
    <h1 data-testid="heading-invitation" className="mt-5 font-display text-[32px] font-semibold leading-tight tracking-[-.045em] text-[#1e3037]">{acceptedWorkspaceId ? 'Your invitation is accepted.' : 'Work together from the same evidence.'}</h1>
    <p className="mt-3 text-[13px] leading-6 text-[#6a7776]">{token ? 'Sign in to an account where the invited email address is verified, then accept to join your organization’s shared workspace.' : joining ? 'Your membership has been accepted. Preparing the workspace…' : 'Open the invitation link you received to join a workspace.'}</p>
    {!isLoaded ? <div data-testid="state-invitation-loading" className="skeleton mt-6 h-12 rounded" /> : !token ? <Link href="/app" data-testid="link-invitation-no-token" className="mt-6 inline-flex items-center gap-2 rounded-lg bg-[#397c70] px-4 py-3 text-[12px] font-semibold text-[#eff7f1]">Go to your workspaces <ArrowRight size={14} /></Link> : !isSignedIn ? <div className="mt-7 grid gap-3 sm:grid-cols-2"><Link href={`/sign-in#token=${encodeURIComponent(token)}`} data-testid="link-invitation-sign-in" className="rounded-lg bg-[#397c70] px-4 py-3 text-center text-[12px] font-semibold text-[#eff7f1]">Sign in to continue</Link><Link href={`/sign-up#token=${encodeURIComponent(token)}`} data-testid="link-invitation-sign-up" className="rounded-lg border border-[#b8d0c4] px-4 py-3 text-center text-[12px] font-semibold text-[#28685f]">Create an account</Link></div> : <form onSubmit={acceptInvite} className="mt-7"><button type="submit" disabled={joining} data-testid="button-accept-invitation" className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#397c70] px-4 py-3 text-[12px] font-semibold text-[#eff7f1] disabled:opacity-60">{joining ? <><RefreshCw size={14} className="animate-spin" /> Joining workspace…</> : <>{acceptedWorkspaceId ? 'Open workspace' : 'Accept invitation'} <ArrowRight size={14} /></>}</button></form>}
    {error && <p role="alert" data-testid="status-invitation-error" className="mt-4 text-[12px] leading-5 text-[#a5483c]">{error}</p>}
    {token && isSignedIn && <><button type="button" data-testid="button-invitation-switch-account" onClick={() => void handleSignOut()} disabled={signOutPending} aria-busy={signOutPending} className="mt-5 inline-flex items-center gap-2 text-[12px] text-[#6a7776] hover:underline disabled:cursor-wait disabled:opacity-60">{signOutPending ? <RefreshCw size={13} className="animate-spin" /> : <LogOut size={13} />}{signOutPending ? 'Signing out…' : signOutError ? 'Try sign out again' : 'Switch Google account'}</button>{signOutError && <p role="alert" data-testid="status-invitation-sign-out-error" className="mt-2 text-[12px] text-[#a5483c]">{signOutError}</p>}</>}
  </WorkspaceFrame>;
}