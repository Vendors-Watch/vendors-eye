import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PublicSiteHeader } from "../src/components/PublicSiteHeader";

afterEach(cleanup);

describe("public mobile navigation disclosure", () => {
  it.each([true, false])("exposes its state and navigation target on landing=%s", (isLandingPage) => {
    render(<PublicSiteHeader isLandingPage={isLandingPage} showPricing />);
    expect(screen.getByRole("link", { name: "Create a free workspace" })).toHaveAttribute("href", "/sign-up");
    const navigation = screen.getByRole("navigation", { name: "Main navigation" });
    const button = screen.getByRole("button", { name: "Open menu" });
    expect(button).toHaveAttribute("aria-controls", navigation.id);
    expect(navigation.id).not.toBe("");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(navigation).not.toHaveClass("is-open");

    fireEvent.click(button);
    expect(button).toHaveAccessibleName("Close menu");
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(navigation).toHaveClass("is-open");
    fireEvent.click(button);
    expect(button).toHaveAccessibleName("Open menu");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(navigation).not.toHaveClass("is-open");

    fireEvent.click(button);
    fireEvent.click(screen.getByRole("link", { name: "Coverage" }));
    expect(button).toHaveAccessibleName("Open menu");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(navigation).not.toHaveClass("is-open");
  });

  it("offers all public locales and remembers an explicit selection", () => {
    render(<PublicSiteHeader isLandingPage showPricing />);
    fireEvent.click(screen.getByTestId("select-public-language").querySelector("summary")!);
    const french = screen.getByRole("link", { name: "Français" });
    expect(french).toHaveAttribute("href", "/fr/");
    const preventNavigation = (event: Event) => event.preventDefault();
    document.addEventListener("click", preventNavigation, true);
    fireEvent.click(french);
    document.removeEventListener("click", preventNavigation, true);
    expect(document.cookie).toContain("vendorseye.public-locale=fr");
  });
});
