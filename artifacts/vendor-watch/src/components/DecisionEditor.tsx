import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useQueryClient } from '@tanstack/react-query';
import { Check, RefreshCw } from 'lucide-react';
import { Link } from 'wouter';
import {
  getGetChangeImpactHistoryQueryKey, getGetChangeImpactQueryKey, getGetChangeQueryKey,
  getGetDashboardQueryKey, getListChangesQueryKey, useSaveChangeImpact,
} from '@workspace/api-client-react';
import type { ChangeDetail, ChangeImpact, ChangeImpactInput } from '@workspace/api-client-react';
import { assignableMemberLabel } from '../lib/member-label';
import { Form } from '@/components/ui/form';

type Outcome = 'mitigate' | 'monitor' | 'dismiss' | null;
const outcomeFor = (decision: ChangeImpact['decision']): Outcome =>
  decision === 'no_action' || decision === 'not_affected' ? 'dismiss' : decision;
const draftFrom = (impact: ChangeImpact): ChangeImpactInput => ({
  affectedServiceIds: [...impact.affectedServiceIds], ownerUserId: impact.ownerUserId,
  decision: impact.decision, mitigation: impact.mitigation, expectedVersion: impact.version,
});
const choices = [
  { value: 'mitigate', label: 'Take action', description: 'Assign an owner and record the next step.' },
  { value: 'monitor', label: 'Monitor', description: 'Keep it open; watch for more evidence.' },
  { value: 'dismiss', label: 'Dismiss', description: 'Record why no further review is needed.' },
] as const;

