import { useEffect, useRef, useState } from 'react';
import { Link, Redirect, Route, Switch, useLocation } from 'wouter';
import { Activity, UsersRound, Bell, FileText, LockKeyhole } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getGetAdminSettingsQueryKey,
  useGetAdminSettings,
  useGetAuthSession,
  useListMyWorkspaces,
  useSelectActiveWorkspace,
  useUpdateAdminSettings,
} from '@workspace/api-client-react';
import { enterWorkspace } from '@/components/workspace/WorkspaceFlow';

import { MembersTab } from './MembersTab';
import { NotificationsTab } from './NotificationsTab';
import { AuditTab } from './AuditTab';
import { OverviewTab } from './OverviewTab';
import {
  AdminTimezoneProvider,
  formatAdminTimezoneLabel,
  getAdminTimezoneOptions,
  normalizeAdminTimezone,
} from './adminDate';
const tabs = [
  { id: 'overview', label: 'Scan overview', path: '/app/admin/overview', icon: Activity },
  { id: 'members', label: 'Members', path: '/app/admin/members', icon: UsersRound },
  { id: 'notifications', label: 'Delivery history', path: '/app/admin/notifications', icon: Bell },
  { id: 'audit', label: 'Audit Log', path: '/app/admin/audit', icon: FileText },
];

