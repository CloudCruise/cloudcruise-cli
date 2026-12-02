import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { createServer } from "http";
import { spawn } from "child_process";
import { readFileSync } from "fs";
import { saveOAuthTokens, type OAuthTokens } from "./credential-store.js";

export interface OAuthSettings {
  environment: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: "none" | "client_secret_basic";
  baseUrl: string;
  redirectUri: string;
  scope: string;
}

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

export interface DecodedAccessToken {
  sub?: string;
  email?: string;
  exp?: number;
  [key: string]: unknown;
}

const CLOUDCRUISE_LOGO_SVG = readFileSync(
  new URL("../../../assets/logo.svg", import.meta.url),
  "utf8",
);
const CLOUDCRUISE_LOGO_DATA_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  CLOUDCRUISE_LOGO_SVG,
)}`;

// Default issuer per --env / CLOUDCRUISE_ENV selector, used when no explicit
// --issuer / CLOUDCRUISE_OAUTH_ISSUER is supplied. Only production is bundled —
// it's CloudCruise's public hosted environment, so plain `cloudcruise auth login`
// works out of the box. Non-production environments (staging, self-hosted) are
// internal/deployment-specific and must be configured explicitly via
// --issuer/--client-id/--base-url or the CLOUDCRUISE_OAUTH_* env vars (or a
// repo-local .env); we deliberately do NOT bake their endpoints into this
// open-source, npm-published CLI.
const DEFAULT_ISSUER_BY_ENV: Record<string, string> = {
  production: "https://hrcczpkvvknatvtuwksw.supabase.co/auth/v1",
};

// Built-in deployment defaults keyed by issuer origin. clientId is registered per
// auth project and baseUrl belongs to that same deployment, so they must resolve
// *together* from the chosen issuer — never graft one environment's clientId or
// baseUrl onto another's issuer. Any issuer absent here (staging, self-hosted)
// requires explicit --client-id and --base-url. The bundled production values are
// public by design (they appear in every browser OAuth consent flow and the web
// frontend bundle).
const DEFAULT_DEPLOYMENTS: Record<
  string,
  { clientId: string; baseUrl: string }
> = {
  // Production (hrcczpkvvknatvtuwksw)
  "https://hrcczpkvvknatvtuwksw.supabase.co": {
    clientId: "9bc36be8-60c1-4138-94d7-e5d9a9659e2b",
    baseUrl: "https://api.cloudcruise.com",
  },
};

// Resolves the built-in deployment defaults for an issuer by its project origin.
function defaultDeploymentForIssuer(
  issuer: string,
): { clientId: string; baseUrl: string } | undefined {
  try {
    return DEFAULT_DEPLOYMENTS[new URL(issuer).origin];
  } catch {
    return undefined;
  }
}

export function base64Url(input: Buffer): string {
  return input
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function generatePkce(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(
    createHash("sha256").update(codeVerifier).digest(),
  );
  return { codeVerifier, codeChallenge };
}

export function randomState(): string {
  return base64Url(randomBytes(32));
}

export function tokenResponseToStoredTokens(
  response: OAuthTokenResponse,
): OAuthTokens {
  const expiresAt =
    response.expires_in !== undefined
      ? Date.now() + response.expires_in * 1000
      : undefined;

  return {
    accessToken: response.access_token,
    refreshToken: response.refresh_token,
    expiresAt,
    tokenType: response.token_type,
    scope: response.scope,
  };
}

export function mergeRefreshedOAuthTokens(
  current: OAuthTokens,
  response: OAuthTokenResponse,
): OAuthTokens {
  const refreshed = tokenResponseToStoredTokens(response);
  const merged: OAuthTokens = { ...current, accessToken: refreshed.accessToken };
  if (refreshed.refreshToken !== undefined) merged.refreshToken = refreshed.refreshToken;
  if (refreshed.expiresAt !== undefined) {
    merged.expiresAt = refreshed.expiresAt;
  } else {
    delete merged.expiresAt;
  }
  if (refreshed.tokenType !== undefined) merged.tokenType = refreshed.tokenType;
  if (refreshed.scope !== undefined) merged.scope = refreshed.scope;
  return merged;
}

export function decodeAccessToken(token: string): DecodedAccessToken {
  const [, payload] = token.split(".");
  if (!payload) return {};

  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(
      normalized.length + ((4 - (normalized.length % 4)) % 4),
      "=",
    );
    return JSON.parse(Buffer.from(padded, "base64").toString("utf-8"));
  } catch {
    return {};
  }
}

export function resolveOAuthSettings(opts: {
  environment?: string;
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: "none" | "client_secret_basic";
  baseUrl?: string;
  redirectUri?: string;
  redirectPort?: string;
  scope?: string;
}): OAuthSettings {
  const environment =
    opts.environment ?? process.env.CLOUDCRUISE_ENV ?? "production";
  const redirectUri =
    opts.redirectUri ??
    process.env.CLOUDCRUISE_OAUTH_REDIRECT_URI ??
    `http://127.0.0.1:${opts.redirectPort ?? "9999"}/callback`;

  const issuer =
    opts.issuer ??
    process.env.CLOUDCRUISE_OAUTH_ISSUER ??
    DEFAULT_ISSUER_BY_ENV[environment];
  // clientId and baseUrl default from the *resolved issuer's* deployment, so an
  // overridden (staging/custom) issuer never inherits production's clientId or
  // baseUrl. Explicit flags / env vars still win over the bundled defaults.
  const deployment = defaultDeploymentForIssuer(issuer);
  const clientId =
    opts.clientId ??
    process.env.CLOUDCRUISE_OAUTH_CLIENT_ID ??
    deployment?.clientId;
  const baseUrl =
    opts.baseUrl ?? process.env.CLOUDCRUISE_BASE_URL ?? deployment?.baseUrl;
  const tokenEndpointAuthMethod =
    opts.tokenEndpointAuthMethod ??
    (process.env.CLOUDCRUISE_OAUTH_TOKEN_AUTH_METHOD as
      | "none"
      | "client_secret_basic"
      | undefined) ??
    "none";

  if (!issuer || !clientId) {
    throw new Error(
      `OAuth environment "${environment}" requires --issuer and --client-id, or CLOUDCRUISE_OAUTH_ISSUER and CLOUDCRUISE_OAUTH_CLIENT_ID.`,
    );
  }
  if (!baseUrl) {
    throw new Error(
      `OAuth environment "${environment}" requires --base-url or CLOUDCRUISE_BASE_URL.`,
    );
  }
  if (
    tokenEndpointAuthMethod !== "none" &&
    tokenEndpointAuthMethod !== "client_secret_basic"
  ) {
    throw new Error(
      "CLOUDCRUISE_OAUTH_TOKEN_AUTH_METHOD must be one of: none, client_secret_basic.",
    );
  }
  if (
    tokenEndpointAuthMethod === "client_secret_basic" &&
    !(opts.clientSecret ?? process.env.CLOUDCRUISE_OAUTH_CLIENT_SECRET)
  ) {
    throw new Error(
      "OAuth token auth method client_secret_basic requires CLOUDCRUISE_OAUTH_CLIENT_SECRET.",
    );
  }

  return {
    environment,
    issuer,
    clientId,
    tokenEndpointAuthMethod,
    clientSecret:
      opts.clientSecret ?? process.env.CLOUDCRUISE_OAUTH_CLIENT_SECRET,
    baseUrl,
    redirectUri,
    scope: opts.scope ?? process.env.CLOUDCRUISE_OAUTH_SCOPE ?? "email",
  };
}

