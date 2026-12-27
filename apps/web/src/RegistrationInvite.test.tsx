// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { RegistrationInvite } from "./RegistrationInvite";
import { parseRegistrationInviteHash } from "./registration-link";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("creates and copies a single-use invite and clears the operator token", async () => {
  const code = `ec_${"a".repeat(43)}`;
  const fetchInvite = vi.fn(async (_url: string, _request: RequestInit) => Response.json({ code }, { status: 201 }));
  vi.stubGlobal("fetch", fetchInvite);
  const user = userEvent.setup();

  render(<RegistrationInvite accessToken="test-session" />);
  await user.click(screen.getByRole("button", { name: "创建邀请" }));
  const token = screen.getByLabelText("管理员令牌") as HTMLInputElement;
  await user.type(token, "operator-secret");
  await user.type(screen.getByRole("textbox", { name: "备注（可选）" }), "朋友");
  const before = Date.now();
  await user.click(screen.getByRole("button", { name: "生成注册链接" }));

  expect(fetchInvite).toHaveBeenCalledWith("/api/v1/operator/invites", expect.objectContaining({
    method: "POST",
    headers: { authorization: "Bearer operator-secret", "content-type": "application/json" },
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  }));
  const body = JSON.parse(String(fetchInvite.mock.calls[0][1].body));
  expect(body).toMatchObject({ max_uses: 1, label: "朋友" });
  expect(body.expires_at).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
  expect(body.expires_at).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
  expect(token.value).toBe("");
  await user.click(await screen.findByRole("button", { name: "复制注册链接" }));
  const link = new URL(await navigator.clipboard.readText());
  expect(link.origin).toBe(location.origin);
  expect(link.search).toBe("");
  expect(parseRegistrationInviteHash(link.hash)).toBe(code);
});

it("shows an authentication error without exposing an invite link", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
  const user = userEvent.setup();
  render(<RegistrationInvite accessToken="test-session" />);
  await user.click(screen.getByRole("button", { name: "创建邀请" }));
  await user.type(screen.getByLabelText("管理员令牌"), "invalid-token");
  await user.click(screen.getByRole("button", { name: "生成注册链接" }));
  expect((await screen.findByRole("alert")).textContent).toBe("管理员令牌无效。");
  expect(screen.queryByRole("button", { name: "复制注册链接" })).toBeNull();
});

it("shares the generated link and keeps it available if the share sheet is cancelled", async () => {
  const code = `ec_${"b".repeat(43)}`;
  const share = vi.fn().mockRejectedValue(new DOMException("Dismissed", "AbortError"));
  Object.defineProperty(navigator, "share", { value: share, configurable: true });
  try {
    const issue = vi.fn(async (_url: string, _request: RequestInit) => Response.json({ code }));
    vi.stubGlobal("fetch", issue);
    const user = userEvent.setup();
    render(<RegistrationInvite accessToken="session" />);
    await user.click(screen.getByRole("button", { name: "创建邀请" }));
    await user.type(screen.getByLabelText("管理员令牌"), "test-token");
    await user.click(screen.getByRole("button", { name: "生成注册链接" }));
    await user.click(await screen.findByRole("button", { name: "分享邀请" }));
    expect(JSON.parse(String(issue.mock.calls[0][1].body))).not.toHaveProperty("label");
    expect(share).toHaveBeenCalledWith({ title: "EdgeChat 注册邀请", url: `${location.origin}/#invite=${code}` });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "复制注册链接" })).toBeTruthy();
  } finally {
    Reflect.deleteProperty(navigator, "share");
  }
});
