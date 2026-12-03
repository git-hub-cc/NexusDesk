param([Parameter(Mandatory = $true)][string]$InstallDirectory)
$ErrorActionPreference = 'Stop'
$reboot = $false

function Install-Codex([string]$archive, [string]$target) {
    $target = [IO.Path]::GetFullPath($target)
    $parent = [IO.Path]::GetDirectoryName($target)
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    $backup = Join-Path $parent 'codex.previous'
    $stage = Join-Path $parent ('codex.stage-' + [guid]::NewGuid().ToString('N'))
    if ([IO.Directory]::Exists($backup)) {
        if ([IO.Directory]::Exists($target)) {
            [IO.Directory]::Delete($backup, $true)
        } else {
            [IO.Directory]::Move($backup, $target)
        }
    }
    try {
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
        foreach ($file in @(
            'bin\codex.exe', 'bin\codex-exec-server.exe', 'codex-package.json',
            'codex-path\rg.exe', 'codex-resources\codex-command-runner.exe',
            'codex-resources\codex-windows-sandbox-setup.exe', 'LICENSE', 'NOTICE'
        )) {
            if (-not [IO.File]::Exists((Join-Path $stage $file))) {
                throw "Codex package is missing $file"
            }
        }
        if ([IO.Directory]::Exists($target)) {
            [IO.Directory]::Move($target, $backup)
        }
        try {
            [IO.Directory]::Move($stage, $target)
        } catch {
            if ([IO.Directory]::Exists($backup)) { [IO.Directory]::Move($backup, $target) }
            throw
        }
    } finally {
        if ([IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage, $true) }
    }
    if ([IO.Directory]::Exists($backup)) {
        try { [IO.Directory]::Delete($backup, $true) }
        catch { Write-Warning "Could not remove the previous Codex package: $_" }
    }
}

try {
    Start-Transcript -LiteralPath (Join-Path $env:TEMP 'NexusDesk-full-software.log') -Append | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $winget = (Get-Command winget.exe -ErrorAction Stop).Source
    & $winget --version
    if ($LASTEXITCODE -ne 0) { throw 'winget cannot run. Install Microsoft App Installer first.' }
    $packages = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'packages.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    foreach ($package in $packages) {
        Write-Output "Checking $($package.id)..."
        $target = Join-Path $InstallDirectory "software\$($package.name)"
        if ($package.name -eq 'codex') {
            $archive = Join-Path $PSScriptRoot $package.file
            if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $package.sha256) { throw "Package checksum mismatch: $archive" }
            Install-Codex $archive $target
            continue
        }
        if ($package.name -ne 'libreoffice' -and (Test-Path -LiteralPath (Join-Path $target $package.entry) -PathType Leaf)) {
            Write-Output 'Bundled software already exists, skipping.'
            continue
        }
        $result = & $winget list --id $package.id --exact --accept-source-agreements --disable-interactivity 2>&1
        $code = $LASTEXITCODE
        if ($code -eq 0 -and ($result -match [regex]::Escape($package.id))) {
            Write-Output 'Already installed, skipping.'
            continue
        }
        # 只将明确的“未找到已安装包”视为缺失，网络及源故障必须报错。
        if ($code -ne 0 -and $code -ne -1978335212) { throw "winget query failed ($code): $result" }
        if ($code -eq 0) { throw "Cannot confirm software status from winget output: $result" }
        $archive = Join-Path $PSScriptRoot $package.file
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $package.sha256) { throw "Package checksum mismatch: $archive" }
        if ($package.name -eq 'libreoffice') {
            $process = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList @('/i', "`"$archive`"", '/qn', '/norestart', '/L*v', "`"$env:TEMP\NexusDesk-LibreOffice.log`"") -Wait -PassThru -WindowStyle Hidden
            if ($process.ExitCode -eq 3010) { $reboot = $true }
            elseif ($process.ExitCode -ne 0) { throw "LibreOffice installation failed: $($process.ExitCode)" }
            $verification = & $winget list --id $package.id --exact --accept-source-agreements --disable-interactivity 2>&1
            if ($LASTEXITCODE -ne 0 -or -not ($verification -match [regex]::Escape($package.id))) {
                throw "LibreOffice MSI completed, but winget could not confirm installation. Check the MSI log and retry: $verification"
            }
        } else {
            # 便携发行包由 NexusDesk 管理，不伪造 winget 的安装记录。
            $target = Join-Path $InstallDirectory "software\$($package.name)"
            if (Test-Path -LiteralPath (Join-Path $target $package.entry)) { continue }
            if (Test-Path -LiteralPath $target) { throw "Software directory is incomplete. Move it aside and retry: $target" }
            [System.IO.Compression.ZipFile]::ExtractToDirectory($archive, $target)
            if (-not (Test-Path -LiteralPath (Join-Path $target $package.entry))) { throw "Software entry point is missing: $target" }
        }
    }
    Stop-Transcript | Out-Null
    if ($reboot) { exit 3010 }
    exit 0
} catch {
    Write-Output $_.Exception.Message
    try { Stop-Transcript | Out-Null } catch {}
    exit 1
}
