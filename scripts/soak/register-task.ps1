<#
.SYNOPSIS
  Register (or remove) the dsh-desktop 72h soak probe as a Windows Task Scheduler task.

.DESCRIPTION
  Run this ONLY after the user explicitly authorized creating the soak task (plan W4.1).
  It does not start the probe immediately: the first trigger fires one minute after
  registration, then every 5 minutes. The probe itself disables the task when the valid
  72h window (or the hard 120h lifetime) is reached and writes the summary.

  Task lifetime is 240h by default: the probe's base lifetime is 120h and one window
  reopen after a reboot extends its end to windowStart + 72h + 1h, so the scheduler's
  repetition duration must outlive that. The probe's own stop is the authority.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\soak\register-task.ps1 `
    -TaskName DSH-Desktop-Soak `
    -Scope "$env:LOCALAPPDATA\dsh-desktop-soak\soak-scope.json"

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\soak\register-task.ps1 -Remove
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$TaskName = 'DSH-Desktop-Soak',
  [string]$Scope = (Join-Path $env:LOCALAPPDATA 'dsh-desktop-soak\soak-scope.json'),
  [string]$NodePath = '',
  [string]$ProbePath = '',
  [ValidateRange(1, 720)][int]$DurationHours = 240,
  [ValidateRange(1, 30)][int]$RunLimitMinutes = 30,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'

if ($Remove) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Host "soak: task '$TaskName' is not registered; nothing to remove"
    return
  }
  if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister soak probe task')) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "soak: task '$TaskName' removed"
  }
  return
}

if (-not $NodePath) { $NodePath = (Get-Command node -ErrorAction Stop).Source }
if (-not $ProbePath) { $ProbePath = (Resolve-Path (Join-Path $PSScriptRoot '..\dev-soak-probe.mjs')).Path }

if (-not (Test-Path -LiteralPath $NodePath)) { throw "soak: node executable not found: $NodePath" }
if (-not (Test-Path -LiteralPath $ProbePath)) { throw "soak: probe script not found: $ProbePath" }
if (-not (Test-Path -LiteralPath $Scope)) {
  throw "soak: soak-scope.json not found: $Scope. Generate and have the user confirm it first (scripts/soak/README.md)."
}

$nodeMajor = [int](& $NodePath -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 18) { throw "soak: Node 18+ required, got $nodeMajor" }

$repoRoot = Split-Path (Split-Path $ProbePath -Parent) -Parent
$arguments = '"{0}" --scope "{1}" --task-name "{2}" --json' -f $ProbePath, $Scope, $TaskName
$action = New-ScheduledTaskAction -Execute $NodePath -Argument $arguments -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) `
  -RepetitionInterval (New-TimeSpan -Minutes 5) `
  -RepetitionDuration (New-TimeSpan -Hours $DurationHours)
$principal = New-ScheduledTaskPrincipal -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes $RunLimitMinutes)

$description = 'dsh-desktop 72h soak probe: one-shot every 5 min; read-only GET /shell/status; self-disables at completion'

if ($PSCmdlet.ShouldProcess($TaskName, 'Register soak probe task')) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Description $description | Out-Null
  $registered = Get-ScheduledTask -TaskName $TaskName
  Write-Host "soak: task registered"
  Write-Host "  name:        $($registered.TaskName)"
  Write-Host "  state:       $($registered.State) (first run ~1 minute after registration)"
  Write-Host "  interval:    5 minutes for $DurationHours h"
  Write-Host "  node:        $NodePath"
  Write-Host "  probe:       $ProbePath"
  Write-Host "  scope:       $Scope"
  Write-Host "  working dir: $repoRoot"
  Write-Host "  stop:        the probe disables this task at completion; manual removal: -Remove"
}