export function buildAuthorizeUrl(
  settings: OAuthSettings,
  codeChallenge: string,
  state: string,
): string {
  const url = new URL(`${settings.issuer}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", settings.clientId);
  url.searchParams.set("redirect_uri", settings.redirectUri);
  url.searchParams.set("scope", settings.scope);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return url.toString();
}

export function openBrowser(url: string): void {
  if (process.platform === "win32") {
    const child = spawn("cmd", ["/c", "start", '""', `"${url}"`], {
      detached: true,
      stdio: "ignore",
      windowsVerbatimArguments: true,
    });
    child.unref();
    return;
  }

  const command = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [url], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

const PAGE_STYLES = `<style>
    :root {
      color-scheme: light dark;
      --background: 0 0% 100%;
      --foreground: 222.2 84% 4.9%;
      --card: 0 0% 100%;
      --muted: 210 20% 90.5%;
      --muted-foreground: 215.4 16.3% 46.9%;
      --border: 214.3 31.8% 91.4%;
      --btn-background: 210 40% 96.1%;
      --btn-background-hover: 210 40% 92%;
      --success: 142 61% 31%;
      --success-border: 142 76% 36%;
      --error: 346.8 77.2% 49.8%;
      --error-bg: 355 100% 97%;
      --shadow: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1);
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --background: 240 5% 7%;
        --foreground: 0 0% 100%;
        --card: 240 4% 11%;
        --muted: 240 5% 15%;
        --muted-foreground: 220 13% 69%;
        --border: 223 6.9% 19.8%;
        --btn-background: 223 6.9% 19.8%;
        --btn-background-hover: 218 7.9% 27.3%;
        --success: 142 70% 45%;
        --success-border: 142 70% 45%;
        --error: 349.7 89.2% 60.2%;
        --error-bg: 349 65% 14%;
      }
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      min-height: 100vh;
      background: hsl(var(--background));
      color: hsl(var(--foreground));
      font-family: Satoshi, Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      letter-spacing: 0;
    }

    .page {
      width: 100%;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 40px;
      background: hsl(var(--background));
    }

    .center {
      display: flex;
      width: 100%;
      justify-content: center;
    }

    main {
      width: min(100%, 350px);
      display: flex;
      flex-direction: column;
      gap: 20px;
      padding: 28px 20px;
      border: 1px solid hsl(var(--border));
      border-radius: 8px;
      background: hsl(var(--card));
      box-shadow: var(--shadow);
    }

    .brand {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 12px;
    }

    .logo {
      width: 60px;
      height: 60px;
      display: grid;
      place-items: center;
      border-radius: 8px;
      overflow: hidden;
    }

    .logo img {
      width: 60px;
      height: 60px;
      display: block;
      border-radius: 8px;
    }

    h1 {
      margin: 0;
      text-align: center;
      font-size: 24px;
      line-height: 32px;
      font-weight: 500;
      letter-spacing: 0;
    }

    .message {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 8px;
      border: 1px solid;
      border-radius: 8px;
      font-size: 13px;
      line-height: 18px;
      letter-spacing: 0;
      background: hsl(var(--muted));
    }

    .message.success {
      border-color: hsl(var(--success-border));
    }

    .message.error {
      border-color: hsl(var(--error));
      background: hsl(var(--error-bg));
    }

    .icon {
      width: 16px;
      height: 16px;
      flex: 0 0 auto;
    }

    .success .icon {
      color: hsl(var(--success));
    }

    .error .icon {
      color: hsl(var(--error));
    }

    .footer {
      color: hsl(var(--muted-foreground));
      text-align: center;
      font-size: 12px;
      line-height: 16px;
    }

    .footer a {
      color: inherit;
      text-decoration: underline;
    }

    @media (max-width: 640px) {
      .page {
        padding: 24px;
      }
    }
  </style>`;

const FOOTER_HTML = `<div class="footer">
      With signing in you accept our
      <a href="https://github.com/CloudCruise/terms/blob/main/terms-of-service.md" target="_blank" rel="noopener noreferrer">terms and conditions</a>
      and confirm that you have taken note of our
      <a href="https://github.com/CloudCruise/terms/blob/main/privacy-policy.md" target="_blank" rel="noopener noreferrer">privacy policy</a>.
    </div>`;

// Wraps card content + page script in the shared CloudCruise login shell.
function pageShell(mainHtml: string, scriptHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>CloudCruise Login</title>
  ${PAGE_STYLES}
</head>
<body>
  <div class="page">
    <div></div>
    <div class="center">
      <main>
        <div class="brand">
          <div class="logo" aria-hidden="true">
            <img src="${CLOUDCRUISE_LOGO_DATA_URL}" alt="" />
          </div>
          <h1>CloudCruise</h1>
        </div>
        ${mainHtml}
      </main>
    </div>
    ${FOOTER_HTML}
  </div>
  <script>
    history.replaceState(null, "", window.location.origin + window.location.pathname);
    ${scriptHtml}
  </script>
</body>
</html>`;
}

