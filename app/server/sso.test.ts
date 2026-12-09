import { afterEach, describe, expect, it, vi } from "vitest";
import { beginSsoLogin, finishSsoLogin } from "./auth.server";

const ssoIssuer = "https://sso.misaka.ren";
const discovery = {
  issuer: ssoIssuer,
  authorization_endpoint: `${ssoIssuer}/authorize`,
  token_endpoint: `${ssoIssuer}/token`,
  userinfo_endpoint: `${ssoIssuer}/userinfo`,
  jwks_uri: `${ssoIssuer}/jwks.json`,
};

interface LoginAttempt {
  tokenHash: string;
  stateHash: string;
  nonce: string;
  codeVerifier: string;
  expiresAt: string;
}

function createFakeDatabase() {
  let attempt: LoginAttempt | undefined;
  const sessionRows: unknown[][] = [];
  const statements: { sql: string; bindings: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      const record = { sql, bindings: [] as unknown[] };
      statements.push(record);
      const statement = {
        bind(...bindings: unknown[]) {
          record.bindings = bindings;
          return statement;
        },
        async run() {
          if (sql.includes("INSERT INTO admin_login_attempts")) {
            const [, tokenHash, stateHash, nonce, codeVerifier, expiresAt] = record.bindings;
            if (
              typeof tokenHash !== "string" || typeof stateHash !== "string"
              || typeof nonce !== "string" || typeof codeVerifier !== "string" || typeof expiresAt !== "string"
            ) {
              throw new Error("Invalid login attempt fixture");
            }
            attempt = { tokenHash, stateHash, nonce, codeVerifier, expiresAt };
          }
          if (sql.includes("INSERT INTO admin_sessions")) sessionRows.push(record.bindings);
          return { success: true };
        },
        async first<T>() {
          if (
            sql.includes("DELETE FROM admin_login_attempts") && attempt
            && record.bindings[0] === attempt.tokenHash && record.bindings[1] === attempt.stateHash
            && Date.parse(attempt.expiresAt) > Date.now()
          ) {
            const current = attempt;
            attempt = undefined;
            return { nonce: current.nonce, code_verifier: current.codeVerifier } as unknown as T;
          }
          return null;
        },
      };
      return statement;
    },
  };
  return {
    db: db as unknown as D1Database,
    sessionRows,
    statements,
    hasLoginAttempt: () => attempt !== undefined,
    expireLoginAttempt: () => {
      if (attempt) attempt = { ...attempt, expiresAt: new Date(0).toISOString() };
    },
  };
}

function createEnvironment(database: D1Database): CloudflareEnvironment {
  return {
    DB: database,
    SSO_CLIENT_ID: "blog-client",
    SSO_ALLOWED_SUBJECT: "user-123",
    PUBLIC_SITE_URL: "https://blog.example.com",
    SESSION_SECRET: "test-session-secret-that-is-long-enough",
  };
}

async function startLogin(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>, database: ReturnType<typeof createFakeDatabase>) {
  fetchMock.mockResolvedValueOnce(Response.json(discovery));
  const env = createEnvironment(database.db);
  const response = await beginSsoLogin(
    new Request("https://misaka-blog.example.workers.dev/auth/sso"),
    env,
  );
  const location = response.headers.get("Location");
  const setCookie = response.headers.get("Set-Cookie");
  if (!location || !setCookie) throw new Error("Login did not redirect with a cookie");
  const authorizeUrl = new URL(location);
  const state = authorizeUrl.searchParams.get("state");
  const nonce = authorizeUrl.searchParams.get("nonce");
  const cookie = setCookie.split(";")[0];
  if (!state || !nonce || !cookie) throw new Error("Login fixture is incomplete");
  return { response, authorizeUrl, cookie, state, nonce, env };
}

function callbackRequest(state: string, cookie: string, parameters: Record<string, string> = {}) {
  const url = new URL("https://blog.example.com/auth/sso/callback");
  const values = { code: "authorization-code", state, iss: ssoIssuer, ...parameters };
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  return new Request(url, { headers: { Cookie: cookie } });
}

async function rejectedResponse(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  throw new Error("Expected a rejected Response");
}

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function createSigningContext() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicJwk: { ...publicJwk, kid: "sso-key", use: "sig" },
  };
}

async function createIdToken(privateKey: CryptoKey, claims: Record<string, unknown>) {
  const encode = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const encodedHeader = encode({ alg: "RS256", kid: "sso-key", typ: "JWT" });
  const encodedPayload = encode(claims);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

function tokenClaims(nonce: string, subject = "user-123") {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ssoIssuer,
    sub: subject,
    aud: "blog-client",
    exp: now + 300,
    iat: now - 1,
    nonce,
  };
}

