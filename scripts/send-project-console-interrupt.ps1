param(
    [Parameter(Mandatory = $true)][int]$TargetId,
    [Parameter(Mandatory = $true)][string]$Started
)

$ErrorActionPreference = 'Stop'
$p = Get-CimInstance Win32_Process -Filter "ProcessId = $TargetId AND Name = 'cmd.exe'"
if (-not $p -or $p.CreationDate.ToUniversalTime().Ticks.ToString() -ne $Started) { exit 1 }

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ProjectConsole {
    public delegate bool ConsoleHandler(uint controlEvent);
    private static readonly ConsoleHandler IgnoreInterrupt = code => code == 0 || code == 1;
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern uint GetConsoleProcessList([Out] uint[] list, uint count);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);
    public static bool IgnoreInterrupts() { return SetConsoleCtrlHandler(IgnoreInterrupt, true); }
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool GenerateConsoleCtrlEvent(uint controlEvent, uint groupId);
}
'@

$null = [ProjectConsole]::FreeConsole()
if (-not [ProjectConsole]::AttachConsole($TargetId)) { exit 2 }
try {
    $processes = New-Object 'uint32[]' 256
    $count = [ProjectConsole]::GetConsoleProcessList($processes, $processes.Length)
    if ($count -lt 2 -or $count -gt $processes.Length) { exit 3 }
    $attached = @($processes[0..($count - 1)])
    if ($attached -notcontains $TargetId) { exit 3 }
    # An interrupt goes to the attached console, not just its title or one PID.
    # Refuse when any occupant does not belong to the managed command window.
    $parents = @{}
    foreach ($proc in Get-CimInstance Win32_Process) {
        $parents[[uint32]$proc.ProcessId] = [uint32]$proc.ParentProcessId
    }
    foreach ($child in $attached) {
        if ($child -eq $PID) { continue }
        $cursor = $child
        for ($i = 0; $i -lt 32 -and $cursor -and $cursor -ne $TargetId; $i++) { $cursor = $parents[$cursor] }
        if ($cursor -ne $TargetId) { exit 3 }
    }
    # Ctrl+C can be ignored by inherited process-group settings on Windows.
    # Ctrl+Break reliably reaches the verified, isolated console.
    if (-not [ProjectConsole]::IgnoreInterrupts()) { exit 4 }
    if (-not [ProjectConsole]::GenerateConsoleCtrlEvent(1, 0)) { exit 4 }
    Start-Sleep -Milliseconds 250
    exit 0
} finally {
    $null = [ProjectConsole]::FreeConsole()
}
