import { App as CapApp } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { invoke } from "@tauri-apps/api/core";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { OidcClient, UserManager, WebStorageStateStore } from "oidc-client-ts";
import { config, isDesktop, isNative, redirectUri } from "~/config";
import { loadInstanceConfig } from "~/instance";

/**
 * Desktop: Authentik does not emit CORS headers for the Tauri webview origin
 * (`http://tauri.localhost`), so `oidc-client-ts`'s discovery/token fetches
 * would fail with "Failed to fetch". Route requests to the issuer origin
 * through `tauri-plugin-http`, which performs them Rust-side without CORS.
 */
function installDesktopFetch(): void {
  if (!isDesktop || (window as { __einringTauriFetch?: boolean }).__einringTauriFetch) return;
  const orig = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let issuerOrigin = "";
    try {
      issuerOrigin = new URL(config.authentikIssuer).origin;
    } catch {
      // issuer not configured yet — fall through to the webview fetch
    }
    if (issuerOrigin && url.startsWith(issuerOrigin)) {
      return tauriFetch(input as string, init) as Promise<Response>;
    }
    return orig(input, init);
  }) as typeof fetch;
  (window as { __einringTauriFetch?: boolean }).__einringTauriFetch = true;
}
installDesktopFetch();

function buildSettings() {
  return {
    authority: config.authentikIssuer,
    client_id: config.authentikClientId,
    redirect_uri: redirectUri(),
    post_logout_redirect_uri: isNative ? config.nativeRedirectUri : window.location.origin,
    response_type: "code",
    // offline_access → Authentik issues a refresh token; signinSilent then
    // renews via the refresh-token grant (no iframe/OP session needed), which
    // is the only viable silent renew on desktop (webview has no IdP cookies)
    // and native. Session length is governed IdP-side (provider token/session
    // settings), not here.
    scope: "openid profile email offline_access",
    automaticSilentRenew: true,
    userStore: new WebStorageStateStore({ store: window.localStorage }),
    stateStore: new WebStorageStateStore({ store: window.localStorage }),
  };
}

let settingsCache: ReturnType<typeof buildSettings> | undefined;
let managerPromise: Promise<UserManager> | undefined;

/** OIDC settings resolved after /api/config lands — runtime values win over baked VITE_*. */
async function resolveSettings() {
  await loadInstanceConfig();
  settingsCache ??= buildSettings();
  return settingsCache;
}

/**
 * Lazy singleton: the BFF's `/api/config` supplies the Authentik issuer/clientId for this
 * deployment, so the manager is only built after that fetch resolves. `VITE_*` env values
 * remain the fallback when the BFF is unreachable or serves no authentik config.
 */
export function getUserManager(): Promise<UserManager> {
  managerPromise ??= resolveSettings().then((s) => new UserManager(s));
  return managerPromise;
}

/**
 * Web: full-page redirect to Authentik; `/auth/callback` completes it.
 * Native: Authentik opens in the system browser (Custom Tab); Android hands `einring://auth/callback?...`
 * back to the app via `appUrlOpen`, which we feed to `signinCallback`.
 * Desktop (Tauri): Authentik opens in the system browser; the Rust loopback listener on
 * `config.desktopRedirectUri`'s port captures the redirect and hands the callback URL to `signinCallback`.
 */
export async function login(returnTo = "/"): Promise<void> {
  if (isDesktop) {
    const client = new OidcClient(await resolveSettings());
    const request = await client.createSigninRequest({
      state: { returnTo },
      request_type: "si:r",
    });
    const port = Number(new URL(config.desktopRedirectUri).port);
    const callbackUrl = await invoke<string>("oidc_loopback_login", {
      url: request.url,
      port,
    });
    await (await getUserManager()).signinCallback(callbackUrl);
    return;
  }
  if (!isNative) {
    await (await getUserManager()).signinRedirect({ state: { returnTo } });
    return;
  }
  const client = new OidcClient(await resolveSettings());
  const request = await client.createSigninRequest({
    state: { returnTo },
    // signinCallback routes on this marker (UserManager sets it internally for redirects).
    request_type: "si:r",
  });
  await Browser.open({ url: request.url, presentationStyle: "popover" });
}

export async function logout(): Promise<void> {
  // Desktop: local sign-out only — the OP session ends via the web app's logout.
  if (isNative || isDesktop) {
    await (await getUserManager()).removeUser();
    return;
  }
  await (await getUserManager()).signoutRedirect();
}

export function listenForNativeCallback(onUser: () => void): () => void {
  if (!isNative) return () => {};
  const handleUrl = async (url: string) => {
    if (!url.startsWith(config.nativeRedirectUri)) return;
    await Browser.close().catch(() => {});
    try {
      await (await getUserManager()).signinCallback(url);
      onUser();
    } catch (e) {
      console.error("OIDC sign-in callback failed", e);
    }
  };
  const handle = CapApp.addListener("appUrlOpen", ({ url }) => void handleUrl(url));
  // Cold start with a deep link: appUrlOpen can fire before this listener attaches.
  void CapApp.getLaunchUrl().then((res) => {
    if (res?.url) void handleUrl(res.url);
  });
  return () => void handle.then((h) => h.remove());
}
