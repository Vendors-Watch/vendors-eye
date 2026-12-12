import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import HelpCenterPage from '../src/components/HelpCenterPage';

describe('help center troubleshooting guides', () => {
  afterEach(cleanup);

  it('links to sign-in and provider monitoring recovery guidance', () => {
    render(<HelpCenterPage />);

    expect(screen.getByTestId('text-help-topic-count')).toHaveTextContent('10 task guides');
    expect(screen.getByTestId('link-help-topic-sign-in-trouble')).toHaveAttribute('href', '#sign-in-trouble');
    expect(screen.getByTestId('link-help-topic-monitoring-trouble')).toHaveAttribute('href', '#monitoring-trouble');
    expect(screen.getByTestId('link-help-retry-sign-in')).toHaveAttribute('href', '/sign-in');
    expect(screen.getByTestId('link-help-monitoring-recovery')).toHaveAttribute('href', '/app/vendors');
    expect(screen.getByTestId('section-help-sign-in-trouble')).toHaveTextContent(/waiting for a connection/i);
    expect(screen.getByTestId('section-help-sign-in-trouble')).toHaveTextContent(/workspace administrator/i);
    expect(screen.getByTestId('section-help-monitoring-trouble')).toHaveTextContent(/if a monitoring change failed, the previous setting remains active/i);
  });

  it('explains email and Slack recovery controls and gives safe support steps', () => {
    render(<HelpCenterPage />);

    expect(screen.getByTestId('panel-help-email-troubleshooting')).toHaveTextContent(/Recent sends/i);
    expect(screen.getByTestId('panel-help-email-troubleshooting')).toHaveTextContent(/accepted.*not that it reached the inbox/i);
    expect(screen.getByTestId('panel-help-slack-troubleshooting')).toHaveTextContent(/Reauthorize Slack/i);
    expect(screen.getByTestId('panel-help-slack-troubleshooting')).toHaveTextContent(/avoid duplicates/i);
    expect(screen.getAllByRole('link', { name: /contact@vendorseye\.com/i }).length).toBeGreaterThanOrEqual(4);

    const contact = screen.getByTestId('section-help-contact');
    expect(within(contact).getByTestId('link-help-support-email')).toHaveAttribute('href', 'mailto:contact@vendorseye.com');
    expect(screen.getByTestId('text-help-sensitive-data-warning')).toHaveTextContent(/Do not send passwords, payment card data, API keys, or private customer data/);
    expect(document.body).not.toHaveTextContent(/within \d+ hours|response within/i);
  });

  it('clarifies digest contents, provider model IDs, confidence, and Slack billing ownership', () => {
    render(<HelpCenterPage />);

    expect(screen.getByTestId('panel-help-digest-content')).toHaveTextContent(/up to five open changes/i);
    expect(screen.getByTestId('panel-help-digest-content')).toHaveTextContent(/workspace timezone/i);
    expect(screen.getByTestId('text-help-model-id')).toHaveTextContent(/does not identify Vendors Eye’s internal analysis model/i);
    expect(screen.getByTestId('text-help-analysis-caveat')).toHaveTextContent(/not the likelihood that your services are affected/i);
    expect(screen.getByTestId('text-help-slack-billing')).toHaveTextContent(/does not pay for or change your organization’s Slack plan/i);
    expect(screen.getByTestId('section-help-slack')).toHaveTextContent(/Vendors Eye workspace administrator/i);
  });
});
