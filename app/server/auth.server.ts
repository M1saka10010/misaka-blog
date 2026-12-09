import { redirect } from "react-router";

const sessionCookieName = "misaka_session";
const ssoLoginCookieName = "misaka_sso_login";
const githubStateCookieName = "misaka_oauth_state";
const sessionLifetimeSeconds = 60 * 60 * 24 * 7;
const ssoLoginLifetimeSeconds = 60 * 10;
const ssoIssuer = "https://sso.misaka.ren";
const ssoDiscoveryUrl = `${ssoIssuer}/.well-known/openid-configuration`;

type AppEnvironment = CloudflareEnvironment;

interface GitHubUser {
  id: number;
  login: string;
}

interface SsoConfiguration {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
}

interface SsoLoginAttempt {
  nonce: string;
  code_verifier: string;
}

interface SsoIdentity {
  subject: string;
  displayName: string;
}

function parseCookies(request: Request) {
  const cookies = new Map<string, string>();
  for (const item of (request.headers.get("Cookie") ?? "").split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) continue;
    cookies.set(item.slice(0, separator).trim(), decodeURIComponent(item.slice(separator + 1).trim()));
  }
  return cookies;
}

function createCookie(name: string, value: string, options: { maxAge?: number; secure?: boolean } = {}) {
  const attributes = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.secure !== false) attributes.push("Secure");
  if (typeof options.maxAge === "number") attributes.push(`Max-Age=${options.maxAge}`);
  return attributes.join("; ");
}

