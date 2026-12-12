# Windows Scheduled Task installer for AgyLink Daemon (runs as current user at logon)
param(
  [string]$RepoDir = "$env:USERPROFILE\Projects\agy-link",
  [string]$RelayUrl = "wss://your-relay-domain/agy/ws",
  [string]$DeviceName = $env:COMPUTERNAME
)

$ErrorActionPreference = "Stop"
$NodeExe = (Get-Command node).Source
$DaemonEntry = Join-Path $RepoDir "apps\daemon\dist\index.js"

if (-not (Test-Path $DaemonEntry)) {
  throw "Missing $DaemonEntry — run 'pnpm build' in the repository root first."
}

# `set "NAME=value"` keeps the value exact. The unquoted form `set NAME=value && next` stores the
# space before `&&` as part of the value, which broke the relay URL.
$EnvWrapper = "set `"AGY_LINK_RELAY_URL=$RelayUrl`"&& set `"AGY_LINK_DEVICE_NAME=$DeviceName`"&& `"$NodeExe`" `"$DaemonEntry`" start"
$Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c $EnvWrapper"
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName "AgyLinkDaemon" -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null

Write-Host "Registered scheduled task AgyLinkDaemon for device '$DeviceName'."
Write-Host "Start now:         Start-ScheduledTask -TaskName 'AgyLinkDaemon'"
Write-Host "Check relay/deps:  `"$NodeExe`" `"$DaemonEntry`" doctor"
Write-Host "Generate pair code: `"$NodeExe`" `"$DaemonEntry`" pair"
