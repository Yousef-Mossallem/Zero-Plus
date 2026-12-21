# Starts the Zero Plus isolated local security lab services (expects Docker Desktop running).
$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")

Write-Output "[Lab] Ensuring Redis container is running..."
docker compose -f (Join-Path $root "docker-compose.yml") up -d redis

Write-Output "[Lab] Ensuring Nginx lab container is running..."
docker compose -f (Join-Path $root "security-lab\config\docker-compose.nginx-lab.yml") up -d

Write-Output "[Lab] Start origin, AI service, backend, and gateway in separate terminals:"
Write-Output "  1) node security-lab\origin\server.js"
Write-Output "  2) cd ai-service; .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8001"
Write-Output "  3) cd backend; npx tsx src/server.ts"
Write-Output "  4) cd gateway; `$env:GATEWAY_BENCHMARK_MODE='true'; npx tsx src/index.ts"
