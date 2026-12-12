import { useEffect, useRef, useState } from 'react';
import { Link } from 'wouter';
import { ArrowLeft, LoaderCircle, RefreshCw } from 'lucide-react';
import {
  getGetPaddleCheckoutConfigQueryKey,
  useCreatePaddleCheckout,
  useGetAuthSession,
  useGetPaddleCheckoutConfig,
} from '@workspace/api-client-react';

type PaidPlan = 'pro' | 'team';
type BillingCadence = 'monthly' | 'yearly';

function checkoutErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'status' in error) {
    if (error.status === 401 || error.status === 403) {
      return 'Only an active administrator of this workspace can start checkout.';
    }
    if ('data' in error && error.data && typeof error.data === 'object' &&
      'error' in error.data && typeof error.data.error === 'string') {
      return error.data.error;
    }
  }
  return 'Paddle checkout could not be started. Please try again.';
}

export default function CheckoutStartPage() {
  const params = typeof window === 'undefined'
    ? new URLSearchParams()
    : new URLSearchParams(window.location.search);
  const planValue = params.get('plan');
  const cadenceValue = params.get('cadence');
  const plan = planValue === 'pro' || planValue === 'team' ? planValue as PaidPlan : null;
  const cadence = cadenceValue === 'monthly' || cadenceValue === 'yearly'
    ? cadenceValue as BillingCadence
    : null;
  const auth = useGetAuthSession();
  const checkoutConfig = useGetPaddleCheckoutConfig({
    query: {
      queryKey: getGetPaddleCheckoutConfigQueryKey(),
      enabled: !import.meta.env.SSR,
      retry: false,
      staleTime: 30_000,
    },
  });
  const checkout = useCreatePaddleCheckout();
  const startedAttempt = useRef<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const validSelection = plan !== null && cadence !== null;

  useEffect(() => {
    if (!validSelection || !plan || !cadence) return;
    if (auth.isLoading || checkoutConfig.isLoading) return;
    if (auth.isError || !auth.data?.authenticated) {
      setError('Your sign-in could not be confirmed. Sign in again, then return to pricing.');
      return;
    }
    if (!auth.data.user.workspaceId) return;
    if (auth.data.user.role !== 'admin') {
      setError('Only an active workspace administrator can purchase a plan. Ask your workspace admin to continue.');
      return;
    }
    if (checkoutConfig.isError) {
      setError('Checkout availability could not be checked. Refresh this page and try again.');
      return;
    }
    if (!checkoutConfig.data?.enabled) {
      setError('Secure checkout is temporarily unavailable. Your account and workspace are unchanged.');
      return;
    }

    const requestKey = `${auth.data.user.workspaceId}:${plan}:${cadence}:${attempt}`;
    if (startedAttempt.current === requestKey) return;
    startedAttempt.current = requestKey;
    setError(null);
    void checkout.mutateAsync({ data: { plan, cadence } })
      .then((result) => window.location.assign(result.checkoutUrl))
      .catch((checkoutError) => setError(checkoutErrorMessage(checkoutError)));
  }, [
    attempt,
    auth.data,
    auth.isError,
    auth.isLoading,
    cadence,
    checkout,
    checkoutConfig.data,
    checkoutConfig.isError,
    checkoutConfig.isLoading,
    plan,
    validSelection,
  ]);

  const retry = () => {
    setError(null);
    if (checkoutConfig.data?.enabled) {
      setAttempt((current) => current + 1);
    } else {
      void checkoutConfig.refetch();
    }
  };

  const planLabel = plan === 'pro' ? 'Pro' : plan === 'team' ? 'Team' : 'selected plan';
  const cadenceLabel = cadence === 'yearly' ? 'yearly billing' : 'monthly billing';

  return (
    <main className="mx-auto w-full max-w-[680px] px-5 py-12 sm:py-16">
      <div className="rounded-[16px] border border-[#d9e2d9] bg-[#f8f7f2] p-6 shadow-[0_16px_36px_rgba(47,54,47,.08)] sm:p-9">
        <p className="font-mono text-[10px] uppercase tracking-[.16em] text-[#71817a]">Secure checkout</p>
        <h1 className="mt-2 font-display text-[26px] font-semibold text-[#263a40]">
          {error ? 'Checkout needs attention' : 'Preparing your checkout'}
        </h1>
        {!error && (
          <p className="mt-3 text-[14px] leading-6 text-[#60736b]" role="status" aria-live="polite" data-testid="status-checkout-starting">
            {validSelection
              ? `Opening Paddle checkout for ${planLabel} with ${cadenceLabel}. Paddle will show the final total and any applicable taxes before payment.`
              : 'This checkout link is incomplete. Return to pricing and choose a plan again.'}
          </p>
        )}
        {error && (
          <p className="mt-3 rounded-[10px] border border-[#e6c9c2] bg-[#fbefeb] px-4 py-3 text-[13px] leading-6 text-[#8a4b40]"
            role="alert" data-testid="status-checkout-start-error">
            {error}
          </p>
        )}
        {!error && validSelection && (auth.isLoading || checkoutConfig.isLoading) && (
          <LoaderCircle className="mt-5 animate-spin text-[#397c70]" size={20} aria-label="Loading checkout" />
        )}
        <div className="mt-7 flex flex-wrap items-center gap-3">
          {error && validSelection && (
            <button type="button" onClick={retry} data-testid="button-retry-checkout"
              className="inline-flex items-center gap-2 rounded-[9px] bg-[#397c70] px-4 py-3 text-[13px] font-semibold text-white hover:bg-[#2c685e]">
              <RefreshCw size={15} /> Try again
            </button>
          )}
          <Link href="/pricing" data-testid="link-checkout-back-pricing"
            className="inline-flex items-center gap-2 rounded-[9px] border border-[#cfd9d0] px-4 py-3 text-[13px] font-semibold text-[#405b53] hover:bg-[#edf3ed]">
            <ArrowLeft size={15} /> Back to pricing
          </Link>
        </div>
      </div>
    </main>
  );
}
