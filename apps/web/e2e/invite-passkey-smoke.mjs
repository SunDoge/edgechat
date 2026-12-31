// Run against a local preview configured for open or invite registration and a test operator token.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = new URL(process.env.EDGECHAT_WEB_URL ?? "http://localhost:8787");
assert.ok(["localhost", "127.0.0.1"].includes(origin.hostname));
const token = process.env.EDGECHAT_OPERATOR_TOKEN;
assert.ok(token, "Set the local test operator token");
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await page.goto(origin.href);
  const config = await (await page.request.get(new URL("/api/v1/health", origin).href)).json();
  if (config.registration === "invite") {
    const seed = await page.request.post(new URL("/api/v1/operator/invites", origin).href, {
      headers: { authorization: `Bearer ${token}` }, data: { max_uses: 1, expires_at: Date.now() + 60_000 },
    });
    assert.equal(seed.status(), 201);
    await page.getByLabel("邀请链接或邀请码").fill((await seed.json()).code);
  }
  await page.getByLabel("显示名称").fill("邀请管理员");
  await page.getByRole("button", { name: "创建账户" }).click();
  const identity = page.locator('aside footer p[title^="@"]');
  await identity.waitFor();
  const userId = await identity.getAttribute("title");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "添加账户通行密钥" }).click();
  await page.getByText(/账户通行密钥已添加/).waitFor();
  const credentialIds = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.map(key => key.credentialId);
  const original = await credentialIds();
  assert.equal(original.length, 1);
  await page.getByRole("button", { name: "创建邀请" }).click();
  const issue = page.getByRole("button", { name: "用通行密钥生成邀请" });
  await issue.click();
  await page.getByText("请先用管理员令牌授权一把登录通行密钥。").waitFor();
  await page.getByLabel("管理员令牌").waitFor();
  const enroll = page.getByRole("button", { name: "授权现有登录通行密钥" });
  await page.getByLabel("管理员令牌").fill("invalid");
  await enroll.click();
  await page.getByText("授权失败，请检查凭证后重试。").waitFor();
  await page.getByLabel("管理员令牌").fill(token);
  await enroll.click();
  await page.getByText("这把登录通行密钥已获准创建邀请").waitFor();
  assert.deepEqual(await credentialIds(), original);
  const signedRequest = page.waitForRequest(req => req.url().endsWith("/invite-passkey/issue"));
  await issue.click();
  await page.getByRole("button", { name: "复制注册链接" }).waitFor();
  if (config.registration === "invite") {
    const link = await page.locator("#registration-invite-form p.select-all").innerText();
    await page.getByRole("button", { name: "收起", exact: true }).click();
    await page.getByRole("button", { name: "查看邀请" }).click();
    assert.equal(await page.locator("#registration-invite-form p.select-all").innerText(), link);
    const guest = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await guest.goto(origin.href);
    await guest.getByLabel("显示名称").fill("受邀朋友");
    const field = guest.getByLabel("邀请链接或邀请码");
    await field.fill(link.replace(origin.origin, "https://other.example"));
    await guest.getByRole("button", { name: "创建账户" }).click();
    await guest.getByRole("alert").filter({ hasText: "另一个服务器" }).waitFor();
    await field.fill(link);
    await guest.getByRole("button", { name: "创建账户" }).click();
    await guest.locator('aside footer p[title^="@"]').waitFor();
    await guest.close();
  }
  const request = await signedRequest;
  const headers = await request.allHeaders();
  assert.equal(headers["x-edgechat-operator"], undefined);
  const replay = await page.request.post(request.url(), { headers, data: request.postData() });
  assert.equal(replay.status(), 403);
  await page.getByRole("button", { name: "关闭设置" }).click();
  await page.getByRole("button", { name: "新建对话" }).click();
  await page.getByRole("button", { name: "邀请朋友" }).click();
  await page.getByRole("button", { name: /允许注册并聊天/ }).click();
  const chatLink = await page.getByText(/\/#join=/).innerText();
  const code = await page.locator("dialog strong, [role=dialog] strong").innerText();
  await page.context().setOffline(true);
  const friend = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await friend.goto(chatLink);
  await friend.getByText("邀请管理员", { exact: true }).waitFor();
  await friend.getByRole("button", { name: "关闭", exact: true }).click();
  await friend.getByRole("button", { name: "输入对接码" }).click();
  assert.match(code, /^[0-9]{4} [0-9]{4}$/);
  const digits = code.replace(" ", "");
  const field = friend.locator("#chat-code");
  assert.equal(await field.getAttribute("inputmode"), "numeric");
  await field.evaluate((input, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, digits === "00000000" ? "1111 1111" : "0000 0000");
  await friend.getByRole("button", { name: "重新输入对接码" }).click();
  await field.pressSequentially(digits);
  await friend.getByLabel("你的昵称").fill("手机朋友");
  await friend.route("**/chat-invites/redeem", route => route.abort(), { times: 1 });
  await friend.getByRole("button", { name: "开始聊天" }).click();
  await friend.getByRole("alert").filter({ hasText: /未能完成/ }).waitFor();
  await friend.reload();
  await friend.getByRole("button", { name: "继续聊天" }).click();
  const message = "测试离线邀请 " + Date.now();
  await friend.getByLabel("消息输入").fill(message);
  assert.equal(new URL(friend.url()).hash, "");
  await friend.getByRole("button", { name: "发送", exact: true }).click();
  await page.context().setOffline(false);
  await page.reload();
  await page.getByText("手机朋友", { exact: true }).first().click();
  await page.getByText(message, { exact: true }).last().waitFor();
  await page.getByLabel("消息输入").waitFor();
  await page.getByRole("button", { name: "新建对话" }).click();
  await page.getByRole("button", { name: "邀请朋友" }).click();
  await page.getByRole("button", { name: "仅邀请已有账户" }).click();
  const again = await page.getByText(/\/#join=/).innerText();
  await friend.goto(again);
  const redemption = friend.waitForResponse(response => response.url().endsWith("/chat-invites/redeem"));
  await friend.getByRole("button", { name: "开始聊天" }).click();
  assert.ok((await (await redemption).json()).room_id);
  await friend.getByText(message, { exact: true }).last().waitFor();
  await friend.close();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  console.log("Offline chat invitation, short code, interrupted signup and MLS delivery passed");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "创建邀请" }).click();
  const revoke = await page.request.delete(new URL("/api/v1/operator/invite-passkeys", origin).href,
    { headers: { authorization: `Bearer ${token}` }, data: { user_id: userId } });
  assert.ok(revoke.ok());

  await issue.click();
  await page.getByText("请先用管理员令牌授权一把登录通行密钥。").waitFor();
  console.log("Invitation enrollment, issuance, replay rejection and revocation passed");
} finally { await browser.close(); }
