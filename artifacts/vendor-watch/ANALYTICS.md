# Vendor Watch analytics events

Vendor Watch uses Replit-hosted analytics for aggregate, non-PII milestone tracking. The tracker is injected by Replit only after analytics is enabled in Publishing settings and the app is published or republished. The app does not configure a tracker, website ID, or analytics environment variable.

| Description | Event name |
| --- | --- |
| A user successfully completes the sign-in flow | `account_signed_in` |
| A user successfully completes the sign-up flow | `account_signed_up` |
| A new account successfully completes first-run onboarding | `onboarding_completed` |
| A user successfully signs out | `account_signed_out` |

No event includes email addresses, company names, data types, or other profile values. The event wrapper safely does nothing when Replit-hosted analytics is unavailable, including during local development or before the injected tracker loads.