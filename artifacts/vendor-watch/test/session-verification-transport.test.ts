import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  customFetch,
  SESSION_VERIFICATION_TIMEOUT_MS,
  SessionVerificationTimeoutError,
} from '../../../lib/api-client-react/src/custom-fetch';

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('session-only transport deadlines', () => {
  it('bounds stalled body parsing as well as stalled response headers', async () => {
    fetchMock.mockResolvedValue({
      ok: true, status: 200, body: {}, headers: new Headers({ 'content-type': 'application/json' }),
      text: () => new Promise(() => {}),
    });
    const result = customFetch('/api/auth/session').catch(error => error);
    await vi.advanceTimersByTimeAsync(SESSION_VERIFICATION_TIMEOUT_MS);
    expect(await result).toBeInstanceOf(SessionVerificationTimeoutError);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps ordinary API requests unchanged and does not add a deadline', async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>(done => { resolve = done; }));
    const signal = new AbortController().signal;
    const request = customFetch('/api/vendors', { signal });
    expect(fetchMock.mock.calls[0][1].signal).toBe(signal);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(SESSION_VERIFICATION_TIMEOUT_MS * 4);
    resolve(new Response('[]', { headers: { 'content-type': 'application/json' } }));
    expect(await request).toEqual([]);
  });

  it('cleans the deadline and caller listener after successful verification', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    fetchMock.mockResolvedValue(new Response('{"authenticated":true}', {
      headers: { 'content-type': 'application/json' },
    }));
    await expect(customFetch('/api/auth/session', { signal: controller.signal }))
      .resolves.toEqual({ authenticated: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    controller.abort();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
  });

  it('forwards Request cancellation even when the transport ignores it', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const result = customFetch(new Request('https://example.test/api/auth/session', {
      signal: controller.signal,
    })).catch(error => error);
    const reason = new Error('Query cancelled');
    controller.abort(reason);
    expect(await result).toBe(reason);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a request or a timer for an already cancelled check', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(customFetch('/api/auth/session', { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});