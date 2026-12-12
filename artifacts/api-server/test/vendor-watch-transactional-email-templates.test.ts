import { describe, expect, it } from "vitest";
import { renderVendorWatchTransactionalEmail } from "../src/lib/vendor-watch-transactional-email-templates";

describe("Vendors Eye transactional email templates", () => {
  it("renders a branded, responsive verification email in HTML and plain text", () => {
    const email = renderVendorWatchTransactionalEmail({
      subject: "Verify your Vendors Eye email",
      preheader: "Confirm your email address.",
      heading: "Welcome to Vendors Eye",
      introduction: "Confirm your email to finish creating your account.",
      actionLabel: "Verify email address",
      actionUrl: "https://vendorseye.com/verify-email#token=private-token",
      details: ["This link expires in 24 hours."],
    });

    expect(email.subject).toBe("Verify your Vendors Eye email");
    expect(email.html).toContain("Vendors Eye");
    expect(email.html).toContain('width="600"');
    expect(email.html).toContain("Verify email address");
    expect(email.html).toContain("https://vendorseye.com/verify-email#token=private-token");
    expect(email.html).toContain("mailto:contact@vendorseye.com");
    expect(email.text).toContain("Verify email address: https://vendorseye.com/verify-email#token=private-token");
    expect(email.text).toContain("This link expires in 24 hours.");
  });

  it("escapes untrusted workspace copy in invitations and keeps the action link intact", () => {
    const email = renderVendorWatchTransactionalEmail({
      subject: "Invitation to join <Northstar> on Vendors Eye",
      preheader: "You’ve been invited to collaborate.",
      heading: "You’re invited to <Northstar>",
      introduction: "A workspace administrator invited you to use Vendors Eye.",
      actionLabel: "Accept workspace invitation",
      actionUrl: "https://vendorseye.com/invite#token=private-token",
      details: ["The invitation link is private."],
    });

    expect(email.subject).toContain("<Northstar>");
    expect(email.html).toContain("You’re invited to &lt;Northstar&gt;");
    expect(email.html).not.toContain("You’re invited to <Northstar>");
    expect(email.html).toContain('href="https://vendorseye.com/invite#token=private-token"');
    expect(email.text).toContain("Accept workspace invitation: https://vendorseye.com/invite#token=private-token");
  });
});
