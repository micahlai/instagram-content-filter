$ErrorActionPreference = 'Stop'

Set-Location -LiteralPath $PSScriptRoot
& (Join-Path $PSScriptRoot '.venv\Scripts\python.exe') -S -m server.run_windows
exit $LASTEXITCODE
