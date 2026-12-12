import { useEffect, useState } from 'react';
import { Link } from 'wouter';
import { getGetPaddleCheckoutConfigQueryKey, useGetPaddleCheckoutConfig } from '@workspace/api-client-react';
import { loadPaddle } from '@/lib/paddle-browser';
import { PageShell, usePageMeta } from './PublicCommercialPages';

export default function CheckoutPage() {
  usePageMeta('Secure checkout | Vendors Eye', 'Complete your Vendors Eye subscription securely with Paddle.');
  const [transactionId] = useState(() => {
    if (typeof window === 'undefined') return '';
    const params = new URLSearchParams(window.location.search);
    return params.get('_ptxn') ?? params.get('transaction_id') ?? '';
  });
  const validTransaction = /^txn_[a-z0-9]{26}$/.test(transactionId);
  const [status, setStatus] = useState<'loading' | 'open' | 'completed' | 'closed'>('loading');
  const [error, setError] = useState<string | null>(null);
  const config = useGetPaddleCheckoutConfig({ query: {
    queryKey: getGetPaddleCheckoutConfigQueryKey(), retry: false, staleTime: Infinity,
  } });

  useEffect(() => {
    const checkout = config.data;
    if (!validTransaction || !checkout?.enabled || !checkout.clientToken) return;
    let cancelled = false;
    let close: (() => void) | undefined;
    // Keep reloads usable without Paddle's automatic _ptxn opening a second overlay.
    const url = new URL(window.location.href);
    url.searchParams.delete('_ptxn');
    url.searchParams.set('transaction_id', transactionId);
    window.history.replaceState(window.history.state, '', url);
    void loadPaddle().then((paddle) => {
      if (cancelled) return;
      if (checkout.environment === 'sandbox') paddle.Environment.set('sandbox');
      paddle.Initialize({
        token: checkout.clientToken!,
        eventCallback: (event) => {
          if (cancelled) return;
          if (event.name === 'checkout.completed') setStatus('completed');
          else if (event.name === 'checkout.closed') setStatus((current) => current === 'completed' ? current : 'closed');
          else if (event.name === 'checkout.error') setError('Paddle could not complete checkout. Please try again or contact support.');
        },
      });
      paddle.Checkout.open({
        transactionId,
        settings: { displayMode: 'overlay', theme: 'light', locale: 'en' },
      });
      close = () => paddle.Checkout.close();
      setStatus('open');
    }).catch((reason: unknown) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : 'Secure checkout could not load.');
    });
    return () => { cancelled = true; close?.(); };
  }, [config.data, transactionId, validTransaction]);

  const failure = !validTransaction ? 'This checkout link is missing a valid transaction. Choose a plan to start again.'
    : config.isError ? 'Checkout availability could not be checked. Please refresh or contact support.'
    : config.data && !config.data.enabled ? 'Checkout is temporarily unavailable. Please contact support before trying again.'
    : error;

  return <PageShell><main className="legal-main">
    <section className="legal-hero"><div className="commercial-wrap">
      <div className="commercial-overline">VENDORS EYE / SECURE CHECKOUT</div>
      <h1>{status === 'completed' ? 'Thank you for your purchase' : 'Complete your subscription'}</h1>
      <div className="mt-6">{failure ? <p role="alert">{failure}</p>
        : status === 'completed' ? <p role="status">Paddle received your payment. Workspace access updates only after the subscription is confirmed by Paddle. Check billing status in workspace Settings; if it has not updated yet, refresh shortly.</p>
        : status === 'closed' ? <p role="status">Checkout was closed. Your workspace plan does not change unless payment is confirmed.</p>
        : <p role="status">{status === 'loading' ? 'Loading secure checkout…' : 'Complete payment in the secure Paddle window. Vendors Eye never receives your full payment-card details.'}</p>}</div>
      {config.data?.environment === 'sandbox' && <p>Sandbox checkout: no real payment will be collected.</p>}
      <div className="mt-6 flex flex-wrap gap-4">
        <Link href="/app/settings" className="commercial-button commercial-button-dark">Open workspace Settings</Link>
        <Link href="/pricing" className="commercial-button commercial-button-light">Back to pricing</Link>
        {(error || status === 'closed' || config.isError) && <button className="commercial-button commercial-button-light" onClick={() => window.location.reload()}>Try checkout again</button>}
      </div>
      <p className="mt-6"><a href="mailto:contact@vendorseye.com">Contact billing support</a></p>
    </div></section>
  </main></PageShell>;
}
