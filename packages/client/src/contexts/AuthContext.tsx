import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { onUnauthorized } from '../api/client.js';

const TOKEN_KEY = 'ruin_token';

interface AuthContextValue {
  userId: string | null;
  token: string | null;
  login(token: string): void;
  logout(): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function decodePayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = parts[1];
    if (!payload) return null;
    // Pad base64 to a multiple of 4
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(padded.padEnd(padded.length + ((4 - (padded.length % 4)) % 4), '='));
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function decodeUserId(token: string): string | null {
  const parsed = decodePayload(token);
  if (!parsed) return null;
  return typeof parsed['userId'] === 'string'
    ? parsed['userId']
    : typeof parsed['sub'] === 'string'
      ? parsed['sub']
      : null;
}

function getTokenExpiryMs(token: string): number | null {
  const parsed = decodePayload(token);
  if (!parsed) return null;
  return typeof parsed['exp'] === 'number' ? parsed['exp'] * 1000 : null;
}

export function isTokenExpired(token: string, now = Date.now()): boolean {
  const expMs = getTokenExpiryMs(token);
  return expMs !== null && expMs <= now;
}

function readStoredToken(): string | null {
  const t = localStorage.getItem(TOKEN_KEY);
  if (!t) return null;
  if (isTokenExpired(t)) {
    localStorage.removeItem(TOKEN_KEY);
    return null;
  }
  return t;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [token, setToken] = useState<string | null>(readStoredToken);
  const userId = useMemo(() => (token ? decodeUserId(token) : null), [token]);

  const login = useCallback((newToken: string) => {
    localStorage.setItem(TOKEN_KEY, newToken);
    setToken(newToken);
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    setToken(null);
  }, []);

  // Register before child useEffects fire API requests so any 401 immediately
  // clears auth state and redirects protected routes back to "/".
  useLayoutEffect(() => onUnauthorized(logout), [logout]);

  // Proactively clear the session when the JWT exp timestamp passes (including
  // when returning to a tab after sleep).
  useEffect(() => {
    if (!token) return;
    const expMs = getTokenExpiryMs(token);
    if (expMs === null) return;

    const remaining = expMs - Date.now();
    if (remaining <= 0) {
      logout();
      return;
    }

    const delay = Math.min(remaining, 0x7fffffff);
    const timer = window.setTimeout(() => {
      if (isTokenExpired(token)) {
        logout();
      }
    }, delay);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isTokenExpired(token)) {
        logout();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [token, logout]);

  // Keep auth state in sync if another tab signs out or clears the token.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== TOKEN_KEY) return;
      setToken(readStoredToken());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ userId, token, login, logout }),
    [userId, token, login, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