function base64UrlEncode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function randomToken(byteLength = 32) {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function pkceChallenge(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function decodeBase64Url(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw new Error("Invalid Base64URL");
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodeJsonSegment(segment: string) {
  const value: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(segment)));
  if (!isRecord(value)) throw new Error("Invalid JWT segment");
  return value;
}

export function resolvePublicOrigin(request: Request, configuredUrl?: string) {
  const input = configuredUrl?.trim();
  if (!input) return new URL(request.url).origin;

  let publicUrl: URL;
  try {
    publicUrl = new URL(input);
  } catch {
    throw new Response("PUBLIC_SITE_URL 配置无效", { status: 503 });
  }
  if (
    !["http:", "https:"].includes(publicUrl.protocol) ||
    publicUrl.username ||
    publicUrl.password ||
    publicUrl.pathname !== "/" ||
    publicUrl.search ||
    publicUrl.hash
  ) {
    throw new Response("PUBLIC_SITE_URL 必须是仅包含协议和域名的站点地址", { status: 503 });
  }
  return publicUrl.origin;
}

function ssoCallbackUrl(request: Request, env: AppEnvironment) {
  return new URL("/auth/sso/callback", `${resolvePublicOrigin(request, env.PUBLIC_SITE_URL)}/`).toString();
}

function githubCallbackUrl(request: Request, env: AppEnvironment) {
  return new URL("/auth/github/callback", `${resolvePublicOrigin(request, env.PUBLIC_SITE_URL)}/`).toString();
}

export function getLoginProviderConfiguration(env: AppEnvironment) {
  return {
    ssoConfigured: Boolean(env.SSO_CLIENT_ID?.trim() && env.SSO_ALLOWED_SUBJECT?.trim()),
    githubConfigured: Boolean(
      env.GITHUB_OAUTH_CLIENT_ID?.trim()
      && env.GITHUB_OAUTH_CLIENT_SECRET?.trim()
      && env.GITHUB_ALLOWED_LOGIN?.trim(),
    ),
  };
}

function isSecureRequest(request: Request, env: AppEnvironment) {
  return new URL(resolvePublicOrigin(request, env.PUBLIC_SITE_URL)).protocol === "https:";
}

export function assertSameOrigin(request: Request, env: AppEnvironment) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== resolvePublicOrigin(request, env.PUBLIC_SITE_URL)) {
    throw new Response("请求来源无效", { status: 403 });
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function httpsEndpoint(value: unknown) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

async function getSsoConfiguration(): Promise<SsoConfiguration> {
  let response: Response;
  try {
    response = await fetch(ssoDiscoveryUrl, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Response("无法连接 misaka-sso", { status: 502 });
  }
  if (!response.ok) throw new Response("misaka-sso 暂时不可用", { status: 502 });
  const value = await readJson(response);
  if (!isRecord(value) || value.issuer !== ssoIssuer) {
    throw new Response("misaka-sso Discovery 配置无效", { status: 502 });
  }
  const authorizationEndpoint = httpsEndpoint(value.authorization_endpoint);
  const tokenEndpoint = httpsEndpoint(value.token_endpoint);
  const userinfoEndpoint = httpsEndpoint(value.userinfo_endpoint);
  const jwksUri = httpsEndpoint(value.jwks_uri);
  if (!authorizationEndpoint || !tokenEndpoint || !userinfoEndpoint || !jwksUri) {
    throw new Response("misaka-sso Discovery 配置无效", { status: 502 });
  }
  return {
    issuer: ssoIssuer,
    authorization_endpoint: authorizationEndpoint,
    token_endpoint: tokenEndpoint,
    userinfo_endpoint: userinfoEndpoint,
    jwks_uri: jwksUri,
  };
}

export async function beginSsoLogin(request: Request, env: AppEnvironment) {
  const clientId = env.SSO_CLIENT_ID?.trim();
  if (!clientId || !env.SSO_ALLOWED_SUBJECT?.trim()) {
    throw new Response("misaka-sso 尚未配置", { status: 503 });
  }
  const configuration = await getSsoConfiguration();
  const loginToken = randomToken();
  const state = randomToken(24);
  const nonce = randomToken(24);
  const codeVerifier = randomToken(48);
  const expiresAt = new Date(Date.now() + ssoLoginLifetimeSeconds * 1000).toISOString();

  await env.DB.prepare("DELETE FROM admin_login_attempts WHERE julianday(expires_at) <= julianday(CURRENT_TIMESTAMP)").run();
  await env.DB.prepare(
    `INSERT INTO admin_login_attempts
      (id, token_hash, state_hash, nonce, code_verifier, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      await hashToken(loginToken),
      await hashToken(state),
      nonce,
      codeVerifier,
      expiresAt,
    )
    .run();

  const authorizeUrl = new URL(configuration.authorization_endpoint);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", ssoCallbackUrl(request, env));
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("nonce", nonce);
  authorizeUrl.searchParams.set("code_challenge", await pkceChallenge(codeVerifier));
  authorizeUrl.searchParams.set("code_challenge_method", "S256");

  return redirect(authorizeUrl.toString(), {
    headers: {
      "Set-Cookie": createCookie(ssoLoginCookieName, loginToken, {
        maxAge: ssoLoginLifetimeSeconds,
        secure: isSecureRequest(request, env),
      }),
      "Cache-Control": "private, no-store",
    },
  });
}

async function exchangeSsoCode(
  request: Request,
  env: AppEnvironment,
  configuration: SsoConfiguration,
  code: string,
  codeVerifier: string,
) {
  const clientId = env.SSO_CLIENT_ID?.trim();
  if (!clientId) throw new Response("misaka-sso 尚未配置", { status: 503 });
  let response: Response;
  try {
    response = await fetch(configuration.token_endpoint, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: ssoCallbackUrl(request, env),
        client_id: clientId,
        code_verifier: codeVerifier,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Response("misaka-sso 换码请求失败", { status: 502 });
  }
  if (!response.ok) {
    const status = response.status === 400 || response.status === 401 ? 401 : 502;
    throw new Response("SSO 授权码无效、已过期或已使用", { status });
  }
  const value = await readJson(response);
  if (!isRecord(value)) throw new Response("misaka-sso 换码响应无效", { status: 502 });
  const idToken = nonEmptyString(value.id_token);
  const accessToken = nonEmptyString(value.access_token);
  if (
    !idToken || !accessToken || typeof value.token_type !== "string"
    || value.token_type.toLowerCase() !== "bearer"
  ) {
    throw new Response("misaka-sso 换码响应无效", { status: 502 });
  }
  return { idToken, accessToken };
}

async function fetchSigningKeys(url: string) {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Response("无法读取 misaka-sso 签名密钥", { status: 502 });
  }
  if (!response.ok) throw new Response("无法读取 misaka-sso 签名密钥", { status: 502 });
  const value = await readJson(response);
  if (!isRecord(value) || !Array.isArray(value.keys)) {
    throw new Response("misaka-sso JWKS 响应无效", { status: 502 });
  }
  return value.keys.filter(isRecord);
}

async function verifySsoIdToken(idToken: string, clientId: string, expectedNonce: string, jwksUri: string) {
  try {
    const segments = idToken.split(".");
    if (segments.length !== 3) throw new Error("Invalid JWT");
    const [encodedHeader, encodedPayload, encodedSignature] = segments;
    if (!encodedHeader || !encodedPayload || !encodedSignature) throw new Error("Invalid JWT");
    const header = decodeJsonSegment(encodedHeader);
    if (header.alg !== "RS256") throw new Error("Unexpected JWT algorithm");
    if (header.kid !== undefined && typeof header.kid !== "string") throw new Error("Invalid JWT key ID");

    const keys = await fetchSigningKeys(jwksUri);
    const candidates = keys.filter((key) => {
      if (key.kty !== "RSA" || (header.kid !== undefined && key.kid !== header.kid)) return false;
      if (key.use !== undefined && key.use !== "sig") return false;
      if (key.alg !== undefined && key.alg !== "RS256") return false;
      return key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify"));
    });
    if (candidates.length !== 1) throw new Error("JWT signing key is missing or ambiguous");
    const jwk = candidates[0];
    const n = nonEmptyString(jwk?.n);
    const e = nonEmptyString(jwk?.e);
    if (!n || !e) throw new Error("Invalid RSA key");
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n, e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signatureValid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      decodeBase64Url(encodedSignature),
      new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
    );
    if (!signatureValid) throw new Error("Invalid JWT signature");

    const claims = decodeJsonSegment(encodedPayload);
    const audience = claims.aud;
    const audienceValid = typeof audience === "string"
      ? audience === clientId
      : Array.isArray(audience) && audience.every((item) => typeof item === "string") && audience.includes(clientId);
    if (claims.iss !== ssoIssuer || !audienceValid) throw new Error("Invalid JWT issuer or audience");
    if (claims.azp !== undefined && claims.azp !== clientId) throw new Error("Invalid authorized party");
    if (Array.isArray(audience) && audience.length > 1 && claims.azp !== clientId) {
      throw new Error("Missing authorized party");
    }
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) throw new Error("Missing JWT expiry");
    if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) throw new Error("Missing JWT issue time");
    const now = Math.floor(Date.now() / 1000);
    if (claims.exp <= now || claims.exp <= claims.iat || claims.iat > now + 60) {
      throw new Error("Invalid JWT validity period");
    }
    if (claims.nonce !== expectedNonce) throw new Error("Invalid JWT nonce");
    const subject = nonEmptyString(claims.sub);
    if (!subject) throw new Error("Missing JWT subject");
    return subject;
  } catch (error) {
    if (error instanceof Response) throw error;
    throw new Response("ID Token 验证失败", { status: 401 });
  }
}

async function readSsoIdentity(configuration: SsoConfiguration, accessToken: string, expectedSubject: string): Promise<SsoIdentity> {
  let response: Response;
  try {
    response = await fetch(configuration.userinfo_endpoint, {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Response("无法读取 misaka-sso 用户资料", { status: 502 });
  }
  if (!response.ok) throw new Response("无法读取 misaka-sso 用户资料", { status: 502 });
  const value = await readJson(response);
  if (!isRecord(value) || value.sub !== expectedSubject) {
    throw new Response("UserInfo 用户标识与 ID Token 不一致", { status: 401 });
  }
  const subject = nonEmptyString(value.sub);
  if (!subject) throw new Response("UserInfo 缺少用户标识", { status: 401 });
  const displayName = nonEmptyString(value.name)
    ?? nonEmptyString(value.preferred_username)
    ?? nonEmptyString(value.nickname)
    ?? subject;
  return { subject, displayName };
}

export async function finishSsoLogin(request: Request, env: AppEnvironment) {
  const clientId = env.SSO_CLIENT_ID?.trim();
  const allowedSubject = env.SSO_ALLOWED_SUBJECT?.trim();
  if (!clientId || !allowedSubject) throw new Response("misaka-sso 尚未配置", { status: 503 });

  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const issuer = url.searchParams.get("iss");
  const loginToken = parseCookies(request).get(ssoLoginCookieName);
  if (!state || issuer !== ssoIssuer || !loginToken) {
    throw new Response("登录状态已失效，请重新登录", { status: 400 });
  }

  const attempt = await env.DB.prepare(
    `DELETE FROM admin_login_attempts
     WHERE token_hash = ? AND state_hash = ?
       AND julianday(expires_at) > julianday(CURRENT_TIMESTAMP)
     RETURNING nonce, code_verifier`,
  )
    .bind(await hashToken(loginToken), await hashToken(state))
    .first<SsoLoginAttempt>();
  if (!attempt) throw new Response("登录状态已失效，请重新登录", { status: 400 });
  if (url.searchParams.has("error")) {
    throw new Response("misaka-sso 登录未完成，请重试", { status: 401 });
  }
  const code = url.searchParams.get("code");
  if (!code) throw new Response("SSO 回调缺少授权码", { status: 400 });

  const configuration = await getSsoConfiguration();
  const tokens = await exchangeSsoCode(request, env, configuration, code, attempt.code_verifier);
  const subject = await verifySsoIdToken(tokens.idToken, clientId, attempt.nonce, configuration.jwks_uri);
  if (subject !== allowedSubject) throw new Response("该 SSO 账户没有管理权限", { status: 403 });
  const identity = await readSsoIdentity(configuration, tokens.accessToken, subject);

  const token = randomToken();
  const tokenHash = await hashToken(token);
  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + sessionLifetimeSeconds * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO admin_sessions
      (id, token_hash, github_user_id, github_login, issuer, subject, display_name, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      sessionId,
      tokenHash,
      identity.subject,
      identity.displayName,
      ssoIssuer,
      identity.subject,
      identity.displayName,
      expiresAt,
    )
    .run();

  return redirect("/admin", {
    headers: [
      [
        "Set-Cookie",
        createCookie(sessionCookieName, token, {
          maxAge: sessionLifetimeSeconds,
          secure: isSecureRequest(request, env),
        }),
      ],
      ["Set-Cookie", createCookie(ssoLoginCookieName, "", { maxAge: 0, secure: isSecureRequest(request, env) })],
      ["Cache-Control", "private, no-store"],
    ],
  });
}

export function beginGitHubLogin(request: Request, env: AppEnvironment) {
  if (!getLoginProviderConfiguration(env).githubConfigured) {
    throw new Response("GitHub OAuth 尚未配置", { status: 503 });
  }
  const state = randomToken(24);
  const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
  authorizeUrl.searchParams.set("client_id", env.GITHUB_OAUTH_CLIENT_ID?.trim() ?? "");
  authorizeUrl.searchParams.set("redirect_uri", githubCallbackUrl(request, env));
  authorizeUrl.searchParams.set("scope", "read:user");
  authorizeUrl.searchParams.set("state", state);
  return redirect(authorizeUrl.toString(), {
    headers: {
      "Set-Cookie": createCookie(githubStateCookieName, state, {
        maxAge: 600,
        secure: isSecureRequest(request, env),
      }),
      "Cache-Control": "private, no-store",
    },
  });
}

async function exchangeGitHubCode(request: Request, env: AppEnvironment, code: string): Promise<GitHubUser> {
  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_OAUTH_CLIENT_ID?.trim(),
      client_secret: env.GITHUB_OAUTH_CLIENT_SECRET?.trim(),
      code,
      redirect_uri: githubCallbackUrl(request, env),
    }),
  });
  if (!tokenResponse.ok) throw new Response("GitHub 登录暂时不可用", { status: 502 });
  const tokenData = await readJson(tokenResponse);
  if (!isRecord(tokenData) || !nonEmptyString(tokenData.access_token)) {
    throw new Response("GitHub 授权失败", { status: 401 });
  }

  const userResponse = await fetch("https://api.github.com/user", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${tokenData.access_token}`,
      "User-Agent": "misaka-blog-worker",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!userResponse.ok) throw new Response("无法读取 GitHub 账户", { status: 502 });
  const value = await readJson(userResponse);
  const login = isRecord(value) ? nonEmptyString(value.login) : undefined;
  if (!isRecord(value) || typeof value.id !== "number" || !login) {
    throw new Response("GitHub 用户资料无效", { status: 502 });
  }
  return { id: value.id, login };
}

function isAllowedGitHubUser(user: GitHubUser, env: AppEnvironment) {
  const loginMatches = user.login.toLowerCase() === env.GITHUB_ALLOWED_LOGIN?.trim().toLowerCase();
  const allowedUserId = env.GITHUB_ALLOWED_USER_ID?.trim();
  const idMatches = !allowedUserId || String(user.id) === allowedUserId;
  return loginMatches && idMatches;
}

export async function finishGitHubLogin(request: Request, env: AppEnvironment) {
  if (!getLoginProviderConfiguration(env).githubConfigured) {
    throw new Response("GitHub OAuth 尚未配置", { status: 503 });
  }
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expectedState = parseCookies(request).get(githubStateCookieName);
  if (!code || !state || !expectedState || state !== expectedState) {
    throw new Response("登录状态已失效，请重新登录", { status: 400 });
  }

  const user = await exchangeGitHubCode(request, env, code);
  if (!isAllowedGitHubUser(user, env)) {
    throw new Response("该 GitHub 账户没有管理权限", { status: 403 });
  }

  const token = randomToken();
  const tokenHash = await hashToken(token);
  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + sessionLifetimeSeconds * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO admin_sessions
      (id, token_hash, github_user_id, github_login, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(sessionId, tokenHash, String(user.id), user.login, expiresAt)
    .run();

  return redirect("/admin", {
    headers: [
      [
        "Set-Cookie",
        createCookie(sessionCookieName, token, {
          maxAge: sessionLifetimeSeconds,
          secure: isSecureRequest(request, env),
        }),
      ],
      ["Set-Cookie", createCookie(githubStateCookieName, "", { maxAge: 0, secure: isSecureRequest(request, env) })],
      ["Cache-Control", "private, no-store"],
    ],
  });
}

export async function getAdminSession(request: Request, env: AppEnvironment) {
  const token = parseCookies(request).get(sessionCookieName);
  if (!token) return null;
  const tokenHash = await hashToken(token);
  const session = await env.DB.prepare(
    `SELECT id, github_user_id, github_login, issuer, subject, display_name, expires_at
     FROM admin_sessions
     WHERE token_hash = ? AND julianday(expires_at) > julianday(CURRENT_TIMESTAMP)
     LIMIT 1`,
  )
    .bind(tokenHash)
    .first<{
      id: string;
      github_user_id: string;
      github_login: string;
      issuer: string | null;
      subject: string | null;
      display_name: string | null;
      expires_at: string;
    }>();
  if (!session) return null;

  let provider: "sso" | "github";
  let subject: string;
  let displayName: string;
  if (session.issuer === ssoIssuer) {
    if (!getLoginProviderConfiguration(env).ssoConfigured) return null;
    const allowedSubject = env.SSO_ALLOWED_SUBJECT?.trim();
    if (!allowedSubject || session.subject !== allowedSubject || !session.display_name) return null;
    provider = "sso";
    subject = session.subject;
    displayName = session.display_name;
  } else {
    if (!getLoginProviderConfiguration(env).githubConfigured) return null;
    if (session.issuer !== null || session.subject !== null || session.display_name !== null) return null;
    const allowedLogin = env.GITHUB_ALLOWED_LOGIN?.trim().toLowerCase();
    const allowedUserId = env.GITHUB_ALLOWED_USER_ID?.trim();
    const loginMatches = session.github_login.toLowerCase() === allowedLogin;
    const idMatches = !allowedUserId || session.github_user_id === allowedUserId;
    if (!loginMatches || !idMatches) return null;
    provider = "github";
    subject = `github:${session.github_user_id}`;
    displayName = session.github_login;
  }

  env.DB.prepare("UPDATE admin_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?")
    .bind(session.id)
    .run()
    .catch(() => undefined);
  return { id: session.id, provider, subject, display_name: displayName, expires_at: session.expires_at };
}

export async function requireAdmin(request: Request, env: AppEnvironment) {
  const session = await getAdminSession(request, env);
  if (!session) {
    const returnTo = new URL(request.url).pathname;
    throw redirect(`/admin/login?returnTo=${encodeURIComponent(returnTo)}`);
  }
  return session;
}

export async function logoutAdmin(request: Request, env: AppEnvironment) {
  assertSameOrigin(request, env);
  const token = parseCookies(request).get(sessionCookieName);
  if (token) {
    await env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash = ?")
      .bind(await hashToken(token))
      .run();
  }
  return redirect("/", {
    headers: {
      "Set-Cookie": createCookie(sessionCookieName, "", { maxAge: 0, secure: isSecureRequest(request, env) }),
      "Cache-Control": "private, no-store",
    },
  });
}
