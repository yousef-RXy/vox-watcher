$ErrorActionPreference = 'Stop'

$TaskName = 'VoxWatcherScheduler'
$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$NodePath = (Get-Command node).Source
$VbsPath = Join-Path $ProjectDir 'scripts\run-hidden.vbs'

$VbsContent = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$ProjectDir"
sh.Run """$NodePath"" --env-file=.env --import tsx scripts/local-scheduler.ts", 0, False
"@
Set-Content -Path $VbsPath -Value $VbsContent -Encoding ASCII

$Action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$VbsPath`"" -WorkingDirectory $ProjectDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host "Installed and started background task '$TaskName'."
Write-Host "Logs: $ProjectDir\logs\scheduler.log"
Write-Host "Config: $ProjectDir\schedule.config.json"
