$ErrorActionPreference = 'Stop'

Set-Location -LiteralPath $PSScriptRoot
& (Join-Path $PSScriptRoot '.venv\Scripts\python.exe') -m server.run_windows
exit $LASTEXITCODE
