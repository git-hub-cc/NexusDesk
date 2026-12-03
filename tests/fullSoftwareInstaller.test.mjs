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

for (const scenario of ["bundled", "system", "missing", "incomplete", "msi-unrecognized", "msi-reboot", "codex-current", "codex-upgrade", "codex-invalid"]) {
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
$env:PATH = Join-Path $root 'system-tools'
$env:LOCALAPPDATA = $root
$env:ProgramW6432 = $root
$env:ProgramFiles = $root
$env:ANDROID_HOME = $null
$env:ANDROID_SDK_ROOT = $null
$env:NEXUSDESK_ADB = $null
[Environment]::SetEnvironmentVariable('ProgramFiles(x86)', $root)
$package = @{name='adb'; id='Google.PlatformTools'; entry='adb.exe'; file='adb.zip'}
$codex = $scenario -like 'codex-*'
$files = @('adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll')
if ($codex) {
    $package = @{name='codex'; id='OpenAI.Codex'; entry='bin/codex.exe'; file='codex.zip'; version='2.0.0'}
    $files = @($package.entry)
    if ($scenario -ne 'codex-invalid') {
        $files += 'bin/codex-exec-server.exe', 'codex-package.json', 'codex-path/rg.exe',
            'codex-resources/codex-command-runner.exe', 'codex-resources/codex-windows-sandbox-setup.exe',
            'LICENSE', 'NOTICE'
    }
    $oldCodex = Join-Path $target 'software/codex'
    New-Item -ItemType Directory -Path $oldCodex -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $oldCodex 'codex-x86_64-pc-windows-msvc.exe'), 'old')
}
if ($scenario -like 'msi-*') { $package.name='libreoffice'; $package.id='TheDocumentFoundation.LibreOffice'; $package.file='libreoffice.msi' }
if ($scenario -eq 'incomplete') {
    New-Item -ItemType Directory -Path (Join-Path $target 'software/adb') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $target 'software/adb/adb.exe'), 'incomplete')
}
$payload = switch ($scenario) {
    'bundled' { Join-Path $target 'software/adb' }
    'system' { $env:PATH }
    'codex-current' { $oldCodex }
    default { Join-Path $root 'payload' }
}
if ($scenario -notlike 'msi-*') {
    foreach ($file in $files) {
        $path = Join-Path $payload $file
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null
        $contents = if ($file -eq 'codex-package.json') { '{"version":"2.0.0"}' } else { 'fixture' }
        [IO.File]::WriteAllText($path, $contents)
    }
}
function Start-Process {
    Write-Host 'MSI invoked'
    $code = if ($scenario -eq 'msi-reboot') { 3010 } else { 0 }
    @{ ExitCode = $code }
}
$installerSource = Get-Content -LiteralPath ${quote(installer)} -Encoding UTF8 -Raw
$installerSource = $installerSource.Replace('$PSScriptRoot', ("'" + $root.Replace("'", "''") + "'"))
$runInstaller = [scriptblock]::Create($installerSource)
$manifest = Join-Path $root 'packages.json'
ConvertTo-Json -InputObject @($package) | Set-Content -LiteralPath $manifest -Encoding UTF8
& ${quote(installer)} -InstallDirectory $target
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$skip = $scenario -in @('bundled', 'system', 'codex-current')
$action = if ($skip) { 'skip' } else { 'install' }
if ((Get-Content -LiteralPath (Join-Path $root 'install-plan.ini') -Encoding ASCII) -notcontains "$($package.name)=$action") {
    throw "Expected $($package.name)=$action"
}
if ($skip) { exit 0 }

$archive = Join-Path $root $package.file
if ($scenario -like 'msi-*') {
    [IO.File]::WriteAllText($archive, 'fixture')
} else {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, $archive)
}
$package.sha256 = (Get-FileHash -LiteralPath $archive).Hash
ConvertTo-Json -InputObject @($package) | Set-Content -LiteralPath $manifest -Encoding UTF8
& $runInstaller -InstallDirectory $target -PackageName $package.name
exit $LASTEXITCODE
`;
      const wrapperPath = join(directory, "run.ps1");
      // 显式读取 UTF-8，避免 PowerShell 5.1 按系统代码页解析无 BOM 脚本。
      writeFileSync(wrapperPath, wrapper, "utf8");
      const command = `& ([scriptblock]::Create([IO.File]::ReadAllText(${quote(wrapperPath)}, [Text.Encoding]::UTF8)))`;
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], { encoding: "utf8", timeout: 30000 });
      const expectedExitCode = { "msi-unrecognized": 1, "msi-reboot": 3010, "codex-invalid": 1 }[scenario] ?? 0;
      assert.equal(result.status, expectedExitCode, result.stdout + result.stderr);
      assert.doesNotMatch(result.stderr, /ParserError|UnexpectedToken/);
      if (scenario === "msi-unrecognized") {
        assert.match(result.stdout, /MSI invoked/);
        assert.match(result.stdout, /MSI completed, but soffice was not found/);
      }
      if (["missing", "incomplete"].includes(scenario)) {
        assert.ok(existsSync(join(directory, "app/software/adb/AdbWinApi.dll")));
        assert.ok(!existsSync(join(directory, "app/software/adb.previous")));
      }
      if (scenario === "system") assert.equal(existsSync(join(directory, "app/software/adb")), false);
      if (scenario.startsWith("codex-")) {
        const codex = join(directory, "app/software/codex");
        assert.equal(existsSync(join(codex, "bin/codex.exe")), scenario !== "codex-invalid");
        assert.equal(existsSync(join(codex, "codex-x86_64-pc-windows-msvc.exe")), scenario !== "codex-upgrade");
        assert.equal(existsSync(join(directory, "app/software/codex.previous")), false);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
