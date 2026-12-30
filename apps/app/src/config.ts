import { Capacitor } from "@capacitor/core";

declare global {
  interface Window {
    /** Injected by Tauri 2 into every webview (withGlobalTauri / internals). */
    __TAURI_INTERNALS__?: unknown;
  }
}

export const isNative = Capacitor.isNativePlatform();

/** Tauri 2 desktop shell (D82): `__TAURI_INTERNALS__` is present only inside the desktop webview. */
export const isDesktop = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const env = import.meta.env;

export const config = {
  /** Build-time fallbacks — the BFF's `/api/config` overrides these at runtime (see instance.ts). */
  authentikIssuer: env.VITE_AUTHENTIK_ISSUER as string,
  authentikClientId: env.VITE_AUTHENTIK_CLIENT_ID as string,
  /** Empty string = same origin (browser). Android builds need the full BFF URL. */
  apiUrl: ((env.VITE_API_URL as string | undefined) ?? "").replace(/\/+$/, ""),
  /** Custom scheme the Android app is registered for; web uses an https callback route.
   *  Variant builds override it via VITE_REDIRECT_SCHEME + a matching manifest intent-filter. */
  nativeRedirectUri: `${(env.VITE_REDIRECT_SCHEME as string | undefined) ?? "einring"}://auth/callback`,
  webRedirectPath: "/auth/callback",
  /** Desktop OIDC loopback redirect (RFC 8252): must be registered in Authentik.
   *  The port is parsed by the Rust side, which binds the listener. */
  desktopRedirectUri:
    (env.VITE_DESKTOP_REDIRECT_URI as string | undefined) ?? "http://127.0.0.1:17890/auth/callback",
  /** Build-time module allowlist (VITE_MODULES csv) — intersected with the BFF registry
   *  in modules/index.ts; undefined = no app-side restriction. */
  modules: (env.VITE_MODULES as string | undefined)
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean),
};

/** Desktop only: user-set BFF URL persisted in the webview (login page). Wins over VITE_API_URL. */
const API_URL_KEY = "einring.apiUrl";
const storedApiUrl = isDesktop ? window.localStorage.getItem(API_URL_KEY) : null;
config.apiUrl = (storedApiUrl?.trim() || config.apiUrl).replace(/\/+$/, "");

/** Set or clear (null/empty) the desktop BFF URL override and apply it immediately. */
export function setApiUrlOverride(url: string | null): void {
  const trimmed = url?.trim() ?? "";
  if (trimmed) window.localStorage.setItem(API_URL_KEY, trimmed);
  else window.localStorage.removeItem(API_URL_KEY);
  config.apiUrl = (trimmed || ((env.VITE_API_URL as string | undefined) ?? "")).replace(/\/+$/, "");
}

export function redirectUri(): string {
  if (isDesktop) return config.desktopRedirectUri;
  return isNative ? config.nativeRedirectUri : `${window.location.origin}${config.webRedirectPath}`;
}

/** Evaluated lazily — runtime config from /api/config may fill gaps left by missing VITE_* vars. */
export function missingAuthConfig(): string[] {
  return (["authentikIssuer", "authentikClientId"] as const).filter((k) => !config[k]);
}
