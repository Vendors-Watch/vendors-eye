import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Download, RefreshCw } from 'lucide-react';
import { getChangeImpactHistory, getGetChangeImpactHistoryQueryKey, getGetChangeImpactQueryKey, useGetChangeImpact, useListAssignableMembers, useSaveChangeImpact } from '@workspace/api-client-react';
import type { ChangeImpact, ChangeImpactHistoryEntry, ChangeImpactHistoryPage, ChangeImpactInput } from '@workspace/api-client-react';
import { assignableMemberLabel } from '../lib/member-label';
import { Form } from '@/components/ui/form';
import DecisionEditor from '@/components/DecisionEditor';

const decisions: { value: NonNullable<ChangeImpactInput['decision']>; label: string }[] = [
  { value: 'mitigate', label: 'Mitigate' }, { value: 'monitor', label: 'Monitor' },
  { value: 'no_action', label: 'No action' }, { value: 'not_affected', label: 'Not affected' },
];
const fieldClass = 'mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558]';

function draftFrom(impact: ChangeImpact): ChangeImpactInput {
  return { affectedServiceIds: impact.affectedServiceIds, ownerUserId: impact.ownerUserId, decision: impact.decision, mitigation: impact.mitigation, expectedVersion: impact.version };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isImpactSnapshot(value: unknown): value is ChangeImpactHistoryEntry['afterState'] {
  if (!isRecord(value)) return false;
  const decision = value.decision;
  return (value.ownerUserId === null || typeof value.ownerUserId === 'string')
    && (value.ownerDisplayName === undefined || value.ownerDisplayName === null || typeof value.ownerDisplayName === 'string')
    && (decision === null || decision === 'no_action' || decision === 'mitigate' || decision === 'monitor' || decision === 'not_affected')
    && (value.mitigation === null || typeof value.mitigation === 'string')
    && (value.reviewStatus === undefined || value.reviewStatus === 'needs_review' || value.reviewStatus === 'resolved')
    && Array.isArray(value.affectedServices)
    && value.affectedServices.every((service) => isRecord(service) && typeof service.id === 'number' && typeof service.name === 'string');
}

function isImpactHistoryEntry(value: unknown): value is ChangeImpactHistoryEntry {
  return isRecord(value)
    && typeof value.id === 'number'
    && typeof value.version === 'number'
    && value.version >= 1
    && (value.actorUserId === null || typeof value.actorUserId === 'string')
    && (value.actorDisplayName === null || typeof value.actorDisplayName === 'string')
    && typeof value.createdAt === 'string'
    && isImpactSnapshot(value.beforeState)
    && isImpactSnapshot(value.afterState);
}

function isImpactHistoryPage(value: unknown): value is ChangeImpactHistoryPage {
  return isRecord(value)
    && Array.isArray(value.entries)
    && value.entries.every(isImpactHistoryEntry)
    && (value.nextCursor === null || typeof value.nextCursor === 'string')
    && typeof value.hasMore === 'boolean';
}

function ImpactHistory({ changeId, entries, hasLoadedHistory, isLoading, isError, isFetching, refetch, members, hasMore, isFetchingNextPage, isFetchNextPageError, loadMore, historyAnnouncement, clearHistoryAnnouncement, pendingKeyboardPageFocusIndex, setPendingKeyboardPageFocusIndex }: {
  changeId: number;
  entries: ChangeImpactHistoryEntry[] | undefined;
  hasLoadedHistory: boolean;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
  members: { userId: string; displayName: string | null; email: string | null }[] | undefined;
  hasMore: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  loadMore: () => Promise<number | null>;
  historyAnnouncement: string;
  clearHistoryAnnouncement: () => void;
  pendingKeyboardPageFocusIndex: number | null;
  setPendingKeyboardPageFocusIndex: (index: number | null) => void;
}) {
  const [isDownloadingCsv, setIsDownloadingCsv] = useState(false);
  const [csvDownloadError, setCsvDownloadError] = useState<string | null>(null);
  const downloadButtonRef = useRef<HTMLButtonElement>(null);
  const historyHeadingRef = useRef<HTMLHeadingElement>(null);
  const historyRetryButtonRef = useRef<HTMLButtonElement>(null);
  const earlierEntryRef = useRef<HTMLLIElement>(null);
  const loadEarlierButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusAfterRetry = useRef(false);
  const restoreFocusAfterFailure = useRef(false);
  const restoreFocusAfterNextPageFailure = useRef(false);
  const focusedEntryIndex = useRef<number | null>(null);
  const [focusEntryIndex, setFocusEntryIndex] = useState<number | null>(null);
  useEffect(() => {
    if (isDownloadingCsv) return;
    if (restoreFocusAfterFailure.current && csvDownloadError) downloadButtonRef.current?.focus();
    restoreFocusAfterFailure.current = false;
  }, [isDownloadingCsv, csvDownloadError]);
  useEffect(() => {
    if (!restoreFocusAfterRetry.current || isLoading || isFetching) return;
    if (isError) {
      historyRetryButtonRef.current?.focus();
      return;
    }
    if (!hasLoadedHistory) return;
    historyHeadingRef.current?.focus();
    restoreFocusAfterRetry.current = false;
  }, [hasLoadedHistory, isError, isFetching, isLoading]);
  useEffect(() => {
    if (focusEntryIndex === null || focusedEntryIndex.current === focusEntryIndex || isFetchingNextPage || isFetchNextPageError || !entries || entries.length <= focusEntryIndex) return;
    const earlierEntry = earlierEntryRef.current;
    if (!earlierEntry) return;
    earlierEntry.focus();
    focusedEntryIndex.current = focusEntryIndex;
  }, [entries, focusEntryIndex, isFetchNextPageError, isFetchingNextPage]);
  useEffect(() => {
    const pendingIndex = pendingKeyboardPageFocusIndex;
    if (isFetchingNextPage) return;
    if (isFetchNextPageError) {
      const recoveryControlHasFocus = document.activeElement === loadEarlierButtonRef.current
        || document.activeElement === historyRetryButtonRef.current
        || document.activeElement === document.body;
      if ((pendingIndex !== null || restoreFocusAfterNextPageFailure.current) && recoveryControlHasFocus) {
        historyRetryButtonRef.current?.focus();
      }
      restoreFocusAfterNextPageFailure.current = false;
      setPendingKeyboardPageFocusIndex(null);
      return;
    }
    if (pendingIndex === null) {
      restoreFocusAfterNextPageFailure.current = false;
      return;
    }
    if (hasMore && entries) {
      loadEarlierButtonRef.current?.focus();
      setPendingKeyboardPageFocusIndex(null);
      return;
    }
    if (!hasMore && entries) {
      setPendingKeyboardPageFocusIndex(null);
      if (entries.length > pendingIndex) {
        focusedEntryIndex.current = null;
        setFocusEntryIndex(pendingIndex);
      } else if (entries.length > 0) {
        focusedEntryIndex.current = null;
        setFocusEntryIndex(entries.length - 1);
      } else {
        historyHeadingRef.current?.focus();
      }
    }
  }, [entries, hasMore, isFetchNextPageError, isFetchingNextPage, pendingKeyboardPageFocusIndex, setPendingKeyboardPageFocusIndex]);
  useEffect(() => {
    if (isFetching && !isFetchingNextPage) clearHistoryAnnouncement();
  }, [isFetching, isFetchingNextPage]);
  const loadEarlierDecisions = () => {
    clearHistoryAnnouncement();
    void loadMore();
  };
  const refreshHistory = () => {
    clearHistoryAnnouncement();
    void refetch();
  };
  const downloadCsv = async () => {
    restoreFocusAfterFailure.current = document.activeElement === downloadButtonRef.current;
    setIsDownloadingCsv(true);
    setCsvDownloadError(null);
    try {
      const response = await fetch(`/api/changes/${changeId}/impact/history.csv`, { credentials: 'same-origin' });
      if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('text/csv')) {
        throw new Error('CSV export request failed');
      }
      const csv = await response.blob();
      if (!csv.size) throw new Error('CSV export was empty');

      const objectUrl = URL.createObjectURL(csv);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `change-${changeId}-impact-history.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    } catch {
      setCsvDownloadError('The CSV download failed or was interrupted. No file was saved. Please try again.');
    } finally {
      setIsDownloadingCsv(false);
    }
  };
  const memberName = (userId: string | null, preservedDisplayName?: string | null) => {
    if (!userId) return 'Unassigned';
    if (preservedDisplayName && preservedDisplayName !== userId) return preservedDisplayName;
    const member = members?.find((item) => item.userId === userId);
    return member ? assignableMemberLabel(member) : 'Former workspace member';
  };
  const decisionName = (decision: ChangeImpactHistoryEntry['afterState']['decision']) =>
    decisions.find((item) => item.value === decision)?.label ?? 'No decision';
  const stateDetails = (state: ChangeImpactHistoryEntry['afterState']) => <>
    <p><span className="font-semibold">Decision:</span> {decisionName(state.decision)}</p>
    {state.reviewStatus && <p><span className="font-semibold">Review state:</span> {state.reviewStatus === 'resolved' ? 'Resolved' : 'Needs review'}</p>}
    <p><span className="font-semibold">Owner:</span> {memberName(state.ownerUserId, state.ownerDisplayName)}</p>
    <p className="whitespace-pre-wrap"><span className="font-semibold">Mitigation:</span> {state.mitigation || 'None recorded'}</p>
    <p><span className="font-semibold">Affected systems &amp; services:</span> {state.affectedServices.length ? state.affectedServices.map((service) => service.name).join(', ') : 'None recorded'}</p>
  </>;
  const historyError = isError && hasLoadedHistory && <p data-testid="state-impact-history-error" role="alert" className="mt-3 text-[12px] text-[#a5483c]">{isFetchNextPageError ? 'Earlier decisions could not be loaded.' : 'Decision history could not be refreshed. Your loaded decisions are still available.'} <button ref={historyRetryButtonRef} type="button" disabled={isFetching} onClick={(event) => { const keyboardRetry = isFetchNextPageError && event.detail === 0 && document.activeElement === event.currentTarget; restoreFocusAfterNextPageFailure.current = keyboardRetry; setFocusEntryIndex(keyboardRetry ? (entries?.length ?? 0) : null); focusedEntryIndex.current = null; restoreFocusAfterRetry.current = !isFetchNextPageError && event.detail === 0 && document.activeElement === event.currentTarget; if (isFetchNextPageError) loadEarlierDecisions(); else refreshHistory(); }} className="font-semibold underline disabled:cursor-wait disabled:opacity-60">{isFetching ? (isFetchNextPageError ? 'Loading earlier decisions…' : 'Refreshing history…') : (isFetchNextPageError ? 'Try again' : 'Refresh history')}</button></p>;
  return <section className="mt-6 border-t border-[#e5e2d9] pt-5" data-testid="section-impact-history">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 ref={historyHeadingRef} tabIndex={-1} className="font-display text-[17px] font-semibold text-[#2a3e44] focus:outline focus:outline-2 focus:outline-offset-4 focus:outline-[#397c70]">Decision history</h3>
      <button ref={downloadButtonRef} type="button" data-testid="button-impact-history-csv" onClick={() => { void downloadCsv(); }} disabled={isDownloadingCsv} className="inline-flex items-center gap-2 rounded-[8px] border border-[#c9d8cf] bg-[#fbfaf6] px-3 py-2 text-[11px] font-semibold text-[#397c70] hover:bg-[#eff6f1] disabled:cursor-wait disabled:opacity-60">
        <Download size={14} aria-hidden="true" /> {isDownloadingCsv ? 'Preparing CSV…' : 'Download CSV'}
      </button>
    </div>
    <p className="mt-1 text-[11px] leading-5 text-[#7b8882]">Earlier saved assessments stay available here for workspace audits.</p>
    <p role="status" aria-live="polite" aria-atomic="true" data-testid="status-impact-history-loaded" className="sr-only">{historyAnnouncement}</p>
    {csvDownloadError && <p data-testid="status-impact-history-csv-error" role="alert" className="mt-3 text-[12px] text-[#a5483c]">{csvDownloadError}</p>}
     {isLoading ? <p data-testid="state-impact-history-loading" className="mt-3 text-[12px] text-[#7b8882]">Loading saved decisions…</p>
        : isError && !hasLoadedHistory ? <p data-testid="state-impact-history-error" role="alert" className="mt-3 text-[12px] text-[#a5483c]">Decision history could not be loaded. <button ref={historyRetryButtonRef} type="button" disabled={isFetching} onClick={(event) => { setFocusEntryIndex(null); focusedEntryIndex.current = null; restoreFocusAfterRetry.current = event.detail === 0 && document.activeElement === event.currentTarget; refreshHistory(); }} className="font-semibold underline disabled:cursor-wait disabled:opacity-60">{isFetching ? 'Loading saved decisions…' : 'Try again'}</button></p>
         : !entries?.length ? <p data-testid="state-impact-history-empty" className="mt-3 text-[12px] text-[#7b8882]">{hasMore ? 'No saved decisions on this page. Load earlier decisions to check older history.' : 'No saved decisions yet.'}</p>
            : <ol className="mt-4 space-y-3">{entries.map((entry, index) => <li key={entry.id} ref={index === focusEntryIndex ? earlierEntryRef : undefined} tabIndex={index === focusEntryIndex ? -1 : undefined} data-testid={`impact-history-entry-${entry.id}`} className="rounded-[10px] border border-[#e2dfd5] bg-[#fbfaf6] p-4 focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-[#397c70]">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <p className="text-[12px] font-semibold text-[#354c4d]">{entry.actorDisplayName || entry.actorUserId || 'Workspace session'} <span className="font-normal text-[#7b8882]">saved revision {entry.version}</span></p>
              <time className="font-mono text-[10px] text-[#8b948d]" dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="rounded-lg bg-[#f0eee8] p-3 text-[11px] leading-5 text-[#5d706d]"><p className="mb-1 font-semibold uppercase tracking-wide">Before</p>{stateDetails(entry.beforeState)}</div>
              <div className="rounded-lg bg-[#eff6f1] p-3 text-[11px] leading-5 text-[#4d6961]"><p className="mb-1 font-semibold uppercase tracking-wide">After</p>{stateDetails(entry.afterState)}</div>
            </div>
           </li>)}</ol>}
      {!isLoading && hasLoadedHistory && historyError}
      {hasLoadedHistory && hasMore && <button ref={loadEarlierButtonRef} type="button" data-testid="button-load-earlier-impact-history" disabled={isFetchingNextPage} onClick={(event) => { const keyboardActivation = event.detail === 0 && document.activeElement === event.currentTarget; setPendingKeyboardPageFocusIndex(keyboardActivation ? (entries?.length ?? 0) : null); setFocusEntryIndex(null); focusedEntryIndex.current = null; loadEarlierDecisions(); }} className="mt-4 rounded-[8px] border border-[#c9d8cf] bg-[#fbfaf6] px-3 py-2 text-[11px] font-semibold text-[#397c70] hover:bg-[#eff6f1] disabled:cursor-wait disabled:opacity-60">{isFetchingNextPage ? 'Loading earlier decisions…' : 'Load earlier decisions'}</button>}
  </section>;
}

function ImpactEditor({ impact, members, refetchLatest }: { impact: ChangeImpact; members: { userId: string; displayName: string | null; email: string | null }[]; refetchLatest: () => Promise<{ data?: ChangeImpact; isError: boolean }> }) {
  const client = useQueryClient();
  const save = useSaveChangeImpact();
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [latestAvailable, setLatestAvailable] = useState(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const baselineVersion = useRef(impact.version);
  const form = useForm<ChangeImpactInput>({ defaultValues: draftFrom(impact) });
  const { reset } = form;
  const dirty = form.formState.isDirty;
  const stale = impact.version !== baselineVersion.current;
  useEffect(() => {
    if (!dirty && !conflict) {
      baselineVersion.current = impact.version;
      reset(draftFrom(impact));
    }
  }, [impact, dirty, conflict, reset]);
  const discard = () => {
    if (!latestAvailable) return;
    baselineVersion.current = impact.version;
    form.reset(draftFrom(impact));
    setConflict(false);
    setSaveError(null);
    setSaved(false);
  };
  const selected = form.watch('affectedServiceIds') ?? [];
  const decision = form.watch('decision');
  const owner = form.watch('ownerUserId');
  const unavailableOwner = owner && !members.some((member) => member.userId === owner);
  const submit = form.handleSubmit(async (values) => {
    if (conflict || (stale && dirty)) return;
    form.clearErrors();
    if (values.decision && !values.ownerUserId) { form.setError('ownerUserId', { message: 'Choose an active workspace member to own this decision.' }); return; }
    if (values.ownerUserId && !members.some((member) => member.userId === values.ownerUserId)) { form.setError('ownerUserId', { message: 'This owner is no longer active. Choose another member.' }); return; }
    if (values.decision === 'mitigate' && !values.mitigation?.trim()) { form.setError('mitigation', { message: 'Describe the mitigation before saving.' }); return; }
    if ((values.mitigation ?? '').length > 2000) { form.setError('mitigation', { message: 'Use 2,000 characters or fewer.' }); return; }
    setSaved(false);
    setSaveError(null);
    try {
      const updated = await save.mutateAsync({ changeId: impact.changeId, data: { affectedServiceIds: values.affectedServiceIds, ownerUserId: values.ownerUserId || null, decision: values.decision || null, mitigation: values.mitigation?.trim() || null, expectedVersion: baselineVersion.current } });
      baselineVersion.current = updated.version;
      form.reset(draftFrom(updated));
      client.setQueryData<ChangeImpact>(getGetChangeImpactQueryKey(impact.changeId), { ...updated, candidateServices: updated.candidateServices ?? impact.candidateServices });
      void client.invalidateQueries({ queryKey: getGetChangeImpactHistoryQueryKey(impact.changeId) });
      setSaved(true);
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 409) {
        setConflict(true);
        setLatestAvailable(false);
        void refetchLatest().then((result) => {
          if (!result.isError && result.data) setLatestAvailable(true);
        });
      } else {
        setSaveError('Assessment could not be saved. Check your connection and try again.');
      }
    }
  });
  return <Form {...form}><form onSubmit={submit} className="mt-5 space-y-5">
    <fieldset><legend className="text-[11px] font-semibold text-[#5d706d]">Confirmed affected systems &amp; services</legend><p className="mt-1 text-[11px] leading-5 text-[#7b8882]">These are candidates based on vendor dependencies, not confirmed impact. Select only systems or services your team has checked.</p>
      <div className="mt-3 space-y-2">{impact.candidateServices.length ? impact.candidateServices.map((service) => {
        const modelIds = service.providerModels?.flatMap((mapping) => mapping.modelIds) ?? [];
        return <label key={service.id} className="flex cursor-pointer items-start gap-3 rounded-[9px] border border-[#e2dfd5] bg-[#fbfaf6] px-3 py-3"><input type="checkbox" data-testid={`checkbox-impact-service-${service.id}`} checked={selected.includes(service.id)} onChange={() => { form.setValue('affectedServiceIds', selected.includes(service.id) ? selected.filter((id) => id !== service.id) : [...selected, service.id], { shouldDirty: true }); setSaved(false); }} className="mt-0.5 accent-[#397c70]" /><span><span className="block text-[12px] font-semibold text-[#354c4d]">{service.name}</span>{service.description && <span className="mt-0.5 block text-[11px] text-[#7b8882]">{service.description}</span>}{modelIds.length ? <span className="mt-1 block font-mono text-[10px] text-[#39776e]">Recorded model ID{modelIds.length > 1 ? 's' : ''}: {modelIds.join(', ')}</span> : service.vendorIds.length > 0 ? <span className="mt-1 block text-[10px] text-[#8a6b40]">Provider linked; model usage not recorded.</span> : <span className="mt-1 block font-mono text-[9px] uppercase text-[#a07638]">Historical selection</span>}</span></label>;
      }) : <p className="rounded-lg border border-dashed border-[#d7d3c9] bg-[#efede7] p-4 text-[12px] text-[#7b8882]">No linked systems or services match this change. Provider-only links remain possible candidates for changes that do not name a specific model.</p>}</div>
    </fieldset>
    <div className="grid gap-4 sm:grid-cols-2"><label className="block text-[11px] font-semibold text-[#5d706d]">Decision owner<select data-testid="select-impact-owner" value={owner ?? ''} onChange={(event) => { form.setValue('ownerUserId', event.target.value || null, { shouldDirty: true }); form.clearErrors('ownerUserId'); setSaved(false); }} className={fieldClass}><option value="">Select an active member</option>{unavailableOwner && <option value={owner}>Previous owner (inactive)</option>}{members.map((member) => <option key={member.userId} value={member.userId}>{assignableMemberLabel(member)}</option>)}</select>{form.formState.errors.ownerUserId && <span role="alert" className="mt-1 block text-[#a5483c]">{form.formState.errors.ownerUserId.message}</span>}</label><label className="block text-[11px] font-semibold text-[#5d706d]">Decision<select data-testid="select-impact-decision" value={decision ?? ''} onChange={(event) => { form.setValue('decision', (event.target.value || null) as ChangeImpactInput['decision'], { shouldDirty: true }); setSaved(false); }} className={fieldClass}><option value="">No decision recorded</option>{decisions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label></div>
    <label className="block text-[11px] font-semibold text-[#5d706d]">Mitigation and decision rationale <span className="font-normal text-[#89958f]">{decision === 'mitigate' ? 'required' : 'optional'}</span><textarea data-testid="input-impact-mitigation" {...form.register('mitigation', { onChange: () => { form.clearErrors('mitigation'); setSaved(false); } })} maxLength={2001} rows={4} placeholder="What will happen next, who will follow up, and why?" className={`${fieldClass} resize-y leading-5`} />{form.formState.errors.mitigation && <span role="alert" className="mt-1 block text-[#a5483c]">{form.formState.errors.mitigation.message}</span>}</label>
    {(conflict || (stale && dirty)) && <div data-testid="status-impact-conflict" role="alert" className="rounded-lg border border-[#e7c987] bg-[#fbf0d7] p-4 text-[12px] leading-5 text-[#775626]"><p className="font-semibold">{conflict ? 'Someone else saved this assessment before you.' : 'A newer assessment is available.'}</p><p className="mt-1">Your unsaved edits are still here. Saving is paused to prevent overwriting the other decision. Copy anything you want to keep, then load the latest assessment.</p>{!latestAvailable && <button type="button" data-testid="button-retry-impact-latest" onClick={() => { void refetchLatest().then((result) => { if (!result.isError && result.data) setLatestAvailable(true); }); }} className="mt-3 font-semibold underline">Retry loading latest</button>}<button type="button" data-testid="button-discard-impact-edits" disabled={!latestAvailable} onClick={discard} className="mt-3 block rounded-lg border border-[#d5b977] bg-[#f8f7f2] px-3 py-2 font-semibold text-[#68502b] hover:bg-[#f0e9d8] disabled:opacity-50">Discard my edits and load latest</button></div>}
    {saveError && <p role="alert" data-testid="status-impact-error" className="rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#a5483c]">{saveError}</p>}
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e5e2d9] pt-4"><p className="font-mono text-[10px] text-[#8b948d]">{impact.updatedAt ? `Last saved ${new Date(impact.updatedAt).toLocaleString()}` : 'No assessment saved yet'}</p><button type="submit" data-testid="button-save-impact" disabled={save.isPending || conflict || (stale && dirty)} className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] hover:bg-[#28685f] disabled:opacity-60">{save.isPending ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}{save.isPending ? 'Saving assessment…' : 'Save assessment'}</button></div>
    {saved && <p role="status" data-testid="status-impact-success" className="text-[12px] text-[#347b70]">Assessment saved for this workspace.</p>}
  </form></Form>;
}

export default function ChangeImpactPanel({ changeId, variant = 'legacy' }: { changeId: number; variant?: 'legacy' | 'decision' }) {
  const impact = useGetChangeImpact(changeId, { query: { queryKey: getGetChangeImpactQueryKey(changeId), enabled: Number.isFinite(changeId) && changeId > 0, refetchInterval: variant === 'decision' ? 15_000 : false } });
  const historyQueryKey = getGetChangeImpactHistoryQueryKey(changeId);
  const activeChangeId = useRef(changeId);
  activeChangeId.current = changeId;
  const pendingKeyboardPageFocus = useRef(new Map<number, number>());
  const [historyAnnouncement, setHistoryAnnouncement] = useState({ changeId, text: '' });
  useEffect(() => {
    setHistoryAnnouncement({ changeId, text: '' });
  }, [changeId]);
  const history = useInfiniteQuery<ChangeImpactHistoryPage, Error, { pages: ChangeImpactHistoryPage[]; pageParams: (string | undefined)[] }, ReturnType<typeof getGetChangeImpactHistoryQueryKey>, string | undefined>({
    queryKey: historyQueryKey,
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) => {
      const page: unknown = await getChangeImpactHistory(changeId, {
        limit: 20,
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
      });
      if (!isImpactHistoryPage(page)) throw new Error('Decision history response was incomplete or invalid');
      return page;
    },
    getNextPageParam: (lastPage) => lastPage.hasMore ? lastPage.nextCursor ?? undefined : undefined,
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[0] === historyQueryKey[0] ? previousData : undefined,
    // Keep failed history queries with their assessment until the user retries them.
    staleTime: (query) =>
      query.state.error !== null ? 'static' : 0,
    retryOnMount: false,
    enabled: (query) =>
      Number.isFinite(changeId) && changeId > 0 && query.state.error === null,
  });
  const historyEntries = history.data?.pages.flatMap((page) => page.entries);
  const members = useListAssignableMembers();
  const loadMore = async (): Promise<number | null> => {
    const previousCount = history.data?.pages.reduce((count, page) => count + page.entries.length, 0) ?? 0;
    try {
      const result = await history.fetchNextPage();
      if (result.isFetchNextPageError || !result.data) return null;
      const loadedCount = result.data.pages.reduce((count, page) => count + page.entries.length, 0);
      const addedCount = loadedCount - previousCount;
      if (activeChangeId.current === changeId) {
        setHistoryAnnouncement({
          changeId,
          text: `Loaded ${addedCount} earlier decision${addedCount === 1 ? '' : 's'}.`,
        });
      }
      return addedCount;
    } catch {
      return null;
    }
  };
  const historyPanel = <ImpactHistory key={changeId} changeId={changeId} entries={historyEntries} hasLoadedHistory={history.data !== undefined} isLoading={history.isLoading} isError={history.isError} isFetching={history.isFetching} refetch={history.refetch} members={members.data} hasMore={history.hasNextPage ?? false} isFetchingNextPage={history.isFetchingNextPage} isFetchNextPageError={history.isFetchNextPageError} loadMore={loadMore} historyAnnouncement={historyAnnouncement.changeId === changeId ? historyAnnouncement.text : ''} clearHistoryAnnouncement={() => setHistoryAnnouncement({ changeId, text: '' })} pendingKeyboardPageFocusIndex={pendingKeyboardPageFocus.current.get(changeId) ?? null} setPendingKeyboardPageFocusIndex={(index) => { if (index === null) pendingKeyboardPageFocus.current.delete(changeId); else pendingKeyboardPageFocus.current.set(changeId, index); }} />;
  return <section className={variant === 'decision' ? 'db-panel db-decision' : 'mt-6 rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6'} data-testid="panel-change-impact">
    {variant === 'decision' ? <><div className="db-section-eyebrow">Your team’s response</div><h2 className="db-section-title">One decision. Clear next step.</h2><p className="db-section-desc">{impact.data?.decision ? 'Your saved response is shown below. Update it when your team’s next step changes.' : 'Choose a response after reviewing the evidence. Nothing is selected for a new assessment.'}</p></> : <><p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#a07638]">Workspace assessment / accountable decision</p><h2 className="mt-1 font-display text-[22px] font-semibold text-[#2a3e44]">Which systems &amp; services are affected?</h2><p className="mt-2 text-[12px] leading-5 text-[#7b8882]">Connect the evidence above to your own systems or services, assign an owner, and record the decision before it reaches production.</p></>}
    {impact.isLoading || members.isLoading ? <div data-testid="state-impact-loading" className="mt-5 space-y-3">{[1, 2, 3].map((n) => <div key={n} className="skeleton h-14 rounded-lg" />)}</div> : !impact.data || !members.data ? <div data-testid="state-impact-error" className="mt-5 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5148]">Assessment or active members could not be loaded. <button type="button" data-testid="button-retry-impact" onClick={() => { void impact.refetch(); void members.refetch(); }} className="font-semibold underline">Try again</button></div> : variant === 'decision' ? <DecisionEditor key={changeId} impact={impact.data} members={members.data} refetchLatest={async () => { const [latest, activeMembers] = await Promise.all([impact.refetch(), members.refetch()]); return { data: latest.data, isError: latest.isError || activeMembers.isError }; }} freshnessError={impact.isError || members.isError} /> : <ImpactEditor key={changeId} impact={impact.data} members={members.data} refetchLatest={impact.refetch} />}
    {variant === 'decision' ? <details className="db-history"><summary data-testid="button-show-decision-history">Decision history and CSV export</summary>{historyPanel}</details> : historyPanel}
  </section>;
}