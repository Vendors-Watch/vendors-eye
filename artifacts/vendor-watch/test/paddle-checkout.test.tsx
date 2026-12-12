import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useGetPaddleCheckoutConfig } from '@workspace/api-client-react';
import CheckoutPage from '../src/pages/CheckoutPage';
import { loadPaddle } from '../src/lib/paddle-browser';

vi.mock('@workspace/api-client-react', () => ({
  getGetPaddleCheckoutConfigQueryKey: () => ['/api/billing/paddle/config'],
  useGetPaddleCheckoutConfig: vi.fn(() => ({
    data: { enabled: true, environment: 'production', clientToken: 'live_browser_test' },
    isError: false,
  })),
  useSubmitEnterpriseInquiry: () => ({}),
}));
vi.mock('../src/lib/paddle-browser', () => ({ loadPaddle: vi.fn() }));

afterEach(() => { cleanup(); vi.clearAllMocks(); window.history.replaceState(null, '', '/'); });

describe('Paddle payment-link receiver', () => {
  it('rejects an invalid transaction without loading the payment SDK', () => {
    window.history.replaceState(null, '', '/checkout?_ptxn=not-a-transaction');
    render(<CheckoutPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('missing a valid transaction');
    expect(loadPaddle).not.toHaveBeenCalled();
  });

  it('does not initialize checkout when new Live purchases are paused', () => {
    window.history.replaceState(null, '', '/checkout?_ptxn=txn_01m6pn2g06dbxbp8se447pftgv');
    vi.mocked(useGetPaddleCheckoutConfig).mockReturnValueOnce({
      data: { enabled: false, environment: 'production', clientToken: null },
      isError: false,
    } as never);
    render(<CheckoutPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('Checkout is temporarily unavailable');
    expect(loadPaddle).not.toHaveBeenCalled();
  });

  it('opens the existing transaction and waits for server confirmation after payment', async () => {
    const transactionId = 'txn_01m6pn2g06dbxbp8se447pftgv';
    window.history.replaceState(null, '', `/checkout?_ptxn=${transactionId}`);
    let eventCallback: (event: { name: string }) => void = () => {};
    const open = vi.fn();
    vi.mocked(loadPaddle).mockResolvedValue({
      Environment: { set: vi.fn() },
      Initialize: vi.fn((options) => { eventCallback = options.eventCallback; }),
      Checkout: { open, close: vi.fn() },
    });
    render(<CheckoutPage />);
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ transactionId })));
    expect(window.location.search).toContain(`transaction_id=${transactionId}`);
    expect(window.location.search).not.toContain('_ptxn');
    act(() => eventCallback({ name: 'checkout.completed' }));
    expect(screen.getByRole('status')).toHaveTextContent('access updates only after the subscription is confirmed');
    act(() => eventCallback({ name: 'checkout.closed' }));
    expect(screen.getByRole('heading', { name: 'Thank you for your purchase' })).toBeInTheDocument();
  });

  it('shows a recoverable error if the secure checkout script cannot load', async () => {
    window.history.replaceState(null, '', '/checkout?_ptxn=txn_01m6pn2g06dbxbp8se447pftgv');
    vi.mocked(loadPaddle).mockRejectedValue(new Error('Secure checkout could not load.'));
    render(<CheckoutPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Secure checkout could not load');
    expect(screen.getByRole('button', { name: 'Try checkout again' })).toBeInTheDocument();
  });
});
