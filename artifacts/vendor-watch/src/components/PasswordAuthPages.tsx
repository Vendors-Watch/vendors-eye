import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation } from "wouter";
import {
  getGetAuthSessionQueryKey,
  useRequestPasswordReset,
  useResetPassword,
  useSignInWithPassword,
  useSignUpWithPassword,
  useVerifyPasswordEmail,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { BrandMark } from "@/components/BrandMark";
import { captureCampaignAttribution, getCampaignAttribution, rememberAuthIntent } from "@/lib/analytics";
import { pendingInvitationAuthUrl, pendingInvitationReturnUrl } from "@/components/workspace/WorkspaceFlow";

type AuthPageMode = "sign_in" | "sign_up";

const fieldClassName = "mt-1.5 w-full rounded-[9px] border border-[#d8d5cb] bg-[#fbfaf6] px-3.5 py-3 text-[14px] text-[#263a40] outline-none transition placeholder:text-[#929c95] focus:border-[#397c70] focus:ring-2 focus:ring-[#397c70]/15";
const primaryButtonClassName = "inline-flex min-h-[48px] w-full items-center justify-center rounded-[10px] bg-[#397c70] px-4 text-[14px] font-semibold text-white transition hover:bg-[#28685f] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#397c70] disabled:cursor-wait disabled:opacity-60";

function authErrorMessage(error: unknown, fallback: string): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "error" in error.data &&
    typeof error.data.error === "string"
  ) return error.data.error;
  return fallback;
}

function readActionToken(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.hash.slice(1)).get("token");
}

function cleanActionTokenFromAddress(): void {
  if (typeof window === "undefined" || !window.location.hash) return;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
}

function requestedReturnUrl(): string | null {
  if (typeof window === "undefined") return null;
  const candidate = new URLSearchParams(window.location.search).get("returnTo");
  if (
    !candidate ||
    !candidate.startsWith("/") ||
    candidate.startsWith("//") ||
    candidate.includes("\\")
  ) return null;
  try {
    const parsed = new URL(candidate, window.location.origin);
    return parsed.origin === window.location.origin
      ? `${parsed.pathname}${parsed.search}${parsed.hash}`
      : null;
  } catch {
    return null;
  }
}

function checkoutSelectionLabel(candidate: string | null): string | null {
  if (!candidate || !candidate.startsWith("/") || candidate.startsWith("//")) return null;
  try {
    const url = new URL(candidate, "https://vendorseye.invalid");
    if (url.origin !== "https://vendorseye.invalid" || url.pathname !== "/checkout/start") return null;
    const plan = url.searchParams.get("plan");
    const cadence = url.searchParams.get("cadence");
    if ((plan !== "pro" && plan !== "team") || (cadence !== "monthly" && cadence !== "yearly")) return null;
    return `${plan === "pro" ? "Pro" : "Team"} · ${cadence}`;
  } catch {
    return null;
  }
}

function AuthBrand({ basePath }: { basePath: string }) {
  return (
    <Link
      href={basePath || "/"}
      data-testid="link-auth-brand"
      className="inline-flex items-center gap-2 text-[12px] font-semibold text-[#397c70]"
    >
      <BrandMark /> Vendors Eye
    </Link>
  );
}

function AuthDivider() {
  return (
    <div className="my-6 flex items-center gap-3 text-[11px] font-medium uppercase tracking-[.12em] text-[#7b8984]" aria-hidden="true">
      <span className="h-px flex-1 bg-[#dedbd1]" />
      Or use email
      <span className="h-px flex-1 bg-[#dedbd1]" />
    </div>
  );
}

function EmailField(props: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="block text-[13px] font-semibold text-[#4e625e]">
      Email address
      <input
        type="email"
        name="email"
        required
        maxLength={254}
        autoComplete="email"
        inputMode="email"
        autoCapitalize="none"
        spellCheck={false}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        disabled={props.disabled}
        data-testid="input-auth-email"
        className={fieldClassName}
        placeholder="you@company.com"
      />
    </label>
  );
}

function PasswordField(props: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  autoComplete: string;
  disabled?: boolean;
  testId: string;
}) {
  return (
    <label className="block text-[13px] font-semibold text-[#4e625e]">
      {props.label}
      <input
        type="password"
        name="password"
        required
        minLength={props.autoComplete === "new-password" ? 12 : undefined}
        maxLength={128}
        autoComplete={props.autoComplete}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        disabled={props.disabled}
        data-testid={props.testId}
        className={fieldClassName}
        placeholder={props.autoComplete === "new-password" ? "At least 12 characters" : "Enter your password"}
      />
    </label>
  );
}

