<#
.SYNOPSIS
FALVEX Agent (falvex-agent) Windows installer.

.DESCRIPTION
Installs FALVEX Agent on Windows (PowerShell 5.1+ / 7+) in either:
  - Standalone binary mode (falvex-agent-win32-x64.exe / falvex-agent-windows-amd64.exe / falvex-agent.exe)
  - Standard bundle mode (falvex-agent.mjs executed via Node.js >= 20)
Verifies SHA-256 checksums against checksums.txt when available, writes
C:\ProgramData\Falvex\agent.env with restricted ACLs, and registers a
Scheduled Task (default v1) or Windows Service.

.EXAMPLE
irm https://raw.githubusercontent.com/FALVEX/agent/main/webinstall/install.ps1 | iex
# Or parameterized:
.\install.ps1 -ApiUrl "https://api.example.com" -Token "tok_..." -ServerId "srv_123"
#>

[CmdletBinding()]
param(
    [string]$Token = $(if ($env:FALVEX_AGENT_TOKEN) { $env:FALVEX_AGENT_TOKEN } else { $env:AGENT_TOKEN }),
    [string]$ApiUrl = $(if ($env:FALVEX_API_URL) { $env:FALVEX_API_URL } elseif ($env:API_BASE_URL) { $env:API_BASE_URL } else { $env:API_URL }),
    [string]$ServerId = $(if ($env:FALVEX_SERVER_ID) { $env:FALVEX_SERVER_ID } else { $env:SERVER_ID }),
    [string]$Version = $(if ($env:FALVEX_VERSION) { $env:FALVEX_VERSION } else { 'latest' }),
    [string]$Repo = $(if ($env:FALVEX_REPO) { $env:FALVEX_REPO } else { 'FALVEX/agent' }),
    [string]$BaseUrl = $env:FALVEX_RELEASE_BASE_URL,
    [string]$ChecksumsUrl = $env:FALVEX_CHECKSUMS_URL,
    [ValidateSet('auto', 'binary', 'bundle')]
    [string]$Mode = $(if ($env:FALVEX_MODE) { $env:FALVEX_MODE.ToLowerInvariant() } else { 'auto' }),
    [switch]$SkipChecksum,
    [switch]$UseScheduledTask,
    [switch]$UseWindowsService,
    [switch]$NoStart,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2+ on Windows PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    } catch {
        # Keep platform default if unavailable
    }
}

function Write-Info {
    param([string]$Message)
    Write-Host "[falvex-agent-install] $Message"
}

function Write-WarnMsg {
    param([string]$Message)
    Write-Warning "[falvex-agent-install] $Message"
}

function Show-Help {
    @"
FALVEX Agent (falvex-agent) Windows Installer

Required inputs (parameters or environment variables):
  -Token <string>          Agent auth token        (env: FALVEX_AGENT_TOKEN)
  -ApiUrl <url>            Control plane API URL   (env: FALVEX_API_URL)
  -ServerId <string>       Server identifier       (env: FALVEX_SERVER_ID or SERVER_ID)

Optional parameters:
  -Version <tag|latest>    Release tag or "latest" (default: latest)
  -Repo <owner/repo>       GitHub repository       (default: FALVEX/agent)
  -BaseUrl <url>           Custom release base URL (env: FALVEX_RELEASE_BASE_URL)
  -ChecksumsUrl <url>      Custom checksums.txt URL(env: FALVEX_CHECKSUMS_URL)
  -Mode <auto|binary|bundle>
                           Install mode            (default: auto)
  -SkipChecksum            Skip SHA-256 verification against checksums.txt
  -UseScheduledTask        Register a SYSTEM Scheduled Task (default v1)
  -UseWindowsService       Register a Windows Service (requires native .exe)
  -NoStart                 Install without starting immediately
  -Help                    Show this help message
"@ | Write-Host
}

if ($Help) {
    Show-Help
    exit 0
}

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Administrator privileges are required. Re-run PowerShell as Administrator."
    }
}

