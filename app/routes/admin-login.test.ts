import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import AdminLogin from "./admin-login";

vi.mock("~/server/env.server", () => ({ getEnvironment: vi.fn() }));

function renderLogin(ssoConfigured: boolean, githubConfigured: boolean) {
  const props = {
    loaderData: { ssoConfigured, githubConfigured, siteTitle: "MISAKA.LOG" },
  } as unknown as ComponentProps<typeof AdminLogin>;
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(AdminLogin, props)));
}

describe("后台登录入口", () => {
  it("两者均未配置时不显示登录链接", () => {
    const html = renderLogin(false, false);
    expect(html).not.toContain('href="/auth/sso"');
    expect(html).not.toContain('href="/auth/github"');
    expect(html).toContain("尚未配置登录方式");
  });

  it("只配置 SSO 时仅显示 SSO 入口", () => {
    const html = renderLogin(true, false);
    expect(html).toContain('href="/auth/sso"');
    expect(html).not.toContain('href="/auth/github"');
    expect(html).not.toContain("尚未配置登录方式");
  });

  it("只配置 GitHub 时仅显示 GitHub 入口", () => {
    const html = renderLogin(false, true);
    expect(html).not.toContain('href="/auth/sso"');
    expect(html).toContain('href="/auth/github"');
    expect(html).not.toContain("尚未配置登录方式");
  });

  it("两者均配置时显示两个入口", () => {
    const html = renderLogin(true, true);
    expect(html).toContain('href="/auth/sso"');
    expect(html).toContain('href="/auth/github"');
    expect(html.indexOf('href="/auth/sso"')).toBeLessThan(html.indexOf('href="/auth/github"'));
  });
});
