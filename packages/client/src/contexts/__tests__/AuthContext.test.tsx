import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import App from '../../App.js';
import { login, ApiError, onUnauthorized } from '../../api/client.js';

const TOKEN_KEY = 'ruin_token';

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.sig`;
}

describe('Auth token expiry handling', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    localStorage.clear();
  });

  test('expired token in localStorage clears immediately and lands on "/" without calling API', () => {
    const expired = makeJwt({ userId: 'u1', exp: Math.floor(Date.now() / 1000) - 60 });
    localStorage.setItem(TOKEN_KEY, expired);
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/home']}>
        <App />
      </MemoryRouter>,
    );

    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Username')).toBeTruthy();
    expect(screen.queryByText(/invalid or expired token/i)).toBeNull();
  });

  test('401 Invalid or expired token on a protected API call clears token and redirects to "/"', async () => {
    const future = makeJwt({ userId: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });
    localStorage.setItem(TOKEN_KEY, future);

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Invalid or expired token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/home']}>
        <App />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Username')).toBeTruthy();
    });
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(screen.queryByText(/invalid or expired token/i)).toBeNull();
  });

  test('token expiring while signed in logs out and returns to "/"', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const expiresInTenSeconds = makeJwt({
      userId: 'u1',
      exp: Math.floor(Date.now() / 1000) + 10,
    });
    localStorage.setItem(TOKEN_KEY, expiresInTenSeconds);

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ games: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/home']}>
        <App />
      </MemoryRouter>,
    );

    // Flush initial listGames fetch
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Your Games')).toBeTruthy();

    // Advance past token expiry
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(screen.getByLabelText('Username')).toBeTruthy();
  });

  test('401 on /auth/login does not trigger unauthorized session logout', async () => {
    const listener = vi.fn();
    const unsub = onUnauthorized(listener);

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Wrong password', code: 'bad_password' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    try {
      await expect(login('alice', 'wrong')).rejects.toMatchObject({
        name: 'ApiError',
        status: 401,
        code: 'bad_password',
        message: 'Wrong password',
      } satisfies Partial<ApiError>);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  });
});