const SUCCESS_ICON = '<path d="M20 6 9 17l-5-5"></path>';
const ERROR_ICON =
  '<circle cx="12" cy="12" r="10"></circle><path d="m15 9-6 6"></path><path d="m9 9 6 6"></path>';

function messageBlock(tone: "success" | "error", message: string): string {
  const icon = tone === "success" ? SUCCESS_ICON : ERROR_ICON;
  return `<div class="message ${tone}">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            ${icon}
          </svg>
          <span id="status-message">${message}</span>
        </div>`;
}

function callbackPage(status: "success" | "error"): string {
  const isSuccess = status === "success";
  const message = isSuccess
    ? "Login complete. Tab auto closes in 3s"
    : "Return to the terminal to see the error details and try again.";

  const script = isSuccess
    ? `
      (function () {
        var remaining = 3;
        var el = document.getElementById("status-message");
        if (!el) return;
        function tick() {
          el.textContent = "Login complete. Tab auto closes in " + remaining + "s";
          if (remaining <= 0) {
            window.close();
            return;
          }
          remaining -= 1;
          window.setTimeout(tick, 1000);
        }
        tick();
      })();
    `
    : "";

  return pageShell(messageBlock(isSuccess ? "success" : "error", message), script);
}

function htmlHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" +
      " base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  };
}

export const MFA_NOT_PASSED_MESSAGE =
  "Your account uses MFA, but this login didn't pass it. Run `cloudcruise login` again and enter your authenticator code when the CloudCruise sign-in page asks for it.";

