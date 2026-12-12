import { useState, type FormEvent } from 'react';
import { CheckCircle2, MessageSquareText, RefreshCw, Send, Star } from 'lucide-react';
import { useCreateFeedback } from '@workspace/api-client-react';
import type { FeedbackInput } from '@workspace/api-client-react';
import { trackCampaignEvent } from '@/lib/analytics';

const areas = [
  { value: '/app', label: 'Overview dashboard' },
  { value: '/app/changes', label: 'Change log or analysis' },
  { value: '/app/vendors', label: 'Provider monitoring' },
  { value: '/app/settings', label: 'Profile or notifications' },
  { value: '/app/onboarding', label: 'Account setup and onboarding' },
  { value: '/app/other', label: 'Something else' },
];

const categories: Array<{ value: FeedbackInput['category']; label: string }> = [
  { value: 'general', label: 'General feedback' },
  { value: 'usability', label: 'Ease of use' },
  { value: 'data_quality', label: 'Data or recommendation quality' },
  { value: 'bug', label: 'Something is broken' },
  { value: 'feature_request', label: 'Feature request' },
];

export default function FeedbackPage() {
  const createFeedback = useCreateFeedback();
  const [category, setCategory] = useState<FeedbackInput['category']>('general');
  const [rating, setRating] = useState<number | null>(null);
  const [message, setMessage] = useState('');
  const [contextPath, setContextPath] = useState('/app');
  const [submitted, setSubmitted] = useState(false);

  const reset = () => {
    setCategory('general');
    setRating(null);
    setMessage('');
    setContextPath('/app');
    setSubmitted(false);
    createFeedback.reset();
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedMessage = message.trim();
    if (trimmedMessage.length < 10) return;

    createFeedback.mutate(
      {
        data: {
          category,
          rating,
          message: trimmedMessage,
          contextPath,
        },
      },
      {
        onSuccess: () => {
          setSubmitted(true);
          trackCampaignEvent('feedback_submitted', { category, has_rating: rating !== null });
        },
      },
    );
  };

  if (submitted) {
    return (
      <div data-testid="page-feedback">
        <div className="mx-auto max-w-[720px] rounded-[18px] border border-[#bfd6cd] bg-[#edf5f0] p-7 text-center shadow-[0_18px_45px_rgba(42,74,66,.08)] sm:p-10" data-testid="status-feedback-success">
          <div className="mx-auto grid size-12 place-items-center rounded-[14px] bg-[#d5e9df] text-[#2f766b]">
            <CheckCircle2 size={24} />
          </div>
          <p className="mt-5 font-mono text-[10px] uppercase tracking-[.18em] text-[#568077]">Feedback received</p>
          <h1 className="mt-2 font-display text-[30px] font-semibold tracking-[-.04em] text-[#1e3037]">Thanks for helping shape Vendors Eye.</h1>
          <p className="mx-auto mt-3 max-w-[520px] text-[13px] leading-6 text-[#627572]">Your feedback has been saved with your workspace context for the Vendors Eye product team to review.</p>
          <button type="button" onClick={reset} data-testid="button-send-more-feedback" className="mt-7 inline-flex items-center gap-2 rounded-[9px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f]">
            <MessageSquareText size={15} /> Share another thought
          </button>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="page-feedback">
      <div className="mb-7">
        <p className="font-mono text-[10px] uppercase tracking-[.2em] text-[#ad7830]">Pilot feedback</p>
        <h1 className="mt-2 font-display text-[clamp(30px,4vw,46px)] font-semibold leading-[1.03] tracking-[-.045em] text-[#1e3037]">Help us sharpen the signal.</h1>
        <p className="mt-3 max-w-[650px] text-[14px] leading-6 text-[#6a7776]">Tell us what helped, what was unclear, or what your team needs next. Responses are reviewed by the Vendors Eye product team.</p>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <form onSubmit={submit} className="rounded-[16px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-7" data-testid="form-feedback">
          <div className="flex items-start justify-between gap-3 border-b border-[#e5e2d9] pb-5">
            <div>
              <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Your perspective</p>
              <h2 className="mt-1 font-display text-[21px] font-semibold text-[#2a3e44]">Share product feedback</h2>
            </div>
            <MessageSquareText size={20} className="text-[#5e8580]" />
          </div>

          <div className="mt-6 grid gap-4 sm:grid-cols-2">
            <label className="block text-[11px] font-semibold text-[#5d706d]">
              Feedback type
              <select value={category} onChange={(event) => setCategory(event.target.value as FeedbackInput['category'])} data-testid="select-feedback-category" className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558]">
                {categories.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label className="block text-[11px] font-semibold text-[#5d706d]">
              Product area
              <select value={contextPath} onChange={(event) => setContextPath(event.target.value)} data-testid="select-feedback-area" className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558]">
                {areas.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
          </div>

          <fieldset className="mt-6">
            <legend className="text-[11px] font-semibold text-[#5d706d]">How useful is Vendors Eye so far? <span className="font-normal text-[#929c95]">(optional)</span></legend>
            <div className="mt-2 flex flex-wrap gap-2">
              {[1, 2, 3, 4, 5].map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-label={`${value} out of 5`}
                  aria-pressed={rating === value}
                  onClick={() => setRating(rating === value ? null : value)}
                  data-testid={`button-feedback-rating-${value}`}
                  className={`inline-flex size-10 items-center justify-center gap-1 rounded-[9px] border text-[12px] font-semibold transition ${
                    rating !== null && value <= rating
                      ? 'border-[#d4aa56] bg-[#fbefd3] text-[#94651d]'
                      : 'border-[#d8d5cb] bg-[#fbfaf6] text-[#87928d] hover:border-[#b9cfc6] hover:text-[#397c70]'
                  }`}
                >
                  <Star size={14} fill={rating !== null && value <= rating ? 'currentColor' : 'none'} />
                  <span className="sr-only">{value}</span>
                </button>
              ))}
            </div>
          </fieldset>

          <label className="mt-6 block text-[11px] font-semibold text-[#5d706d]">
            What should we know?
            <textarea
              required
              minLength={10}
              maxLength={2000}
              rows={7}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              data-testid="input-feedback-message"
              placeholder="What were you trying to do? What worked, felt unclear, or would make this more useful for your team?"
              className="mt-1.5 w-full resize-y rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-3 text-[13px] leading-6 text-[#3d5558] placeholder:text-[#a1aaa3]"
            />
            <span className="mt-1 flex justify-between text-[10px] font-normal text-[#929c95]"><span>Please include enough detail for us to understand the situation.</span><span>{message.length}/2000</span></span>
          </label>

          {createFeedback.isError && (
            <p className="mt-4 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#a74b3e]" data-testid="status-feedback-error">Your feedback could not be sent. Your message is still here, so you can try again.</p>
          )}

          <div className="mt-6 flex justify-end border-t border-[#e5e2d9] pt-5">
            <button type="submit" disabled={createFeedback.isPending || message.trim().length < 10} data-testid="button-submit-feedback" className="inline-flex items-center gap-2 rounded-[9px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:cursor-not-allowed disabled:opacity-50">
              {createFeedback.isPending ? <RefreshCw size={14} className="animate-spin" /> : <Send size={14} />}
              {createFeedback.isPending ? 'Sending feedback…' : 'Send feedback'}
            </button>
          </div>
        </form>

        <aside className="rounded-[16px] border border-[#36535b] bg-[#203a42] p-6 text-[#edf5ee]">
          <p className="font-mono text-[10px] uppercase tracking-[.16em] text-[#9ac8ba]">What helps most</p>
          <ul className="mt-5 space-y-4 text-[12px] leading-5 text-[#b6cbc5]">
            <li><strong className="block text-[#edf5ee]">Describe the moment</strong>What were you trying to accomplish?</li>
            <li><strong className="block text-[#edf5ee]">Point to the friction</strong>What made you pause, doubt, or leave?</li>
            <li><strong className="block text-[#edf5ee]">Name the outcome</strong>What would make the product useful every week?</li>
          </ul>
          <p className="mt-6 border-t border-[#3b5960] pt-5 text-[10px] leading-5 text-[#8faaa5]">Do not include passwords, API keys, customer records, or other sensitive data in feedback.</p>
        </aside>
      </div>
    </div>
  );
}