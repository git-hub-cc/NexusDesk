import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const quote = value => `'${value.replaceAll("'", "''")}'`;

test("installer scripts parse with Windows PowerShell file decoding", { skip: process.platform !== "win32" }, () => {
  // 使用安装器相同的文件解码方式，显式读取 UTF-8 会掩盖无 BOM 脚本的编码错误。
  for (const file of ["install-full-software.ps1", "ensure-vc-runtime.ps1"]) {
    const command = `
$errors = $null
[System.Management.Automation.Language.Parser]::ParseFile(${quote(resolve("src-tauri", file))}, [ref]$null, [ref]$errors) | Out-Null
if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }
`;
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, `${file}: ${result.stdout}${result.stderr}`);
  }
});

for (const scenario of ["bundled", "system", "missing", "msi-unrecognized"]) {
  test(`full installer: ${scenario}`, { skip: process.platform !== "win32" }, () => {
    const directory = mkdtempSync(join(tmpdir(), "nexusdesk-installer-test-"));
    try {
      const installer = join(directory, "install.ps1");
      const source = resolve("src-tauri/install-full-software.ps1");
      const wrapper = `
$ErrorActionPreference = 'Stop'
$env:TEMP = ${quote(directory)}
Copy-Item -LiteralPath ${quote(source)} -Destination ${quote(installer)}
$root = ${quote(directory)}
$target = Join-Path $root 'app'
$scenario = '${scenario}'
$package = @{name='adb'; id='Google.PlatformTools'; entry='adb.exe'; file='adb.zip'}
if ($scenario -eq 'msi-unrecognized') { $package.name='libreoffice'; $package.id='TheDocumentFoundation.LibreOffice'; $package.file='libreoffice.msi' }
if ($scenario -eq 'bundled') {
    New-Item -ItemType Directory -Path (Join-Path $target 'software/adb') -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $target 'software/adb/adb.exe') -Value 'existing' -Encoding UTF8
}
if ($scenario -eq 'missing') {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $payload = Join-Path $root 'payload'
    New-Item -ItemType Directory -Path $payload | Out-Null
    Set-Content -LiteralPath (Join-Path $payload 'adb.exe') -Value 'fixture' -Encoding UTF8
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, (Join-Path $root $package.file))
}
if ($scenario -eq 'msi-unrecognized') { Set-Content -LiteralPath (Join-Path $root $package.file) -Value 'fixture' -Encoding UTF8 }
if ($scenario -in @('missing', 'msi-unrecognized')) { $package.sha256 = (Get-FileHash -LiteralPath (Join-Path $root $package.file)).Hash }
@($package) | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'packages.json') -Encoding UTF8
function Get-Command {
    param($Name, $ErrorAction)
    @{ Source = {
        if ($args[0] -eq '--version') { $global:LASTEXITCODE = 0; return 'v1.test' }
        if ($scenario -eq 'bundled') { throw 'Bundled software must skip winget list' }
        if ($scenario -eq 'system') { $global:LASTEXITCODE = 0; return 'ADB Google.PlatformTools 1.0' }
        $global:LASTEXITCODE = -1978335212
        return 'No installed package found'
    } }
}
function Start-Process { Write-Host 'MSI invoked'; @{ ExitCode = 0 } }
$installerSource = Get-Content -LiteralPath ${quote(installer)} -Encoding UTF8 -Raw
$installerSource = $installerSource.Replace('$PSScriptRoot', ("'" + $root.Replace("'", "''") + "'"))
& ([scriptblock]::Create($installerSource)) -InstallDirectory $target
exit $LASTEXITCODE
`;
      const wrapperPath = join(directory, "run.ps1");
      // 显式读取 UTF-8，避免 PowerShell 5.1 按系统代码页解析无 BOM 脚本。
      writeFileSync(wrapperPath, wrapper, "utf8");
      const command = `& ([scriptblock]::Create([IO.File]::ReadAllText(${quote(wrapperPath)}, [Text.Encoding]::UTF8)))`;
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], { encoding: "utf8", timeout: 30000 });
      assert.equal(result.status, scenario === "msi-unrecognized" ? 1 : 0, result.stdout + result.stderr);
      assert.doesNotMatch(result.stderr, /ParserError|UnexpectedToken/);
      if (scenario === "msi-unrecognized") {
        assert.match(result.stdout, /MSI invoked/);
        assert.match(result.stdout, /MSI.*No installed package found/);
      }
      if (scenario === "missing") assert.ok(existsSync(join(directory, "app/software/adb/adb.exe")));
      if (scenario === "system") assert.equal(existsSync(join(directory, "app/software/adb")), false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
