$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$proxyScript = Join-Path $root 'scripts\quick-tunnel-proxy.mjs'
$gateways = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.IndexOf($proxyScript, [StringComparison]::OrdinalIgnoreCase) -ge 0
})
if ($gateways.Count -eq 0) {
    Write-Host 'Khong co HTTPS Tunnel cua du an nay dang chay.'
    exit 0
}
Write-Host 'Dung robot truoc khi tat duong truy cap HTTPS.'
$confirmation = Read-Host 'Nhap DUNG de tat Tunnel (khong tat Backend da chay rieng)'
if ($confirmation -cne 'DUNG') {
    Write-Host 'Da huy; khong dung tien trinh nao.'
    exit 0
}
foreach ($gateway in $gateways) {
    # Stop only this project's gateway. Its Python supervisor then cleans up
    # its own cloudflared process, leaving a reused backend untouched.
    $process = Get-Process -Id $gateway.ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $process) {
        Stop-Process -InputObject $process
    }
}
Write-Host 'Da yeu cau dung HTTPS Tunnel cua du an.'
