$ErrorActionPreference = "Stop"
& node (Join-Path $PSScriptRoot "bin\agy-router.mjs") install
exit $LASTEXITCODE
