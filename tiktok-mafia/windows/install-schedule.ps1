<#
  РАСПИСАНИЕ ЭФИРА (Windows).

  Регистрирует две задачи в Планировщике заданий: каждый день в Start —
  запуск эфира, в Stop — остановка. Задачи работают, пока ты вошёл в
  Windows (OBS нужен рабочий стол): компьютер не выключать, сон отключить.

  powershell -ExecutionPolicy Bypass -File windows\install-schedule.ps1 -Start 20:00 -Stop 23:00
  Убрать расписание:  ... install-schedule.ps1 -Remove
#>
param(
  [string]$Start = '20:00',
  [string]$Stop = '23:00',
  [switch]$Remove
)
$Names = 'Мафия — старт эфира', 'Мафия — стоп эфира'
foreach ($n in $Names) { Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction SilentlyContinue }
if ($Remove) { Write-Host 'Расписание удалено'; exit 0 }

$ps = (Get-Command powershell).Source
$user = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
# старт: задача живёт всё время эфира, поэтому без ограничения по времени
$set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries -WakeToRun

$startAction = New-ScheduledTaskAction -Execute $ps -Argument "-ExecutionPolicy Bypass -WindowStyle Minimized -File `"$PSScriptRoot\start-stream.ps1`""
$stopAction = New-ScheduledTaskAction -Execute $ps -Argument "-ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSScriptRoot\stop-stream.ps1`""

Register-ScheduledTask -TaskName $Names[0] -Action $startAction -Trigger (New-ScheduledTaskTrigger -Daily -At $Start) -Principal $principal -Settings $set | Out-Null
Register-ScheduledTask -TaskName $Names[1] -Action $stopAction -Trigger (New-ScheduledTaskTrigger -Daily -At $Stop) -Principal $principal -Settings $set | Out-Null

Write-Host "Готово: эфир каждый день с $Start до $Stop."
Write-Host 'Проверить: Планировщик заданий → Библиотека → задачи «Мафия — …» (правый клик → Выполнить).'
Write-Host 'Важно: в Электропитании отключи сон, компьютер должен быть включён и ты — вошёл в Windows.'
