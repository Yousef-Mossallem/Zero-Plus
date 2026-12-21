# Restores the original .env files backed up before the Zero Plus Security Lab run.
$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$files = @(".env", "backend\.env", "gateway\.env", "ai-service\.env")
foreach ($rel in $files) {
  $src = Join-Path $root "$rel.pre-lab.bak"
  $dst = Join-Path $root $rel
  if (Test-Path $src) {
    Copy-Item $src $dst -Force
    Write-Output "Restored $rel from $rel.pre-lab.bak"
  } else {
    Write-Output "No backup found for $rel"
  }
}
