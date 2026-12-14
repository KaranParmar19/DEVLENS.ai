import { useState, useEffect, useCallback } from "react";
import { api } from "@/lib/api";

export interface AuthUser {
  token: string;
  username: string;
  avatarUrl?: string;
  name?: string;
  mode?: "github" | "passcode";
}

const STORAGE_KEY_TOKEN = "devlens_session_token";
const STORAGE_KEY_USER = "devlens_user";
const STORAGE_KEY_PASSCODE = "devlens_passcode_unlocked";
const AUTH_SYNC_EVENT = "devlens-auth-changed";

const PASSCODE_USER: AuthUser = {
  token: "",
  username: "Karan's Guest",
  name: "Karan's Backstage Pass",
  mode: "passcode",
};

function readStoredUser(): AuthUser | null {
  try {
    const storedToken = localStorage.getItem(STORAGE_KEY_TOKEN);
    const storedUser = localStorage.getItem(STORAGE_KEY_USER);
    if (storedToken && storedUser) {
      const parsed = JSON.parse(storedUser);
      if (parsed && typeof parsed.username === "string" && parsed.username.trim()) {
        return { token: storedToken, mode: "github", ...parsed };
      }
    }
    if (sessionStorage.getItem(STORAGE_KEY_PASSCODE) === "1") {
      return PASSCODE_USER;
    }
  } catch {
    // invalid JSON or restricted storage
  }
  return null;
}

function broadcastAuthChange() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(AUTH_SYNC_EVENT));
  }
}

export function useAuth() {
  // Always initialize to null for SSR/client hydration parity (prevents React error #418)
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authHydrated, setAuthHydrated] = useState(false);

  // Sync auth state across all mounted useAuth() consumers in the same tab
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSync = () => {
      setUser(readStoredUser());
    };
    window.addEventListener(AUTH_SYNC_EVENT, onSync);
    return () => window.removeEventListener(AUTH_SYNC_EVENT, onSync);
  }, []);

  // Hydrate auth from OAuth callback query params, localStorage, or signed passcode cookie
  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;

    const params = new URLSearchParams(window.location.search);
    const token = params.get("token");
    const username = params.get("username");
    const avatar = params.get("avatar");
    const name = params.get("name");

    if (token && username) {
      const authUser: AuthUser = {
        token,
        username,
        avatarUrl: avatar || undefined,
        name: name || undefined,
        mode: "github",
      };

      try {
        localStorage.setItem(STORAGE_KEY_TOKEN, token);
        localStorage.setItem(
          STORAGE_KEY_USER,
          JSON.stringify({ username, avatarUrl: avatar, name })
        );
        sessionStorage.removeItem(STORAGE_KEY_PASSCODE);
      } catch {
        // storage unavailable
      }

      setUser(authUser);
      broadcastAuthChange();

      // Clean up URL parameters without triggering a router re-render or reload
      params.delete("token");
      params.delete("username");
      params.delete("avatar");
      params.delete("name");

      const newSearch = params.toString();
      const newUrl = window.location.pathname + (newSearch ? `?${newSearch}` : "");
      window.history.replaceState({}, document.title, newUrl);
      setAuthHydrated(true);
      return;
    }

    const stored = readStoredUser();
    if (stored) {
      setUser(stored);
      setAuthHydrated(true);
      if (stored.mode === "github") return;
    }

    // Check HttpOnly signed passcode cookie on the edge worker
    fetch("/api/studio-access", { method: "GET", credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { unlocked?: boolean } | null) => {
        if (cancelled) return;
        if (data?.unlocked) {
          try {
            sessionStorage.setItem(STORAGE_KEY_PASSCODE, "1");
          } catch {
            // ignore storage limits
          }
          setUser((curr) => (curr?.mode === "github" ? curr : PASSCODE_USER));
        } else if (stored?.mode === "passcode") {
          try {
            sessionStorage.removeItem(STORAGE_KEY_PASSCODE);
          } catch {
            // ignore storage limits
          }
          setUser(null);
        }
      })
      .catch(() => {
        // Offline or local dev without worker route
      })
      .finally(() => {
        if (!cancelled) setAuthHydrated(true);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const loginWithGitHub = useCallback(() => {
    window.location.href = api.getGitHubLoginUrl();
  }, []);

  const loginWithToken = useCallback(async (token: string) => {
    const res = await api.loginWithToken(token);
    const authUser: AuthUser = {
      token: res.api_key,
      username: res.github_username,
      avatarUrl: res.github_avatar_url || undefined,
      name: res.github_name || undefined,
      mode: "github",
    };
    localStorage.setItem(STORAGE_KEY_TOKEN, authUser.token);
    localStorage.setItem(
      STORAGE_KEY_USER,
      JSON.stringify({
        username: authUser.username,
        avatarUrl: authUser.avatarUrl,
        name: authUser.name,
      })
    );
    try {
      sessionStorage.removeItem(STORAGE_KEY_PASSCODE);
    } catch {
      // ignore storage limits
    }
    setUser(authUser);
    broadcastAuthChange();
    return authUser;
  }, []);

  const loginWithPasscode = useCallback(async (password: string) => {
    const res = await fetch("/api/studio-access", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      unlocked?: boolean;
      error?: string;
    };
    if (!res.ok || !data.unlocked) {
      throw new Error(data.error || "Incorrect access passcode.");
    }
    try {
      localStorage.removeItem(STORAGE_KEY_TOKEN);
      localStorage.removeItem(STORAGE_KEY_USER);
      sessionStorage.setItem(STORAGE_KEY_PASSCODE, "1");
    } catch {
      // ignore storage limits
    }
    setUser(PASSCODE_USER);
    broadcastAuthChange();
    return PASSCODE_USER;
  }, []);

  const logout = useCallback(() => {
    try {
      localStorage.removeItem(STORAGE_KEY_TOKEN);
      localStorage.removeItem(STORAGE_KEY_USER);
      localStorage.removeItem("devlens_repo_history");
      localStorage.removeItem("devlens_dismissed_repos");
      sessionStorage.removeItem(STORAGE_KEY_PASSCODE);
    } catch {
      // ignore storage limits
    }
    fetch("/api/studio-access", { method: "DELETE", credentials: "same-origin" }).catch(
      () => {},
    );
    setUser(null);
    broadcastAuthChange();
  }, []);

  return {
    user,
    isAuthenticated: !!user,
    authHydrated,
    loginWithGitHub,
    loginWithToken,
    loginWithPasscode,
    logout,
  };
}

