$ErrorActionPreference = "Continue"
$results = [ordered]@{}

function Test-Http($name, $url) {
  try {
    $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
    $results[$name] = [ordered]@{ ok = ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300); status = $r.StatusCode; url = $url }
    Write-Output "[OK]   $name -> $($r.StatusCode) ($url)"
  } catch {
    $results[$name] = [ordered]@{ ok = $false; error = $_.Exception.Message; url = $url }
    Write-Output "[FAIL] $name -> $($_.Exception.Message)"
  }
}

try {
  $pong = docker exec zeroplus-redis redis-cli PING 2>&1
  $dbsize = docker exec zeroplus-redis redis-cli DBSIZE 2>&1
  $results["redis"] = [ordered]@{ ok = ($pong -match "PONG"); ping = "$pong".Trim(); dbsize = "$dbsize".Trim() }
  Write-Output "[OK]   redis -> $pong (dbsize=$dbsize)"
} catch {
  $results["redis"] = [ordered]@{ ok = $false; error = $_.Exception.Message }
  Write-Output "[FAIL] redis -> $($_.Exception.Message)"
}

Test-Http "nginx" "http://127.0.0.1/nginx-health"
Test-Http "origin" "http://127.0.0.1:5055/health"
Test-Http "ai-health" "http://127.0.0.1:8001/health"
Test-Http "ai-ready" "http://127.0.0.1:8001/ready"
Test-Http "backend" "http://127.0.0.1:4000/health"
Test-Http "gateway-health" "http://127.0.0.1:3000/health"
Test-Http "gateway-ready" "http://127.0.0.1:3000/ready"

$outPath = Join-Path $PSScriptRoot "..\results\service-health.json"
$results | ConvertTo-Json -Depth 5 | Set-Content -Path $outPath -Encoding utf8
Write-Output "Saved health report to $outPath"
