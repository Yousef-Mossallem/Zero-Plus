# Stops only the Zero Plus lab Nginx container and leaves project volumes intact.
$ErrorActionPreference = "Continue"
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
docker compose -f (Join-Path $root "security-lab\config\docker-compose.nginx-lab.yml") down
Write-Output "[Lab] Stopped lab Nginx container. Stop any foreground origin/backend/gateway/AI terminals with Ctrl+C."
