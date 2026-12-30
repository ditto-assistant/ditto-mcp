import crypto from "node:crypto";
import http from "node:http";
import type { Socket } from "node:net";
import { URLSearchParams } from "node:url";
import { apiBaseURL, packageName } from "./config.js";
import { openBrowser } from "./browser.js";
import { readAuth, writeAuth, type StoredAuth } from "./store.js";

const authSkewMs = 60_000;
export const defaultLoginTimeoutMs = 5 * 60_000;

export interface LoginOptions {
  timeoutMs?: number;
  openBrowser?: (url: string) => Promise<void>;
}

export interface GetAccessTokenOptions {
  interactive: boolean;
  forceRefresh?: boolean;
  rejectedToken?: string;
  loginTimeoutMs?: number;
}

export class OAuthRefreshError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail = "") {
    const trimmed = detail.trim().slice(0, 200);
    super(
      trimmed
        ? `Ditto OAuth token refresh failed (${status}): ${trimmed}`
        : `Ditto OAuth token refresh failed (${status})`,
    );
    this.name = "OAuthRefreshError";
    this.status = status;
    this.detail = trimmed;
  }
}

interface RegisterResponse {
  client_id: string;
  client_secret?: string;
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

function randomBase64Url(bytes: number): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

function pkceChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function callbackPage(title: string, detail: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f7f7f8;color:#111}.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:24px;max-width:360px;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#555;margin:0;line-height:1.4}</style></head><body><main class="card"><h1>${title}</h1><p>${detail}</p></main></body></html>`;
}

async function startLoopback(
  state: string,
  timeoutMs: number,
): Promise<{
  redirectUri: string;
  waitForCode: Promise<string>;
  close: () => void;
}> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid OAuth login timeout: ${timeoutMs}`);
  }

  const sockets = new Set<Socket>();
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: unknown) => void;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDeadline = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const waitForCode = new Promise<string>((resolve, reject) => {
    resolveCode = (code: string) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(code);
    };
    rejectCode = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(error);
    };
  });
  // Prevent unhandled rejections if login fails before waitForCode is awaited.
  waitForCode.catch(() => {});

  let closed = false;
  const closeServer = () => {
    clearDeadline();
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    if (closed) {
      return;
    }
    closed = true;
    server.close();
    server.closeAllConnections?.();
    for (const socket of sockets) {
      socket.destroy();
    }
  };

  const scheduleClose = () => {
    if (closeTimer || closed) {
      return;
    }
    closeTimer = setTimeout(closeServer, 25);
    closeTimer.unref?.();
  };

  const finishCallback = (
    res: http.ServerResponse,
    statusCode: number,
    title: string,
    detail: string,
    settle: () => void,
  ) => {
    res.writeHead(statusCode, {
      "Content-Type": "text/html",
      Connection: "close",
    });
    res.end(callbackPage(title, detail), scheduleClose);
    settle();
    scheduleClose();
  };

  const server = http.createServer((req, res) => {
    if (!req.url) {
      res.writeHead(400);
      res.end("Bad request");
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname !== "/callback") {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const returnedState = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");

    if (error) {
      finishCallback(res, 400, "Ditto authorization failed", error, () =>
        rejectCode(new Error(error)),
      );
      return;
    }

    if (returnedState !== state || !code) {
      finishCallback(res, 400, "Ditto authorization failed", "Invalid callback state.", () =>
        rejectCode(new Error("OAuth callback state mismatch")),
      );
      return;
    }

    finishCallback(
      res,
      200,
      "Ditto connected",
      "You can close this tab and return to your editor.",
      () => resolveCode(code),
    );
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();

  const address = server.address();
  if (!address || typeof address === "string") {
    closeServer();
    throw new Error("Loopback server address was unavailable");
  }

  timer = setTimeout(() => {
    timer = undefined;
    closeServer();
    rejectCode(
      new Error(
        `Ditto OAuth login timed out after ${Math.ceil(timeoutMs / 1000)}s waiting for browser callback.`,
      ),
    );
  }, timeoutMs);

  return {
    redirectUri: `http://127.0.0.1:${address.port}/callback`,
    waitForCode,
    close: closeServer,
  };
}

async function registerClient(redirectUri: string): Promise<RegisterResponse> {
  const response = await fetch(`${apiBaseURL()}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Ditto MCP",
      redirect_uris: [redirectUri],
      scope: "mcp:read mcp:write offline_access",
    }),
  });
  if (!response.ok) {
    throw new Error(`Ditto OAuth registration failed: ${response.status}`);
  }
  return (await response.json()) as RegisterResponse;
}

async function exchangeCode(input: {
  code: string;
  codeVerifier: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
  });
  if (input.clientSecret) {
    body.set("client_secret", input.clientSecret);
  }

  const response = await fetch(`${apiBaseURL()}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Ditto OAuth token exchange failed: ${response.status} ${detail}`);
  }
  return (await response.json()) as TokenResponse;
}

function authSnapshotKey(auth: StoredAuth): string {
  return JSON.stringify([auth.clientId, auth.refreshToken ?? "", auth.accessToken]);
}

export async function refreshToken(auth: StoredAuth): Promise<StoredAuth | null> {
  if (!auth.refreshToken) {
    return null;
  }

  const snapshotKey = authSnapshotKey(auth);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: auth.refreshToken,
    client_id: auth.clientId,
  });
  if (auth.clientSecret) {
    body.set("client_secret", auth.clientSecret);
  }

  const response = await fetch(`${apiBaseURL()}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new OAuthRefreshError(response.status, detail);
  }

  const token = (await response.json()) as TokenResponse;
  const current = await readAuth();
  if (!current) {
    return null;
  }
  const stillCurrent = authSnapshotKey(current) === snapshotKey;

  const unsupportedTokenType = token.token_type?.toLowerCase() !== "bearer";
  const invalidPayload =
    !token.access_token || !Number.isFinite(token.expires_in) || token.expires_in <= 0;
  if (unsupportedTokenType || invalidPayload) {
    if (stillCurrent && token.refresh_token && token.refresh_token !== auth.refreshToken) {
      await writeAuth({ ...auth, refreshToken: token.refresh_token });
    }
    if (unsupportedTokenType) {
      throw new Error(`Unsupported Ditto token type: ${token.token_type}`);
    }
    throw new Error("Ditto OAuth token refresh returned an invalid token payload");
  }

  if (!stillCurrent) {
    return current;
  }

  const next: StoredAuth = {
    ...auth,
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? auth.refreshToken,
    expiresAt: Date.now() + token.expires_in * 1000,
    scope: token.scope ?? auth.scope,
  };
  await writeAuth(next);
  return next;
}