export default function AdminConsole() {
  const [location] = useLocation();
  const { data: session, isLoading, isError } = useGetAuthSession();
  const memberships = useListMyWorkspaces();
  const selectWorkspace = useSelectActiveWorkspace();
  const settings = useGetAdminSettings({
    query: {
      queryKey: getGetAdminSettingsQueryKey(),
      enabled: !isLoading && !isError && session?.user?.role === 'admin' && session?.user?.status === 'active',
    },
  });
  const updateSettings = useUpdateAdminSettings();
  const queryClient = useQueryClient();
  const previousLocation = useRef(location);
  const lifecycleRefreshTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lastSavedTimezone, setLastSavedTimezone] = useState<string | null>(null);
  const [timezoneSaveError, setTimezoneSaveError] = useState(false);
  const [failedTimezone, setFailedTimezone] = useState<string | null>(null);
  const [workspaceLinkStatus, setWorkspaceLinkStatus] = useState<'switching' | 'error' | null>(null);
  const handledWorkspaceLink = useRef<string | null>(null);
  const linkedWorkspaceId = new URLSearchParams(window.location.search).get('workspaceId');

  useEffect(() => {
    if (!linkedWorkspaceId) {
      handledWorkspaceLink.current = null;
      return;
    }
    if (isLoading || isError || !session?.user || memberships.isLoading) return;
    if (session.user.workspaceId === linkedWorkspaceId) {
      handledWorkspaceLink.current = linkedWorkspaceId;
      setWorkspaceLinkStatus(null);
      const url = new URL(window.location.href);
      url.searchParams.delete('workspaceId');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      return;
    }
    if (handledWorkspaceLink.current === linkedWorkspaceId) return;
    handledWorkspaceLink.current = linkedWorkspaceId;
    const membership = memberships.data?.find((item) =>
      item.workspace.id === linkedWorkspaceId && item.role === 'admin' && item.status === 'active',
    );
    if (!membership) {
      setWorkspaceLinkStatus('error');
      const url = new URL(window.location.href);
      url.searchParams.delete('workspaceId');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      return;
    }
    setWorkspaceLinkStatus('switching');
    void selectWorkspace.mutateAsync({ data: { workspaceId: linkedWorkspaceId } })
      .then(() => enterWorkspace(queryClient, '/app/admin/members'))
      .catch(() => {
        const url = new URL(window.location.href);
        url.searchParams.delete('workspaceId');
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
        setWorkspaceLinkStatus('error');
      });
  }, [
    isError,
    isLoading,
    linkedWorkspaceId,
    memberships.data,
    memberships.isLoading,
    queryClient,
    selectWorkspace.mutateAsync,
    session?.user,
  ]);

  useEffect(() => {
    if (settings.data) {
      setLastSavedTimezone(normalizeAdminTimezone(settings.data.adminTimezone));
    }
  }, [settings.data]);

  useEffect(() => {
    const locationChanged = previousLocation.current !== location;
    previousLocation.current = location;

    if (
      locationChanged &&
      location.startsWith('/app/admin') &&
      !isLoading &&
      !isError &&
      session?.user?.role === 'admin' &&
      session?.user?.status === 'active'
    ) {
      void settings.refetch();
    }
  }, [location, isError, isLoading, session?.user?.role, settings.refetch]);

  useEffect(() => {
    const canRefreshSettings = () =>
      !isLoading && !isError && session?.user?.role === 'admin' && session?.user?.status === 'active';

    const scheduleSettingsRefresh = () => {
      if (!canRefreshSettings() || lifecycleRefreshTimeout.current !== null) {
        return;
      }

      lifecycleRefreshTimeout.current = setTimeout(() => {
        lifecycleRefreshTimeout.current = null;
        if (canRefreshSettings()) {
          void settings.refetch();
        }
      }, 0);
    };

    const handleWindowFocus = () => {
      scheduleSettingsRefresh();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        scheduleSettingsRefresh();
      }
    };

    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (lifecycleRefreshTimeout.current !== null) {
        clearTimeout(lifecycleRefreshTimeout.current);
        lifecycleRefreshTimeout.current = null;
      }
    };
  }, [isError, isLoading, session?.user?.role, settings.refetch]);
  
  if (isLoading) {
    return <div className="p-8 text-[12px] text-[#6a7776]">Verifying control room access…</div>;
  }
  
  if (isError || session?.user?.role !== 'admin' || session?.user?.status !== 'active') {
    return (
      <div className="flex items-start gap-4 rounded-[15px] border border-[#e8c8bf] bg-[#fcf2ed] p-7">
         <div className="grid size-11 shrink-0 place-items-center rounded-[11px] bg-[#f2d8cf] text-[#a74b3e]">
           <LockKeyhole size={20} />
         </div>
         <div>
           <h2 className="font-display text-[19px] font-semibold tracking-[-.02em] text-[#713c36]">Access Denied</h2>
           <p className="mt-1.5 text-[13px] leading-5 text-[#8b5e56]">You must be an authorized administrator to access the control room. Your current session does not have the required permissions.</p>
           <div className="mt-4">
             <Link href="/app" className="inline-flex items-center gap-2 rounded-lg bg-[#a74b3e] px-4 py-2 text-[12px] font-semibold text-[#fff6f0] transition hover:bg-[#8e3f35]">
               Return to Overview
             </Link>
           </div>
         </div>
      </div>
    );
  }

  const activeTabId = tabs.find(t => t.path === location)?.id || '';
  const adminTimezone = lastSavedTimezone ?? normalizeAdminTimezone(settings.data?.adminTimezone);
  const timezoneOptions = getAdminTimezoneOptions();
  const saveTimezone = (timezone: string) => {
    setTimezoneSaveError(false);
    updateSettings.mutate(
      { data: { adminTimezone: timezone } },
      {
        onSuccess: (updated) => {
          setLastSavedTimezone(normalizeAdminTimezone(updated.adminTimezone));
          setFailedTimezone(null);
          queryClient.setQueryData(getGetAdminSettingsQueryKey(), updated);
        },
        onError: () => {
          setFailedTimezone(timezone);
          setTimezoneSaveError(true);
        },
      },
    );
  };

  return (
    <AdminTimezoneProvider timezone={adminTimezone}>
      <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-4 border-b border-[#dfdcd2] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[.2em] text-[#ad7830]">Workspace operations</p>
          <h1 className="mt-2 font-display text-[clamp(26px,4vw,34px)] font-semibold leading-[1.03] tracking-[-.03em] text-[#1e3037]">Administration</h1>
          <p className="mt-2 max-w-[520px] text-[12px] leading-5 text-[#6a7776]">Manage this workspace’s members and review its delivery and activity history. Choose monitored providers from Vendors; Vendors Eye operators handle platform configuration and product feedback.</p>
        </div>
        {timezoneSaveError && (
          <div
            className="flex items-start gap-3 rounded-[9px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#8e3f35] sm:max-w-[430px]"
            role="alert"
            data-testid="status-timezone-save-error"
          >
            <p className="flex-1 leading-5">
              Shared timezone could not be saved. The previous timezone remains active.
            </p>
            {failedTimezone && (
              <button
                type="button"
                aria-label="Retry shared timezone save"
                disabled={updateSettings.isPending}
                onClick={() => saveTimezone(failedTimezone)}
                className="shrink-0 rounded-md border border-[#dba99b] px-2 py-1 text-[11px] font-semibold text-[#8e3f35] hover:bg-[#f8e5df] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {updateSettings.isPending ? 'Retrying…' : 'Retry'}
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss shared timezone save error"
              onClick={() => setTimezoneSaveError(false)}
              className="shrink-0 rounded-md px-1 text-[16px] leading-none text-[#8e3f35] hover:bg-[#f8e5df]"
            >
              ×
            </button>
          </div>
        )}
        <label className="flex items-center gap-2 text-[11px] font-semibold text-[#5d706d]">
          <span className="whitespace-nowrap">Shared timezone</span>
          <select
            aria-label="Shared admin timezone"
            value={adminTimezone}
            disabled={settings.isLoading || updateSettings.isPending}
            onChange={(event) => {
              setFailedTimezone(null);
              saveTimezone(event.target.value);
            }}
            className="max-w-[210px] rounded-lg border border-[#d8d5cc] bg-[#fbfaf6] px-2.5 py-2 text-[11px] font-medium text-[#1e3037] outline-none focus:border-[#397c70]"
          >
            {timezoneOptions.map(timezone => (
              <option key={timezone} value={timezone}>{formatAdminTimezoneLabel(timezone)}</option>
            ))}
          </select>
        </label>
      </div>
      
      <div className="flex gap-2 overflow-x-auto border-b border-[#dedbd1] pb-px">
        {tabs.map(tab => {
          const active = activeTabId === tab.id;
          const Icon = tab.icon;
          return (
            <Link 
              key={tab.id}
              href={tab.path}
              className={`flex items-center gap-2 whitespace-nowrap border-b-2 px-4 py-3 text-[13px] font-semibold transition-colors ${
                active ? 'border-[#397c70] text-[#1e3037]' : 'border-transparent text-[#6a7776] hover:text-[#397c70]'
              }`}
            >
              <Icon size={16} />
              {tab.label}
            </Link>
          );
        })}
      </div>

      {workspaceLinkStatus && (
        <p
          role={workspaceLinkStatus === 'error' ? 'alert' : 'status'}
          className={`rounded-lg border p-3 text-[12px] ${workspaceLinkStatus === 'error' ? 'border-[#e8c8bf] bg-[#fcf2ed] text-[#8b5e56]' : 'border-[#b8d0c4] bg-[#edf5ef] text-[#28685f]'}`}
        >
          {workspaceLinkStatus === 'switching'
            ? 'Opening access requests for the linked workspace…'
            : 'This access-request link is only available to active administrators of that workspace.'}
        </p>
      )}

      <div className="py-2">
        <Switch>
          <Route path="/app/admin/overview" component={OverviewTab} />
          <Route path="/app/admin/providers">
            <Redirect to="/app/vendors" />
          </Route>
          <Route path="/app/admin/feedback">
            <Redirect to="/app/feedback" />
          </Route>
          <Route path="/app/admin/members" component={MembersTab} />
          <Route path="/app/admin/notifications" component={NotificationsTab} />
          <Route path="/app/admin/audit" component={AuditTab} />
          <Route path="/app/admin">
            <Redirect to="/app/admin/members" />
          </Route>
          <Route>
            <Redirect to="/app/admin/members" />
          </Route>
        </Switch>
      </div>
    </div>
    </AdminTimezoneProvider>
  );
}