export function GoogleAuthPage({ mode, basePath }: { mode: AuthPageMode; basePath: string }) {
  const signIn = useSignInWithPassword();
  const signUp = useSignUpWithPassword();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [verificationSent, setVerificationSent] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const defaultReturnTo = basePath || "/";
  const returnTo = typeof window === "undefined"
    ? defaultReturnTo
    : pendingInvitationReturnUrl(basePath) ?? requestedReturnUrl() ?? defaultReturnTo;
  const checkoutSelection = checkoutSelectionLabel(requestedReturnUrl());
  const googleStartUrl = typeof window === "undefined"
    ? "/"
    : `${window.location.origin}/api/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`;
  const googleAuthFailed = typeof window !== "undefined"
    && new URLSearchParams(window.location.search).get("error") === "google_auth_failed";
  const isSignIn = mode === "sign_in";
  const returnToForAuthSwitch = requestedReturnUrl();
  const authSwitchPath = `${basePath}/${isSignIn ? "sign-up" : "sign-in"}${
    returnToForAuthSwitch ? `?returnTo=${encodeURIComponent(returnToForAuthSwitch)}` : ""
  }`;
  const authSwitchHref = pendingInvitationAuthUrl(authSwitchPath);

  useEffect(() => {
    rememberAuthIntent(mode);
  }, [mode]);

  async function submitCredentials(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!isSignIn && password !== confirmPassword) {
      setError("Those passwords don’t match.");
      return;
    }
    setIsSubmitting(true);
    try {
      if (isSignIn) {
        const session = await signIn.mutateAsync({ data: { email, password } });
        queryClient.setQueryData(getGetAuthSessionQueryKey(), session);
        await queryClient.invalidateQueries({ queryKey: getGetAuthSessionQueryKey(), exact: true });
        navigate(returnTo);
      } else {
        const campaignAttribution = getCampaignAttribution();
        const returnTo = requestedReturnUrl();
        await signUp.mutateAsync({
          data: {
            email,
            password,
            ...(returnTo ? { returnTo } : {}),
            ...(campaignAttribution
              ? {
                  campaignSource: campaignAttribution.campaign_source,
                  ...(campaignAttribution.campaign ? { campaign: campaignAttribution.campaign } : {}),
                }
              : {}),
          },
        });
        setVerificationSent(true);
      }
    } catch (submitError) {
      setError(authErrorMessage(
        submitError,
        isSignIn
          ? "We couldn’t sign you in. Check your email and password, then try again."
          : "We couldn’t send the verification email. Please try again.",
      ));
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-4 py-8" data-testid={isSignIn ? "page-sign-in" : "page-sign-up"}>
      <main className="w-full max-w-[440px] rounded-[18px] border border-[#dfdcd2] bg-[#f8f7f2] p-6 shadow-[0_22px_50px_rgba(47,54,47,.1)] sm:p-9">
        <AuthBrand basePath={basePath} />
        <h1 className="mt-7 font-display text-[30px] font-semibold tracking-[-.045em] text-[#1e3037]">
          {isSignIn ? "Welcome back" : "Create your account"}
        </h1>
        <p className="mt-2 text-[13px] leading-6 text-[#6a7776]">
          {isSignIn
            ? "Sign in to access your signal room."
            : "Set up your secure signal room with Google or email."}
        </p>
        {checkoutSelection && <p data-testid="text-checkout-resume-intent" className="mt-2 text-[12px] font-medium leading-5 text-[#397c70]">
          {isSignIn
            ? `After you sign in, we’ll continue with ${checkoutSelection}.`
            : `After you verify your email and choose or create a workspace, we’ll continue with ${checkoutSelection}.`}
        </p>}
        {!isSignIn && <p data-testid="text-sign-up-free-offer" className="mt-2 text-[12px] font-medium leading-5 text-[#397c70]">Monitor up to 2 providers. No payment details required.</p>}
        {googleAuthFailed && !verificationSent && (
          <p role="alert" data-testid="status-google-auth-error" className="mt-5 rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] px-3 py-2.5 text-[12px] leading-5 text-[#8b5e56]">
            Google sign-in could not be completed. Please try again.
          </p>
        )}
        {verificationSent ? (
          <div className="mt-7 rounded-xl border border-[#b8d0c4] bg-[#edf5ef] p-4" role="status" data-testid="status-verification-sent">
            <h2 className="text-[15px] font-semibold text-[#263a40]">Check your email</h2>
            <p className="mt-2 text-[13px] leading-6 text-[#536864]">
              If this address can be registered, we’ve sent a verification link to <strong>{email}</strong>. Verify it to finish creating your account.
            </p>
            <p className="mt-2 text-[12px] leading-5 text-[#6a7776]">
              If you don’t see it, check your spam folder or try again with the same address.
            </p>
            {!isSignIn && <p className="mt-3 text-[12px] text-[#6a7776]">Already have an account? <Link href={authSwitchHref} data-testid="link-verification-sent-sign-in" className="font-semibold text-[#397c70] hover:underline">Sign in</Link></p>}
          </div>
        ) : (
          <>
            <a
              href={googleStartUrl}
              data-testid="button-google-auth"
              className="mt-6 inline-flex min-h-[48px] w-full items-center justify-center gap-3 rounded-[10px] border border-[#c9d8d0] bg-white px-4 text-[14px] font-semibold text-[#263a40] shadow-sm transition hover:border-[#397c70] hover:bg-[#f3f8f5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#397c70]"
            >
              <span aria-hidden="true" className="font-sans text-[19px] font-bold leading-none">
                <svg viewBox="0 0 48 48" className="size-5 shrink-0" data-testid="google-brand-mark">
                  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z" />
                  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.76 7.18l7.73 6C44.42 38.1 46.98 31.9 46.98 24.55Z" />
                  <path fill="#FBBC05" d="M10.53 28.59a14.4 14.4 0 0 1 0-9.18l-7.98-6.2a23.9 23.9 0 0 0 0 21.58l7.98-6.2Z" />
                  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.91-5.8l-7.73-6c-2.14 1.44-4.88 2.3-8.18 2.3-6.26 0-11.57-4.22-13.46-9.91l-7.98 6.2C6.51 42.62 14.62 48 24 48Z" />
                </svg>
              </span>
              Continue with Google
            </a>
            <AuthDivider />
            <form onSubmit={submitCredentials} className="space-y-4" data-testid={`form-${mode}-credentials`}>
              <EmailField value={email} onChange={setEmail} disabled={isSubmitting} />
              <PasswordField
                value={password}
                onChange={setPassword}
                label="Password"
                autoComplete={isSignIn ? "current-password" : "new-password"}
                disabled={isSubmitting}
                testId="input-auth-password"
              />
              {!isSignIn && (
                <PasswordField
                  value={confirmPassword}
                  onChange={setConfirmPassword}
                  label="Confirm password"
                  autoComplete="new-password"
                  disabled={isSubmitting}
                  testId="input-auth-password-confirm"
                />
              )}
              {isSignIn && (
                <div className="text-right">
                  <Link href="/forgot-password" data-testid="link-forgot-password" className="text-[12px] font-semibold text-[#397c70] hover:underline">
                    Forgot password?
                  </Link>
                </div>
              )}
              {error && <p role="alert" data-testid="status-auth-form-error" className="rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] px-3 py-2.5 text-[12px] leading-5 text-[#8b5e56]">{error}</p>}
              <button type="submit" disabled={isSubmitting} data-testid="button-submit-auth" className={primaryButtonClassName}>
                {isSubmitting
                  ? "Please wait…"
                  : isSignIn ? "Sign in with email" : "Create account with email"}
              </button>
              {!isSignIn && <p className="text-[11px] leading-5 text-[#6a7776]">We’ll email you a verification link before your account is activated.</p>}
            </form>
            <p className="mt-6 text-center text-[12px] text-[#6a7776]">
              {isSignIn ? "New to Vendors Eye? " : "Already have an account? "}
              <Link
                href={authSwitchHref}
                className="font-semibold text-[#397c70] hover:underline"
              >
                {isSignIn ? "Create an account" : "Sign in"}
              </Link>
            </p>
          </>
        )}
        <Link href={basePath || "/"} data-testid="link-auth-back-home" className="mt-5 block text-center text-[11px] text-[#74817d] hover:underline">Back to Vendors Eye</Link>
      </main>
    </div>
  );
}

