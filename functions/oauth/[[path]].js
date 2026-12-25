/**
 * Cloudflare Pages Function: GitHub OAuth proxy for Sveltia CMS
 *
 * Handles the GitHub sign-in for Sveltia CMS and issues an HMAC-signed
 * `admin_session` cookie that gates /admin/* via a Pages Function middleware.
 *
 * Signs in through a GitHub App (scripts/setup-github-app), not an OAuth App:
 * its user tokens can only read and write this repository's contents, and
 * expire after 8 hours. An OAuth App would need the `repo` scope, which
 * covers every private repository the user can reach.
 *
 * Runs on the same host as the site (pages.dev or a custom domain), so the
 * host-only cookie it sets is visible to functions/admin/_middleware.js.
 *
 * Routes (this file's [[path]] name matches /oauth/*):
 *   GET  /oauth/auth      - starts the GitHub sign-in
 *   GET  /oauth/callback  - GitHub redirects here
 *
 * Required Pages environment variables (set by scripts/setup-secrets):
 *   GITHUB_CLIENT_ID     - the GitHub App's (scripts/setup-github-app)
 *   GITHUB_CLIENT_SECRET
 *   SESSION_SECRET       - random 32+ byte hex, used to HMAC session cookies
 *   ALLOWED_GITHUB_USERS - comma-separated GitHub logins allowed to sign in
 */

const GITHUB_AUTH_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";

const COOKIE_NAME = "admin_session";
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

export async function onRequest({ request, env }) {
  const url = new URL(request.url);

  if (url.pathname === "/oauth/auth") {
    return handleAuth(url, env);
  }

  if (url.pathname === "/oauth/callback") {
    try {
      return await handleCallback(url, env);
    } catch (err) {
      // Without this, any failure shows up as Cloudflare's bare error page.
      console.error("callback failed:", err);
      return postMessageResponse("error", `Sign-in failed: ${err.message}`, "", null, "/admin/", url.origin);
    }
  }

  return new Response("Not found", { status: 404 });
}

async function handleAuth(url, env) {
  // `return` lets the Pages middleware tell us where to bounce back to.
  const returnTo = url.searchParams.get("return") || "/admin/";
  const nonce = crypto.randomUUID();
  const statePayload = `${nonce}|${returnTo}`;
  const stateSig = await hmacHex(env.SESSION_SECRET, statePayload);
  const state = `${statePayload}|${stateSig}`;

  // No scope: a GitHub App's user token gets exactly the app's permissions
  // (Contents read/write on the repos it's installed on), not a scope.
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    state,
  });
  return Response.redirect(`${GITHUB_AUTH_URL}?${params}`, 302);
}

async function handleCallback(url, env) {
  const code = url.searchParams.get("code");
  if (!code) {
    return new Response("Missing code", { status: 400 });
  }

  const state = url.searchParams.get("state") || "";
  const parts = state.split("|");
  if (parts.length !== 3) {
    return new Response("Invalid state", { status: 400 });
  }
  const [nonce, rawReturn, sig] = parts;
  const expectedSig = await hmacHex(env.SESSION_SECRET, `${nonce}|${rawReturn}`);
  if (!timingSafeEqual(sig, expectedSig)) {
    return new Response("Invalid state", { status: 400 });
  }
  const returnTo = sanitizeReturnPath(rawReturn);

  const tokenRes = await fetchGitHub(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });

  const data = await readJson(tokenRes, "GitHub token exchange");

  if (data.error || !data.access_token) {
    return postMessageResponse("error", data.error_description ?? data.error ?? "token_exchange_failed", "", null, "/admin/", url.origin);
  }

  // Identify the user and check the allowlist before issuing a session.
  const userRes = await fetchGitHub(GITHUB_USER_URL, {
    headers: {
      Authorization: `token ${data.access_token}`,
      "User-Agent": "teacherwyatt-oauth",
      Accept: "application/vnd.github+json",
    },
  });
  if (!userRes.ok) {
    return postMessageResponse("error", "user_lookup_failed", "", null, "/admin/", url.origin);
  }
  const user = await readJson(userRes, "GitHub user lookup");

  const allowed = (env.ALLOWED_GITHUB_USERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowed.includes(user.login)) {
    return new Response(`Forbidden: ${user.login} is not on the allowlist`, {
      status: 403,
    });
  }

  const cookie = await mintSessionCookie(user.login, env.SESSION_SECRET);

  // Two concerns at once:
  //   1. Sveltia's popup expects a postMessage with the GitHub token.
  //   2. We also need the admin_session cookie set on the site host so the
  //      Pages middleware will let /admin/* through.
  // This function is served on the same host as the admin UI, so this
  // response is same-host and Set-Cookie sticks host-only.
  return postMessageResponse("success", data.access_token, "github", cookie, returnTo, url.origin);
}

