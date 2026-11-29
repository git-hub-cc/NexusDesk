$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'src-tauri\resources\software'
$destination = Join-Path $root 'src-tauri\resources\full-installers'
New-Item -ItemType Directory -Path $destination -Force | Out-Null
$packages = @(
    @{ name = 'adb'; id = 'Google.PlatformTools'; entry = 'adb.exe' },
    @{ name = 'scrcpy'; id = 'Genymobile.scrcpy'; entry = 'scrcpy.exe' },
    @{ name = 'ffmpeg'; id = 'yt-dlp.FFmpeg'; entry = 'bin\ffmpeg.exe' },
    @{ name = 'yt-dlp'; id = 'yt-dlp.yt-dlp'; entry = 'yt-dlp.exe' },
    @{ name = 'git'; id = 'Git.Git'; entry = 'cmd\git.exe' },
    @{ name = 'libreoffice'; id = 'TheDocumentFoundation.LibreOffice'; entry = 'program\soffice.exe' }
)
foreach ($package in $packages) {
    if ($package.name -eq 'libreoffice') {
        $installers = @(Get-ChildItem -LiteralPath (Join-Path $source 'libreoffice') -Filter '*.msi' -File)
        if ($installers.Count -ne 1) { throw 'libreoffice 目录必须包含且仅包含一个官方 x64 MSI 安装包。' }
        $package.file = 'libreoffice.msi'
        Copy-Item -LiteralPath $installers[0].FullName -Destination (Join-Path $destination $package.file) -Force
    } else {
        $package.file = "$($package.name).zip"
        $archive = Join-Path $destination $package.file
        if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
        Write-Output "正在压缩 $($package.name)..."
        [System.IO.Compression.ZipFile]::CreateFromDirectory((Join-Path $source $package.name), $archive, [System.IO.Compression.CompressionLevel]::Optimal, $false)
    }
    $package.sha256 = (Get-FileHash -LiteralPath (Join-Path $destination $package.file) -Algorithm SHA256).Hash
}
$manifestPath = Join-Path $destination 'packages.json'
[System.IO.File]::WriteAllText($manifestPath, ($packages | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
# 压缩包不再展开进入 NSIS 数据块，并预留主程序、模型与运行库所需空间。
$size = (Get-ChildItem -LiteralPath $destination -File | Measure-Object -Property Length -Sum).Sum
if ($size -gt 1400MB) { throw '软件安装包超过 1400 MiB，无法安全生成单文件 NSIS 安装包；请减少随包软件。' }
