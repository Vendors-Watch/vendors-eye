import { createContext, createElement, useContext, type ReactNode } from 'react';

export const DEFAULT_ADMIN_TIMEZONE = 'UTC';

export function isValidAdminTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

export function normalizeAdminTimezone(timezone: string | null | undefined): string {
  return timezone && isValidAdminTimezone(timezone) ? timezone : DEFAULT_ADMIN_TIMEZONE;
}

export function getAdminTimezoneOptions(): string[] {
  const common = [
    DEFAULT_ADMIN_TIMEZONE,
    'America/Los_Angeles',
    'America/Denver',
    'America/Chicago',
    'America/New_York',
    'Europe/London',
    'Europe/Berlin',
    'Asia/Singapore',
    'Asia/Tokyo',
    'Australia/Sydney',
  ];
  const supported = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return [...new Set([...common, ...supported])].filter(isValidAdminTimezone);
}

export function formatAdminTimezoneLabel(timezone: string): string {
  const label = timezone.replaceAll('_', ' ').replaceAll('/', ' / ');
  return label === DEFAULT_ADMIN_TIMEZONE ? 'UTC' : label;
}

const AdminTimezoneContext = createContext(DEFAULT_ADMIN_TIMEZONE);

export function AdminTimezoneProvider({ timezone, children }: { timezone: string; children: ReactNode }) {
  return createElement(
    AdminTimezoneContext.Provider,
    { value: normalizeAdminTimezone(timezone) },
    children,
  );
}

export function useAdminDateFormatter() {
  const timezone = useContext(AdminTimezoneContext);
  return (value: string | null | undefined, fallback = 'Unknown') => formatAdminDate(value, fallback, timezone);
}

export function parseAdminDate(value: string | null | undefined): Date | null {
  if (!value) return null;

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatAdminDate(
  value: string | null | undefined,
  fallback = 'Unknown',
  timezone = DEFAULT_ADMIN_TIMEZONE,
): string {
  const date = parseAdminDate(value);
  if (!date) return fallback;
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    timeZone: normalizeAdminTimezone(timezone),
  }).format(date);
}