export function ForgotPasswordPage({ basePath }: { basePath: string }) {
  const requestReset = useRequestPasswordReset();
  const resetPassword = useResetPassword();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [token] = useState(readActionToken);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [resetComplete, setResetComplete] = useState(false);

  useEffect(() => {
    cleanActionTokenFromAddress();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    setError("");
    if (token && password !== confirmPassword) {
      setError("Those passwords don’t match.");
      return;
    }
    setPending(true);
    try {
      if (token) {
        await resetPassword.mutateAsync({ data: { token, password } });
        setResetComplete(true);
      } else {
        const result = await requestReset.mutateAsync({ data: { email } });
        setMessage(result.message);
      }
    } catch (submitError) {
      setError(authErrorMessage(
        submitError,
        token
          ? "That reset link is invalid or expired. Request a new one."
          : "We couldn’t process the request. Please try again.",
      ));
    } finally {
      setPending(false);
    }
  }

  const showResetForm = Boolean(token) && !resetComplete;
  return (
    <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-4 py-8" data-testid="page-forgot-password">
      <main className="w-full max-w-[440px] rounded-[18px] border border-[#dfdcd2] bg-[#f8f7f2] p-6 shadow-[0_22px_50px_rgba(47,54,47,.1)] sm:p-9">
        <AuthBrand basePath={basePath} />
        <h1 className="mt-7 font-display text-[30px] font-semibold tracking-[-.045em] text-[#1e3037]">
          {resetComplete ? "Password updated" : showResetForm ? "Choose a new password" : "Reset your password"}
        </h1>
        <p className="mt-2 text-[13px] leading-6 text-[#6a7776]">
          {resetComplete
            ? "Your password has been changed. You can sign in with it now."
            : showResetForm
              ? "Use at least 12 characters for your new password."
              : "Enter the email address on your account and we’ll send a reset link if it matches."}
        </p>
        {resetComplete ? (
          <Link href="/sign-in" data-testid="link-reset-password-sign-in" className={`${primaryButtonClassName} mt-7`}>
            Go to sign in
          </Link>
        ) : (
          <form onSubmit={submit} className="mt-7 space-y-4">
            {showResetForm ? (
              <>
                <PasswordField value={password} onChange={setPassword} label="New password" autoComplete="new-password" testId="input-reset-password" />
                <PasswordField value={confirmPassword} onChange={setConfirmPassword} label="Confirm new password" autoComplete="new-password" testId="input-reset-password-confirm" />
              </>
            ) : (
              <EmailField value={email} onChange={setEmail} />
            )}
            {message && <p role="status" data-testid="status-reset-email-sent" className="rounded-lg border border-[#b8d0c4] bg-[#edf5ef] px-3 py-2.5 text-[12px] leading-5 text-[#365f53]">{message}</p>}
            {error && <p role="alert" data-testid="status-password-reset-error" className="rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] px-3 py-2.5 text-[12px] leading-5 text-[#8b5e56]">{error}</p>}
            <button type="submit" disabled={pending} data-testid="button-submit-password-reset" className={primaryButtonClassName}>
              {pending ? "Please wait…" : showResetForm ? "Update password" : "Send reset link"}
            </button>
          </form>
        )}
        {!resetComplete && (
          <Link href="/sign-in" data-testid="link-forgot-password-sign-in" className="mt-6 block text-center text-[12px] font-semibold text-[#397c70] hover:underline">
            Back to sign in
          </Link>
        )}
      </main>
    </div>
  );
}

export function VerifyPasswordEmailPage({ basePath }: { basePath: string }) {
  const verifyEmail = useVerifyPasswordEmail();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const started = useRef(false);
  const [token] = useState(readActionToken);
  const [error, setError] = useState("");
  const returnTo = pendingInvitationReturnUrl(basePath, token ?? undefined)
    ?? requestedReturnUrl()
    ?? (basePath || "/");

  useEffect(() => {
    cleanActionTokenFromAddress();
    if (!token) {
      setError("This verification link is invalid or has expired. Create an account to request another.");
      return;
    }
    if (started.current) return;
    started.current = true;
    captureCampaignAttribution();
    rememberAuthIntent("sign_up");
    void verifyEmail.mutateAsync({ data: { token } })
      .then(async (session) => {
        queryClient.setQueryData(getGetAuthSessionQueryKey(), session);
        await queryClient.invalidateQueries({ queryKey: getGetAuthSessionQueryKey(), exact: true });
        navigate(returnTo);
      })
      .catch(() => {
        setError("This verification link is invalid or has expired. Create an account to request another.");
      });
  }, [navigate, queryClient, returnTo, token, verifyEmail]);

  return (
    <div className="noise-layer signal-shell flex min-h-[100dvh] items-center justify-center px-4 py-8" data-testid="page-verify-email">
      <main className="w-full max-w-[440px] rounded-[18px] border border-[#dfdcd2] bg-[#f8f7f2] p-6 shadow-[0_22px_50px_rgba(47,54,47,.1)] sm:p-9">
        <AuthBrand basePath={basePath} />
        <h1 className="mt-7 font-display text-[30px] font-semibold tracking-[-.045em] text-[#1e3037]">Verify your email</h1>
        {!error
          ? <p role="status" data-testid="status-verifying-email" className="mt-3 text-[13px] leading-6 text-[#6a7776]">Verifying your email address…</p>
          : <p role="alert" data-testid="status-email-verification-error" className="mt-3 text-[13px] leading-6 text-[#8b5e56]">{error}</p>}
        {error && <Link href="/sign-up" data-testid="link-verify-email-sign-up" className={`${primaryButtonClassName} mt-6`}>Create an account</Link>}
        <Link href={basePath || "/"} data-testid="link-verify-email-home" className="mt-5 block text-center text-[11px] text-[#74817d] hover:underline">Back to Vendors Eye</Link>
      </main>
    </div>
  );
}
