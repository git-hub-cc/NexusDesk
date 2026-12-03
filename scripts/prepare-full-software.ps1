$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-Sha256([string]$path) {
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($path)
    try {
        return (($sha256.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally {
        $stream.Dispose()
        $sha256.Dispose()
    }
}

$root = if ($PSScriptRoot) { Split-Path -Parent $PSScriptRoot } else { (Get-Location).Path }
$source = Join-Path $root 'src-tauri\resources\software'
$destination = Join-Path $root 'src-tauri\resources\full-installers'
New-Item -ItemType Directory -Path $destination -Force | Out-Null
$packages = @(
    @{ name = 'adb'; id = 'Google.PlatformTools'; entry = 'adb.exe' },
    @{ name = 'scrcpy'; id = 'Genymobile.scrcpy'; entry = 'scrcpy.exe' },
    @{ name = 'ffmpeg'; id = 'yt-dlp.FFmpeg'; entry = 'bin\ffmpeg.exe' },
    @{ name = 'yt-dlp'; id = 'yt-dlp.yt-dlp'; entry = 'yt-dlp.exe' },
    @{ name = 'git'; id = 'Git.Git'; entry = 'cmd\git.exe' },
    @{ name = 'codex'; id = 'OpenAI.Codex'; entry = 'bin\codex.exe' },
    @{ name = 'libreoffice'; id = 'TheDocumentFoundation.LibreOffice'; entry = 'program\soffice.exe' }
)
foreach ($package in $packages) {
    if ($package.name -eq 'libreoffice') {
        $installers = @(Get-ChildItem -LiteralPath (Join-Path $source 'libreoffice') -Filter '*.msi' -File)
        if ($installers.Count -ne 1) { throw 'The libreoffice directory must contain exactly one official x64 MSI installer.' }
        $package.file = 'libreoffice.msi'
        Copy-Item -LiteralPath $installers[0].FullName -Destination (Join-Path $destination $package.file) -Force
    } else {
        $directory = Join-Path $source $package.name
        if ($package.name -eq 'codex') {
            $metadata = Get-Content -LiteralPath (Join-Path $directory 'codex-package.json') -Encoding UTF8 -Raw | ConvertFrom-Json
            if (-not $metadata.version) { throw 'Codex package version is missing' }
            $package.version = $metadata.version
        }
        $package.file = "$($package.name).zip"
        $archive = Join-Path $destination $package.file
        if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
        Write-Output "Compressing $($package.name)..."
        [System.IO.Compression.ZipFile]::CreateFromDirectory($directory, $archive, [System.IO.Compression.CompressionLevel]::Optimal, $false)
    }
    $package.sha256 = Get-Sha256 (Join-Path $destination $package.file)
}
$manifestPath = Join-Path $destination 'packages.json'
[System.IO.File]::WriteAllText($manifestPath, ($packages | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
$size = (Get-ChildItem -LiteralPath $destination -File | Measure-Object -Property Length -Sum).Sum
if ($size -gt 1400MB) { throw 'Software packages exceed 1400 MiB; reduce bundled software to build the NSIS installer safely.' }
