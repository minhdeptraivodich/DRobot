$ErrorActionPreference = 'Stop'
$bind = '127.0.0.1:8086'
$health = "http://$bind/health"
$mutex = [System.Threading.Mutex]::new($false, 'Local\DRobotExam-InfluxDB-8086')
$ownsLock = $false

try {
    try { $ownsLock = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $ownsLock = $true }
    if (-not $ownsLock) {
        Write-Host 'InfluxDB dang duoc bat trong cua so khac.'
        exit 0
    }

    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 8086 -ErrorAction SilentlyContinue)
    if ($listeners.Count -gt 0) {
        $status = $null
        try { $status = Invoke-RestMethod -UseBasicParsing -Uri $health -TimeoutSec 3 }
        catch {}
        if ($status.name -eq 'influxdb' -and $status.status -eq 'pass') {
            Write-Host "InfluxDB da chay tai http://$bind"
            exit 0
        }
        throw "Cong 8086 dang duoc su dung nhung InfluxDB chua san sang. Kiem tra http://$bind/health."
    }

    $candidates = @()
    if ($env:INFLUXD_EXE_PATH) { $candidates += $env:INFLUXD_EXE_PATH }
    $candidates += Join-Path $PSScriptRoot '..\.tools\influxd.exe'
    $candidates += Join-Path $env:USERPROFILE 'Downloads\influxdb2-2.10.1-windows_amd64\influxd.exe'
    $inPath = Get-Command influxd.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($inPath) { $candidates += $inPath.Source }
    $exe = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $exe) { throw 'Khong tim thay influxd.exe. Dat file vao .tools hoac khai bao INFLUXD_EXE_PATH.' }
    $exe = (Resolve-Path -LiteralPath $exe).Path

    Write-Host "Dang bat InfluxDB tai http://$bind. Giu cua so nay mo."
    Push-Location (Split-Path -Parent $exe)
    try {
        & $exe --http-bind-address $bind
        $code = $LASTEXITCODE
    } finally { Pop-Location }
    exit $code
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($ownsLock) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