function Assert-Inputs {
    $missing = @()
    if ([string]::IsNullOrWhiteSpace($ApiUrl))   { $missing += 'FALVEX_API_URL (-ApiUrl)' }
    if ([string]::IsNullOrWhiteSpace($Token))    { $missing += 'FALVEX_AGENT_TOKEN (-Token)' }
    if ([string]::IsNullOrWhiteSpace($ServerId)) { $missing += 'SERVER_ID / FALVEX_SERVER_ID (-ServerId)' }
    if ($missing.Count -gt 0) {
        throw "Missing required configuration: $($missing -join ', '). Run with -Help for usage."
    }

    $uri = $null
    if (-not [System.Uri]::TryCreate($ApiUrl.Trim(), [System.UriKind]::Absolute, [ref]$uri) -or
        ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https')) {
        throw "ApiUrl must be a valid http:// or https:// URL (got: $ApiUrl)"
    }

    if ($UseScheduledTask -and $UseWindowsService) {
        throw "Cannot specify both -UseScheduledTask and -UseWindowsService."
    }
}

function Get-ReleaseBaseUrl {
    if (-not [string]::IsNullOrWhiteSpace($BaseUrl)) {
        return $BaseUrl.Trim().TrimEnd('/')
    }
    if ($Version -eq 'latest') {
        return "https://github.com/$Repo/releases/latest/download"
    }
    return "https://github.com/$Repo/releases/download/$Version"
}

function Invoke-DownloadFile {
    param(
        [string]$Url,
        [string]$Destination
    )
    Invoke-WebRequest -Uri $Url -OutFile $Destination -UseBasicParsing
    if (-not (Test-Path $Destination) -or ((Get-Item $Destination).Length -eq 0)) {
        throw "Downloaded file is empty: $Url"
    }
}

function Get-ChecksumsMap {
    param([string]$ResolvedBaseUrl, [string]$TempDir)

    $map = @{}
    if ($SkipChecksum -or ($env:FALVEX_SKIP_CHECKSUM -match '^(1|true|yes)$')) {
        Write-Info "Checksum verification skipped."
        return $map
    }

    $url = if (-not [string]::IsNullOrWhiteSpace($ChecksumsUrl)) { $ChecksumsUrl } else { "$ResolvedBaseUrl/checksums.txt" }
    $dest = Join-Path $TempDir 'checksums.txt'

    try {
        Invoke-DownloadFile -Url $url -Destination $dest
    } catch {
        if (-not [string]::IsNullOrWhiteSpace($ChecksumsUrl)) {
            throw "Failed to download required checksums from ${url}: $($_.Exception.Message)"
        }
        Write-WarnMsg "checksums.txt not found at $url; skipping SHA-256 verification."
        return $map
    }

    foreach ($rawLine in (Get-Content -Path $dest)) {
        $line = $rawLine.Trim()
        if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith('#')) { continue }
        if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
            $hash = $Matches[1].ToLowerInvariant()
            $name = $Matches[2].Trim() -replace '^\./', ''
            $map[$name] = $hash
        }
    }

    Write-Info "Loaded $($map.Count) SHA-256 entries from checksums.txt"
    return $map
}

function Assert-FileChecksum {
    param(
        [string]$FilePath,
        [string[]]$CandidateNames,
        [hashtable]$ChecksumsMap
    )
    if ($ChecksumsMap.Count -eq 0) { return }

    $expected = $null
    $matchedName = $null
    foreach ($name in $CandidateNames) {
        if ($ChecksumsMap.ContainsKey($name)) {
            $expected = $ChecksumsMap[$name]
            $matchedName = $name
            break
        }
    }

    if (-not $expected) {
        Write-WarnMsg "No entry for ($($CandidateNames -join ', ')) in checksums.txt; skipping hash check."
        return
    }

    $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
        throw "SHA-256 mismatch for ${matchedName}! expected=$expected actual=$actual"
    }
    Write-Info "SHA-256 verified for $matchedName"
}

function Get-WindowsBinaryCandidates {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($arch -eq 'ARM64') {
        return @('falvex-agent-win32-arm64.exe', 'falvex-agent-windows-arm64.exe', 'falvex-agent.exe')
    }
    return @('falvex-agent-win32-x64.exe', 'falvex-agent-windows-amd64.exe', 'falvex-agent.exe')
}

