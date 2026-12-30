import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  OAuthRefreshError,
  getAccessToken,
  login,
  refreshToken,
} from "../dist/oauth.js";
import { clearAuth, readAuth, writeAuth } from "../dist/store.js";

async function startOAuthServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function withTempEnv(t, apiBase) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ditto-mcp-oauth-test-"));
  const prevApi = process.env.DITTO_API_BASE;
  const prevConfig = process.env.DITTO_CONFIG_DIR;
  process.env.DITTO_API_BASE = apiBase;
  process.env.DITTO_CONFIG_DIR = dir;
  t.after(async () => {
    if (prevApi === undefined) delete process.env.DITTO_API_BASE;
    else process.env.DITTO_API_BASE = prevApi;
    if (prevConfig === undefined) delete process.env.DITTO_CONFIG_DIR;
    else process.env.DITTO_CONFIG_DIR = prevConfig;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("getAccessToken refreshes an expired token and coalesces concurrent callers", async (t) => {
  let tokenRequests = 0;
  const apiBase = await startOAuthServer(t, async (req, res) => {
    if (req.url === "/token" && req.method === "POST") {
      tokenRequests++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "fresh-access-token",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "rotated-refresh-token",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await withTempEnv(t, apiBase);

  await writeAuth({
    clientId: "client-1",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "expired-token",
    refreshToken: "old-refresh-token",
    expiresAt: Date.now() - 10_000,
  });

  const [t1, t2, t3] = await Promise.all([
    getAccessToken({ interactive: false }),
    getAccessToken({ interactive: false }),
    getAccessToken({ interactive: false }),
  ]);

  assert.equal(t1, "fresh-access-token");
  assert.equal(t2, "fresh-access-token");
  assert.equal(t3, "fresh-access-token");
  assert.equal(tokenRequests, 1);

  const stored = await readAuth();
  assert.equal(stored.accessToken, "fresh-access-token");
  assert.equal(stored.refreshToken, "rotated-refresh-token");
});

test("refreshToken throws OAuthRefreshError with HTTP status and detail on failure", async (t) => {
  const apiBase = await startOAuthServer(t, (_req, res) => {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_grant", error_description: "refresh token revoked" }));
  });
  await withTempEnv(t, apiBase);

  const expired = {
    clientId: "client-1",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "expired-token",
    refreshToken: "revoked-refresh-token",
    expiresAt: Date.now() - 10_000,
  };
  await writeAuth(expired);

  await assert.rejects(
    refreshToken(expired),
    (err) =>
      err instanceof OAuthRefreshError &&
      err.status === 400 &&
      err.message.includes("400") &&
      err.detail.includes("invalid_grant"),
  );

  await assert.rejects(
    getAccessToken({ interactive: false }),
    (err) => err instanceof OAuthRefreshError && err.status === 400,
  );
});

test("transient 5xx refresh error surfaces status instead of launching browser login", async (t) => {
  let registerCalled = false;
  const apiBase = await startOAuthServer(t, (req, res) => {
    if (req.url === "/register") {
      registerCalled = true;
    }
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("upstream unavailable");
  });
  await withTempEnv(t, apiBase);

  await writeAuth({
    clientId: "client-1",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "expired-token",
    refreshToken: "valid-refresh-token",
    expiresAt: Date.now() - 10_000,
  });

  await assert.rejects(
    getAccessToken({ interactive: true, loginTimeoutMs: 50 }),
    (err) =>
      err instanceof OAuthRefreshError &&
      err.status === 503 &&
      err.message.includes("503"),
  );
  assert.equal(registerCalled, false);
});

test("login times out and closes loopback server when browser callback is abandoned", async (t) => {
  const apiBase = await startOAuthServer(t, (req, res) => {
    if (req.url === "/register" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: "client-timeout" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await withTempEnv(t, apiBase);

  let callbackUrl;
  await assert.rejects(
    login({
      timeoutMs: 40,
      openBrowser: async (authorizeUrl) => {
        callbackUrl = new URL(authorizeUrl).searchParams.get("redirect_uri");
      },
    }),
    /timed out/i,
  );

  assert.ok(callbackUrl);
  await assert.rejects(fetch(callbackUrl));
});

test("login completes end-to-end when callback arrives before deadline", async (t) => {
  const apiBase = await startOAuthServer(t, (req, res) => {
    if (req.url === "/register" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ client_id: "client-ok" }));
      return;
    }
    if (req.url === "/token" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "login-access-token",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "login-refresh-token",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await withTempEnv(t, apiBase);

  const auth = await login({
    timeoutMs: 2000,
    openBrowser: async (authorizeUrl) => {
      const parsed = new URL(authorizeUrl);
      const redirectUri = parsed.searchParams.get("redirect_uri");
      const state = parsed.searchParams.get("state");
      const cb = new URL(redirectUri);
      cb.searchParams.set("code", "auth-code-123");
      cb.searchParams.set("state", state);
      const res = await fetch(cb);
      assert.equal(res.status, 200);
    },
  });

  assert.equal(auth.accessToken, "login-access-token");
  assert.equal(auth.refreshToken, "login-refresh-token");
  const stored = await readAuth();
  assert.equal(stored.accessToken, "login-access-token");
});

test("refresh single-flight keys by credential snapshot and does not overwrite newer auth", async (t) => {
  let releaseOldRefresh;
  const oldRefreshGate = new Promise((resolve) => {
    releaseOldRefresh = resolve;
  });
  const apiBase = await startOAuthServer(t, async (req, res) => {
    if (req.url === "/token" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const rt = params.get("refresh_token");
      if (rt === "old-refresh") {
        await oldRefreshGate;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "stale-refreshed-token",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "stale-rotated-refresh",
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "new-refreshed-token",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "new-rotated-refresh",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await withTempEnv(t, apiBase);

  await writeAuth({
    clientId: "client-old",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "old-expired",
    refreshToken: "old-refresh",
    expiresAt: Date.now() - 10_000,
  });

  const oldFlight = getAccessToken({ interactive: false });
  await new Promise((resolve) => setTimeout(resolve, 20));

  await writeAuth({
    clientId: "client-new",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "new-initial",
    refreshToken: "new-refresh",
    expiresAt: Date.now() + 3_600_000,
  });

  const newToken = await getAccessToken({ interactive: false, forceRefresh: true });
  assert.equal(newToken, "new-refreshed-token");

  releaseOldRefresh();
  await oldFlight;

  const stored = await readAuth();
  assert.equal(stored.clientId, "client-new");
  assert.equal(stored.accessToken, "new-refreshed-token");
  assert.equal(stored.refreshToken, "new-rotated-refresh");
});

test("getAccessToken does not return an access token the caller marked as rejected", async (t) => {
  const apiBase = await startOAuthServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: "same-rejected-token",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "rt-1",
      }),
    );
  });
  await withTempEnv(t, apiBase);

  await writeAuth({
    clientId: "client-1",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "same-rejected-token",
    refreshToken: "rt-1",
    expiresAt: Date.now() + 3_600_000,
  });

  await assert.rejects(
    getAccessToken({
      interactive: false,
      forceRefresh: true,
      rejectedToken: "same-rejected-token",
    }),
    /not logged in/i,
  );
});

test("refreshToken persists rotated refresh_token before rejecting unsupported token_type", async (t) => {
  const apiBase = await startOAuthServer(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: "opaque-token",
        token_type: "DPoP",
        expires_in: 3600,
        refresh_token: "rotated-refresh-token",
      }),
    );
  });
  await withTempEnv(t, apiBase);

  const auth = {
    clientId: "client-1",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "expired-token",
    refreshToken: "old-refresh-token",
    expiresAt: Date.now() - 10_000,
  };
  await writeAuth(auth);

  await assert.rejects(refreshToken(auth), /Unsupported Ditto token type: DPoP/);

  const stored = await readAuth();
  assert.equal(stored.refreshToken, "rotated-refresh-token");
});

test("refreshToken does not restore credentials cleared by logout while in flight", async (t) => {
  let releaseRefresh;
  const gate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  const apiBase = await startOAuthServer(t, async (_req, res) => {
    await gate;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: "resurrected-token",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "resurrected-refresh",
      }),
    );
  });
  await withTempEnv(t, apiBase);

  const auth = {
    clientId: "client-1",
    redirectUri: "http://127.0.0.1:12345/callback",
    accessToken: "expired-token",
    refreshToken: "old-refresh-token",
    expiresAt: Date.now() - 10_000,
  };
  await writeAuth(auth);

  const pending = refreshToken(auth);
  await clearAuth();
  releaseRefresh();

  const result = await pending;
  assert.equal(result, null);
  assert.equal(await readAuth(), null);
});
