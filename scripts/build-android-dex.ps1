$ErrorActionPreference = 'Stop'

if (-not $env:JAVA_HOME) {
    throw 'Set JAVA_HOME to a JDK 21 installation.'
}

$javac = Join-Path $env:JAVA_HOME 'bin/javac.exe'
$java = Join-Path $env:JAVA_HOME 'bin/java.exe'
$sdk = $env:ANDROID_HOME
if (-not $sdk) {
    $sdk = Join-Path $env:LOCALAPPDATA 'Android/Sdk'
}
$androidJar = Join-Path $sdk 'platforms/android-36/android.jar'
$d8Jar = Join-Path $sdk 'build-tools/36.0.0/lib/d8.jar'
$sourceDirectory = Join-Path $PSScriptRoot '../src-tauri/android'

foreach ($file in @($javac, $java, $androidJar, $d8Jar)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "Required file is missing: $file"
    }
}

$outputEncoding = [Console]::OutputEncoding
$workspace = $null
try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $javacVersion = & $javac '-J-Dstdout.encoding=UTF-8' '-J-Dstderr.encoding=UTF-8' -version
    if ($LASTEXITCODE -ne 0 -or $javacVersion -notmatch '^javac 21(?:[.\s+-]|$)') {
        throw "JAVA_HOME must point to JDK 21. Detected: $javacVersion"
    }

    $tempDirectory = (Resolve-Path -LiteralPath ([System.IO.Path]::GetTempPath())).ProviderPath
    $workspace = Join-Path $tempDirectory ([System.Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $workspace | Out-Null

    $targets = [ordered]@{
        AlertSound = 'alert-sound.dex'
        TabAudio = 'tab-audio.dex'
        MirrorAppAudio = 'mirror-app-audio.dex'
    }
    foreach ($target in $targets.Keys) {
        $targetDirectory = Join-Path $workspace $target
        New-Item -ItemType Directory -Path $targetDirectory | Out-Null
        $source = Join-Path $sourceDirectory "$target.java"

        & $javac '-J-Dstderr.encoding=UTF-8' -encoding UTF-8 --release 8 -Xlint:-options -Xlint:deprecation `
            -classpath $androidJar -d $targetDirectory $source
        if ($LASTEXITCODE -ne 0) {
            throw "javac failed for $target.java with exit code $LASTEXITCODE."
        }

        $classFiles = @(Get-ChildItem -LiteralPath $targetDirectory -File -Filter '*.class' |
            Sort-Object Name | Select-Object -ExpandProperty FullName)
        & $java '-Dstdout.encoding=UTF-8' '-Dstderr.encoding=UTF-8' -cp $d8Jar com.android.tools.r8.D8 `
            --release --min-api 33 --lib $androidJar --output $targetDirectory @classFiles
        if ($LASTEXITCODE -ne 0) {
            throw "D8 failed for $target.java with exit code $LASTEXITCODE."
        }
    }

    foreach ($target in $targets.Keys) {
        $dex = Join-Path (Join-Path $workspace $target) 'classes.dex'
        Copy-Item -LiteralPath $dex -Destination (Join-Path $sourceDirectory $targets[$target]) -Force
        Write-Output "Generated $($targets[$target])"
    }
} finally {
    [Console]::OutputEncoding = $outputEncoding
    if ($workspace -and (Test-Path -LiteralPath $workspace)) {
        $resolvedWorkspace = (Resolve-Path -LiteralPath $workspace).ProviderPath
        if ([System.IO.Path]::GetDirectoryName($resolvedWorkspace) -eq $tempDirectory.TrimEnd('\')) {
            Remove-Item -LiteralPath $resolvedWorkspace -Recurse -Force
        }
    }
}
