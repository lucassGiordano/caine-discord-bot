<#
.SYNOPSIS
Ventana con los logs del bot de Discord en vivo.

.DESCRIPTION
Muestra output.log (lo que dice el bot) y error.log (los errores) con prefijo
para distinguirlos, y se queda abierta mientras el bot corre.

Ctrl+C cierra esta ventana. El bot sigue corriendo igual.
#>

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$out = Join-Path $root 'output.log'
$err = Join-Path $root 'error.log'

foreach ($file in @($out, $err)) {
    if (-not (Test-Path -LiteralPath $file)) {
        New-Item -ItemType File -Path $file -Force | Out-Null
    }
}

$Host.UI.RawUI.WindowTitle = 'Logs del bot de Discord (VoiceChanger)'
Write-Host "  salida : $out" -ForegroundColor DarkGray
Write-Host "  errores: $err" -ForegroundColor DarkGray
Write-Host "  Ctrl+C cierra esta ventana; el bot sigue corriendo." -ForegroundColor DarkGray
Write-Host ''

$outJob = Start-Job -ScriptBlock {
    param($file)
    Get-Content -LiteralPath $file -Tail 25 -Wait -Encoding utf8 | ForEach-Object { "[salida] $_" }
} -ArgumentList $out

$errJob = Start-Job -ScriptBlock {
    param($file)
    Get-Content -LiteralPath $file -Tail 10 -Wait -Encoding utf8 | ForEach-Object { "[error]  $_" }
} -ArgumentList $err

try {
    while ($true) {
        Receive-Job $outJob
        Receive-Job $errJob
        Start-Sleep -Milliseconds 400
    }
} finally {
    Stop-Job $outJob, $errJob -ErrorAction SilentlyContinue
    Remove-Job $outJob, $errJob -Force -ErrorAction SilentlyContinue
}
