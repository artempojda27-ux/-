<#
  АВТОЗАПУСК ЭФИРА (Windows).

  Запускает сервер игры, мост к TikTok и OBS с трансляцией. Пока работает,
  следит за ними: упал сервер или мост — перезапускает через 5 секунд.
  Останавливается скриптом stop-stream.ps1 (или в назначенное время из
  планировщика, см. install-schedule.ps1).

  Ручной запуск:  powershell -ExecutionPolicy Bypass -File windows\start-stream.ps1
  Журналы:        logs\<дата>\server.log, bridge.log, start.log
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot           # папка tiktok-mafia
$Day = Get-Date -Format 'yyyy-MM-dd'
$Logs = Join-Path $Root "logs\$Day"
New-Item -ItemType Directory -Force -Path $Logs | Out-Null
$StopFlag = Join-Path $Root 'logs\stop.flag'
Remove-Item $StopFlag -ErrorAction SilentlyContinue
function Log($m) { $l = "$(Get-Date -Format 'HH:mm:ss')  $m"; Write-Host $l; Add-Content (Join-Path $Logs 'start.log') $l }

# ── настройки из stream.env ──
$EnvFile = Join-Path $PSScriptRoot 'stream.env'
if (-not (Test-Path $EnvFile)) { Log "Нет файла $EnvFile — скопируй stream.env.example в stream.env и заполни"; exit 1 }
$Cfg = @{}
foreach ($line in Get-Content $EnvFile -Encoding UTF8) {
  if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$') { $Cfg[$Matches[1]] = $Matches[2] }
}
foreach ($k in 'ANTHROPIC_API_KEY', 'TIKTOK_USER', 'STREAM_LANG') {
  if ($Cfg[$k]) { [Environment]::SetEnvironmentVariable($k, $Cfg[$k], 'Process') }
}
if (-not $Cfg['ANTHROPIC_API_KEY']) { Log 'Внимание: нет ANTHROPIC_API_KEY — реплики будут заглушками' ; $env:PROVIDER = 'mock' }

$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) { Log 'Не найден Node.js — установи с nodejs.org'; exit 1 }
if (-not (Test-Path (Join-Path $Root 'node_modules'))) {
  Log 'Ставлю зависимости (npm install)...'
  Push-Location $Root; & npm install --no-audit --no-fund | Out-Null; Pop-Location
}

# ── процесс под присмотром: упал — запускаем снова ──
function Start-Watched($name, $script) {
  $out = Join-Path $Logs "$name.log"
  $p = Start-Process -FilePath $Node -ArgumentList $script -WorkingDirectory $Root -WindowStyle Hidden `
    -RedirectStandardOutput $out -RedirectStandardError (Join-Path $Logs "$name.err.log") -PassThru
  Log "$name запущен (pid $($p.Id))"
  return $p
}

$Server = Start-Watched 'server' 'server.js'
# ждём, пока сервер ответит: OBS должен открыть уже работающую сцену
$ok = $false
for ($i = 0; $i -lt 40; $i++) {
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://localhost:3000/scene.html' | Out-Null; $ok = $true; break } catch { Start-Sleep 1 }
}
if (-not $ok) { Log 'Сервер не отвечает на localhost:3000 — смотри logs\server.err.log' }

$Bridge = $null
if ($Cfg['TIKTOK_USER']) { $Bridge = Start-Watched 'bridge' 'tiktok-bridge.js' } else { Log 'Нет TIKTOK_USER — мост к TikTok не запускаю' }

# ── OBS ──
$Obs = $Cfg['OBS_PATH']
if ($Obs -and (Test-Path $Obs)) {
  if (Get-Process obs64 -ErrorAction SilentlyContinue) { Log 'OBS уже открыт — не трогаю' }
  else {
    $obsArgs = @('--disable-shutdown-check', '--minimize-to-tray')
    if ($Cfg['OBS_SCENE']) { $obsArgs += @('--scene', "`"$($Cfg['OBS_SCENE'])`"") }
    if ($Cfg['OBS_AUTOSTREAM'] -ne '0') { $obsArgs += '--startstreaming' }
    # OBS ищет свои файлы рядом с exe — запускаем из его папки
    Start-Process -FilePath $Obs -ArgumentList $obsArgs -WorkingDirectory (Split-Path $Obs) | Out-Null
    Log "OBS запущен: $($obsArgs -join ' ')"
  }
} else { Log "OBS не найден по пути '$Obs' — проверь OBS_PATH в stream.env" }

# ── присмотр ──
Log 'Эфир идёт. Остановить: windows\stop-stream.ps1'
while (-not (Test-Path $StopFlag)) {
  Start-Sleep 5
  if ($Server.HasExited) { Log "сервер упал (код $($Server.ExitCode)) — перезапуск"; $Server = Start-Watched 'server' 'server.js' }
  if ($Bridge -and $Bridge.HasExited) { $Bridge = Start-Watched 'bridge' 'tiktok-bridge.js' }
}

Log 'Получен сигнал остановки'
foreach ($p in @($Bridge, $Server)) { if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
Remove-Item $StopFlag -ErrorAction SilentlyContinue
Log 'Сервер и мост остановлены'
