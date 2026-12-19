<#
.SYNOPSIS
Arranca VoiceStudio + el bot de Discord y deja una ventana con los logs.

.DESCRIPTION
1. Cierra cualquier instancia vieja del bot.
2. Levanta el backend de VoiceStudio si no responde en /health.
3. Verifica que el modelo de Ollama este descargado.
4. Arranca el bot con bun y espera a que diga "conectado".
5. Abre una ventana con los logs en vivo (show-logs.ps1).
6. Se queda vigilando: si VoiceStudio se cae, lo vuelve a levantar.

USO
  PowerShell -ExecutionPolicy Bypass -File "D:\Ia voice discord\discord-bot\start-bot.ps1"

Dejar esta ventana abierta. Cerrarla no apaga el bot, pero si deja de vigilar
el backend. Para apagar el bot:
  Get-CimInstance Win32_Process -Filter "Name='bun.exe'" |
    Where-Object { $_.CommandLine -match 'src/index' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
#>

$ErrorActionPreference = 'Continue'

$root       = Split-Path -Parent $MyInvocation.MyCommand.Path
$botOut     = Join-Path $root 'output.log'
$botErr     = Join-Path $root 'error.log'
$backendOut = Join-Path $root 'backend.log'
$backendErr = Join-Path $root 'backend.err.log'
$showLogs   = Join-Path $root 'show-logs.ps1'
$python     = 'D:\Ia voice discord\VoiceStudio\.venv\Scripts\python.exe'
$voiceRoot  = 'D:\Ia voice discord\VoiceStudio'
$bun        = 'C:\Users\imusm\.bun\bin\bun.exe'
$health     = 'http://127.0.0.1:3900/health'
$model      = 'gemma4:12b'

function Get-BackendState {
    # 'ok'      -> /health answered 200
    # 'loading' -> 503: the process is up but the engines are still warming
    # 'down'    -> nothing is listening
    try {
        $null = Invoke-RestMethod -Uri $health -TimeoutSec 10
        return 'ok'
    } catch {
        $status = $null
        try { $status = [int]$_.Exception.Response.StatusCode } catch { }
        if ($status -eq 503) { return 'loading' }
        return 'down'
    }
}

function Test-Backend {
    return (Get-BackendState) -eq 'ok'
}

function Test-PortOpen {
    # During a model load the backend's event loop is blocked, so /health can
    # time out while the process is perfectly alive. Never start a second copy:
    # first ask whether something is already listening on 3900.
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect('127.0.0.1', 3900, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(1000)
        return ($ok -and $client.Connected)
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Start-Backend {
    return Start-Process -FilePath $python `
        -ArgumentList @('-m', 'uvicorn', 'main:app', '--app-dir', 'backend', '--host', '127.0.0.1', '--port', '3900') `
        -WorkingDirectory $voiceRoot -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput $backendOut -RedirectStandardError $backendErr
}

function Wait-Backend([int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    $last = Get-BackendState
    while ((Get-Date) -lt $deadline) {
        $state = Get-BackendState
        if ($state -eq 'ok') { return $true }
        if ($state -eq 'loading' -and $last -ne 'loading') {
            Write-Host '  proceso arriba, cargando motores (503)...' -ForegroundColor DarkGray
        }
        $last = $state
        Start-Sleep -Seconds 2
    }
    return $false
}

# --- 1. Cerrar el bot anterior -------------------------------------------
Write-Host '=== 1/5 Cerrando bot anterior ===' -ForegroundColor Cyan
$old = Get-CimInstance Win32_Process -Filter "Name='bun.exe'" |
    Where-Object { $_.CommandLine -match 'run start|src/index' }
if ($old) {
    foreach ($p in $old) {
        try {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
            Write-Host "  cerre el proceso $($p.ProcessId)" -ForegroundColor Yellow
        } catch { }
    }
    Start-Sleep -Seconds 2
} else {
    Write-Host '  no habia ninguno corriendo' -ForegroundColor DarkGray
}

# --- 2. Backend de VoiceStudio -------------------------------------------
Write-Host '=== 2/5 VoiceStudio backend ===' -ForegroundColor Cyan
$backendState = Get-BackendState
if ($backendState -eq 'ok') {
    Write-Host '  ya estaba arriba en http://127.0.0.1:3900' -ForegroundColor Yellow
} elseif ($backendState -eq 'loading' -or (Test-PortOpen)) {
    Write-Host '  el proceso ya existe y esta cargando motores; espero' -ForegroundColor Yellow
    if (-not (Wait-Backend 300)) {
        Write-Warning '  sigue sin responder despues de 300 s; mira backend.err.log'
    }
} else {
    Write-Host '  levantando (tarda ~50 s)...' -ForegroundColor Green
    $backendProc = Start-Backend
    if (Wait-Backend 180) {
        Write-Host "  listo (pid $($backendProc.Id))" -ForegroundColor Green
    } else {
        Write-Warning '  no respondio en 180 s. Ultimas lineas de backend.err.log:'
        Get-Content -LiteralPath $backendErr -Tail 15 -Encoding utf8 -ErrorAction SilentlyContinue
    }
}

# --- 3. Modelo de Ollama -------------------------------------------------
Write-Host '=== 3/5 Modelo de Ollama ===' -ForegroundColor Cyan
$hasModel = $false
try {
    $tags = Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 5
    $hasModel = @($tags.models | Where-Object { $_.name -like "$model*" }).Count -gt 0
} catch {
    Write-Host '  Ollama no responde en 11434. Abrilo y volve a intentar.' -ForegroundColor Red
}

if (-not $hasModel) {
    if (Get-Command ollama -ErrorAction SilentlyContinue) {
        Write-Host "  descargando $model (puede tardar bastante)..." -ForegroundColor Yellow
        & ollama pull $model
    } else {
        Write-Warning "  falta $model y no encuentro el comando ollama en el PATH."
    }
} else {
    Write-Host "  $model listo" -ForegroundColor Green
}

# --- 4. Bot de Discord ---------------------------------------------------
Write-Host '=== 4/5 Arrancando el bot ===' -ForegroundColor Cyan
Remove-Item -LiteralPath $botOut, $botErr -ErrorAction SilentlyContinue
$botProc = Start-Process -FilePath $bun `
    -ArgumentList @('run', 'src/index.ts') -WorkingDirectory $root -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $botOut -RedirectStandardError $botErr

$deadline = (Get-Date).AddSeconds(150)
$ready = $false
while ((Get-Date) -lt $deadline) {
    if ($botProc.HasExited) { break }
    if ((Test-Path -LiteralPath $botOut) -and
        (Select-String -LiteralPath $botOut -Pattern 'conectado' -Quiet -Encoding utf8)) {
        $ready = $true
        break
    }
    Start-Sleep -Seconds 2
}

if ($botProc.HasExited) {
    Write-Host "  el bot se cerro (codigo $($botProc.ExitCode)). Esto dijo:" -ForegroundColor Red
    Get-Content -LiteralPath $botErr -Tail 15 -Encoding utf8 -ErrorAction SilentlyContinue
    Read-Host 'Enter para salir'
    exit 1
}
if ($ready) {
    Write-Host '  conectado a Discord' -ForegroundColor Green
} else {
    Write-Warning '  sigue arrancando; mira la ventana de logs.'
}

# --- 5. Logs en vivo + vigilancia ---------------------------------------
Write-Host '=== 5/5 Abriendo la ventana de logs ===' -ForegroundColor Cyan
# The path has spaces: quoted, or PowerShell reads it as three arguments and
# the window closes before anything appears.
Start-Process powershell -ArgumentList @('-NoExit', '-ExecutionPolicy', 'Bypass', '-File', "`"$showLogs`"")

Write-Host ''
Write-Host 'Todo arriba. Deja esta ventana abierta: vigila VoiceStudio.' -ForegroundColor Cyan
Write-Host 'En Discord: entra a un canal de voz y escribi /unirse.' -ForegroundColor Cyan
Write-Host ''

$restarts = 0
$downs = 0
while (-not $botProc.HasExited) {
    Start-Sleep -Seconds 15
    # Two traps here. A 503 means "still loading", and a blocked event loop
    # makes /health time out while the process is alive: neither is a crash.
    # Restarting then would put a second uvicorn on port 3900 and kill the
    # engines that were already warm. So: only a closed port counts, twice.
    if ((Get-BackendState) -eq 'ok' -or (Test-PortOpen)) {
        $downs = 0
        continue
    }
    $downs += 1
    if ($downs -lt 2) { continue }
    $downs = 0
    $restarts += 1
    Write-Host ("[{0}] VoiceStudio se cayo; lo levanto de nuevo (#{1})" -f (Get-Date).ToString('HH:mm:ss'), $restarts) -ForegroundColor Yellow
    $backendProc = Start-Backend
    if (Wait-Backend 180) {
        Write-Host '  backend de nuevo arriba' -ForegroundColor Green
    } else {
        Write-Warning '  no levanto; revisa backend.err.log'
    }
}

Write-Host 'El bot termino. Revisa la ventana de logs o error.log.' -ForegroundColor Red
Read-Host 'Enter para salir'