// Fetching github.com from Cloudflare sometimes fails with "error code: 522"
// (connection timed out) or hangs. Retry those; a retried token exchange
// whose first attempt did reach GitHub just fails with
// "bad_verification_code", which is reported like any other error.
const GITHUB_ATTEMPTS = 3;
const GITHUB_TIMEOUT_MS = 10_000;

async function fetchGitHub(url, init) {
  let lastError;
  for (let attempt = 1; attempt <= GITHUB_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
      if (res.status < 500) return res;
      lastError = new Error(`${new URL(url).host} answered HTTP ${res.status}`);
    } catch (err) {
      lastError = new Error(`${new URL(url).host} unreachable (${err.name}: ${err.message})`);
    }
    console.warn(`attempt ${attempt}/${GITHUB_ATTEMPTS}: ${lastError.message}`);
    if (attempt < GITHUB_ATTEMPTS) await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  throw lastError;
}

async function readJson(res, what) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} returned HTTP ${res.status}, not JSON: ${text.slice(0, 100).trim()}`);
  }
}

function postMessageResponse(status, token, provider = "", cookie = null, returnTo = "/admin/", targetOrigin = "/") {
  const content =
    status === "success"
      ? `authorization:${provider}:success:${JSON.stringify({ token })}`
      : `authorization:github:error:${token}`;

  const headers = { "Content-Type": "text/html" };
  if (cookie) headers["Set-Cookie"] = cookie;

  // On success, Sveltia closes the popup itself after the postMessage. If the
  // user opened /admin/ directly (no popup opener), navigate there so the
  // initial login-redirect flow from the middleware completes. On error, stay
  // on this page and show the reason: going back to /admin/ would only start
  // another sign-in.
  const message = status === "success" ? "Signed in." : token;
  const body = `<!DOCTYPE html><html><body><p id="msg"></p><script>
    (function () {
      var msg = ${jsString(content)};
      var success = ${jsString(status === "success")};
      document.getElementById("msg").textContent = ${jsString(message)};
      if (window.opener) {
        window.opener.postMessage(msg, ${jsString(targetOrigin)});
        if (success) window.close();
      } else if (success) {
        window.location.replace(${jsString(returnTo)});
      }
    })();
  <\/script></body></html>`;

  return new Response(body, { headers });
}

// A JSON string literal that is safe inside <script>: GitHub's error text
// could contain "</script>".
function jsString(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function sanitizeReturnPath(path) {
  if (!path || typeof path !== "string") return "/admin/";
  // Only allow same-origin paths under /admin/ to prevent open-redirect.
  if (path !== "/admin" && !path.startsWith("/admin/")) return "/admin/";
  return path;
}

// ---------- Session cookie (HMAC-SHA256) ----------

async function mintSessionCookie(user, secret) {
  if (!secret) throw new Error("SESSION_SECRET is not configured");
  const exp = Math.floor(Date.now() / 1000) + COOKIE_MAX_AGE_SECONDS;
  const payload = `${user}|${exp}`;
  const sig = await hmacHex(secret, payload);
  const token = `${b64url(payload)}.${sig}`;
  return [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
  ].join("; ");
}

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function b64url(s) {
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}
