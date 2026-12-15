param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Enable', 'Disable', 'Start', 'Stop', 'Restart', 'Status', 'Toggle', 'ToggleAutostart')]
    [string]$Action
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$startupFolder = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startupFolder 'DRobotExam.lnk'

function Get-ProjectProcesses {
    # Match exact project launcher/CLI paths, never kill a process merely for occupying a port.
    $backendBat = Join-Path $projectRoot 'start_iot_backend.bat'
    $frontendBat = Join-Path $projectRoot 'start_iot_frontend.bat'
    $tsx = Join-Path $projectRoot 'node_modules\.bin\\..\tsx\dist\cli.mjs'
    $vite = Join-Path $projectRoot 'node_modules\.bin\\..\vite\bin\vite.js'
    @(Get-CimInstance Win32_Process | Where-Object {
        $_.CommandLine -and (($_.Name -eq 'cmd.exe' -and ($_.CommandLine.Contains($backendBat) -or $_.CommandLine.Contains($frontendBat))) -or
        ($_.Name -eq 'node.exe' -and (
            ($_.CommandLine.Contains($tsx) -and $_.CommandLine -match 'watch\s+src/server\.ts') -or
            $_.CommandLine.Contains($vite))))
    })
}

function Stop-Project {
    $processes = @(Get-ProjectProcesses)
    $ids = @($processes | ForEach-Object { $_.ProcessId })
    foreach ($item in $processes) {
        if ($ids -contains $item.ParentProcessId) { continue }
        if (Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue) {
            # /T targets only this verified launcher's descendants. Forced process termination
            # leaves SQLite to recover any uncommitted transaction on next open.
            & taskkill.exe /PID $item.ProcessId /T /F | Out-Host
            if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue)) {
                throw "Could not stop project process $($item.ProcessId)."
            }
        }
    }
    Write-Host 'STOPPED: identified project servers only. Database and autostart setting are unchanged.'
}

function Start-ProjectWindow {
    param([string]$Name, [string]$Script, [int]$Port)

    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listeners.Port -contains $Port) {
        Write-Host "$Name`: port $Port is already in use. Not starting a duplicate; check the existing application if needed."
        return
    }

    $scriptPath = Join-Path $projectRoot $Script
    Start-Process -FilePath $env:ComSpec `
        -ArgumentList ('/d /k ""{0}""' -f $scriptPath) `
        -WorkingDirectory $projectRoot -WindowStyle Minimized | Out-Null
    Write-Host "$Name`: launch requested (minimized window). Check that window for errors."
}

try {
    if ($Action -eq 'ToggleAutostart') {
        if (Test-Path -LiteralPath $shortcutPath) { $Action = 'Disable' } else { $Action = 'Enable' }
    }
    if ($Action -eq 'Toggle') {
        if (@(Get-ProjectProcesses).Count -gt 0) { $Action = 'Stop' } else { $Action = 'Start' }
    }
    if ($Action -eq 'Restart') { Stop-Project; $Action = 'Start' }
    switch ($Action) {
        'Status' {
            Write-Host ('Autostart: ' + $(if (Test-Path -LiteralPath $shortcutPath) { 'ENABLED' } else { 'DISABLED' }))
            Get-ProjectProcesses | Select-Object ProcessId, Name, CommandLine | Format-Table -AutoSize
        }
        'Stop' { Stop-Project }
        'Enable' {
            $shell = New-Object -ComObject WScript.Shell
            $shortcut = $shell.CreateShortcut($shortcutPath)
            $shortcut.TargetPath = $env:ComSpec
            $shortcut.Arguments = '/d /c ""{0}""' -f (Join-Path $projectRoot 'start_all.bat')
            $shortcut.WorkingDirectory = $projectRoot
            $shortcut.WindowStyle = 7
            $shortcut.Description = 'Start DRobotExam backend and frontend at Windows sign-in'
            $shortcut.Save()
            Write-Host 'ENABLED: backend and frontend will start at your next Windows sign-in.'
            Write-Host 'This applies only to the current Windows user. Administrator rights are not required.'
            Write-Host "Shortcut: $shortcutPath"
        }
        'Disable' {
            if (Test-Path -LiteralPath $shortcutPath) {
                Remove-Item -LiteralPath $shortcutPath
            }
            Write-Host 'DISABLED: backend and frontend will not auto-start at Windows sign-in.'
            Write-Host 'Already running servers are NOT stopped. Close their windows to stop them.'
        }
        'Start' {
            if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'backend\.env'))) {
                throw 'Missing backend\.env. Follow README.md to configure the backend first.'
            }
            if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'node_modules'))) {
                throw 'Missing node_modules. Install the project dependencies first (see README.md).'
            }

            $portableNode = Join-Path $projectRoot '.tools\node-v22.23.3-win-x64'
            if (Test-Path -LiteralPath (Join-Path $portableNode 'node.exe')) {
                $env:PATH = "$portableNode;$env:PATH"
            }
            if (-not (Get-Command node.exe -ErrorAction SilentlyContinue) -or
                -not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
                throw 'Node.js and npm were not found. Install Node.js 20.19+ (see README.md).'
            }

            $backendPort = 3001
            foreach ($line in Get-Content -LiteralPath (Join-Path $projectRoot 'backend\.env')) {
                if ($line -match '^\s*PORT\s*=\s*["\x27]?(\d+)["\x27]?\s*(?:#.*)?$') {
                    $backendPort = [int]$Matches[1]
                }
            }
            Start-ProjectWindow -Name 'Backend' -Script 'start_iot_backend.bat' -Port $backendPort
            Start-ProjectWindow -Name 'Frontend' -Script 'start_iot_frontend.bat' -Port 5173
            Write-Host 'Dashboard: http://localhost:5173'
        }
    }
    exit 0
} catch {
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
