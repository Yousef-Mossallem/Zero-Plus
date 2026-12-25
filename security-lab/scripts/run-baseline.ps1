$ErrorActionPreference = "Stop"
$samples = if ($args.Count -ge 1) { $args[0] } else { 5 }
node (Join-Path $PSScriptRoot "run-scenarios.mjs") disabled $samples
