import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContactPage, PricingPage, isPublicPricingEnabled } from "../src/pages/PublicCommercialPages";

const contactMutation = vi.hoisted(() => vi.fn());
const checkoutConfigMock = vi.hoisted(() => vi.fn(() => ({ data: { enabled: false }, isError: false })));
const authState = vi.hoisted(() => ({ current: { isLoaded: true, isSignedIn: false } }));
const navigateMock = vi.hoisted(() => vi.fn());
vi.mock("@workspace/api-client-react", () => ({
  getGetPaddleCheckoutConfigQueryKey: () => ['/api/billing/paddle/config'],
  useSubmitEnterpriseInquiry: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useSubmitContactMessage: () => ({ isPending: false, isError: false, mutate: contactMutation }),
  useGetPaddleCheckoutConfig: checkoutConfigMock,
}));
vi.mock("../src/lib/auth-context", () => ({
  useAuth: () => authState.current,
}));
vi.mock("wouter", () => ({
  Link: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>{children}</a>
  ),
  useLocation: () => ["/pricing", navigateMock],
}));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public pricing before Live checkout", () => {
  it("keeps pricing visible but never starts a production checkout", () => {
    vi.stubEnv("DEV", false);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<PricingPage />);
    expect(isPublicPricingEnabled).toBe(true);
    expect(screen.getAllByText('Weekly email digest').length).toBeGreaterThan(0);
    expect(screen.queryByText('Weekly signal digest', { exact: true })).not.toBeInTheDocument();
    for (const plan of ["pro", "team"]) {
      const button = screen.getByTestId(`button-pricing-${plan}`);
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    fireEvent.click(screen.getByTestId("radio-pricing-pro-yearly"));
    expect(screen.getByTestId("radio-pricing-team-yearly")).toBeChecked();
    expect(screen.getByTestId("button-pricing-pro")).toBeDisabled();
    expect(screen.getByTestId("button-pricing-team")).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/development preview/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Sandbox only/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("link-public-pricing")).toHaveAttribute("href", "/pricing");
    expect(screen.queryByTestId("link-public-privacy")).not.toBeInTheDocument();
    expect(screen.queryByTestId("link-public-terms")).not.toBeInTheDocument();
    expect(screen.queryByTestId("link-public-refunds")).not.toBeInTheDocument();
    expect(screen.getByTestId("link-footer-privacy")).toHaveAttribute("href", "/privacy");
    expect(screen.getByTestId("link-footer-terms")).toHaveAttribute("href", "/terms");
    expect(screen.getByTestId("link-footer-refunds")).toHaveAttribute("href", "/refunds");
    expect(screen.getByTestId("link-footer-contact")).toHaveAttribute("href", "/contact");
    const navigation = screen.getByRole("navigation", { name: "Main navigation" });
    expect(navigation).not.toHaveClass("is-open");
    fireEvent.click(screen.getByTestId("button-landing-menu"));
    expect(navigation).toHaveClass("is-open");
    fireEvent.click(screen.getByTestId("button-landing-menu"));
    expect(navigation).not.toHaveClass("is-open");
    expect(screen.getByTestId("link-enterprise-offer-download")).toHaveAttribute(
      "href", `${import.meta.env.BASE_URL}documents/vendors-eye-enterprise-offer.pdf`,
    );
  });

  it("preserves the selected plan and cadence through account setup", () => {
    checkoutConfigMock.mockReturnValue({ data: { enabled: true }, isError: false });
    authState.current = { isLoaded: true, isSignedIn: false };
    render(<PricingPage />);

    fireEvent.click(screen.getByTestId("button-pricing-pro"));

    expect(navigateMock).toHaveBeenCalledWith(
      "/sign-up?returnTo=%2Fcheckout%2Fstart%3Fplan%3Dpro%26cadence%3Dmonthly",
    );
    expect(screen.getAllByText(/your plan choice will carry through to checkout/i).length).toBeGreaterThan(0);

    cleanup();
    navigateMock.mockClear();
    authState.current = { isLoaded: true, isSignedIn: true };
    render(<PricingPage />);
    fireEvent.click(screen.getByTestId("button-pricing-team"));

    expect(navigateMock).toHaveBeenCalledWith("/checkout/start?plan=team&cadence=monthly");
  });

  it("submits the contact form to the message endpoint and gives a useful success state", () => {
    contactMutation.mockImplementationOnce((_variables, callbacks) => {
      callbacks.onSuccess({ accepted: true }, _variables, undefined);
    });
    render(<ContactPage />);

    fireEvent.change(screen.getByTestId("input-contact-name"), { target: { value: "Jordan Lee" } });
    fireEvent.change(screen.getByTestId("input-contact-email"), { target: { value: "jordan@example.com" } });
    fireEvent.change(screen.getByTestId("input-contact-subject"), { target: { value: "Workspace setup" } });
    fireEvent.change(screen.getByTestId("textarea-contact-message"), { target: { value: "I need help setting up a workspace." } });
    fireEvent.click(screen.getByTestId("button-contact-submit"));

    expect(contactMutation).toHaveBeenCalledWith(
      { data: expect.objectContaining({
        name: "Jordan Lee",
        email: "jordan@example.com",
        subject: "Workspace setup",
        message: "I need help setting up a workspace.",
      }) },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );
    expect(screen.getByTestId("status-contact-success")).toBeInTheDocument();
  });
});
