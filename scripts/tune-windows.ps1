# CPU priorities for a bot that shares one machine with the game, the browser
# and Wallpaper Engine.
#
# Measured before this script (log caine11): the same reply took 2.1 s on an
# idle machine and 38.1 s on a busy one. Nothing in the bot changed between
# those two numbers — the CPU scheduler did. Ollama's llama-server generates on
# the CPU (see OLLAMA_NUM_GPU in .env), so it has to win against the rest.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\tune-windows.ps1
#   ... -Wallpaper     also lowers Wallpaper Engine (optional, it is yours)
#   ... -Revert        back to Normal

param(
  [switch]$Wallpaper,
  [switch]$Revert
)

$level = if ($Revert) { 'Normal' } else { 'AboveNormal' }
$wallpaperLevel = if ($Revert) { 'Normal' } else { 'BelowNormal' }

function Set-Priority {
  param([string]$Name, [string]$Level)
  $processes = Get-Process -Name $Name -ErrorAction SilentlyContinue
  if (-not $processes) {
    Write-Host "  $Name : no está corriendo"
    return
  }
  foreach ($process in $processes) {
    try {
      $process.PriorityClass = $Level
    } catch {
      Write-Host "  $Name ($($process.Id)): no pude cambiarlo ($($_.Exception.Message))"
    }
  }
  Write-Host "  $Name : $Level"
}

Write-Host "Prioridades de CPU:"
# The LLM lives in llama-server.exe, not in ollama.exe (which is just the API).
Set-Priority -Name 'llama-server' -Level $level
Set-Priority -Name 'ollama' -Level $level
Set-Priority -Name 'bun' -Level $level

if ($Wallpaper) {
  Set-Priority -Name 'wallpaper64' -Level $wallpaperLevel
  Set-Priority -Name 'webwallpaper64' -Level $wallpaperLevel
}

Write-Host ""
Write-Host "VRAM libre ahora mismo:"
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) {
  nvidia-smi --query-gpu=memory.total,memory.used,memory.free --format=csv,noheader
  Write-Host "Recuerda: con menos de ~800 MB libres, el offload parcial del LLM no cabe."
} else {
  Write-Host "  nvidia-smi no está disponible"
}
