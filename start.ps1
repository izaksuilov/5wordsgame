# Launcher for the "Slova na bukvu" game server.
# Picks a free TCP port (avoids ports that are busy or reserved by Windows),
# finds Python, starts the server, and opens the page in your browser.
#
# Run by double-clicking start.bat, or directly:
#   powershell -NoProfile -ExecutionPolicy Bypass -File start.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File start.ps1 8085   (force a port)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
$env:PYTHONIOENCODING = 'utf-8'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

function Test-FreePort([int]$port) {
    # Returns $true only if a server can actually bind 0.0.0.0:port right now
    # (this is exactly what the Python server does, so it catches busy AND
    #  Windows-reserved/excluded ports that throw WinError 10013).
    try {
        $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $port)
        $l.Start(); $l.Stop(); return $true
    } catch { return $false }
}

# Candidate ports: an explicitly requested one first, then a safe spread.
$candidates = New-Object System.Collections.Generic.List[int]
if ($args.Count -ge 1 -and ($args[0] -as [int])) { $candidates.Add([int]$args[0]) }
foreach ($p in 8080, 8090, 8123, 5000, 5050, 3000, 8765, 9000, 8000) {
    if (-not $candidates.Contains($p)) { $candidates.Add($p) }
}

$port = $null
foreach ($c in $candidates) { if (Test-FreePort $c) { $port = $c; break } }
if ($null -eq $port) {
    Write-Host 'No free port found. Close some apps and try again.' -ForegroundColor Red
    Read-Host 'Press Enter to exit'; exit 1
}

# Locate a Python 3 launcher.
$python = $null
foreach ($name in 'py', 'python', 'python3') {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { $python = $cmd.Source; break }
}
if ($null -eq $python) {
    Write-Host 'Python 3 not found. Install it from https://python.org and re-run.' -ForegroundColor Red
    Read-Host 'Press Enter to exit'; exit 1
}

Write-Host ("Python: {0}" -f $python) -ForegroundColor DarkGray
Write-Host ("Port:   {0}" -f $port) -ForegroundColor Green
Write-Host ''

# Open the page on this PC a moment after the server comes up (non-fatal if it fails).
try {
    Start-Job -ScriptBlock { Start-Sleep -Seconds 2; Start-Process ("http://localhost:{0}" -f $using:port) } | Out-Null
} catch {}

# Start the server (this blocks until you press Ctrl+C). The server prints the
# phone/Wi-Fi address itself.
& $python (Join-Path $root 'server.py') $port

Write-Host ''
Read-Host 'Server stopped. Press Enter to close'