export async function login(options?: LoginOptions): Promise<StoredAuth> {
  const timeoutMs = options?.timeoutMs ?? defaultLoginTimeoutMs;
  const open = options?.openBrowser ?? openBrowser;
  const state = randomBase64Url(16);
  const codeVerifier = randomBase64Url(48);
  const codeChallenge = pkceChallenge(codeVerifier);
  const loopback = await startLoopback(state, timeoutMs);

  let client: RegisterResponse;
  let code: string;
  try {
    client = await registerClient(loopback.redirectUri);

    const authorize = new URL(`${apiBaseURL()}/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", client.client_id);
    authorize.searchParams.set("redirect_uri", loopback.redirectUri);
    authorize.searchParams.set("scope", "mcp:read mcp:write offline_access");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", codeChallenge);
    authorize.searchParams.set("code_challenge_method", "S256");

    process.stderr.write(`Opening Ditto authorization in your browser for ${packageName}.\n`);
    await open(authorize.toString());
    code = await loopback.waitForCode;
  } catch (error) {
    loopback.close();
    throw error;
  }

  const token = await exchangeCode({
    code,
    codeVerifier,
    clientId: client.client_id,
    clientSecret: client.client_secret,
    redirectUri: loopback.redirectUri,
  });

  if (token.token_type?.toLowerCase() !== "bearer") {
    throw new Error(`Unsupported Ditto token type: ${token.token_type}`);
  }

  const auth: StoredAuth = {
    clientId: client.client_id,
    clientSecret: client.client_secret,
    redirectUri: loopback.redirectUri,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: Date.now() + token.expires_in * 1000,
    scope: token.scope,
  };
  await writeAuth(auth);
  return auth;
}

const inFlightRefresh = new Map<string, Promise<StoredAuth | null>>();
const inFlightLogin = new Map<number, Promise<StoredAuth>>();

function refreshSingleFlight(auth: StoredAuth): Promise<StoredAuth | null> {
  const key = authSnapshotKey(auth);
  const existing = inFlightRefresh.get(key);
  if (existing) {
    return existing;
  }
  const flight = refreshToken(auth).finally(() => {
    if (inFlightRefresh.get(key) === flight) {
      inFlightRefresh.delete(key);
    }
  });
  inFlightRefresh.set(key, flight);
  return flight;
}

function loginSingleFlight(options?: LoginOptions): Promise<StoredAuth> {
  const timeoutMs = options?.timeoutMs ?? defaultLoginTimeoutMs;
  const existing = inFlightLogin.get(timeoutMs);
  if (existing) {
    return existing;
  }
  const flight = login({ ...options, timeoutMs }).finally(() => {
    if (inFlightLogin.get(timeoutMs) === flight) {
      inFlightLogin.delete(timeoutMs);
    }
  });
  inFlightLogin.set(timeoutMs, flight);
  return flight;
}

export async function getAccessToken(options: GetAccessTokenOptions): Promise<string> {
  const existing = await readAuth();
  const rejected = Boolean(options.rejectedToken && existing?.accessToken === options.rejectedToken);
  const stillValid = Boolean(existing && existing.expiresAt > Date.now() + authSkewMs);

  if (existing && stillValid && (!options.forceRefresh || (options.rejectedToken && !rejected))) {
    return existing.accessToken;
  }

  if (existing) {
    try {
      const refreshed = await refreshSingleFlight(existing);
      if (refreshed && refreshed.accessToken !== options.rejectedToken) {
        return refreshed.accessToken;
      }
    } catch (error) {
      if (error instanceof OAuthRefreshError && (error.status === 400 || error.status === 401)) {
        if (!options.interactive) {
          throw error;
        }
        process.stderr.write(`${error.message}; starting browser login.\n`);
      } else {
        throw error;
      }
    }
  }

  if (!options.interactive) {
    throw new Error("Ditto is not logged in. Run `npx -y @heyditto/mcp login`.");
  }

  const next = await loginSingleFlight(
    options.loginTimeoutMs !== undefined ? { timeoutMs: options.loginTimeoutMs } : undefined,
  );
  return next.accessToken;
}

export async function authStatus(): Promise<"logged-in" | "expired" | "missing"> {
  const existing = await readAuth();
  if (!existing) {
    return "missing";
  }
  if (existing.expiresAt > Date.now() + authSkewMs) {
    return "logged-in";
  }
  return existing.refreshToken ? "expired" : "missing";
}
