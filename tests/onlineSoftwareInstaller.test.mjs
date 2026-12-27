import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../src-tauri/install-online-software.ps1", import.meta.url));
const harness = String.raw`
param([string]$Installer, [string]$Fixture, [string]$Scenario)
$ErrorActionPreference = 'Stop'
$env:TEMP = $Fixture
$env:LOCALAPPDATA = $Fixture
$env:NEXUSDESK_TEST_WINGET_CALLS = Join-Path $Fixture 'calls.txt'

function Get-AppxPackage {
    if ($Scenario -eq 'partial') { @{ InstallLocation = $Fixture } }
}

if ($Scenario -eq 'partial') {
    Add-Type -OutputAssembly (Join-Path $Fixture 'winget.exe') -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.IO;

public class MockWinGet {
    public static int Main(string[] args) {
        string id = args[Array.IndexOf(args, "--id") + 1];
        int scopeIndex = Array.IndexOf(args, "--scope");
        string scope = scopeIndex < 0 ? "" : " " + args[scopeIndex + 1];
        File.AppendAllText(Environment.GetEnvironmentVariable("NEXUSDESK_TEST_WINGET_CALLS"),
            args[0] + " " + id + scope + Environment.NewLine);
        if (args[0] == "list") {
            return id == "Git.Git" ? 0 : unchecked((int)0x8A150014);
        }
        if (id == "yt-dlp.yt-dlp") {
            Console.Error.WriteLine("Download failed");
            return 1;
        }
        return id == "TheDocumentFoundation.LibreOffice" ? unchecked((int)0x8A150109) : 0;
    }
}
'@
}

& $Installer -InstallDirectory (Join-Path $Fixture 'app') -FailureReport (Join-Path $Fixture 'failed.txt')
exit $LASTEXITCODE
`;

test("联机安装跳过已有工具，并报告失败项和重启状态", { skip: process.platform !== "win32" }, () => {
  const fixture = mkdtempSync(join(tmpdir(), "nexusdesk-online-"));
  try {
    const adb = join(fixture, "app", "software", "adb");
    mkdirSync(adb, { recursive: true });
    writeFileSync(join(adb, "adb.exe"), "");
    const script = join(fixture, "harness.ps1");
    writeFileSync(script, harness);
    const result = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", script, installer, fixture, "partial",
    ], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 3010, result.error ?? result.stderr);
    assert.equal(readFileSync(join(fixture, "failed.txt"), "utf8"), "yt-dlp.yt-dlp");
    const calls = readFileSync(join(fixture, "calls.txt"), "utf8");
    assert.doesNotMatch(calls, /Google\.PlatformTools|install Git\.Git/);
    assert.match(calls, /^install Genymobile\.scrcpy machine$/m);
    assert.match(calls, /^install yt-dlp\.FFmpeg machine$/m);
    assert.match(calls, /^install yt-dlp\.yt-dlp machine$/m);
    assert.match(calls, /^install OpenAI\.Codex machine$/m);
    assert.match(calls, /^install TheDocumentFoundation\.LibreOffice$/m);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("缺少 WinGet 时报告所有待安装工具", { skip: process.platform !== "win32" }, () => {
  const fixture = mkdtempSync(join(tmpdir(), "nexusdesk-online-"));
  try {
    const script = join(fixture, "harness.ps1");
    writeFileSync(script, harness);
    const result = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", script, installer, fixture, "missing",
    ], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 1, result.error ?? result.stderr);
    assert.equal(readFileSync(join(fixture, "failed.txt"), "utf8").split(", ").length, 7);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
