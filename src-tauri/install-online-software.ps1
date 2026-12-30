param(
    [Parameter(Mandatory = $true)][string]$InstallDirectory,
    [Parameter(Mandatory = $true)][string]$FailureReport
)
$ErrorActionPreference = 'Stop'
$log = Join-Path $env:TEMP 'NexusDesk-online-software.log'

# 包 ID 与软件管理页一致；随包工具仍可在覆盖安装后使用。
$packages = [ordered]@{
    'Google.PlatformTools' = 'adb\adb.exe'
    'Genymobile.scrcpy' = 'scrcpy\scrcpy.exe'
    'yt-dlp.FFmpeg' = 'ffmpeg\bin\ffmpeg.exe'
    'yt-dlp.yt-dlp' = 'yt-dlp\yt-dlp.exe'
    'Git.Git' = 'git\cmd\git.exe'
    'TheDocumentFoundation.LibreOffice' = ''
    'OpenAI.Codex' = 'codex\bin\codex.exe'
}
# 提权后的 WinGet 会拒绝按用户范围安装便携包。
$machinePortable = @('Google.PlatformTools', 'Genymobile.scrcpy', 'yt-dlp.FFmpeg', 'yt-dlp.yt-dlp', 'OpenAI.Codex')

function Write-InstallLog([string]$message) {
    $line = "$(Get-Date -Format s) $message"
    [IO.File]::AppendAllText($log, $line + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
    Write-Host $line
}

function Invoke-WinGet([string[]]$arguments) {
    # Windows PowerShell 5.1 会把重定向的原生标准错误包装成错误记录。
    $ErrorActionPreference = 'Continue'
    $previousEncoding = [Console]::OutputEncoding
    try {
        # WinGet 输出 UTF-8，PowerShell 按控制台输出编码解码。
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $output = & $winget @arguments 2>&1
        $exitCode = $LASTEXITCODE
    } finally {
        [Console]::OutputEncoding = $previousEncoding
    }
    foreach ($line in $output) { Write-InstallLog ([string]$line) }
    return $exitCode
}

$winget = $null
if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
    $winget = Get-AppxPackage -Name Microsoft.DesktopAppInstaller -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.InstallLocation 'winget.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
}
if (-not $winget -and $env:LOCALAPPDATA) {
    $aliasPath = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\winget.exe'
    if (Test-Path -LiteralPath $aliasPath -PathType Leaf) { $winget = $aliasPath }
}
$failed = @()
$restart = $false
$softwareDirectory = Join-Path $InstallDirectory 'software'
foreach ($id in $packages.Keys) {
    $bundled = $packages[$id]
    if ($bundled -and (Test-Path -LiteralPath (Join-Path $softwareDirectory $bundled) -PathType Leaf)) {
        Write-InstallLog "$id 已存在于随包软件目录。"
        continue
    }
    if (-not $winget) {
        $failed += $id
        continue
    }
    Write-InstallLog "正在检查 $id..."
    try {
        $selection = @('--id', $id, '--exact', '--source', 'winget', '--accept-source-agreements', '--disable-interactivity')
        $code = Invoke-WinGet (@('list') + $selection)
        if ($code -eq 0) { continue }
        if ($code -ne 0x8A150014) { throw "WinGet 查询退出代码 $code" }
        Write-InstallLog "正在安装 $id..."
        $installArguments = @('install', '--silent', '--no-upgrade', '--accept-package-agreements') + $selection
        if ($id -in $machinePortable) {
            $installArguments += @('--scope', 'machine')
        }
        $code = Invoke-WinGet $installArguments
        # WinGet 可能将安装器退出代码转换为自己的 HRESULT。
        if ($code -in @(3010, 1641, 0x8A150109, 0x8A15010B)) {
            $restart = $true
        } elseif ($code -notin @(0, 0x8A150061, 0x8A15010D)) {
            throw "WinGet 安装退出代码 $code"
        }
    } catch {
        Write-InstallLog "$id 执行失败：$_"
        $failed += $id
    }
}
if ($failed.Count) {
    if (-not $winget) { Write-InstallLog '找不到 WinGet，请先安装或启动 Windows 应用安装程序。' }
    [IO.File]::WriteAllText($FailureReport, ($failed -join ', '), [Text.Encoding]::ASCII)
}
if ($restart) { exit 3010 }
if ($failed.Count) { exit 1 }
exit 0
