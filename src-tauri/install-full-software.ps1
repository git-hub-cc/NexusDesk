param([Parameter(Mandatory = $true)][string]$InstallDirectory)
$ErrorActionPreference = 'Stop'
$reboot = $false
try {
    Start-Transcript -LiteralPath (Join-Path $env:TEMP 'NexusDesk-full-software.log') -Append | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $winget = (Get-Command winget.exe -ErrorAction Stop).Source
    & $winget --version
    if ($LASTEXITCODE -ne 0) { throw 'winget 无法运行，请先安装 Microsoft 应用安装程序。' }
    $packages = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'packages.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    foreach ($package in $packages) {
        Write-Output "检查 $($package.id)..."
        $target = Join-Path $InstallDirectory "software\$($package.name)"
        if ($package.name -ne 'libreoffice' -and (Test-Path -LiteralPath (Join-Path $target $package.entry) -PathType Leaf)) {
            Write-Output '随包软件已存在，跳过。'
            continue
        }
        $result = & $winget list --id $package.id --exact --accept-source-agreements --disable-interactivity 2>&1
        $code = $LASTEXITCODE
        if ($code -eq 0 -and ($result -match [regex]::Escape($package.id))) {
            Write-Output '已安装，跳过。'
            continue
        }
        # 只将明确的“未找到已安装包”视为缺失，网络及源故障必须报错。
        if ($code -ne 0 -and $code -ne -1978335212) { throw "winget 查询失败 ($code): $result" }
        if ($code -eq 0) { throw "winget 返回的结果无法确认软件状态：$result" }
        $archive = Join-Path $PSScriptRoot $package.file
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $package.sha256) { throw "软件包校验失败：$archive" }
        if ($package.name -eq 'libreoffice') {
            $process = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList @('/i', "`"$archive`"", '/qn', '/norestart', '/L*v', "`"$env:TEMP\NexusDesk-LibreOffice.log`"") -Wait -PassThru -WindowStyle Hidden
            if ($process.ExitCode -eq 3010) { $reboot = $true }
            elseif ($process.ExitCode -ne 0) { throw "LibreOffice 安装失败：$($process.ExitCode)" }
            $verification = & $winget list --id $package.id --exact --accept-source-agreements --disable-interactivity 2>&1
            if ($LASTEXITCODE -ne 0 -or -not ($verification -match [regex]::Escape($package.id))) {
                throw "LibreOffice 已执行安装，但 winget 未能确认安装状态，请查看 MSI 日志后重试：$verification"
            }
        } else {
            # 便携发行包由 NexusDesk 管理，不伪造 winget 的安装记录。
            $target = Join-Path $InstallDirectory "software\$($package.name)"
            if (Test-Path -LiteralPath (Join-Path $target $package.entry)) { continue }
            if (Test-Path -LiteralPath $target) { throw "软件目录不完整，请先移走后重试：$target" }
            [System.IO.Compression.ZipFile]::ExtractToDirectory($archive, $target)
            if (-not (Test-Path -LiteralPath (Join-Path $target $package.entry))) { throw "缺少软件入口：$target" }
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