function Find-NodeGte20 {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }

    $ver = (& $cmd.Source -v 2>$null)
    if (-not $ver) { return $null }
    if ($ver.Trim() -match '^v?(\d+)\.') {
        $major = [int]$Matches[1]
        if ($major -ge 20) {
            return $cmd.Source
        }
    }
    return $null
}

function Format-EnvValue {
    param([string]$Value)
    if ($Value -match '[\s#"'']') {
        $escaped = $Value.Replace('\', '\\').Replace('"', '\"')
        return "`"$escaped`""
    }
    return $Value
}

function Write-AgentEnvFile {
    param([string]$EnvDir, [string]$EnvFilePath)

    if (-not (Test-Path $EnvDir)) {
        New-Item -ItemType Directory -Path $EnvDir -Force | Out-Null
    }

    $hbPath = if ($env:FALVEX_HEARTBEAT_PATH) { $env:FALVEX_HEARTBEAT_PATH } else { '/internal/agent/heartbeat' }
    $hbInt  = if ($env:FALVEX_HEARTBEAT_INTERVAL_SEC) { $env:FALVEX_HEARTBEAT_INTERVAL_SEC } else { '30' }
    $httpTo = if ($env:FALVEX_HTTP_TIMEOUT_SEC) { $env:FALVEX_HTTP_TIMEOUT_SEC } else { '15' }
    $tunEn  = if ($env:FALVEX_TUNNEL_ENABLED) { $env:FALVEX_TUNNEL_ENABLED } else { 'true' }
    $harden = if ($env:FALVEX_HARDEN) { $env:FALVEX_HARDEN } else { 'false' }
    $allowSsh = if ($env:FALVEX_HARDEN_ALLOW_SSH) { $env:FALVEX_HARDEN_ALLOW_SSH } else { 'true' }
    $logLvl = if ($env:FALVEX_LOG_LEVEL) { $env:FALVEX_LOG_LEVEL } else { 'info' }
    $logFmt = if ($env:FALVEX_LOG_FORMAT) { $env:FALVEX_LOG_FORMAT } else { 'text' }

    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("# FALVEX Agent configuration (managed by install.ps1)")
    $lines.Add("# Created: $((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))")
    $lines.Add("")
    $lines.Add("FALVEX_API_URL=$(Format-EnvValue ($ApiUrl.Trim().TrimEnd('/')))")
    $lines.Add("FALVEX_AGENT_TOKEN=$(Format-EnvValue ($Token.Trim()))")
    $lines.Add("FALVEX_SERVER_ID=$(Format-EnvValue ($ServerId.Trim()))")
    $lines.Add("FALVEX_HEARTBEAT_PATH=$(Format-EnvValue $hbPath)")
    $lines.Add("FALVEX_HEARTBEAT_INTERVAL_SEC=$(Format-EnvValue $hbInt)")
    $lines.Add("FALVEX_HTTP_TIMEOUT_SEC=$(Format-EnvValue $httpTo)")
    $lines.Add("FALVEX_TUNNEL_ENABLED=$(Format-EnvValue $tunEn)")
    $lines.Add("FALVEX_HARDEN=$(Format-EnvValue $harden)")
    $lines.Add("FALVEX_HARDEN_ALLOW_SSH=$(Format-EnvValue $allowSsh)")
    $lines.Add("FALVEX_LOG_LEVEL=$(Format-EnvValue $logLvl)")
    $lines.Add("FALVEX_LOG_FORMAT=$(Format-EnvValue $logFmt)")

    $skipKeys = @(
        'FALVEX_API_URL', 'FALVEX_AGENT_TOKEN', 'FALVEX_SERVER_ID', 'FALVEX_HEARTBEAT_PATH',
        'FALVEX_HEARTBEAT_INTERVAL_SEC', 'FALVEX_HTTP_TIMEOUT_SEC', 'FALVEX_TUNNEL_ENABLED',
        'FALVEX_HARDEN', 'FALVEX_HARDEN_ALLOW_SSH', 'FALVEX_LOG_LEVEL', 'FALVEX_LOG_FORMAT',
        'FALVEX_VERSION', 'FALVEX_REPO', 'FALVEX_MODE', 'FALVEX_SKIP_CHECKSUM', 'FALVEX_NO_START',
        'FALVEX_RELEASE_BASE_URL', 'FALVEX_CHECKSUMS_URL', 'FALVEX_ENV_FILE'
    )
    Get-ChildItem Env: | Where-Object { $_.Name -like 'FALVEX_*' -and ($skipKeys -notcontains $_.Name) } | Sort-Object Name | ForEach-Object {
        if (-not [string]::IsNullOrWhiteSpace($_.Value)) {
            $lines.Add("$($_.Name)=$(Format-EnvValue $_.Value)")
        }
    }

    # Write UTF-8 without BOM so agent env parser reads cleanly
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllLines($EnvFilePath, $lines, $utf8NoBom)

    # Restrict ACL to SYSTEM + Administrators
    & icacls $EnvFilePath /inheritance:r /grant:r "NT AUTHORITY\SYSTEM:(F)" "BUILTIN\Administrators:(F)" | Out-Null
    Write-Info "Wrote $EnvFilePath (ACL restricted to SYSTEM and Administrators)"
}

function Register-AgentScheduledTask {
    param(
        [string]$TaskName,
        [string]$RunnerCmdPath,
        [string]$WorkingDir
    )

    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        try {
            Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        } catch {
            # Ignore if not currently running
        }
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }

    $action = New-ScheduledTaskAction -Execute $RunnerCmdPath -WorkingDirectory $WorkingDir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1)

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Description 'FALVEX Agent (falvex-agent)' | Out-Null

    Write-Info "Registered Scheduled Task '$TaskName' (AtStartup as SYSTEM)"

    if (-not $NoStart) {
        Start-ScheduledTask -TaskName $TaskName
        Write-Info "Started Scheduled Task '$TaskName'"
    }
}

function Register-AgentWindowsService {
    param(
        [string]$ServiceName,
        [string]$BinaryExePath
    )

    if ([string]::IsNullOrWhiteSpace($BinaryExePath) -or -not (Test-Path $BinaryExePath)) {
        throw "-UseWindowsService requires a native binary executable (not bundle mode)."
    }

    # Ensure machine-level FALVEX_ENV_FILE points to ProgramData\Falvex\agent.env for service startup
    [Environment]::SetEnvironmentVariable('FALVEX_ENV_FILE', 'C:\ProgramData\Falvex\agent.env', 'Machine')

    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc) {
        if ($svc.Status -ne 'Stopped') {
            Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
            $svc.WaitForStatus('Stopped', (New-TimeSpan -Seconds 15))
        }
        & sc.exe delete $ServiceName | Out-Null
        Start-Sleep -Seconds 1
    }

    New-Service `
        -Name $ServiceName `
        -BinaryPathName "`"$BinaryExePath`"" `
        -DisplayName 'FALVEX Agent' `
        -Description 'FALVEX server monitoring & WireGuard tunnel agent' `
        -StartupType Automatic | Out-Null

    & sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/5000/restart/10000 | Out-Null
    Write-Info "Registered Windows Service '$ServiceName'"

    if (-not $NoStart) {
        Start-Service -Name $ServiceName
        Write-Info "Started Windows Service '$ServiceName'"
    }
}

# ----------------------------------------------------------------------------
# Main
# ----------------------------------------------------------------------------

Assert-Inputs
Assert-Administrator

$InstallDir = Join-Path $env:ProgramFiles 'Falvex\Agent'
$EnvDir     = Join-Path $env:ProgramData 'Falvex'
$EnvFile    = Join-Path $EnvDir 'agent.env'
$TaskName   = 'FalvexAgent'
$ServiceName = 'falvex-agent'

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("falvex-agent-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $resolvedBase = Get-ReleaseBaseUrl
    Write-Info "Installing FALVEX Agent (mode=$Mode, source=$resolvedBase)"

    $checksums = Get-ChecksumsMap -ResolvedBaseUrl $resolvedBase -TempDir $TempDir
    if (-not (Test-Path $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }

    $installedBinaryPath = $null
    $installedKind = $null
    $runnerCmdPath = Join-Path $InstallDir 'falvex-agent-run.cmd'

    $tryBinary = ($Mode -eq 'binary') -or ($Mode -eq 'auto')
    if ($tryBinary) {
        $binTmp = Join-Path $TempDir 'falvex-agent.exe'
        foreach ($cand in (Get-WindowsBinaryCandidates)) {
            $url = "$resolvedBase/$cand"
            Write-Info "Checking binary artifact: $url"
            try {
                Invoke-DownloadFile -Url $url -Destination $binTmp
                Assert-FileChecksum -FilePath $binTmp -CandidateNames @($cand) -ChecksumsMap $checksums
                $targetExe = Join-Path $InstallDir 'falvex-agent.exe'
                Copy-Item -Path $binTmp -Destination $targetExe -Force
                $installedBinaryPath = $targetExe
                $installedKind = "binary ($cand)"
                break
            } catch {
                if (Test-Path $binTmp) { Remove-Item $binTmp -Force -ErrorAction SilentlyContinue }
                if ($_.Exception.Message -like 'SHA-256 mismatch*') { throw }
            }
        }
        if (($Mode -eq 'binary') -and (-not $installedBinaryPath)) {
            throw "Failed to download Windows binary release from $resolvedBase"
        }
    }

    if (-not $installedBinaryPath) {
        if ($Mode -eq 'auto') {
            Write-WarnMsg "No matching Windows binary found at $resolvedBase; falling back to standard falvex-agent.mjs bundle."
        }
        $nodeBin = Find-NodeGte20
        if (-not $nodeBin) {
            throw "Bundle mode requires Node.js >= 20 on PATH (or use -Mode binary once binary releases are published)."
        }

        $bundleTmp = Join-Path $TempDir 'falvex-agent.mjs'
        $bundleUrl = "$resolvedBase/falvex-agent.mjs"
        Write-Info "Downloading standard bundle: $bundleUrl"
        Invoke-DownloadFile -Url $bundleUrl -Destination $bundleTmp
        Assert-FileChecksum -FilePath $bundleTmp -CandidateNames @('falvex-agent.mjs') -ChecksumsMap $checksums
        Copy-Item -Path $bundleTmp -Destination (Join-Path $InstallDir 'falvex-agent.mjs') -Force

        $pkgTmp = Join-Path $TempDir 'package.json'
        try {
            Invoke-DownloadFile -Url "$resolvedBase/package.json" -Destination $pkgTmp
            Assert-FileChecksum -FilePath $pkgTmp -CandidateNames @('package.json') -ChecksumsMap $checksums
            Copy-Item -Path $pkgTmp -Destination (Join-Path $InstallDir 'package.json') -Force
        } catch {
            # Optional asset
        }

        $installedKind = "bundle ($InstallDir\falvex-agent.mjs via $nodeBin)"
        $runnerContent = @(
            '@echo off',
            'setlocal',
            "set `"FALVEX_ENV_FILE=$EnvFile`"",
            "`"$nodeBin`" `"$InstallDir\falvex-agent.mjs`" %*"
        )
    } else {
        $runnerContent = @(
            '@echo off',
            'setlocal',
            "set `"FALVEX_ENV_FILE=$EnvFile`"",
            "`"$installedBinaryPath`" %*"
        )
    }

    Write-AgentEnvFile -EnvDir $EnvDir -EnvFilePath $EnvFile
    [System.IO.File]::WriteAllLines($runnerCmdPath, $runnerContent, (New-Object System.Text.UTF8Encoding($false)))

    if ($UseWindowsService) {
        Register-AgentWindowsService -ServiceName $ServiceName -BinaryExePath $installedBinaryPath
    } else {
        Register-AgentScheduledTask -TaskName $TaskName -RunnerCmdPath $runnerCmdPath -WorkingDir $InstallDir
    }

    Write-Host ""
    Write-Info "Installation complete!"
    Write-Info "  Installed  : $installedKind"
    Write-Info "  Install Dir: $InstallDir"
    Write-Info "  Config     : $EnvFile"
    if ($UseWindowsService) {
        Write-Info "  Service    : $ServiceName (Get-Service $ServiceName)"
    } else {
        Write-Info "  Task       : $TaskName (Get-ScheduledTask -TaskName $TaskName)"
    }
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
