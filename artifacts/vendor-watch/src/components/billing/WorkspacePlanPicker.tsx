import { useState } from 'react';
import { ArrowRight, Check, RefreshCw } from 'lucide-react';
import { Link } from 'wouter';
import {
  getGetPaddleCheckoutConfigQueryKey,
  useCreatePaddleCheckout,
  useGetPaddleCheckoutConfig,
} from '@workspace/api-client-react';

type PaidPlan = 'pro' | 'team';
type BillingCadence = 'monthly' | 'yearly';

const planDetails: Record<PaidPlan, {
  name: string;
  prices: Record<BillingCadence, string>;
  summary: string;
  features: string[];
}> = {
  pro: {
    name: 'Pro',
    prices: { monthly: '$19 / month', yearly: '$199 / year' },
    summary: 'Full monitoring for one workspace.',
    features: [
      'All five supported providers',
      'Weekly digest, urgent email, and Slack alerts',
      '90 days of visible change history',
    ],
  },
  team: {
    name: 'Team',
    prices: { monthly: '$39 / month', yearly: '$399 / year' },
    summary: 'Separate signal rooms for up to two workspaces.',
    features: [
      'All five supported providers in each workspace',
      'Separate provider lists, profiles, and alert settings',
      '365 days of visible change history',
    ],
  },
};

function checkoutErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'status' in error) {
    if (error.status === 401 || error.status === 403) {
      return 'Only an active administrator of this billing workspace can start checkout.';
    }
    if ('data' in error && error.data && typeof error.data === 'object' &&
      'error' in error.data && typeof error.data.error === 'string') {
      return error.data.error;
    }
  }
  return 'Paddle checkout could not be started. Please try again.';
}

export default function WorkspacePlanPicker({
  currentPlan,
  pendingCheckout,
}: {
  currentPlan: 'starter' | PaidPlan;
  pendingCheckout: boolean;
}) {
  const [cadence, setCadence] = useState<BillingCadence>('monthly');
  const [error, setError] = useState('');
  const checkoutConfig = useGetPaddleCheckoutConfig({
    query: {
      queryKey: getGetPaddleCheckoutConfigQueryKey(),
      enabled: !import.meta.env.SSR,
      retry: false,
      staleTime: 30_000,
    },
  });
  const checkout = useCreatePaddleCheckout();
  const checkoutAvailable = checkoutConfig.data?.enabled === true;

  const startCheckout = async (plan: PaidPlan) => {
    if (!checkoutAvailable || pendingCheckout || checkout.isPending) return;
    setError('');
    try {
      const result = await checkout.mutateAsync({ data: { plan, cadence } });
      window.location.assign(result.checkoutUrl);
    } catch (checkoutError) {
      setError(checkoutErrorMessage(checkoutError));
    }
  };

  return (
    <section
      className="mt-5 rounded-[12px] border border-[#d9e2d9] bg-[#f1f6f0] p-4 sm:p-5"
      aria-labelledby="workspace-plan-options-title"
      data-testid="panel-settings-plan-options"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[.14em] text-[#71817a]">Plans for this workspace</p>
          <h3 id="workspace-plan-options-title" className="mt-1 text-[16px] font-semibold text-[#2a3e44]">
            {currentPlan === 'starter' ? 'Choose a paid plan' : `${currentPlan === 'pro' ? 'Pro' : 'Team'} is not currently active`}
          </h3>
          <p className="mt-1 text-[12px] leading-5 text-[#60736b]">
            Checkout will apply to the billing workspace currently selected. Paddle shows the final total and any applicable taxes before payment.
          </p>
        </div>
        <div className="inline-flex shrink-0 rounded-[9px] border border-[#cfd9d0] bg-white p-1" role="group" aria-label="Billing interval">
          {(['monthly', 'yearly'] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={cadence === option}
              data-testid={`button-settings-billing-cadence-${option}`}
              onClick={() => setCadence(option)}
              className={`rounded-[7px] px-3 py-2 text-[12px] font-semibold capitalize transition ${
                cadence === option ? 'bg-[#397c70] text-white' : 'text-[#52665f] hover:bg-[#edf3ed]'
              }`}
            >
              {option}
            </button>
          ))}
        </div>
      </div>

      {pendingCheckout ? (
        <p className="mt-4 rounded-[9px] border border-[#e3cda4] bg-[#fffaf0] px-3 py-2.5 text-[12px] leading-5 text-[#725628]" role="status" data-testid="status-settings-plan-checkout-pending">
          An open checkout is reserved for this workspace. Complete it or cancel it above before starting another plan.
        </p>
      ) : (
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {(Object.keys(planDetails) as PaidPlan[]).map((plan) => {
            const details = planDetails[plan];
            const unavailableMessage = checkoutConfig.isError
              ? 'Checkout availability could not be checked. Try refreshing.'
              : checkoutConfig.data
                ? 'Secure checkout is temporarily unavailable.'
                : 'Checking secure checkout availability…';
            return (
              <article key={plan} className="flex flex-col rounded-[10px] border border-[#dce3dc] bg-white p-4" data-testid={`card-settings-plan-${plan}`}>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h4 className="text-[15px] font-semibold text-[#2a3e44]">{details.name}</h4>
                    <p className="mt-1 text-[12px] leading-5 text-[#64766f]">{details.summary}</p>
                  </div>
                  <p className="shrink-0 text-[14px] font-semibold text-[#28685f]" data-testid={`text-settings-plan-price-${plan}`}>
                    {details.prices[cadence]}
                  </p>
                </div>
                <ul className="mt-3 space-y-1.5 text-[12px] leading-5 text-[#52665f]">
                  {details.features.map((feature) => (
                    <li key={feature} className="flex gap-2">
                      <Check size={14} className="mt-0.5 shrink-0 text-[#397c70]" />
                      <span>{feature}</span>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  disabled={!checkoutAvailable || checkout.isPending}
                  onClick={() => void startCheckout(plan)}
                  data-testid={`button-settings-buy-${plan}`}
                  className="mt-4 inline-flex min-h-10 items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-3.5 py-2.5 text-[12px] font-semibold text-white transition hover:bg-[#28685f] disabled:cursor-not-allowed disabled:opacity-55"
                  aria-describedby={!checkoutAvailable ? `status-settings-checkout-${plan}` : undefined}
                >
                  {checkout.isPending ? <RefreshCw size={14} className="animate-spin" /> : <ArrowRight size={14} />}
                  {checkout.isPending ? 'Opening secure checkout…' : `Choose ${details.name}`}
                </button>
                {!checkoutAvailable && (
                  <p id={`status-settings-checkout-${plan}`} className="mt-2 text-[11px] leading-4 text-[#7a8981]" role={checkoutConfig.isError ? 'alert' : 'status'}>
                    {unavailableMessage}
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}
      {error && <p className="mt-3 text-[12px] leading-5 text-[#a5483c]" role="alert" data-testid="status-settings-plan-checkout-error">{error}</p>}
      <p className="mt-3 text-[12px]">
        <Link href="/pricing" data-testid="link-settings-compare-plans" className="font-semibold text-[#28685f] underline underline-offset-2 hover:text-[#1f514a]">
          Compare all plan details
        </Link>
      </p>
      <p className="mt-3 text-[11px] leading-5 text-[#71817a]">
        Payments are processed by Paddle. Vendors Eye does not collect or store your full card number.
      </p>
    </section>
  );
}
