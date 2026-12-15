param([ValidateSet('Menu', 'Status')][string]$Action = 'Menu')

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $project '.tools\project-manager'
$services = [ordered]@{
    backend  = @{ Label = 'Backend dieu khien'; Port = 3001; Bat = 'start_iot_backend.bat' }
    frontend = @{ Label = 'Web dieu khien';     Port = 5173; Bat = 'start_iot_frontend.bat' }
    influx   = @{ Label = 'InfluxDB';            Port = 8086; Bat = 'start_influxdb.bat' }
    data     = @{ Label = 'Web giam sat';        Port = 3100; Bat = 'start_mqtt_data_server.bat' }
    tunnel   = @{ Label = 'Tunnel giam sat';     Port = 8788; Bat = 'start_web_data_tunnel.bat' }
    controlTunnel = @{ Label = 'Tunnel dieu khien'; Port = 8787; Bat = 'start_https_tunnel.bat' }
}

function State-Path([string]$Key) { Join-Path $stateDir "$Key.json" }
function Launcher-Path([string]$Key) { Join-Path $project $services[$Key].Bat }

function Find-Managed([string]$Key) {
    $path = State-Path $Key
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return }
    try {
        $record = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
        $id = [int]$record.id
        if ($id -le 0) { return }
        $p = Get-CimInstance Win32_Process -Filter "ProcessId = $id AND Name = 'cmd.exe'"
        if ($p -and $p.CreationDate.ToUniversalTime().Ticks.ToString() -eq [string]$record.started -and $p.CommandLine -and
            $p.CommandLine.IndexOf((Launcher-Path $Key), [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $p }
    } catch {}
}

function Test-Listening([int]$Port) {
    $ports = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    return $ports.Port -contains $Port
}

function Is-Active([string]$Key) {
    return Test-Listening $services[$Key].Port
}

function Start-Managed([string]$Key) {
    $s = $services[$Key]
    if (Is-Active $Key) {
        Write-Host "$($s.Label): dang hoat dong, khong mo ban trung."
        return
    }
    if (Find-Managed $Key) {
        Write-Host "$($s.Label): da co cua so. Kiem tra log hoac dong cua so cu truoc khi bat lai."
        return
    }
    if ($Key -eq 'tunnel' -and -not (Test-Listening 3100)) {
        Write-Host 'Hay bat Web giam sat 3100 (muc 3) truoc khi bat tunnel.' -ForegroundColor Yellow
        return
    }
    if ($Key -eq 'controlTunnel') {
        if (-not (Test-Listening 3001)) {
            Write-Host 'Hay bat Backend dieu khien (muc 2) truoc khi bat tunnel dieu khien.' -ForegroundColor Yellow
            return
        }
        Write-Host 'Link nay mo Web co quyen chay/dung robot. Chi cap cho nguoi duoc phep dieu khien.' -ForegroundColor Yellow
        if ((Read-Host 'Nhap MO de xac nhan chia se Web dieu khien') -cne 'MO') { return }
    }
    $bat = Launcher-Path $Key
    if (-not (Test-Path -LiteralPath $bat -PathType Leaf)) { throw "Khong tim thay: $bat" }
    New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    $window = if ($Key -in ('tunnel', 'controlTunnel')) { 'Normal' } else { 'Minimized' }
    $arguments = if ($Key -eq 'controlTunnel') { '/d /c ""{0}" --existing-backend"' -f $bat }
        else { '/d /c ""{0}""' -f $bat }
    $proc = Start-Process -FilePath $env:ComSpec -ArgumentList $arguments `
        -WorkingDirectory $project -WindowStyle $window -PassThru
    $p = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.Id) AND Name = 'cmd.exe'"
    if ($p -and $p.CommandLine -and $p.CommandLine.IndexOf($bat, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        @{ id = [int]$p.ProcessId; started = $p.CreationDate.ToUniversalTime().Ticks.ToString() } |
            ConvertTo-Json -Compress | Set-Content -Encoding Ascii -LiteralPath (State-Path $Key)
    }
    Write-Host "$($s.Label): da yeu cau bat. Cau hinh va loi se hien trong cua so rieng."
    if ($Key -in ('tunnel', 'controlTunnel')) { Write-Host 'Sao chep link tai dong HTTPS_URL trong cua so Cloudflare.' }
}

function Stop-Managed([string]$Key) {
    $s = $services[$Key]
    $p = Find-Managed $Key
    if (-not $p) {
        if (Is-Active $Key) {
            Write-Host "$($s.Label): mo ngoai menu. Nhan Ctrl+C tai cua so da bat dich vu nay." -ForegroundColor Yellow
            return $false
        }
        Write-Host "$($s.Label): dang tat."
        return $true
    }
    $helper = Join-Path $PSScriptRoot 'send-project-console-interrupt.ps1'
    $command = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -TargetId {1} -Started {2}' -f `
        $helper, $p.ProcessId, $p.CreationDate.ToUniversalTime().Ticks.ToString()
    $signal = Start-Process -FilePath 'powershell.exe' -ArgumentList $command -WindowStyle Hidden -Wait -PassThru
    if ($signal.ExitCode -ne 0) {
        Write-Host "$($s.Label): khong gui duoc lenh dung an toan. Hay nhan Ctrl+C trong cua so dich vu." -ForegroundColor Yellow
        return $false
    }
    $deadline = (Get-Date).AddSeconds(7)
    while ((Is-Active $Key) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    if (Is-Active $Key) {
        Write-Host "$($s.Label): chua tat. Mo cua so dich vu de kiem tra; menu khong ep tat." -ForegroundColor Yellow
        return $false
    }
    if (-not (Find-Managed $Key)) { Remove-Item -LiteralPath (State-Path $Key) -ErrorAction SilentlyContinue }
    Write-Host "$($s.Label): da ngung. Neu cua so hoi Terminate batch job, nhap Y de dong."
    return $true
}

function Show-Status {
    foreach ($key in $services.Keys) {
        $s = $services[$key]
        $managed = [bool](Find-Managed $key)
        $active = Is-Active $key
        $detail = if ($active -and $managed) { 'Dang chay (qua menu)' }
            elseif ($active) { 'Dang mo ngoai menu / cong da dung' }
            elseif ($managed) { 'Da mo cua so - kiem tra log neu chua san sang' }
            else { 'Dang tat' }
        $label = if ($s.Port) { "$($s.Label) :$($s.Port)" } else { $s.Label }
        Write-Host ('{0,-25} {1}' -f $label, $detail)
    }
}

function Start-Control {
    Start-Managed backend
    Start-Managed frontend
    Write-Host 'Web dieu khien: http://localhost:5173'
}
function Start-Data {
    Start-Managed influx
    Start-Managed data
    Write-Host 'Web giam sat: http://127.0.0.1:3100'
    if (-not (Test-Listening 3001) -and -not (Find-Managed backend)) {
        Write-Host 'Bat them Backend (muc 2) neu can dong bo luot chay moi.'
    }
}
function Stop-Data {
    $closed = Stop-Managed tunnel
    if (-not $closed) { return $false }
    $web = Stop-Managed data
    if (-not $web) { return $false }
    return (Stop-Managed influx)
}
function Stop-Control {
    $closed = Stop-Managed controlTunnel
    if (-not $closed) { return $false }
    $front = Stop-Managed frontend
    $back = Stop-Managed backend
    return ($back -and $front)
}
function Confirm-ControlStopped {
    if (-not (Find-Managed backend) -and -not (Find-Managed controlTunnel)) { return $true }
    Write-Host 'Dung robot an toan va ngat nguon motor truoc khi dung Backend hoac tunnel dieu khien.' -ForegroundColor Yellow
    return (Read-Host 'Nhap DUNG de xac nhan') -ceq 'DUNG'
}

if ($Action -eq 'Status') { Show-Status; exit 0 }
while ($true) {
    Write-Host ''
    Write-Host '==== DRobotExam | QUAN LY DU AN ====' -ForegroundColor Cyan
    Write-Host '1. Bat tat ca dich vu noi bo'
    Write-Host '2. Bat Web dieu khien va Backend'
    Write-Host '3. Bat Web giam sat va InfluxDB'
    Write-Host '4. Bat Cloudflare Tunnel cho Web giam sat'
    Write-Host '5. Tat rieng Cloudflare Tunnel'
    Write-Host '6. Tat Web giam sat, InfluxDB va tunnel'
    Write-Host '7. Tat Web dieu khien, Backend va tunnel dieu khien'
    Write-Host '8. Tat cac dich vu da bat tu menu'
    Write-Host '9. Xem trang thai'
    Write-Host '10. Bat Cloudflare Tunnel cho Web dieu khien'
    Write-Host '11. Tat rieng Cloudflare Tunnel dieu khien'
    Write-Host '0. Dong menu (giu nguyen cac dich vu)'
    $choice = Read-Host 'Chon'
    if ($choice -eq '0') { break }
    try {
        switch ($choice) {
            '1' { Start-Control; Start-Data }
            '2' { Start-Control }
            '3' { Start-Data }
            '4' { Start-Managed tunnel }
            '5' { [void](Stop-Managed tunnel) }
            '6' { [void](Stop-Data) }
            '7' { if (Confirm-ControlStopped) { [void](Stop-Control) } }
            '8' { if (Confirm-ControlStopped) { [void](Stop-Data); [void](Stop-Control) } }
            '9' { Show-Status }
            '10' { Start-Managed controlTunnel }
            '11' { if (Find-Managed controlTunnel) {
                       if (Confirm-ControlStopped) { [void](Stop-Managed controlTunnel) }
                   } else { [void](Stop-Managed controlTunnel) } }
            default { Write-Host 'Lua chon khong hop le.' }
        }
    } catch { Write-Host $_.Exception.Message -ForegroundColor Red }
}
