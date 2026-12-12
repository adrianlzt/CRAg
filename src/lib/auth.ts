// Sign-in with the 8a.nu account. CRAg doesn't talk to 8a.nu: the 8a.nu proxy (where the 8a.nu session lives) vouches
// for the user with a signed token, handed back in the URL fragment after a round trip to its login page. The token is
// kept in localStorage and sent to the CRAg backend, which checks the signature.

const AUTH_URL = (import.meta.env.VITE_AUTH_URL || 'https://8a.adrianlzt.com').replace(/\/$/, '');
const TOKEN_KEY = 'crag-8a-token';
const HASH_PARAM = '8a_token';

export interface CragUser {
  slug: string;
  name: string;
}

function decode(token: string): { sub?: string; name?: string; exp?: number } | null {
  try {
    const body = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(body), c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** Takes the token the proxy left in the URL fragment (#8a_token=…), if any, and cleans the URL. */
export function consumeTokenFromUrl(): boolean {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash.includes(HASH_PARAM + '=')) return false;
  const params = new URLSearchParams(hash);
  const token = params.get(HASH_PARAM);
  params.delete(HASH_PARAM);
  const rest = params.toString();
  window.history.replaceState({}, document.title, window.location.pathname + window.location.search + (rest ? '#' + rest : ''));
  if (!token || !decode(token)?.sub) return false;
  localStorage.setItem(TOKEN_KEY, token);
  return true;
}

export function getToken(): string | null {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return null;
  const data = decode(token);
  if (!data?.sub || (data.exp && data.exp * 1000 < Date.now())) {
    localStorage.removeItem(TOKEN_KEY);
    return null;
  }
  return token;
}

export function getUser(): CragUser | null {
  const token = getToken();
  const data = token ? decode(token) : null;
  return data?.sub ? { slug: data.sub, name: data.name || data.sub } : null;
}

/** Leaves the app: the proxy checks the 8a.nu session and comes back to this same URL with the token. */
export function signIn() {
  const back = window.location.origin + window.location.pathname + window.location.search;
  window.location.href = `${AUTH_URL}/_proxy/crag/login?return=${encodeURIComponent(back)}`;
}

export function signOut() {
  localStorage.removeItem(TOKEN_KEY);
}

export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
