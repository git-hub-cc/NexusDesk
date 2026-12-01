import assert from "node:assert/strict";
import test from "node:test";
import { request, selectInstaller } from "../scripts/download-full-software.mjs";

const installer = { InstallerUrl: "https://example.com/package", InstallerSha256: "a".repeat(64) };

test("清单 API 使用令牌和原始内容格式，429 按 Retry-After 等待", async t => {
  const waits = [];
  const calls = [];
  const previousToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "test-token";
  t.mock.method(globalThis, "setTimeout", (callback, delay) => { waits.push(delay); callback(); });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options });
    return calls.length === 1
      ? new Response("limited", { status: 429, headers: { "retry-after": "5" } })
      : new Response("PackageVersion: 1.0");
  });
  try {
    const url = "https://api.github.com/repos/microsoft/winget-pkgs/contents/manifest.yaml?ref=commit";
    const response = await request(url, false, "application/vnd.github.raw+json");
    assert.equal(await response.text(), "PackageVersion: 1.0");
    assert.deepEqual(waits, [5000]);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.url, url);
      assert.equal(call.headers.Authorization, "Bearer test-token");
      assert.equal(call.headers.Accept, "application/vnd.github.raw+json");
    }
  } finally {
    if (previousToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previousToken;
  }
});

test("临时错误指数退避且最多尝试三次，404 立即失败", async t => {
  const waits = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => { waits.push(delay); callback(); });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
  await assert.rejects(request("https://example.com/package"), /HTTP 503/);
  assert.equal(fetchMock.mock.callCount(), 3);
  assert.deepEqual(waits, [1000, 2000]);
  fetchMock.mock.mockImplementation(async () => new Response("missing", { status: 404 }));
  await assert.rejects(request("https://example.com/package"), /HTTP 404/);
  assert.equal(fetchMock.mock.callCount(), 4);
  assert.deepEqual(waits, [1000, 2000]);
});

test("软件解析继承顶层类型，并选择 x64 而非第一个 ARM 安装包", () => {
  const selected = selectInstaller({ InstallerType: "zip", Installers: [
    { ...installer, Architecture: "arm64" },
    { ...installer, Architecture: "x64" },
  ] }, "zip");
  assert.equal(selected.Architecture, "x64");
});

test("软件解析支持安装包级类型和 neutral，拒绝错误格式或缺失校验值", () => {
  const manifest = { Installers: [{ ...installer, Architecture: "neutral", InstallerType: "portable" }] };
  assert.equal(selectInstaller(manifest, "portable").Architecture, "neutral");
  assert.throws(() => selectInstaller(manifest, "zip"));
  assert.throws(() => selectInstaller({ Installers: [{ ...installer, Architecture: "x64", InstallerType: "zip", InstallerSha256: "" }] }, "zip"));
});
