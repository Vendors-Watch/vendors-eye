import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listAllPaddleIgnoredEvents,
  listAllPaddleRecoveryHistory,
  listPaddleIgnoredEventsPage,
  listPaddleRecoveryHistoryPage,
} from '@workspace/api-client-react';

describe('Paddle ignored-event pagination client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns event data with the next cursor from the response header', async () => {
    const event = {
      eventId: 'evt-page-one',
      eventType: 'subscription.updated',
      occurredAt: '2026-10-19T10:00:00.000Z',
      priceId: 'pri-unconfigured',
      canRecover: false,
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([event]), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'X-Next-Cursor': 'opaque-next-page',
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listPaddleIgnoredEventsPage({ cursor: 'opaque-current-page' })).resolves.toEqual({
      events: [event],
      nextCursor: 'opaque-next-page',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/billing/paddle/ignored-events?cursor=opaque-current-page',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
  });

  it('returns a null cursor when the response has no next page', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('[]', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await expect(listPaddleIgnoredEventsPage()).resolves.toEqual({
      events: [],
      nextCursor: null,
    });
  });

  it('collects every page while binding requests to the confirmed workspace', async () => {
    const firstEvent = {
      eventId: 'evt-first',
      eventType: 'subscription.created',
      occurredAt: '2026-10-19T10:00:00.000Z',
      priceId: 'pri-one',
      canRecover: true,
    };
    const secondEvent = {
      ...firstEvent,
      eventId: 'evt-second',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([firstEvent]), {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Next-Cursor': 'next-cursor' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify([secondEvent]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listAllPaddleIgnoredEvents('confirmed-workspace')).resolves.toEqual([
      firstEvent,
      secondEvent,
    ]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/billing/paddle/ignored-events?workspaceId=confirmed-workspace',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/billing/paddle/ignored-events?workspaceId=confirmed-workspace&cursor=next-cursor',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
  });

  it('fails rather than looping when a server repeats a pagination cursor', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Response('[]', {
      status: 200,
      headers: { 'content-type': 'application/json', 'X-Next-Cursor': 'same-cursor' },
    })));

    await expect(listAllPaddleIgnoredEvents('confirmed-workspace')).rejects.toThrow(
      'Paddle billing history pagination did not advance.',
    );
  });
});

describe('Paddle recovery-history pagination client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns pending and completed outcomes from the history endpoint', async () => {
    const entries = [
      {
        eventId: 'evt-applied',
        eventType: 'subscription.created',
        occurredAt: '2026-10-19T10:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'applied',
      },
      {
        eventId: 'evt-superseded',
        eventType: 'subscription.updated',
        occurredAt: '2026-10-18T10:00:00.000Z',
        priceId: 'pri-configured',
        canRecover: true,
        status: 'superseded',
      },
    ];
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(entries), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'X-Next-Cursor': 'recovery-next-page',
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listPaddleRecoveryHistoryPage({
      workspaceId: 'confirmed-workspace',
      cursor: 'recovery-current-page',
    })).resolves.toEqual({
      events: entries,
      nextCursor: 'recovery-next-page',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/billing/paddle/recovery-history?workspaceId=confirmed-workspace&cursor=recovery-current-page',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
  });

  it('collects every recovery-history page for the confirmed workspace', async () => {
    const firstEntry = {
      eventId: 'evt-history-pending',
      eventType: 'subscription.created',
      occurredAt: '2026-10-20T10:00:00.000Z',
      priceId: 'pri-unknown',
      canRecover: false,
      status: 'pending',
    };
    const secondEntry = {
      ...firstEntry,
      eventId: 'evt-history-applied',
      status: 'applied',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([firstEntry]), {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Next-Cursor': 'history-next' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify([secondEntry]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listAllPaddleRecoveryHistory('confirmed-workspace')).resolves.toEqual([
      firstEntry,
      secondEntry,
    ]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/billing/paddle/recovery-history?workspaceId=confirmed-workspace',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/billing/paddle/recovery-history?workspaceId=confirmed-workspace&cursor=history-next',
      expect.objectContaining({ method: 'GET', credentials: 'include' }),
    );
  });
});
