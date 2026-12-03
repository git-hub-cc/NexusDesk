param(
    [Parameter(Mandatory = $true)][string]$InstallDirectory,
    [ValidateSet('adb', 'scrcpy', 'ffmpeg', 'yt-dlp', 'git', 'codex', 'libreoffice')]
    [string]$PackageName
)
$ErrorActionPreference = 'Stop'

$requiredFiles = @{
    adb = @('AdbWinApi.dll', 'AdbWinUsbApi.dll')
    scrcpy = @('scrcpy-server')
    ffmpeg = @('bin\ffprobe.exe')
    codex = @(
        'bin\codex-exec-server.exe', 'codex-package.json', 'codex-path\rg.exe',
        'codex-resources\codex-command-runner.exe', 'codex-resources\codex-windows-sandbox-setup.exe',
        'LICENSE', 'NOTICE'
    )
}

function Test-BundledPackage($package, [string]$directory) {
    foreach ($file in @($package.entry) + $requiredFiles[$package.name]) {
        if ($file -and -not [IO.File]::Exists((Join-Path $directory $file))) {
            return $false
        }
    }
    if ($package.name -eq 'codex') {
        try {
            $metadata = Get-Content -LiteralPath (Join-Path $directory 'codex-package.json') -Encoding UTF8 -Raw | ConvertFrom-Json
            return ($metadata.version -eq $package.version)
        } catch {
            return $false
        }
    }
    return $true
}

