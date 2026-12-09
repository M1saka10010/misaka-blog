import { describe, expect, it } from "vitest";
import { getAdminSession, getLoginProviderConfiguration, resolvePublicOrigin } from "./auth.server";

describe("认证公开站点地址", () => {
  const proxiedRequest = new Request("https://misaka-blog.example.workers.dev/auth/sso");

  it("反向代理时优先使用固定公开地址", () => {
    expect(resolvePublicOrigin(proxiedRequest, "https://blog.example.com"))
      .toBe("https://blog.example.com");
  });

  it("未配置时回退到请求 Origin", () => {
    expect(resolvePublicOrigin(proxiedRequest)).toBe("https://misaka-blog.example.workers.dev");
  });

  it("拒绝带路径或账户信息的地址", async () => {
    for (const invalidUrl of [
      "https://blog.example.com/base",
      "https://user:secret@blog.example.com",
    ]) {
      let response: Response | undefined;
      try {
        resolvePublicOrigin(proxiedRequest, invalidUrl);
      } catch (error) {
        if (error instanceof Response) response = error;
      }
      expect(response?.status).toBe(503);
      await expect(response?.text()).resolves.toContain("PUBLIC_SITE_URL 必须是仅包含协议和域名的站点地址");
    }
  });
});

const sessionRow = {
  id: "session-id",
  issuer: "https://sso.misaka.ren",
  subject: "user-123",
  display_name: "Misaka",
  github_user_id: "user-123",
  github_login: "Misaka",
  expires_at: "2099-01-01T00:00:00.000Z",
};

const githubSessionRow = {
  ...sessionRow,
  github_user_id: "42",
  github_login: "octocat",
  issuer: null,
  subject: null,
  display_name: null,
};

function sessionEnvironment(
  row: unknown,
  allowedSubject = "user-123",
  allowedGitHubId = "42",
  overrides: Partial<CloudflareEnvironment> = {},
) {
  const db = {
    prepare() {
      const statement = {
        bind() { return statement; },
        async first<T>() { return row as unknown as T; },
        async run() { return { success: true }; },
      };
      return statement;
    },
  };
  return {
    DB: db as unknown as D1Database,
    SSO_CLIENT_ID: "blog-client",
    SSO_ALLOWED_SUBJECT: allowedSubject,
    GITHUB_OAUTH_CLIENT_ID: "github-client",
    GITHUB_OAUTH_CLIENT_SECRET: "github-secret",
    GITHUB_ALLOWED_LOGIN: "OctoCat",
    GITHUB_ALLOWED_USER_ID: allowedGitHubId,
    PUBLIC_SITE_URL: "https://blog.example.com",
    SESSION_SECRET: "test-session-secret-that-is-long-enough",
    ...overrides,
  };
}

const authenticatedRequest = () => new Request("https://blog.example.com/admin", {
  headers: { Cookie: "misaka_session=session-token" },
});

describe("后台会话授权", () => {
  it("接受 issuer 与允许 sub 均匹配的会话", async () => {
    const session = await getAdminSession(authenticatedRequest(), sessionEnvironment(sessionRow));
    expect(session?.subject).toBe("user-123");
    expect(session?.display_name).toBe("Misaka");
  });

  it("接受与 GitHub 白名单匹配的既有会话并忽略配置空白", async () => {
    const session = await getAdminSession(
      authenticatedRequest(),
      sessionEnvironment(githubSessionRow, "user-123", "42", {
        GITHUB_ALLOWED_LOGIN: "  OctoCat  ",
        GITHUB_ALLOWED_USER_ID: "  42  ",
      }),
    );
    expect(session?.provider).toBe("github");
    expect(session?.subject).toBe("github:42");
    expect(session?.display_name).toBe("octocat");
  });

  it("拒绝 GitHub 数字 ID 不匹配的会话", async () => {
    await expect(getAdminSession(
      authenticatedRequest(),
      sessionEnvironment(githubSessionRow, "user-123", "99"),
    )).resolves.toBeNull();
  });

  it("SSO 改为半配置后拒绝既有会话", async () => {
    await expect(getAdminSession(
      authenticatedRequest(),
      sessionEnvironment(sessionRow, "user-123", "42", { SSO_CLIENT_ID: undefined }),
    )).resolves.toBeNull();
  });

  it("GitHub 改为半配置后拒绝既有会话", async () => {
    await expect(getAdminSession(
      authenticatedRequest(),
      sessionEnvironment(githubSessionRow, "user-123", "42", { GITHUB_OAUTH_CLIENT_SECRET: undefined }),
    )).resolves.toBeNull();
  });

  it("允许 sub 变化后拒绝此前会话", async () => {
    await expect(getAdminSession(
      authenticatedRequest(),
      sessionEnvironment(sessionRow, "another-user"),
    )).resolves.toBeNull();
  });
});

describe("登录提供方配置", () => {
  const githubConfiguration = {
    GITHUB_OAUTH_CLIENT_ID: "github-client",
    GITHUB_OAUTH_CLIENT_SECRET: "github-secret",
    GITHUB_ALLOWED_LOGIN: "OctoCat",
  };
  const ssoConfiguration = {
    SSO_CLIENT_ID: "blog-client",
    SSO_ALLOWED_SUBJECT: "user-123",
  };

  it.each([
    { label: "均未配置", values: {}, sso: false, github: false },
    { label: "只配置 SSO", values: ssoConfiguration, sso: true, github: false },
    { label: "只配置 GitHub", values: githubConfiguration, sso: false, github: true },
    { label: "两者均配置", values: { ...ssoConfiguration, ...githubConfiguration }, sso: true, github: true },
    { label: "SSO 缺少 sub", values: { SSO_CLIENT_ID: "blog-client" }, sso: false, github: false },
    { label: "GitHub 缺少 Secret", values: { GITHUB_OAUTH_CLIENT_ID: "client", GITHUB_ALLOWED_LOGIN: "OctoCat" }, sso: false, github: false },
  ])("$label 时只开放完整配置的入口", ({ values, sso, github }) => {
    expect(getLoginProviderConfiguration(values as CloudflareEnvironment)).toEqual({
      ssoConfigured: sso,
      githubConfigured: github,
    });
  });
});
