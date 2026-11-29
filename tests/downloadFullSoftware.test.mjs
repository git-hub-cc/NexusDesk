import assert from "node:assert/strict";
import test from "node:test";
import { selectInstaller } from "../scripts/download-full-software.mjs";

const installer = { InstallerUrl: "https://example.com/package", InstallerSha256: "a".repeat(64) };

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