function Test-SystemPackage([string]$name) {
    $directories = @($env:PATH -split ';' | ForEach-Object { $_.Trim().Trim('"') } |
        Where-Object { $_ -match '^(?:[A-Za-z]:[\\/]|\\\\)' })
    switch -Exact ($name) {
        'adb' {
            $programs = @(foreach ($directory in $directories) { Join-Path $directory 'adb.exe' })
            foreach ($root in @($env:ANDROID_SDK_ROOT, $env:ANDROID_HOME)) {
                if ($root) { $programs += Join-Path $root 'platform-tools\adb.exe' }
            }
            if ($env:LOCALAPPDATA) { $programs += Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe' }
            foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
                if ($root) { $programs += Join-Path $root 'Android\android-sdk\platform-tools\adb.exe' }
            }
            if ($env:NEXUSDESK_ADB) { $programs += $env:NEXUSDESK_ADB }
            foreach ($program in $programs) {
                if ([IO.File]::Exists($program)) {
                    $directory = Split-Path -Parent $program
                    if ($directory -and [IO.File]::Exists((Join-Path $directory 'AdbWinApi.dll')) -and
                        [IO.File]::Exists((Join-Path $directory 'AdbWinUsbApi.dll'))) { return $true }
                }
            }
            return $false
        }
        'scrcpy' {
            foreach ($directory in $directories) {
                if ([IO.File]::Exists((Join-Path $directory 'scrcpy.exe')) -and
                    [IO.File]::Exists((Join-Path $directory 'scrcpy-server'))) { return $true }
            }
            return $false
        }
        'libreoffice' {
            foreach ($root in @($env:ProgramW6432, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
                if ($root) { $directories += Join-Path $root 'LibreOffice\program' }
            }
            foreach ($directory in $directories) {
                if ([IO.File]::Exists((Join-Path $directory 'soffice.com')) -or
                    [IO.File]::Exists((Join-Path $directory 'soffice.exe'))) { return $true }
            }
            return $false
        }
        default {
            if ($name -in @('ffmpeg', 'yt-dlp')) {
                if ($env:USERPROFILE) { $directories += Join-Path $env:USERPROFILE '.local\bin' }
                if ($env:LOCALAPPDATA) { $directories += Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links' }
            }
            foreach ($directory in $directories) {
                if ([IO.File]::Exists((Join-Path $directory "$name.exe")) -and
                    ($name -ne 'ffmpeg' -or [IO.File]::Exists((Join-Path $directory 'ffprobe.exe')))) { return $true }
            }
            return $false
        }
    }
}

function Install-PortablePackage($package, [string]$archive, [string]$target) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $parent = [IO.Path]::GetDirectoryName($target)
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    $backup = "$target.previous"
    $stage = "$target.stage-$([guid]::NewGuid().ToString('N'))"
    $lock = [IO.FileStream]::new("$target.installing", [IO.FileMode]::OpenOrCreate,
        [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    try {
        if ([IO.Directory]::Exists($backup)) {
            if ([IO.Directory]::Exists($target)) {
                [IO.Directory]::Delete($backup, $true)
            } else {
                [IO.Directory]::Move($backup, $target)
            }
        }
        if (Test-BundledPackage $package $target) { return }

        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
        if (-not (Test-BundledPackage $package $stage)) {
            throw "Package contents or version are invalid: $($package.name)"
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
        if ([IO.Directory]::Exists($backup)) {
            try { [IO.Directory]::Delete($backup, $true) }
            catch { Write-Warning "Could not remove the previous $($package.name) package: $_" }
        }
    } finally {
        try {
            if ([IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage, $true) }
        } finally {
            $lock.Dispose()
        }
    }
}

$exitCode = 0
try {
    Start-Transcript -LiteralPath (Join-Path $env:TEMP 'NexusDesk-full-software.log') -Append | Out-Null
    $softwareDirectory = Join-Path ([IO.Path]::GetFullPath($InstallDirectory)) 'software'
    $packages = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'packages.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    foreach ($package in $packages) {
        if ($package.name -notin @('adb', 'scrcpy', 'ffmpeg', 'yt-dlp', 'git', 'codex', 'libreoffice')) {
            throw "Unknown package: $($package.name)"
        }
        if ($package.name -eq 'codex' -and -not $package.version) { throw 'Codex package version is missing' }
    }

    if (-not $PackageName) {
        $plan = @('[Packages]')
        foreach ($package in $packages) {
            $target = Join-Path $softwareDirectory $package.name
            $installed = if (Test-BundledPackage $package $target) {
                $true
            } elseif ($package.name -eq 'libreoffice' -or
                ($package.name -ne 'codex' -and -not (Test-Path -LiteralPath $target) -and
                    -not [IO.Directory]::Exists("$target.previous"))) {
                Test-SystemPackage $package.name
            } else {
                $false
            }
            $action = if ($installed) { 'skip' } else { 'install' }
            Write-Output "$($package.name): $action"
            $plan += "$($package.name)=$action"
        }
        [IO.File]::WriteAllLines((Join-Path $PSScriptRoot 'install-plan.ini'), [string[]]$plan, [Text.Encoding]::ASCII)
    } else {
        $package = $packages | Where-Object { $_.name -eq $PackageName }
        if (-not $package) { throw "Package is missing from the manifest: $PackageName" }

        $archive = Join-Path $PSScriptRoot $package.file
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $package.sha256) {
            throw "Package checksum mismatch: $archive"
        }
        if ($PackageName -eq 'libreoffice') {
            if (-not (Test-SystemPackage $PackageName)) {
                $process = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList @(
                    '/i', ('"{0}"' -f $archive), '/qn', '/norestart', '/L*v', ('"{0}"' -f (Join-Path $env:TEMP 'NexusDesk-LibreOffice.log'))
                ) -Wait -PassThru -WindowStyle Hidden
                if ($process.ExitCode -eq 3010) { $exitCode = 3010 }
                elseif ($process.ExitCode -ne 0) { throw "LibreOffice installation failed: $($process.ExitCode)" }
                elseif (-not (Test-SystemPackage $PackageName)) {
                    throw 'LibreOffice MSI completed, but soffice was not found. Check the MSI log and retry.'
                }
            }
        } else {
            Install-PortablePackage $package $archive (Join-Path $softwareDirectory $PackageName)
        }
    }
} catch {
    Write-Output $_.Exception.Message
    $exitCode = 1
} finally {
    try { Stop-Transcript | Out-Null } catch {}
}
exit $exitCode
