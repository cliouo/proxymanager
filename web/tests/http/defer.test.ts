import { beforeEach, describe, expect, it, vi } from 'vitest';

const afterMock = vi.hoisted(() => vi.fn<(cb: () => void | Promise<void>) => void>());

vi.mock('next/server', () => ({
  after: afterMock,
}));

import { createRouteDefer } from '@/lib/http/defer';

describe('createRouteDefer', () => {
  beforeEach(() => {
    afterMock.mockReset();
    vi.restoreAllMocks();
  });

  it('registers background work with Next.js after() when inside a request scope', async () => {
    const callbacks: Array<() => void | Promise<void>> = [];
    afterMock.mockImplementation((cb) => {
      callbacks.push(cb);
    });

    const defer = createRouteDefer();
    let ran = false;
    defer(async () => {
      ran = true;
    });

    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(ran).toBe(false);

    await callbacks[0]();
    expect(ran).toBe(true);
  });

  it('swallows async rejections and synchronous throws inside after() with console.error', async () => {
    const callbacks: Array<() => void | Promise<void>> = [];
    afterMock.mockImplementation((cb) => {
      callbacks.push(cb);
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const defer = createRouteDefer();
    defer(async () => {
      throw new Error('async boom');
    });
    defer(() => {
      throw new Error('sync boom');
    });

    await expect(callbacks[0]()).resolves.toBeUndefined();
    await expect(callbacks[1]()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back cleanly when after() throws outside a Next.js request scope (Vitest/scripts)', async () => {
    afterMock.mockImplementation(() => {
      throw new Error('`after` was called outside a request scope.');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const defer = createRouteDefer();
    let executed = false;
    expect(() =>
      defer(async () => {
        executed = true;
      }),
    ).not.toThrow();
    expect(executed).toBe(true);

    // Swallows errors even on the fallback path without unhandled rejection.
    expect(() =>
      defer(async () => {
        throw new Error('fallback failure');
      }),
    ).not.toThrow();
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
  });
});
