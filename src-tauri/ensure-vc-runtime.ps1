param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('x86', 'x64', 'arm64')]
    [string]$Architecture
)

$ErrorActionPreference = 'Stop'
# VS 2022 运行库的最低版本；更新且兼容的 v14 运行库也满足要求。
$minimumVersion = [version]'14.40.33810.0'
$registryView = if ($Architecture -eq 'x86') {
    [Microsoft.Win32.RegistryView]::Registry32
} else {
    [Microsoft.Win32.RegistryView]::Registry64
}
$baseKey = $null
$runtimeKey = $null
$downloadDirectory = $null
$operation = '/install'
try {
    $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::LocalMachine, $registryView)
    $runtimeKey = $baseKey.OpenSubKey("SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\$Architecture")
    if ($null -ne $runtimeKey -and $runtimeKey.GetValue('Installed', 0) -eq 1) {
        $installedVersion = [version](([string]$runtimeKey.GetValue('Version', '0.0')).TrimStart('v', 'V'))
        $systemDirectory = Join-Path $env:WINDIR 'System32'
        if ([Environment]::Is64BitOperatingSystem) {
            if ($Architecture -eq 'x86') {
                $systemDirectory = Join-Path $env:WINDIR 'SysWOW64'
            } elseif (-not [Environment]::Is64BitProcess) {
                $systemDirectory = Join-Path $env:WINDIR 'Sysnative'
            }
        }
        $hasRuntimeFiles = (Test-Path -LiteralPath (Join-Path $systemDirectory 'msvcp140.dll')) -and
            (Test-Path -LiteralPath (Join-Path $systemDirectory 'vcruntime140.dll'))
        if ($installedVersion -ge $minimumVersion -and $hasRuntimeFiles) {
            Write-Output "Visual C++ $Architecture 运行库 $installedVersion 已安装。"
            exit 0
        }
        if ($installedVersion -ge $minimumVersion -and -not $hasRuntimeFiles) {
            $operation = '/repair'
        }
    }

    $downloadDirectory = Join-Path ([IO.Path]::GetTempPath()) ('NexusDesk-vcredist-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $downloadDirectory | Out-Null
    $installer = Join-Path $downloadDirectory "vc_redist.$Architecture.exe"
    # 微软官方固定链接会重定向到微软下载 CDN。
    $url = "https://aka.ms/vs/17/release/vc_redist.$Architecture.exe"
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Write-Output "正在从 $url 下载 Visual C++ 运行库。"
    Invoke-WebRequest -Uri $url -OutFile $installer -UseBasicParsing -TimeoutSec 300

    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.Subject -notmatch '(^|,\s*)O=Microsoft Corporation(,|$)') {
        throw '下载的运行库未通过 Microsoft 数字签名验证。'
    }

    Write-Output '正在静默安装 Visual C++ 运行库...'
    $process = Start-Process -FilePath $installer -ArgumentList $operation, '/quiet', '/norestart' -Wait -PassThru
    switch ($process.ExitCode) {
        0 { Write-Output 'Visual C++ 运行库安装完成。'; exit 0 }
        3010 { Write-Output 'Visual C++ 运行库已安装，需要重启 Windows。'; exit 3010 }
        default { throw "Visual C++ 运行库安装程序退出，错误代码：$($process.ExitCode)" }
    }
} catch {
    Write-Output "Visual C++ 运行库安装失败：$($_.Exception.Message)"
    exit 1603
} finally {
    if ($null -ne $runtimeKey) { $runtimeKey.Dispose() }
    if ($null -ne $baseKey) { $baseKey.Dispose() }
    if ($null -ne $downloadDirectory -and (Test-Path -LiteralPath $downloadDirectory)) {
        Remove-Item -LiteralPath $downloadDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
}