function queueTokenAndJwks(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>, idToken: string, publicJwk: JsonWebKey) {
  fetchMock
    .mockResolvedValueOnce(Response.json(discovery))
    .mockResolvedValueOnce(Response.json({ id_token: idToken, access_token: "access-token", token_type: "Bearer" }))
    .mockResolvedValueOnce(Response.json({ keys: [publicJwk] }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("misaka-sso 登录", () => {
  it("发起授权码登录并将 PKCE 密钥材料保存在服务端", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const login = await startLogin(fetchMock, database);
    const { authorizeUrl, response, state, nonce } = login;

    expect(response.status).toBe(302);
    expect(authorizeUrl.origin).toBe(ssoIssuer);
    expect(authorizeUrl.pathname).toBe("/authorize");
    expect(authorizeUrl.searchParams.get("response_type")).toBe("code");
    expect(authorizeUrl.searchParams.get("client_id")).toBe("blog-client");
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe("https://blog.example.com/auth/sso/callback");
    expect(authorizeUrl.searchParams.get("scope")).toBe("openid profile email");
    expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const insert = database.statements.find((statement) => statement.sql.includes("INSERT INTO admin_login_attempts"));
    const verifier = insert?.bindings[4];
    if (typeof verifier !== "string") throw new Error("Missing PKCE verifier");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(authorizeUrl.searchParams.get("code_challenge")).toBe(base64Url(new Uint8Array(digest)));
    expect(insert?.bindings).not.toContain(state);
    expect(response.headers.get("Set-Cookie")).toContain("HttpOnly");
    expect(response.headers.get("Set-Cookie")).toContain("SameSite=Lax");
    expect(response.headers.get("Set-Cookie")).toContain("Secure");
    expect(response.headers.get("Set-Cookie")).not.toContain(nonce);
    expect(response.headers.get("Set-Cookie")).not.toContain(verifier);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("验签、读取 UserInfo、建立会话并阻止重复回调", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const signing = await createSigningContext();
    const login = await startLogin(fetchMock, database);
    const idToken = await createIdToken(signing.privateKey, tokenClaims(login.nonce));
    queueTokenAndJwks(fetchMock, idToken, signing.publicJwk);
    fetchMock.mockResolvedValueOnce(Response.json({ sub: "user-123", name: "Misaka" }));

    const request = callbackRequest(login.state, login.cookie);
    const response = await finishSsoLogin(request, login.env);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/admin");
    expect(response.headers.get("Set-Cookie")).toContain("misaka_session=");
    expect(response.headers.get("Set-Cookie")).toContain("misaka_sso_login=");
    expect(database.sessionRows).toHaveLength(1);
    expect(database.sessionRows[0]?.slice(2, 7)).toEqual([
      "user-123",
      "Misaka",
      ssoIssuer,
      "user-123",
      "Misaka",
    ]);

    const tokenCall = fetchMock.mock.calls.find(([input]) => String(input) === discovery.token_endpoint);
    const tokenInit = tokenCall?.[1];
    if (!tokenInit?.body || !(tokenInit.body instanceof URLSearchParams)) throw new Error("Missing token request");
    expect(tokenInit.method).toBe("POST");
    expect(tokenInit.body.get("grant_type")).toBe("authorization_code");
    expect(tokenInit.body.get("code")).toBe("authorization-code");
    expect(tokenInit.body.get("redirect_uri")).toBe("https://blog.example.com/auth/sso/callback");
    expect(tokenInit.body.get("client_id")).toBe("blog-client");
    expect(tokenInit.body.has("code_verifier")).toBe(true);
    expect(tokenInit.body.has("client_secret")).toBe(false);
    expect(new Headers(tokenInit.headers).has("Authorization")).toBe(false);

    const userinfoCall = fetchMock.mock.calls.find(([input]) => String(input) === discovery.userinfo_endpoint);
    expect(new Headers(userinfoCall?.[1]?.headers).get("Authorization")).toBe("Bearer access-token");
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);

    const replay = await rejectedResponse(finishSsoLogin(request, login.env));
    expect(replay.status).toBe(400);
    expect(database.sessionRows).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("拒绝 state 不匹配的回调且不消耗原登录记录", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const login = await startLogin(fetchMock, database);
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest("wrong-state", login.cookie),
      login.env,
    ));
    expect(response.status).toBe(400);
    expect(database.hasLoginAttempt()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("拒绝回调 iss 与配置不一致", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const login = await startLogin(fetchMock, database);
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie, { iss: "https://attacker.example" }),
      login.env,
    ));
    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("拒绝 nonce 不匹配的 ID Token", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const signing = await createSigningContext();
    const login = await startLogin(fetchMock, database);
    const idToken = await createIdToken(signing.privateKey, tokenClaims("wrong-nonce"));
    queueTokenAndJwks(fetchMock, idToken, signing.publicJwk);
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie),
      login.env,
    ));
    expect(response.status).toBe(401);
    expect(database.sessionRows).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("拒绝签名不匹配的 ID Token", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const signing = await createSigningContext();
    const unrelatedKey = await createSigningContext();
    const login = await startLogin(fetchMock, database);
    const idToken = await createIdToken(signing.privateKey, tokenClaims(login.nonce));
    queueTokenAndJwks(fetchMock, idToken, unrelatedKey.publicJwk);
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie),
      login.env,
    ));
    expect(response.status).toBe(401);
    expect(database.sessionRows).toHaveLength(0);
  });

  it.each([
    { label: "issuer", override: { iss: "https://attacker.example" } },
    { label: "audience", override: { aud: "another-client" } },
    { label: "exp", override: { exp: 1 } },
    { label: "iat", override: { iat: 4_000_000_000, exp: 4_000_001_000 } },
  ])("拒绝 $label 无效的 ID Token", async ({ override }) => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const signing = await createSigningContext();
    const login = await startLogin(fetchMock, database);
    const idToken = await createIdToken(signing.privateKey, { ...tokenClaims(login.nonce), ...override });
    queueTokenAndJwks(fetchMock, idToken, signing.publicJwk);
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie),
      login.env,
    ));
    expect(response.status).toBe(401);
    expect(database.sessionRows).toHaveLength(0);
  });

  it("拒绝过期的登录记录且不发起换码", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const login = await startLogin(fetchMock, database);
    database.expireLoginAttempt();
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie),
      login.env,
    ));
    expect(response.status).toBe(400);
    expect(database.sessionRows).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("拒绝不在允许列表中的稳定用户标识", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const signing = await createSigningContext();
    const login = await startLogin(fetchMock, database);
    const idToken = await createIdToken(signing.privateKey, tokenClaims(login.nonce, "another-user"));
    queueTokenAndJwks(fetchMock, idToken, signing.publicJwk);
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie),
      login.env,
    ));
    expect(response.status).toBe(403);
    expect(database.sessionRows).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("拒绝 UserInfo 与 ID Token 的 sub 不一致", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const signing = await createSigningContext();
    const login = await startLogin(fetchMock, database);
    const idToken = await createIdToken(signing.privateKey, tokenClaims(login.nonce));
    queueTokenAndJwks(fetchMock, idToken, signing.publicJwk);
    fetchMock.mockResolvedValueOnce(Response.json({ sub: "another-user" }));
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie),
      login.env,
    ));
    expect(response.status).toBe(401);
    expect(database.sessionRows).toHaveLength(0);
  });

  it("处理 SSO 错误回调且不再发起换码", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const login = await startLogin(fetchMock, database);
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie, { code: "", error: "access_denied" }),
      login.env,
    ));
    expect(response.status).toBe(401);
    expect(database.hasLoginAttempt()).toBe(false);
    expect(database.sessionRows).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("将过期或已使用的授权码响应转换为登录失败", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const login = await startLogin(fetchMock, database);
    fetchMock
      .mockResolvedValueOnce(Response.json(discovery))
      .mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    const response = await rejectedResponse(finishSsoLogin(
      callbackRequest(login.state, login.cookie),
      login.env,
    ));
    expect(response.status).toBe(401);
    expect(database.sessionRows).toHaveLength(0);
  });

  it("在 Workerd 中使用 manual 并拒绝 Discovery 重定向", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { Location: "https://attacker.example/discovery" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const response = await rejectedResponse(beginSsoLogin(
      new Request("https://blog.example.com/auth/sso"),
      createEnvironment(database.db),
    ));
    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect(database.hasLoginAttempt()).toBe(false);
  });

  it("拒绝 issuer 不匹配的 Discovery 响应", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      ...discovery,
      issuer: "https://attacker.example",
    }));
    vi.stubGlobal("fetch", fetchMock);
    const database = createFakeDatabase();
    const response = await rejectedResponse(beginSsoLogin(
      new Request("https://blog.example.com/auth/sso"),
      createEnvironment(database.db),
    ));
    expect(response.status).toBe(502);
    expect(database.hasLoginAttempt()).toBe(false);
  });
});
