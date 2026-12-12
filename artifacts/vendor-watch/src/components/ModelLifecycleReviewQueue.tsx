import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowUpRight, Check, LoaderCircle } from 'lucide-react';
import {
  getGetDashboardQueryKey,
  getListModelLifecycleReviewsQueryKey,
  useListAssignableMembers,
  useListModelLifecycleReviews,
  useSaveModelLifecycleReview,
} from '@workspace/api-client-react';
import type { ModelLifecycleReview } from '@workspace/api-client-react';
import { assignableMemberLabel } from '../lib/member-label';

const dateLabel = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00`).toLocaleDateString(undefined, {
  month: 'long',
  day: 'numeric',
  year: 'numeric',
});

function LifecycleReviewCard({ review }: { review: ModelLifecycleReview }) {
  const queryClient = useQueryClient();
  const saveReview = useSaveModelLifecycleReview();
  const members = useListAssignableMembers();
  const [ownerUserId, setOwnerUserId] = useState(review.ownerUserId ?? '');
  const [nextStep, setNextStep] = useState(review.nextStep ?? review.suggestedNextStep);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (dirty) return;
    setOwnerUserId(review.ownerUserId ?? '');
    setNextStep(review.nextStep ?? review.suggestedNextStep);
  }, [dirty, review]);

  const complete = review.status === 'completed';
  const overdue = review.effectiveDate < new Date().toISOString().slice(0, 10);
  const submit = async (status: 'planned' | 'completed') => {
    if (!ownerUserId) {
      setError('Choose an active workspace member to own this review.');
      return;
    }
    if (!nextStep.trim()) {
      setError('Add the next step before saving.');
      return;
    }
    setError(null);
    setSaved(false);
    try {
      const updated = await saveReview.mutateAsync({
        data: {
          serviceId: review.serviceId,
          vendorId: review.vendorId,
          modelId: review.modelId,
          ownerUserId,
          nextStep: nextStep.trim(),
          status,
          expectedVersion: review.version,
        },
      });
      setDirty(false);
      setSaved(true);
      queryClient.setQueryData<ModelLifecycleReview[]>(
        getListModelLifecycleReviewsQueryKey(),
        (current) => current?.map((item) =>
          item.serviceId === updated.serviceId
            && item.vendorId === updated.vendorId
            && item.modelId === updated.modelId
            ? updated
            : item,
        ),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getListModelLifecycleReviewsQueryKey() }),
        queryClient.invalidateQueries({ queryKey: getGetDashboardQueryKey() }),
      ]);
    } catch (saveError) {
      setError(saveError && typeof saveError === 'object' && 'status' in saveError && saveError.status === 409
        ? 'Another member updated this review. Refresh the page to load their changes.'
        : 'The review could not be saved. Your edits are still here; please try again.');
    }
  };

  return (
    <article
      className="rounded-[12px] border border-[#dedbd1] bg-[#fbfaf6] p-4 sm:p-5"
      data-testid={`card-model-lifecycle-review-${review.serviceId}-${review.modelId}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-[10px] uppercase tracking-[.13em] text-[#8b6a32]">
            {review.vendorName} · model lifecycle
          </p>
          <h3 className="mt-1 font-display text-[17px] font-semibold text-[#2a3e44]">
            {review.serviceName}
          </h3>
          {review.serviceDescription && <p className="mt-1 text-[11px] leading-5 text-[#71807b]">{review.serviceDescription}</p>}
        </div>
        <span className={`rounded-full px-2.5 py-1 font-mono text-[9px] uppercase tracking-[.1em] ${
          complete ? 'bg-[#e3f0e8] text-[#357567]' : overdue ? 'bg-[#f9e4df] text-[#a34c3d]' : 'bg-[#f6eccf] text-[#8b6a32]'
        }`}>
          {complete ? 'Completed' : overdue ? 'Past deadline' : review.status === 'planned' ? 'Action planned' : 'Needs review'}
        </span>
      </div>

      <div className="mt-3 rounded-[9px] border border-[#ebe2cf] bg-[#faf4e6] p-3">
        <p className="text-[11px] font-semibold text-[#5f4d30]">
          {review.dateQualifier}: {dateLabel(review.effectiveDate)}
        </p>
        <p className="mt-1 break-all font-mono text-[10px] leading-5 text-[#6e6049]">{review.modelId}</p>
      </div>

      {complete ? (
        <div className="mt-3 rounded-[9px] bg-[#edf5ef] p-3 text-[11px] leading-5 text-[#4d6961]">
          <p><strong>Owner:</strong> {review.ownerUserId ? (() => {
            const owner = members.data?.find((member) => member.userId === review.ownerUserId);
            return owner ? assignableMemberLabel(owner) : 'Former workspace member';
          })() : 'Unassigned'}</p>
          <p className="mt-1"><strong>Recorded next step:</strong> {review.nextStep}</p>
        </div>
      ) : (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-[11px] font-semibold text-[#5d706d]">
            Action owner <span className="font-normal text-[#8b6a32]">required</span>
            <select
              data-testid={`select-lifecycle-owner-${review.serviceId}`}
              value={ownerUserId}
              disabled={members.isLoading || members.isError || saveReview.isPending}
              onChange={(event) => { setOwnerUserId(event.target.value); setDirty(true); setSaved(false); setError(null); }}
              className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558] disabled:opacity-60"
            >
              <option value="">Choose an active member</option>
              {members.data?.map((member) => <option key={member.userId} value={member.userId}>{assignableMemberLabel(member)}</option>)}
            </select>
            {members.isError && <span role="alert" className="mt-1 block font-normal text-[#a5483c]">Workspace members could not be loaded. Refresh and try again.</span>}
          </label>
          <label className="text-[11px] font-semibold text-[#5d706d] sm:col-span-2">
            Next step <span className="font-normal text-[#8b6a32]">required</span>
            <textarea
              data-testid={`input-lifecycle-next-step-${review.serviceId}`}
              value={nextStep}
              maxLength={2000}
              rows={3}
              disabled={saveReview.isPending}
              onChange={(event) => { setNextStep(event.target.value); setDirty(true); setSaved(false); setError(null); }}
              className="mt-1.5 w-full resize-y rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] leading-5 text-[#3d5558] disabled:opacity-60"
            />
          </label>
        </div>
      )}

      {error && <p role="alert" data-testid={`error-lifecycle-review-${review.serviceId}`} className="mt-3 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[11px] leading-5 text-[#a5483c]">{error}</p>}
      {saved && <p role="status" data-testid={`success-lifecycle-review-${review.serviceId}`} className="mt-3 text-[11px] text-[#347b70]">Owner and next step saved.</p>}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#e7e3d9] pt-3">
        <a
          href={review.evidenceUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#39776e] underline underline-offset-2"
        >
          Official lifecycle source <ArrowUpRight size={12} aria-hidden="true" />
        </a>
        <div className="flex flex-wrap gap-2">
          {!complete && <button
            type="button"
            data-testid={`button-save-lifecycle-review-${review.serviceId}`}
            disabled={saveReview.isPending || members.isLoading || members.isError}
            onClick={() => { void submit('planned'); }}
            className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-3.5 py-2 text-[11px] font-semibold text-[#eff7f1] hover:bg-[#28685f] disabled:cursor-wait disabled:opacity-60"
          >
            {saveReview.isPending ? <LoaderCircle size={13} className="animate-spin" /> : <Check size={13} />}
            {saveReview.isPending ? 'Saving…' : review.status === 'planned' ? 'Update action plan' : 'Save owner and next step'}
          </button>}
          {!complete && review.status === 'planned' && <button
            type="button"
            data-testid={`button-complete-lifecycle-review-${review.serviceId}`}
            disabled={saveReview.isPending || dirty}
            onClick={() => { void submit('completed'); }}
            className="rounded-[8px] border border-[#c9d8cf] bg-[#f1f6f1] px-3.5 py-2 text-[11px] font-semibold text-[#39776e] disabled:cursor-wait disabled:opacity-60"
          >
            Mark complete
          </button>}
        </div>
      </div>
    </article>
  );
}

export default function ModelLifecycleReviewQueue() {
  const reviews = useListModelLifecycleReviews({
    query: { queryKey: getListModelLifecycleReviewsQueryKey(), refetchInterval: 60_000 },
  });

  if (reviews.isLoading && !reviews.data) return null;
  if (reviews.isError && !reviews.data) {
    return <section className="mb-5 rounded-[12px] border border-[#e8c8bf] bg-[#fcf2ed] p-4" data-testid="panel-model-lifecycle-reviews-error">
      <p role="alert" className="text-[12px] text-[#8b5148]">
        Model lifecycle reviews could not be loaded. <button type="button" onClick={() => { void reviews.refetch(); }} className="font-semibold underline">Try again</button>
      </p>
    </section>;
  }
  if (!reviews.data?.length) return null;

  return (
    <section
      id="lifecycle-reviews"
      className="mb-5 rounded-[14px] border border-[#dedbd1] bg-[#f3f1e9] p-4 sm:p-5"
      aria-labelledby="model-lifecycle-reviews-title"
      data-testid="panel-model-lifecycle-reviews"
    >
      <div className="mb-4 flex items-start gap-3">
        <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-[9px] bg-[#f3e4bd] text-[#8b601e]">
          <AlertTriangle size={16} aria-hidden="true" />
        </div>
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[.13em] text-[#8b6a32]">Upcoming / model lifecycle</p>
          <h2 id="model-lifecycle-reviews-title" className="mt-1 font-display text-[18px] font-semibold text-[#2a3e44]">
            Deadlines linked to your services
          </h2>
          <p className="mt-1 text-[11px] leading-5 text-[#71807b]">
            Exact model IDs in your service map create review items here. Assign an owner and record the next step for each affected service.
          </p>
        </div>
      </div>
      <div className="space-y-3">
        {reviews.data.map((review) => <LifecycleReviewCard
          key={`${review.serviceId}:${review.vendorId}:${review.modelId}`}
          review={review}
        />)}
      </div>
    </section>
  );
}