// Asks the CloudCruise API whether an aal1 token belongs to a user who must
// pass MFA. The API answers 403 MFA_REQUIRED for such a token; any other
// result, including no answer within 10s, means the token is usable (or the
// API can't say, and the next call will report it), so login carries on.
export async function assertMfaNotRequired(
  settings: { baseUrl: string },
  accessToken: string,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${settings.baseUrl}/me/workspaces`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return;
  }
  if (res.status !== 403) return;
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  if (body?.code === "MFA_REQUIRED") throw new Error(MFA_NOT_PASSED_MESSAGE);
}

// Runs the browser login on the local callback server and returns the token
// response. MFA happens on the CloudCruise consent page, which gets the grant
// an aal2 token. An aal1 token is checked once against the API so an MFA user
// whose login didn't pass MFA gets a clear error instead of a limited session.
export async function runBrowserAuthFlow(
  settings: OAuthSettings,
  codeVerifier: string,
  expectedState: string,
): Promise<OAuthTokenResponse> {
  const callback = new URL(settings.redirectUri);

  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (
      result: { ok: true; value: OAuthTokenResponse } | { ok: false; err: unknown },
    ): void => {
      if (settled) return;
      settled = true;
      server.close();
      if (result.ok) resolve(result.value);
      else reject(result.err);
    };

    const server = createServer((req, res) => {
      void (async () => {
        try {
          const requestUrl = new URL(req.url ?? "/", settings.redirectUri);
          if (requestUrl.pathname !== callback.pathname) {
            res.writeHead(404);
            res.end("Not found");
            return;
          }

          const code = requestUrl.searchParams.get("code");
          const state = requestUrl.searchParams.get("state");
          const error = requestUrl.searchParams.get("error");
          const errorDescription =
            requestUrl.searchParams.get("error_description");

          if (error) throw new Error(errorDescription ?? error);
          if (!code || !state) {
            throw new Error("OAuth callback was missing code or state.");
          }
          const stateBytes = Buffer.from(state);
          const expectedStateBytes = Buffer.from(expectedState);
          if (
            stateBytes.length !== expectedStateBytes.length ||
            !timingSafeEqual(stateBytes, expectedStateBytes)
          ) {
            throw new Error("OAuth callback state did not match.");
          }

          const tokenResponse = await exchangeAuthorizationCode(
            settings,
            code,
            codeVerifier,
          );
          if (decodeAccessToken(tokenResponse.access_token).aal !== "aal2") {
            await assertMfaNotRequired(settings, tokenResponse.access_token);
          }

          res.writeHead(200, htmlHeaders());
          res.end(callbackPage("success"));
          finish({ ok: true, value: tokenResponse });
        } catch (err: unknown) {
          if (!res.headersSent) {
            res.writeHead(400, htmlHeaders());
            res.end(callbackPage("error"));
          }
          finish({ ok: false, err });
        }
      })();
    });

    server.on("error", (err) => finish({ ok: false, err }));
    server.listen(Number(callback.port), callback.hostname);
  });
}

export async function exchangeAuthorizationCode(
  settings: OAuthSettings,
  code: string,
  codeVerifier: string,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: settings.redirectUri,
    code_verifier: codeVerifier,
  });
  return tokenRequest(settings, body);
}

export async function refreshOAuthToken(
  settings: {
    issuer: string;
    clientId: string;
    clientSecret?: string;
    tokenEndpointAuthMethod?: "none" | "client_secret_basic";
  },
  refreshToken: string,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  return tokenRequest(settings, body);
}

async function tokenRequest(
  settings: {
    issuer: string;
    clientId: string;
    clientSecret?: string;
    tokenEndpointAuthMethod?: "none" | "client_secret_basic";
  },
  body: URLSearchParams,
): Promise<OAuthTokenResponse> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };

  if (settings.tokenEndpointAuthMethod === "client_secret_basic") {
    if (!settings.clientSecret) {
      throw new Error("OAuth client_secret_basic refresh requires a client secret.");
    }
    headers.Authorization = `Basic ${Buffer.from(
      `${settings.clientId}:${settings.clientSecret}`,
    ).toString("base64")}`;
  } else {
    body.set("client_id", settings.clientId);
  }

  const res = await fetch(`${settings.issuer}/oauth/token`, {
    method: "POST",
    headers,
    body,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OAuth token request failed (${res.status}): ${text}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("OAuth token request returned invalid JSON.");
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as OAuthTokenResponse).access_token !== "string" ||
    !(parsed as OAuthTokenResponse).access_token
  ) {
    throw new Error("OAuth token response was missing access_token.");
  }

  const response = parsed as OAuthTokenResponse;
  if (
    response.expires_in !== undefined &&
    typeof response.expires_in !== "number"
  ) {
    throw new Error("OAuth token response had an invalid expires_in value.");
  }

  return response;
}

export function saveTokenResponse(
  account: string,
  response: OAuthTokenResponse,
): OAuthTokens {
  const tokens = tokenResponseToStoredTokens(response);
  saveOAuthTokens(account, tokens);
  return tokens;
}
