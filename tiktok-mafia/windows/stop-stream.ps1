<#
  ОСТАНОВКА ЭФИРА (Windows).

  Закрывает OBS (трансляция завершается), затем даёт знак start-stream.ps1
  остановить сервер и мост.

  powershell -ExecutionPolicy Bypass -File windows\stop-stream.ps1
#>
$Root = Split-Path -Parent $PSScriptRoot
New-Item -ItemType Directory -Force -Path (Join-Path $Root 'logs') | Out-Null

# OBS: сначала мягко (как крестик), через 20 секунд — принудительно
if (Get-Process obs64 -ErrorAction SilentlyContinue) {
  & taskkill /IM obs64.exe | Out-Null
  for ($i = 0; $i -lt 20 -and (Get-Process obs64 -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
  if (Get-Process obs64 -ErrorAction SilentlyContinue) { & taskkill /F /IM obs64.exe | Out-Null }
}

# сигнал присмотру в start-stream.ps1
Set-Content (Join-Path $Root 'logs\stop.flag') (Get-Date)
Write-Host 'Эфир остановлен'
