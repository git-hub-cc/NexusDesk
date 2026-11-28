import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { moduleUrl } from "./helpers/loadSource.mjs";

const { powershellCommand } = await import(moduleUrl("utils/networkInspection.ts"));

test("commands preserve working directories and reject dynamic or unsupported tools", () => {
  const command = powershellCommand("functions.exec", 'text(await tools.exec_command({cmd: "Get-Location", workdir: "C:/a\'b"}));');
  assert.match(command, /Push-Location -LiteralPath 'C:\/a''b'/);
  assert.match(command, /finally \{ Pop-Location \}/);
  assert.equal(powershellCommand("exec", 'await tools.exec_command({cmd: variable})'), undefined);
  assert.equal(powershellCommand("exec", 'await tools.exec_command({cmd: "ok"}); await tools.unknown({});'), undefined);
  assert.equal(powershellCommand("exec", 'if (false) await tools.exec_command({cmd: "ok"});'), undefined);
  assert.equal(powershellCommand("wait", {}), undefined);
});

test("copied patch runs in PowerShell without Codex, preserves Unicode and validates before writing", { skip: process.platform !== "win32" }, () => {
  const directory = mkdtempSync(join(tmpdir(), "nexus-operation-"));
  const run = command => {
    const script = join(directory, "run.ps1");
    writeFileSync(script, '\ufeff' + command, "utf8");
    return spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { cwd: directory, encoding: "utf8" });
  };
  try {
    writeFileSync(join(directory, "old.txt"), "标题\r\n旧值\r\n", "utf8");
    const patch = "*** Begin Patch\n*** Add File: 新目录/a.txt\n+你好 '$()'\n*** Update File: old.txt\n*** Move to: moved.txt\n@@ 标题\n-旧值\n+新值\n*** End Patch";
    const command = powershellCommand("functions.exec", `text(await tools.apply_patch(${JSON.stringify(patch)}));`);
    assert.ok(command);
    const result = run(command);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(directory, "新目录/a.txt"), "utf8"), "你好 '$()'\n");
    assert.equal(readFileSync(join(directory, "moved.txt"), "utf8"), "标题\r\n新值\r\n");
    assert.equal(existsSync(join(directory, "old.txt")), false);
    const invalid = "*** Begin Patch\n*** Add File: untouched.txt\n+hello\n*** Update File: moved.txt\n@@\n-missing\n+new\n*** End Patch";
    assert.notEqual(run(powershellCommand("apply_patch", invalid)).status, 0);
    assert.equal(existsSync(join(directory, "untouched.txt")), false);
    assert.equal(run(powershellCommand("apply_patch", "*** Begin Patch\n*** Delete File: moved.txt\n*** End Patch")).status, 0);
    assert.equal(existsSync(join(directory, "moved.txt")), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
