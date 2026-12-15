param(
    [string]$JavaHome = $env:JAVA_HOME,
    [string]$AndroidJar,
    [string]$BuildTools,
    [string]$SdkRoot = $env:ANDROID_HOME,
    [ValidateSet('all', 'control', 'monitoring')][string]$Variant = 'all'
)

$ErrorActionPreference = 'Stop'
if (-not $SdkRoot) { $SdkRoot = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
if (-not $AndroidJar) { $AndroidJar = Join-Path $SdkRoot 'platforms\android-35\android.jar' }
if (-not $BuildTools) { $BuildTools = Join-Path $SdkRoot 'build-tools\35.0.0' }
if (-not $JavaHome) { throw 'Set JAVA_HOME or pass -JavaHome (JDK 17 or newer).' }
$JavaHome = (Resolve-Path -LiteralPath $JavaHome).Path
$java = Join-Path $JavaHome 'bin'
$AndroidJar = (Resolve-Path -LiteralPath $AndroidJar).Path
$BuildTools = (Resolve-Path -LiteralPath $BuildTools).Path
$env:JAVA_HOME = $JavaHome
$env:PATH = "$java;$env:PATH"

function Run([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE" }
}

$signing = Join-Path $env:LOCALAPPDATA 'DRobotExam\AndroidSigning'
$keystore = Join-Path $signing 'drobot.p12'
$passwordFile = Join-Path $signing 'password.dpapi'
$build = Join-Path $PSScriptRoot 'build'
$dist = Join-Path $PSScriptRoot 'dist'
New-Item -ItemType Directory -Force -Path $signing, $build, $dist | Out-Null
if ((Test-Path $keystore) -and -not (Test-Path $passwordFile)) {
    throw "Signing key exists but its Windows-protected password is missing: $passwordFile"
}
if (-not (Test-Path $passwordFile)) {
    $random = New-Object byte[] 24
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($random) } finally { $rng.Dispose() }
    ConvertTo-SecureString ([Convert]::ToBase64String($random)) -AsPlainText -Force |
        ConvertFrom-SecureString | Set-Content -LiteralPath $passwordFile -Encoding ASCII
}
$password = (Get-Content -Raw -LiteralPath $passwordFile).Trim() | ConvertTo-SecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
try {
    $env:DROBOT_APK_KEY_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}

try {
    if (-not (Test-Path $keystore)) {
        Run "$java\keytool.exe" @('-genkeypair', '-storetype', 'PKCS12', '-keystore', $keystore,
            '-alias', 'drobot', '-storepass:env', 'DROBOT_APK_KEY_PASSWORD', '-keyalg', 'RSA',
            '-keysize', '3072', '-validity', '10000', '-dname', 'CN=DRobotExam Android')
    }
    $classes = Join-Path $build 'classes'
    $dex = Join-Path $build 'dex'
    $testClasses = Join-Path $build 'test-classes'
    New-Item -ItemType Directory -Force -Path $classes, $dex, $testClasses | Out-Null
    $sources = @(Get-ChildItem (Join-Path $PSScriptRoot 'src') -Filter '*.java' -Recurse | ForEach-Object FullName)
    Run "$java\javac.exe" (@('-encoding', 'UTF-8', '--release', '8', '-classpath', $AndroidJar, '-d', $classes) + $sources)
    $test = Join-Path $PSScriptRoot 'test\vn\drobot\mobile\TunnelUrlTest.java'
    Run "$java\javac.exe" @('-encoding', 'UTF-8', '--release', '8', '-classpath', $classes, '-d', $testClasses, $test)
    Run "$java\java.exe" @('-classpath', "$testClasses;$classes", 'vn.drobot.mobile.TunnelUrlTest')
    $jar = Join-Path $build 'classes.jar'
    Run "$java\jar.exe" @('cf', $jar, '-C', $classes, '.')
    Run "$BuildTools\d8.bat" @('--min-api', '26', '--lib', $AndroidJar, '--output', $dex, $jar)

    $manifest = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'AndroidManifest.xml')
    $variants = @(
        @{ id = 'control'; label = "DRobot $([char]0x0111)i$([char]0x1EC1)u khi$([char]0x1EC3)n"; file = 'DRobot-Dieu-Khien.apk' },
        @{ id = 'monitoring'; label = "DRobot gi$([char]0x00E1)m s$([char]0x00E1)t"; file = 'DRobot-Giam-Sat.apk' }
    )
    foreach ($app in $variants) {
        if ($Variant -ne 'all' -and $app.id -ne $Variant) { continue }
        $folder = Join-Path $build $app.id
        New-Item -ItemType Directory -Force -Path $folder | Out-Null
        $appManifest = Join-Path $folder 'AndroidManifest.xml'
        $xml = $manifest.Replace('@PACKAGE@', "vn.drobot.mobile.$($app.id)").Replace('@LABEL@', $app.label)
        [IO.File]::WriteAllText($appManifest, $xml, (New-Object Text.UTF8Encoding($false)))
        $resources = Join-Path $folder 'resources.zip'
        $unsigned = Join-Path $folder 'unsigned.apk'
        $aligned = Join-Path $folder 'aligned.apk'
        $apk = Join-Path $dist $app.file
        Run "$BuildTools\aapt2.exe" @('compile', '--dir', (Join-Path $PSScriptRoot $app.id), '-o', $resources)
        Run "$BuildTools\aapt2.exe" @('link', '-o', $unsigned, '-I', $AndroidJar, '--manifest', $appManifest, $resources)
        Run "$java\jar.exe" @('uf', $unsigned, '-C', $dex, 'classes.dex')
        Run "$BuildTools\zipalign.exe" @('-f', '4', $unsigned, $aligned)
        Run "$BuildTools\apksigner.bat" @('sign', '--ks', $keystore, '--ks-key-alias', 'drobot',
            '--ks-pass', 'env:DROBOT_APK_KEY_PASSWORD', '--out', $apk, $aligned)
        Run "$BuildTools\apksigner.bat" @('verify', '--verbose', $apk)
        Run "$BuildTools\zipalign.exe" @('-c', '4', $apk)
        Get-FileHash -Algorithm SHA256 -LiteralPath $apk | Format-List
    }
} finally {
    Remove-Item Env:DROBOT_APK_KEY_PASSWORD -ErrorAction SilentlyContinue
}