export default function DecisionEditor({ impact, members, refetchLatest, freshnessError = false }: {
  impact: ChangeImpact;
  members: { userId: string; displayName: string | null; email: string | null }[];
  refetchLatest: () => Promise<{ data?: ChangeImpact; isError: boolean }>;
  freshnessError?: boolean;
}) {
  const client = useQueryClient();
  const save = useSaveChangeImpact();
  const form = useForm<ChangeImpactInput>({ defaultValues: draftFrom(impact) });
  const { reset } = form;
  const [outcome, setOutcome] = useState<Outcome>(() => outcomeFor(impact.decision));
  const [touched, setTouched] = useState(false);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [latestAvailable, setLatestAvailable] = useState(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const baseline = useRef({ version: impact.version, status: impact.reviewStatus });
  const dirty = touched || form.formState.isDirty;
  const stale = impact.version !== baseline.current.version || impact.reviewStatus !== baseline.current.status;
  useEffect(() => {
    if (!dirty && !conflict && impact.version >= baseline.current.version) {
      baseline.current = { version: impact.version, status: impact.reviewStatus };
      reset(draftFrom(impact));
      setOutcome(outcomeFor(impact.decision));
    }
  }, [impact, dirty, conflict, reset]);

  const reloadLatest = async () => {
    setLatestAvailable(false);
    try {
      const result = await refetchLatest();
      if (!result.isError && result.data) setLatestAvailable(true);
    } catch { /* Keep recovery controls available without discarding the draft. */ }
  };
  const discard = () => {
    if (!latestAvailable || freshnessError) return;
    baseline.current = { version: impact.version, status: impact.reviewStatus };
    reset(draftFrom(impact));
    setOutcome(outcomeFor(impact.decision));
    setTouched(false);
    setConflict(false);
    setSaveError(null);
    setSaved(false);
  };
  const selectOutcome = (value: NonNullable<Outcome>) => {
    setOutcome(value);
    setTouched(true);
    setSaved(false);
    form.setValue('decision', value === 'dismiss'
      ? outcomeFor(form.getValues('decision')) === 'dismiss' ? form.getValues('decision') : null
      : value, { shouldDirty: true });
    form.clearErrors();
  };
  const selected = form.watch('affectedServiceIds') ?? [];
  const decision = form.watch('decision');
  const owner = form.watch('ownerUserId');
  const mitigation = form.watch('mitigation') ?? '';
  const blocked = save.isPending || freshnessError || conflict || (stale && dirty);
  const submit = (complete = false) => form.handleSubmit(async values => {
    if (blocked || !outcome || !values.decision || (complete && dirty)) return;
    form.clearErrors();
    if (values.decision === 'mitigate') {
      if (!values.ownerUserId || !members.some(member => member.userId === values.ownerUserId)) {
        form.setError('ownerUserId', { message: 'Choose an active workspace member to own this action.' });
        return;
      }
      if (!values.mitigation?.trim()) {
        form.setError('mitigation', { message: 'Record the next step before saving.' });
        return;
      }
    }
    if ((values.mitigation ?? '').length > 2000) {
      form.setError('mitigation', { message: 'Use 2,000 characters or fewer.' });
      return;
    }
    setSaved(false);
    setSaveError(null);
    try {
      const updated = await save.mutateAsync({ changeId: impact.changeId, data: {
        affectedServiceIds: values.decision === 'not_affected' ? [] : values.affectedServiceIds,
        ownerUserId: values.decision === 'mitigate' ? values.ownerUserId : null,
        decision: values.decision, mitigation: values.mitigation?.trim() || null,
        expectedVersion: baseline.current.version, updateReviewStatus: true,
        expectedReviewStatus: baseline.current.status, completeMitigation: complete,
      } });
      baseline.current = { version: updated.version, status: updated.reviewStatus };
      reset(draftFrom(updated));
      setOutcome(outcomeFor(updated.decision));
      setTouched(false);
      client.setQueryData(getGetChangeImpactQueryKey(impact.changeId), updated);
      client.setQueryData<ChangeDetail>(getGetChangeQueryKey(impact.changeId), previous =>
        previous ? { ...previous, status: updated.reviewStatus } : previous);
      void client.invalidateQueries({ queryKey: getGetChangeImpactHistoryQueryKey(impact.changeId) });
      void client.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
      void client.invalidateQueries({ queryKey: getListChangesQueryKey() });
      setSaved(true);
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 409) {
        setConflict(true);
        void reloadLatest();
      } else {
        setSaveError('Decision could not be saved. Your edits are still here. Check your connection and try again.');
      }
    }
  });
  const canSave = !!decision && (decision !== 'mitigate' || (!!owner && !!mitigation.trim()));
  const savedName = impact.decision === 'mitigate' ? 'Take action'
    : impact.decision === 'monitor' ? 'Monitor'
      : impact.decision === 'not_affected' ? 'Dismiss · not affected' : 'Dismiss · no action needed';
  return <Form {...form}><form onSubmit={submit()} data-testid="form-change-decision">
    <fieldset disabled={save.isPending} className="db-options">
      <legend className="sr-only">Choose your decision</legend>
      {choices.map(choice => <label key={choice.value} className="db-option" aria-checked={outcome === choice.value}>
        <input type="radio" name="decision-outcome" value={choice.value} checked={outcome === choice.value}
          onChange={() => selectOutcome(choice.value)} data-testid={`radio-decision-${choice.value}`} className="mt-1 accent-[#397c70]" />
        <span><strong>{choice.label}</strong><small>{choice.description}</small></span>
      </label>)}
    </fieldset>
    {outcome && <fieldset disabled={save.isPending} className="db-form-fields">
      <legend className="sr-only">Decision details</legend>
      {outcome === 'dismiss' && <label className="db-field">Dismissal reason <small>required</small>
        <select data-testid="select-dismissal-reason" value={decision ?? ''} onChange={event => {
          form.setValue('decision', (event.target.value || null) as ChangeImpactInput['decision'], { shouldDirty: true });
          setSaved(false);
        }}><option value="">Choose a reason</option><option value="not_affected">Our systems and services are not affected</option><option value="no_action">No action is needed</option></select>
        <small>{decision === 'not_affected' ? 'Saving removes current affected-system and service links; earlier selections remain in history.' : 'Any previously confirmed system and service links are kept.'}</small>
      </label>}
      {outcome === 'mitigate' && <label className="db-field">Action owner <small>required</small>
        <select value={owner ?? ''} data-testid="select-impact-owner" onChange={event => {
          form.setValue('ownerUserId', event.target.value || null, { shouldDirty: true });
          form.clearErrors('ownerUserId'); setSaved(false);
        }}><option value="">Choose an active member</option>
          {owner && !members.some(member => member.userId === owner) && <option value={owner}>Previous owner (inactive)</option>}
          {members.map(member => <option key={member.userId} value={member.userId}>{assignableMemberLabel(member)}</option>)}
        </select>{form.formState.errors.ownerUserId && <span role="alert">{form.formState.errors.ownerUserId.message}</span>}
      </label>}
      {outcome !== 'mitigate' && <p className="db-section-desc">Saving records you as the decision owner. {outcome === 'monitor' ? 'It stays open until you change the decision.' : 'It closes the review item.'}</p>}
      <label className="db-field">{outcome === 'mitigate' ? 'Next step' : 'Decision note'} <small>{outcome === 'mitigate' ? 'required' : 'optional'}</small>
        <textarea data-testid="input-impact-mitigation" {...form.register('mitigation', { onChange: () => { form.clearErrors('mitigation'); setSaved(false); } })}
          maxLength={2000} rows={3} placeholder={outcome === 'mitigate' ? 'What needs to happen next?' : 'Context for the next reviewer.'} />
        {form.formState.errors.mitigation && <span role="alert">{form.formState.errors.mitigation.message}</span>}
      </label>
      {outcome !== 'dismiss' && <fieldset className="db-candidates"><legend>Confirmed affected systems &amp; services <small>optional</small></legend>
        <p>Vendor dependencies suggest candidates, not confirmed impact. Select only systems or services your team has checked.</p>
          {impact.candidateServices.length ? impact.candidateServices.map(service => <label key={service.id} className="db-service">
          <input type="checkbox" data-testid={`checkbox-impact-service-${service.id}`} checked={selected.includes(service.id)} disabled={save.isPending}
            onChange={() => { form.setValue('affectedServiceIds', selected.includes(service.id) ? selected.filter(id => id !== service.id) : [...selected, service.id], { shouldDirty: true }); setSaved(false); }} />
          <span><strong>{service.name}</strong>{service.description && <small>{service.description}</small>}{service.providerModels?.some(mapping => mapping.modelIds.length > 0) && <small>Recorded model IDs: {service.providerModels.flatMap(mapping => mapping.modelIds).join(', ')}</small>}{service.vendorIds.length > 0 && !service.providerModels?.some(mapping => mapping.modelIds.length > 0) && <small>Provider linked; model usage not recorded.</small>}{!service.vendorIds.length && <small>Historical selection</small>}</span>
        </label>) : <p>No linked systems or services yet. <LinkToServices /> or save with none confirmed.</p>}
      </fieldset>}
    </fieldset>}
    {(conflict || (stale && dirty)) && <div data-testid="status-impact-conflict" role="alert" className="db-conflict">
      <strong>A newer decision or review state is available.</strong><p>Your unsaved edits are still here. Saving is paused to avoid overwriting it. Copy anything you need, then load the latest decision.</p>
      {!latestAvailable && <button type="button" data-testid="button-retry-impact-latest" onClick={() => { void reloadLatest(); }}>Retry loading latest</button>}
      <button type="button" data-testid="button-discard-impact-edits" disabled={!latestAvailable || freshnessError} onClick={discard}>Discard my edits and load latest</button>
    </div>}
    {freshnessError && <p role="alert" className="db-conflict">The latest decision could not be checked. Saving is paused. <button type="button" data-testid="button-recheck-decision" onClick={() => { void reloadLatest(); }}>Try again</button></p>}
    {saveError && <p role="alert" data-testid="status-impact-error" className="db-conflict">{saveError}</p>}
    <div className="db-save-row"><span className="db-save-note">{dirty ? 'Unsaved changes' : impact.updatedAt ? `Saved revision ${impact.version}` : 'No decision saved yet'}</span>
      <button type="submit" className="db-save" data-testid="button-save-impact" disabled={blocked || !canSave}>
        {save.isPending ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}{save.isPending ? 'Saving…' : impact.reviewStatus === 'resolved' && outcome !== 'dismiss' ? 'Save and reopen' : 'Save decision'}
      </button>
    </div>
    {saved && <p role="status" className="db-saved" data-testid="status-impact-success">Decision saved for this workspace.</p>}
    {impact.decision && <div className="db-saved-summary" data-testid="panel-saved-decision">
      <strong>Saved: {savedName}</strong><p>{impact.reviewStatus === 'resolved' ? 'Resolved' : 'Needs review'} · revision {impact.version}</p>
      <p>Owner: {impact.ownerUserId
        ? (() => {
          const owner = members.find(member => member.userId === impact.ownerUserId);
          return owner ? assignableMemberLabel(owner) : 'Former workspace member';
        })()
        : 'Not recorded'}</p>
      {impact.updatedAt && <p>Saved {new Date(impact.updatedAt).toLocaleString()}</p>}
      {impact.decision === 'mitigate' && impact.reviewStatus === 'needs_review' && <>
        <button type="button" data-testid="button-complete-mitigation" className="db-save mt-3" disabled={blocked || dirty} onClick={() => { void submit(true)(); }}>Mark action complete</button>
        {dirty && <p>Save or discard your edits before completing the saved action.</p>}
      </>}
    </div>}
  </form></Form>;
}

function LinkToServices() {
  return <Link href="/app/services" data-testid="link-map-services" className="underline">Map systems &amp; services</Link>;
}