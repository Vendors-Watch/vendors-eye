import type {
  ListPaddleIgnoredEventsParams,
  ListPaddleRecoveryHistoryParams,
  PaddleIgnoredEvent,
  PaddleRecoveryHistoryEntry,
} from "./generated/api.schemas";
import {
  getListPaddleIgnoredEventsUrl,
  getListPaddleRecoveryHistoryUrl,
} from "./generated/api";
import { customFetch } from "./custom-fetch";

export type PaddleIgnoredEventsPage = {
  events: PaddleIgnoredEvent[];
  nextCursor: string | null;
};

/**
 * Fetch a cursor page of recoverable Paddle events, including its pagination header.
 */
export async function listPaddleIgnoredEventsPage(
  params?: ListPaddleIgnoredEventsParams,
  options?: Parameters<typeof customFetch>[1],
): Promise<PaddleIgnoredEventsPage> {
  const response = await customFetch<Response>(getListPaddleIgnoredEventsUrl(params), {
    ...options,
    method: "GET",
    responseType: "response",
  });

  return {
    events: await response.json() as PaddleIgnoredEvent[],
    nextCursor: response.headers.get("X-Next-Cursor"),
  };
}

/**
 * Fetch every page of ignored Paddle events for one confirmed workspace.
 */
export async function listAllPaddleIgnoredEvents(
  workspaceId: string,
  options?: Parameters<typeof customFetch>[1],
): Promise<PaddleIgnoredEvent[]> {
  if (!workspaceId) throw new Error("A confirmed workspace is required to export billing history.");

  const events: PaddleIgnoredEvent[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  while (true) {
    const page = await listPaddleIgnoredEventsPage(
      { workspaceId, ...(cursor ? { cursor } : {}) },
      options,
    );
    events.push(...page.events);
    if (!page.nextCursor) return events;
    if (seenCursors.has(page.nextCursor)) {
      throw new Error("Paddle billing history pagination did not advance.");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export type PaddleRecoveryHistoryPage = {
  events: PaddleRecoveryHistoryEntry[];
  nextCursor: string | null;
};

/**
 * Fetch a cursor page of Paddle recovery history, including its pagination header.
 */
export async function listPaddleRecoveryHistoryPage(
  params?: ListPaddleRecoveryHistoryParams,
  options?: Parameters<typeof customFetch>[1],
): Promise<PaddleRecoveryHistoryPage> {
  const response = await customFetch<Response>(getListPaddleRecoveryHistoryUrl(params), {
    ...options,
    method: "GET",
    responseType: "response",
  });

  return {
    events: await response.json() as PaddleRecoveryHistoryEntry[],
    nextCursor: response.headers.get("X-Next-Cursor"),
  };
}

/**
 * Fetch every page of Paddle recovery history for one confirmed workspace.
 */
export async function listAllPaddleRecoveryHistory(
  workspaceId: string,
  options?: Parameters<typeof customFetch>[1],
): Promise<PaddleRecoveryHistoryEntry[]> {
  if (!workspaceId) throw new Error("A confirmed workspace is required to export billing history.");

  const events: PaddleRecoveryHistoryEntry[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  while (true) {
    const page = await listPaddleRecoveryHistoryPage(
      { workspaceId, ...(cursor ? { cursor } : {}) },
      options,
    );
    events.push(...page.events);
    if (!page.nextCursor) return events;
    if (seenCursors.has(page.nextCursor)) {
      throw new Error("Paddle billing history pagination did not advance.");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
