import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { setUnauthorizedHandler } from '../lib/api';
import { authApi } from '../lib/endpoints';
import type { AuthRole, AuthStatus } from '../lib/types';

export type AuthPhase = 'loading' | 'login' | 'ready' | 'error';

interface AuthContextValue {
  phase: AuthPhase;
  authRequired: boolean;
  // what the login asks for: the access token of the config file, or the password chosen in the UI
  credential: 'none' | 'token' | 'password';
  // a guest may only start, stop and restart servers and sees a page of its own; an operator manages servers but not
  // WorldFoundry itself
  role: AuthRole;
  isOwner: boolean;
  // the name of a friend's own account; null for the owner and the shared guest password
  name: string | null;
  // the servers the account may see; null: all
  servers: string[] | null;
  // the raw cause of a failed session check; show it with <ErrorNotice> so it is translated
  error: unknown;
  // reads the login state from the server; used at start and whenever a socket was refused
  checkSession: () => Promise<void>;
  login: (token: string, username?: string, code?: string) => Promise<void>;
  // after the account changed its own password: the new session is already in place
  apply: (status: AuthStatus) => void;
  logout: () => Promise<void>;
  logoutAll: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }): ReactNode {
  const [phase, setPhase] = useState<AuthPhase>('loading');
  const [authRequired, setAuthRequired] = useState(false);
  const [credential, setCredential] = useState<AuthContextValue['credential']>('token');
  const [role, setRole] = useState<AuthRole>('owner');
  const [name, setName] = useState<string | null>(null);
  const [servers, setServers] = useState<string[] | null>(null);
  const take = useCallback((status: AuthStatus): void => {
    setRole(status.role ?? 'owner');
    setName(status.name ?? null);
    setServers(status.servers ?? null);
  }, []);
  const [error, setError] = useState<unknown>(null);

  const checkSession = useCallback(async (): Promise<void> => {
    try {
      const status = await authApi.status();
      setAuthRequired(status.authRequired);
      setCredential(status.credential ?? (status.authRequired ? 'token' : 'none'));
      take(status);
      setError(null);
      setPhase(status.authRequired && !status.authenticated ? 'login' : 'ready');
    } catch (cause) {
      setError(cause ?? new Error());
      setPhase((current) => (current === 'ready' ? current : 'error'));
    }
  }, [take]);

  useEffect(() => {
    // any 401 from the API means the session is gone: back to the login screen
    setUnauthorizedHandler(() => {
      setAuthRequired(true);
      setPhase('login');
    });
    void checkSession();
    return () => setUnauthorizedHandler(null);
  }, [checkSession]);

  const login = useCallback(
    async (token: string, username?: string, code?: string): Promise<void> => {
      const status = await authApi.login(token, username, code);
      if (status.credential !== undefined) setCredential(status.credential);
      take(status);
      setError(null);
      setPhase('ready');
    },
    [take],
  );

  const logout = useCallback(async (): Promise<void> => {
    try {
      await authApi.logout();
    } finally {
      setPhase('login');
    }
  }, []);

  // throws when the request fails, so the caller can show why; on success this browser is signed out as well
  const logoutAll = useCallback(async (): Promise<void> => {
    await authApi.logoutAll();
    setPhase('login');
  }, []);

  const value = useMemo(
    () => ({ phase, authRequired, credential, role, isOwner: role === 'owner', name, servers, error, checkSession, login, apply: take, logout, logoutAll }),
    [phase, authRequired, credential, role, name, servers, error, checkSession, login, take, logout, logoutAll],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) throw new Error('useAuth muss innerhalb von AuthProvider verwendet werden.');
  return value;
}
