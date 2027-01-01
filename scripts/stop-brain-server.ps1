<#
.SYNOPSIS
  Stop the Brain Server + web app: the live scheduled tasks and/or the start-brain-server.ps1 launcher.

.DESCRIPTION
  1. Launcher: kills the full process tree recorded in run/brain-server.pid (taskkill /T catches the
     cmd -> npm -> concurrently -> tsx/vite descendants that a plain Stop-Process would miss).
  2. Live app: when run from the main checkout on a machine with the ORA-LiveCC-server / ORA-LiveCC-web
     scheduled tasks, also stops those tasks and their supervisor and node processes, then fails (exit 1)
     if either port still answers. From a linked worktree the live app is never touched.

  Safe to run even if nothing is running -- reports and exits cleanly.

  The scheduled tasks start the app again at the next logon. To bring the live app back now, run
  start-brain-server.ps1 from the main checkout.

.EXAMPLE
  pwsh -File scripts/stop-brain-server.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $repo 'run\brain-server.pid'

# Local 'Continue': under Windows PowerShell 5.1 a native command's redirected stderr is a terminating error when
# the preference is 'Stop', and taskkill writes to stderr for a PID already taken down by an earlier tree kill.
function Stop-Tree($id) { $ErrorActionPreference = 'Continue'; taskkill /PID $id /T /F 2>&1 | Out-Null }

if (Test-Path $pidFile) {
  $targetPid = Get-Content $pidFile -ErrorAction SilentlyContinue
  if ($targetPid -and (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) {
    Stop-Tree $targetPid
    Write-Host "Stopped Brain Server + web app (was pid $targetPid)."
  } else {
    Write-Host "pid $targetPid is not running -- already stopped."
  }
  Remove-Item $pidFile -ErrorAction SilentlyContinue
} else {
  Write-Host 'No run/brain-server.pid found.'
}

# The live tasks belong to this machine, not to a worktree: only the main checkout (.git is a folder) manages them.
$roles = @()
if ((Test-Path (Join-Path $repo '.git') -PathType Container) -and (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue)) {
  $roles = @('server', 'web' | Where-Object { Get-ScheduledTask -TaskName "ORA-LiveCC-$_" -ErrorAction SilentlyContinue })
}
if (-not $roles.Count) { exit 0 }

# The launch arguments must stay in step with the machine-local run-live.ps1. If they drift, the check below fails.
$childArgs = @{
  server = '*node_modules\tsx\dist\cli.mjs server\index.ts*'
  web    = '*node_modules/vite/bin/vite.js preview --config vite.live.config.ts*'
}
$urls = @{ server = 'http://127.0.0.1:8911/api/snapshot'; web = 'http://127.0.0.1:5273/' }

foreach ($role in $roles) { Stop-ScheduledTask -TaskName "ORA-LiveCC-$role" -ErrorAction SilentlyContinue }
$procs = @(Get-CimInstance Win32_Process)
foreach ($role in $roles) {
  # Supervisors first, so none restarts a child that was just killed; then any orphaned child.
  $supervisors = @($procs | Where-Object { $_.ProcessId -ne $PID -and $_.Name -match 'powershell|pwsh|conhost' -and $_.CommandLine -like "*run-live.ps1*-Role $role*" })
  $children = @($procs | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like $childArgs[$role] })
  foreach ($p in $supervisors + $children) { Stop-Tree $p.ProcessId }
  Write-Host "Stopped ORA-LiveCC-$role ($($supervisors.Count) supervisor(s), $($children.Count) node process(es))."
}

# Any HTTP reply (even an error status) or a timeout means something is still listening.
function Test-Answering($url) {
  try { Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 5 | Out-Null; return $true }
  catch { return [bool]$_.Exception.Response -or "$($_.Exception.Message)" -match 'timed out|Timeout|canceled' }
}
$left = @($roles | ForEach-Object { $urls[$_] })
for ($try = 0; $try -lt 10 -and $left.Count; $try++) {
  $left = @($left | Where-Object { Test-Answering $_ })
  if ($left.Count) { Start-Sleep -Seconds 2 }
}
if ($left.Count) {
  Write-Host "ERROR: $($left -join ', ') still answers -- something else is serving it." -ForegroundColor Red
  exit 1
}
Write-Host 'Live app stopped.'
exit 0
