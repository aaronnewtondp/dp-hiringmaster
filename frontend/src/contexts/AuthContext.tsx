import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { AuthUser, Persona } from '../types/index.ts';
import { authApi } from '../services/api.ts';
import { clearPersistedUiState } from '../utils/sessionReset.ts';

interface AuthContextType {
  user:             AuthUser | null;
  token:            string | null;
  loading:          boolean;
  login:            (email: string, password: string) => Promise<void>;
  loginWithGoogle:  (credential: string) => Promise<void>;
  logout:           () => void;
  is:               (persona: Persona) => boolean;
  canHR:            boolean;
  canLead:          boolean;
  isSuperAdmin:     boolean;
}

const PERSONAS: readonly string[] = ['hr_recruiter', 'hiring_manager', 'leadership', 'super_admin'];

/** A stored user is trusted only if it is an object with a known persona and string id/email/name. */
function parseStoredUser(raw: string): AuthUser | null {
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    if (typeof o.persona !== 'string' || !PERSONAS.includes(o.persona)) return null;
    if (typeof o.id !== 'string' || typeof o.email !== 'string' || typeof o.name !== 'string') return null;
    return v as AuthUser;
  } catch {
    return null;
  }
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user,    setUser]    = useState<AuthUser | null>(null);
  const [token,   setToken]   = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // The provider's query cache, when there is one (the page tests mount AuthProvider without it: useQueryClient would throw there)
  const queryClient = useContext(QueryClientContext);

  useEffect(() => {
    const storedToken = localStorage.getItem('hms_token');
    const storedUser  = localStorage.getItem('hms_user');
    const parsed = storedToken && storedUser ? parseStoredUser(storedUser) : null;
    if (storedToken && parsed) {
      setToken(storedToken);
      setUser(parsed);
    } else if (storedToken || storedUser) {
      // a half-written, corrupt or wrong-shaped session: drop it and start signed out
      localStorage.removeItem('hms_token');
      localStorage.removeItem('hms_user');
    }
    setLoading(false);
  }, []);

  // ── shared session setup ───────────────────────────────────────────────────
  // Everything remembered in this tab belongs to the previous person (or to nobody): their cached API answers (a restricted role's detail, the role
  // dropdown) and the filters kept in sessionStorage. Wiped on sign-in AND sign-out, so neither direction can hand data across people.
  function resetTabState() {
    queryClient?.clear();
    clearPersistedUiState();
  }

  function applySession(t: string, u: AuthUser) {
    resetTabState();
    setToken(t);
    setUser(u);
    localStorage.setItem('hms_token', t);
    localStorage.setItem('hms_user', JSON.stringify(u));
  }

  // ── email + password ───────────────────────────────────────────────────────
  const login = async (email: string, password: string) => {
    const res = await authApi.login(email, password);
    applySession(res.data.token, res.data.user);
  };

  // ── Google ID token ────────────────────────────────────────────────────────
  const loginWithGoogle = async (credential: string) => {
    const res = await authApi.loginWithGoogle(credential);
    applySession(res.data.token, res.data.user);
  };

  const logout = () => {
    resetTabState();
    setToken(null);
    setUser(null);
    localStorage.removeItem('hms_token');
    localStorage.removeItem('hms_user');
  };

  const is           = (p: Persona) => user?.persona === p;
  const isSuperAdmin = user?.persona === 'super_admin';
  const canHR        = user?.persona === 'hr_recruiter' || user?.persona === 'leadership' || isSuperAdmin;
  const canLead      = user?.persona === 'leadership' || isSuperAdmin;

  return (
    <AuthContext.Provider value={{ user, token, loading, login, loginWithGoogle, logout, is, canHR, canLead, isSuperAdmin }}>
      {children}
    </AuthContext.Provider>
  );
}

/** Whether the signed-in user is HR-tier — and false (never a throw) outside an AuthProvider, for pages that only ADD something for HR (the Sourcing page's extra tabs). */
export function useCanHR(): boolean {
  return !!useContext(AuthContext)?.canHR;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
