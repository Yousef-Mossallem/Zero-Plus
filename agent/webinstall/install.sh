#!/usr/bin/env bash
# ============================================================================
# webinstall/install.sh
# FALVEX Agent (falvex-agent) Linux installer
#
# Supports:
#   - Standalone binary releases (falvex-agent-linux-amd64 / falvex-agent-linux-x64 / arm64)
#   - Standard Node.js bundle releases (falvex-agent.mjs + Node >= 20)
#   - Optional SHA-256 verification against checksums.txt
#   - Systemd unit setup (/etc/systemd/system/falvex-agent.service)
#
# Usage (one-liner):
#   curl -fsSL https://raw.githubusercontent.com/FALVEX/agent/main/webinstall/install.sh | \
#     sudo FALVEX_API_URL=https://api.example.com FALVEX_AGENT_TOKEN=... SERVER_ID=... bash
#
# Usage (CLI flags):
#   curl -fsSL ... | sudo bash -s -- \
#     --api-url https://api.example.com \
#     --token <agent-token> \
#     --server-id <server-id>
# ============================================================================

set -euo pipefail

DEFAULT_REPO="${FALVEX_REPO:-FALVEX/agent}"
DEFAULT_VERSION="${FALVEX_VERSION:-latest}"
DEFAULT_MODE="${FALVEX_MODE:-auto}"

CONFIG_DIR="/etc/falvex"
ENV_FILE="${CONFIG_DIR}/agent.env"
OPT_DIR="/opt/falvex/agent"
BIN_PATH="/usr/local/bin/falvex-agent"
SERVICE_PATH="/etc/systemd/system/falvex-agent.service"

# Installer options (env defaults, overridable via CLI flags)
API_URL="${FALVEX_API_URL:-${API_BASE_URL:-${API_URL:-}}}"
AGENT_TOKEN="${FALVEX_AGENT_TOKEN:-${AGENT_TOKEN:-}}"
SERVER_ID="${FALVEX_SERVER_ID:-${SERVER_ID:-}}"
VERSION="${DEFAULT_VERSION}"
REPO="${DEFAULT_REPO}"
RELEASE_BASE_URL="${FALVEX_RELEASE_BASE_URL:-}"
CHECKSUMS_URL="${FALVEX_CHECKSUMS_URL:-}"
MODE="${DEFAULT_MODE}"
SKIP_CHECKSUM="${FALVEX_SKIP_CHECKSUM:-false}"
NO_START="${FALVEX_NO_START:-false}"

TMP_DIR=""
HAS_CHECKSUMS=0
CHECKSUMS_FILE=""
INSTALL_KIND=""

# ----------------------------------------------------------------------------
# Logging & Cleanup
# ----------------------------------------------------------------------------

log_info()  { printf '[falvex-agent-install] %s\n' "$*"; }
log_warn()  { printf '[falvex-agent-install] WARN: %s\n' "$*" >&2; }
log_error() { printf '[falvex-agent-install] ERROR: %s\n' "$*" >&2; }
die()       { log_error "$*"; exit 1; }

cleanup() {
  if [[ -n "${TMP_DIR}" && -d "${TMP_DIR}" ]]; then
    rm -rf "${TMP_DIR}"
  fi
}
trap cleanup EXIT

is_truthy() {
  case "${1,,}" in
    1|true|yes|y|on) return 0 ;;
    *) return 1 ;;
  esac
}

# ----------------------------------------------------------------------------
# Help & CLI Parsing
# ----------------------------------------------------------------------------

print_help() {
  cat <<'EOF'
FALVEX Agent (falvex-agent) Linux Installer

Required inputs (via flags or environment variables):
  --token <token>          Agent auth token        (env: FALVEX_AGENT_TOKEN)
  --api-url <url>          Control plane API URL   (env: FALVEX_API_URL)
  --server-id <id>         Server identifier       (env: FALVEX_SERVER_ID or SERVER_ID)

Optional flags:
  --version <tag|latest>   Release tag or "latest" (default: latest, env: FALVEX_VERSION)
  --repo <owner/repo>      GitHub repository       (default: FALVEX/agent, env: FALVEX_REPO)
  --base-url <url>         Custom release base URL (env: FALVEX_RELEASE_BASE_URL)
  --checksums-url <url>    Custom checksums.txt URL(env: FALVEX_CHECKSUMS_URL)
  --mode <auto|binary|bundle>
                           Install mode            (default: auto, env: FALVEX_MODE)
  --skip-checksum          Skip SHA-256 verification against checksums.txt
  --no-start               Install and enable service without starting it
  -h, --help               Show this help message

Extra FALVEX_* environment variables (e.g. FALVEX_TUNNEL_ENABLED, FALVEX_ORIGIN_HEALTH_URL,
FALVEX_HARDEN, FALVEX_LOG_LEVEL) are preserved into /etc/falvex/agent.env.
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --token)
        [[ $# -ge 2 ]] || die "--token requires a value"
        AGENT_TOKEN="$2"; shift 2 ;;
      --api-url)
        [[ $# -ge 2 ]] || die "--api-url requires a value"
        API_URL="$2"; shift 2 ;;
      --server-id)
        [[ $# -ge 2 ]] || die "--server-id requires a value"
        SERVER_ID="$2"; shift 2 ;;
      --version)
        [[ $# -ge 2 ]] || die "--version requires a value"
        VERSION="$2"; shift 2 ;;
      --repo)
        [[ $# -ge 2 ]] || die "--repo requires a value"
        REPO="$2"; shift 2 ;;
      --base-url)
        [[ $# -ge 2 ]] || die "--base-url requires a value"
        RELEASE_BASE_URL="$2"; shift 2 ;;
      --checksums-url)
        [[ $# -ge 2 ]] || die "--checksums-url requires a value"
        CHECKSUMS_URL="$2"; shift 2 ;;
      --mode)
        [[ $# -ge 2 ]] || die "--mode requires a value"
        MODE="${2,,}"; shift 2 ;;
      --skip-checksum)
        SKIP_CHECKSUM="true"; shift ;;
      --no-start)
        NO_START="true"; shift ;;
      -h|--help)
        print_help; exit 0 ;;
      *)
        die "Unknown argument: $1 (run with --help for usage)" ;;
    esac
  done
}

# ----------------------------------------------------------------------------
# Prerequisite & Input Validation
# ----------------------------------------------------------------------------

require_root() {
  if [[ "$(id -u)" -ne 0 ]]; then
    die "Root privileges are required. Re-run with sudo or as root."
  fi
}

check_prereqs() {
  local os
  os="$(uname -s)"
  if [[ "${os}" != "Linux" ]]; then
    die "install.sh is intended for Linux hosts (detected: ${os})."
  fi

  if ! command -v curl >/dev/null 2>&1; then
    die "'curl' is required to download release artifacts. Install curl and retry."
  fi

  if ! command -v systemctl >/dev/null 2>&1; then
    die "'systemctl' (systemd) not found. This installer requires systemd."
  fi

  case "${MODE}" in
    auto|binary|bundle) ;;
    *) die "Invalid --mode '${MODE}'. Expected one of: auto, binary, bundle." ;;
  esac
}

validate_inputs() {
  local missing=()
  [[ -n "${API_URL}" ]]     || missing+=("FALVEX_API_URL (--api-url)")
  [[ -n "${AGENT_TOKEN}" ]] || missing+=("FALVEX_AGENT_TOKEN (--token)")
  [[ -n "${SERVER_ID}" ]]   || missing+=("SERVER_ID / FALVEX_SERVER_ID (--server-id)")

  if [[ ${#missing[@]} -gt 0 ]]; then
    die "Missing required configuration: ${missing[*]}. Run with --help for details."
  fi

  if [[ ! "${API_URL}" =~ ^https?://[^[:space:]]+$ ]]; then
    die "FALVEX_API_URL must start with http:// or https:// (got: ${API_URL})"
  fi

  for val in "${API_URL}" "${AGENT_TOKEN}" "${SERVER_ID}"; do
    if [[ "${val}" == *$'\n'* || "${val}" == *$'\r'* ]]; then
      die "Configuration values must not contain newline characters."
    fi
  done
}

resolve_base_url() {
  if [[ -n "${RELEASE_BASE_URL}" ]]; then
    printf '%s' "${RELEASE_BASE_URL%/}"
    return
  fi

  if [[ "${VERSION}" == "latest" ]]; then
    printf 'https://github.com/%s/releases/latest/download' "${REPO}"
  else
    printf 'https://github.com/%s/releases/download/%s' "${REPO}" "${VERSION}"
  fi
}

# ----------------------------------------------------------------------------
# Download & Checksum Helpers
# ----------------------------------------------------------------------------

download_file() {
  local url="$1"
  local dest="$2"
  curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 15 --max-time 180 \
    -o "${dest}" "${url}"
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print tolower($1)}'
  else
    die "Neither 'sha256sum' nor 'shasum' is available to verify release checksums."
  fi
}

load_checksums() {
  local base_url="$1"
  if is_truthy "${SKIP_CHECKSUM}"; then
    log_info "Checksum verification skipped (--skip-checksum)."
    return
  fi

  local url="${CHECKSUMS_URL:-${base_url}/checksums.txt}"
  CHECKSUMS_FILE="${TMP_DIR}/checksums.txt"
  if download_file "${url}" "${CHECKSUMS_FILE}" 2>/dev/null && [[ -s "${CHECKSUMS_FILE}" ]]; then
    HAS_CHECKSUMS=1
    log_info "Loaded release checksums from ${url}"
  else
    rm -f "${CHECKSUMS_FILE}"
    HAS_CHECKSUMS=0
    if [[ -n "${CHECKSUMS_URL}" ]]; then
      die "Failed to download required checksums from ${CHECKSUMS_URL}"
    fi
    log_warn "checksums.txt not found at ${url}; skipping SHA-256 verification."
  fi
}

lookup_expected_sha256() {
  local name="$1"
  awk -v target="${name}" '
    /^[[:space:]]*$/ || /^#/ { next }
    {
      hash = tolower($1)
      file = $2
      sub(/^\*/, "", file)
      sub(/^\.\//, "", file)
      if (file == target && hash ~ /^[0-9a-f]{64}$/) {
        print hash
        exit
      }
    }
  ' "${CHECKSUMS_FILE}"
}

verify_checksum() {
  local file_path="$1"
  shift
  local candidates=("$@")

  if [[ "${HAS_CHECKSUMS}" -eq 0 ]]; then
    return 0
  fi

  local matched_name=""
  local expected=""
  local cand
  for cand in "${candidates[@]}"; do
    expected="$(lookup_expected_sha256 "${cand}")"
    if [[ -n "${expected}" ]]; then
      matched_name="${cand}"
      break
    fi
  done

  if [[ -z "${expected}" ]]; then
    log_warn "No entry for (${candidates[*]}) in checksums.txt; skipping hash check for this file."
    return 0
  fi

  local actual
  actual="$(compute_sha256 "${file_path}")"
  if [[ "${actual}" != "${expected}" ]]; then
    die "SHA-256 mismatch for ${matched_name}! expected=${expected} actual=${actual}"
  fi
  log_info "SHA-256 verified for ${matched_name}"
}

# ----------------------------------------------------------------------------
# Node.js Check & Dual-Mode Artifact Install
# ----------------------------------------------------------------------------

detect_arch_candidates() {
  local arch
  arch="$(uname -m)"
  case "${arch}" in
    x86_64|amd64)
      printf '%s\n' "falvex-agent-linux-amd64" "falvex-agent-linux-x64" "falvex-agent" ;;
    aarch64|arm64)
      printf '%s\n' "falvex-agent-linux-arm64" "falvex-agent-linux-aarch64" ;;
    *)
      return 1 ;;
  esac
}

find_node_gte_20() {
  local node_bin=""
  if command -v node >/dev/null 2>&1; then
    node_bin="$(command -v node)"
  elif [[ -x /usr/local/bin/node ]]; then
    node_bin="/usr/local/bin/node"
  elif [[ -x /usr/bin/node ]]; then
    node_bin="/usr/bin/node"
  else
    return 1
  fi

  local ver major
  ver="$("${node_bin}" -v 2>/dev/null || true)"
  major="${ver#v}"
  major="${major%%.*}"
  if [[ -z "${major}" || ! "${major}" =~ ^[0-9]+$ || "${major}" -lt 20 ]]; then
    return 1
  fi

  printf '%s' "${node_bin}"
}

install_binary_mode() {
  local base_url="$1"
  local candidates=()
  local line
  while IFS= read -r line; do
    [[ -n "${line}" ]] && candidates+=("${line}")
  done < <(detect_arch_candidates || true)

  if [[ ${#candidates[@]} -eq 0 ]]; then
    return 1
  fi

  local dl_path="${TMP_DIR}/falvex-agent.bin"
  local name
  for name in "${candidates[@]}"; do
    local url="${base_url}/${name}"
    log_info "Checking binary artifact: ${url}"
    if download_file "${url}" "${dl_path}" 2>/dev/null && [[ -s "${dl_path}" ]]; then
      verify_checksum "${dl_path}" "${name}"
      install -d -m 0755 -o root -g root "$(dirname "${BIN_PATH}")"
      install -m 0755 -o root -g root "${dl_path}" "${BIN_PATH}"
      INSTALL_KIND="binary (${name})"
      return 0
    fi
    rm -f "${dl_path}"
  done

  return 1
}

install_bundle_mode() {
  local base_url="$1"
  local node_bin
  if ! node_bin="$(find_node_gte_20)"; then
    die "Bundle mode requires Node.js >= 20 on PATH (or use --mode binary once binary releases are published)."
  fi

  local bundle_tmp="${TMP_DIR}/falvex-agent.mjs"
  local bundle_url="${base_url}/falvex-agent.mjs"
  log_info "Downloading standard bundle: ${bundle_url}"
  download_file "${bundle_url}" "${bundle_tmp}" || die "Failed to download ${bundle_url}"
  [[ -s "${bundle_tmp}" ]] || die "Downloaded bundle is empty: ${bundle_url}"
  verify_checksum "${bundle_tmp}" "falvex-agent.mjs"

  install -d -m 0755 -o root -g root "${OPT_DIR}"
  install -m 0644 -o root -g root "${bundle_tmp}" "${OPT_DIR}/falvex-agent.mjs"

  # Optional minimal package.json if published alongside falvex-agent.mjs
  local pkg_tmp="${TMP_DIR}/package.json"
  if download_file "${base_url}/package.json" "${pkg_tmp}" 2>/dev/null && [[ -s "${pkg_tmp}" ]]; then
    verify_checksum "${pkg_tmp}" "package.json"
    install -m 0644 -o root -g root "${pkg_tmp}" "${OPT_DIR}/package.json"
  fi

  # Wrapper at /usr/local/bin/falvex-agent so ExecStart=/usr/local/bin/falvex-agent works identically
  local wrapper_tmp="${TMP_DIR}/falvex-agent-wrapper"
  cat > "${wrapper_tmp}" <<EOF
#!/usr/bin/env sh
exec "${node_bin}" "${OPT_DIR}/falvex-agent.mjs" "\$@"
EOF
  install -d -m 0755 -o root -g root "$(dirname "${BIN_PATH}")"
  install -m 0755 -o root -g root "${wrapper_tmp}" "${BIN_PATH}"
  INSTALL_KIND="bundle (${OPT_DIR}/falvex-agent.mjs via ${node_bin})"
}

install_agent_artifact() {
  local base_url="$1"
  case "${MODE}" in
    binary)
      install_binary_mode "${base_url}" || die "Failed to download binary release for $(uname -m) from ${base_url}"
      ;;
    bundle)
      install_bundle_mode "${base_url}"
      ;;
    auto)
      if install_binary_mode "${base_url}"; then
        return 0
      fi
      log_warn "No matching standalone binary found at ${base_url}; falling back to standard falvex-agent.mjs bundle."
      install_bundle_mode "${base_url}"
      ;;
  esac
}

# ----------------------------------------------------------------------------
# Write /etc/falvex/agent.env (0600 root:root)
# ----------------------------------------------------------------------------

format_env_val() {
  local v="$1"
  if [[ "${v}" =~ [[:space:]#\"\'] ]]; then
    v="${v//\\/\\\\}"
    v="${v//\"/\\\"}"
    printf '"%s"' "${v}"
  else
    printf '%s' "${v}"
  fi
}

is_installer_only_var() {
  case "$1" in
    FALVEX_VERSION|FALVEX_REPO|FALVEX_MODE|FALVEX_SKIP_CHECKSUM|FALVEX_NO_START|FALVEX_CHECKSUMS_URL|FALVEX_RELEASE_BASE_URL|FALVEX_ENV_FILE)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

write_agent_env() {
  install -d -m 0750 -o root -g root "${CONFIG_DIR}"

  local env_tmp="${TMP_DIR}/agent.env"
  {
    printf '# FALVEX Agent configuration (managed by install.sh)\n'
    printf '# Created: %s\n\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
    printf 'FALVEX_API_URL=%s\n' "$(format_env_val "${API_URL%/}")"
    printf 'FALVEX_AGENT_TOKEN=%s\n' "$(format_env_val "${AGENT_TOKEN}")"
    printf 'FALVEX_SERVER_ID=%s\n' "$(format_env_val "${SERVER_ID}")"
    printf 'FALVEX_HEARTBEAT_PATH=%s\n' "$(format_env_val "${FALVEX_HEARTBEAT_PATH:-/internal/agent/heartbeat}")"
    printf 'FALVEX_HEARTBEAT_INTERVAL_SEC=%s\n' "$(format_env_val "${FALVEX_HEARTBEAT_INTERVAL_SEC:-30}")"
    printf 'FALVEX_HTTP_TIMEOUT_SEC=%s\n' "$(format_env_val "${FALVEX_HTTP_TIMEOUT_SEC:-15}")"
    printf 'FALVEX_TUNNEL_ENABLED=%s\n' "$(format_env_val "${FALVEX_TUNNEL_ENABLED:-true}")"
    printf 'FALVEX_HARDEN=%s\n' "$(format_env_val "${FALVEX_HARDEN:-false}")"
    printf 'FALVEX_HARDEN_ALLOW_SSH=%s\n' "$(format_env_val "${FALVEX_HARDEN_ALLOW_SSH:-true}")"
    printf 'FALVEX_LOG_LEVEL=%s\n' "$(format_env_val "${FALVEX_LOG_LEVEL:-info}")"
    printf 'FALVEX_LOG_FORMAT=%s\n' "$(format_env_val "${FALVEX_LOG_FORMAT:-text}")"

    # Preserve additional FALVEX_* overrides passed in environment
    local var val
    while IFS='=' read -r var val; do
      [[ "${var}" == FALVEX_* ]] || continue
      is_installer_only_var "${var}" && continue
      case "${var}" in
        FALVEX_API_URL|FALVEX_AGENT_TOKEN|FALVEX_SERVER_ID|FALVEX_HEARTBEAT_PATH|FALVEX_HEARTBEAT_INTERVAL_SEC|FALVEX_HTTP_TIMEOUT_SEC|FALVEX_TUNNEL_ENABLED|FALVEX_HARDEN|FALVEX_HARDEN_ALLOW_SSH|FALVEX_LOG_LEVEL|FALVEX_LOG_FORMAT)
          continue ;;
      esac
      [[ -n "${val}" ]] || continue
      [[ "${val}" == *$'\n'* || "${val}" == *$'\r'* ]] && continue
      printf '%s=%s\n' "${var}" "$(format_env_val "${val}")"
    done < <(env | sort)
  } > "${env_tmp}"

  install -m 0600 -o root -g root "${env_tmp}" "${ENV_FILE}"
  log_info "Wrote ${ENV_FILE} (0600 root:root)"
}

# ----------------------------------------------------------------------------
# Install & Start systemd Service
# ----------------------------------------------------------------------------

write_embedded_service() {
  local dest="$1"
  cat > "${dest}" <<'EOF'
# /etc/systemd/system/falvex-agent.service

[Unit]
Description=FALVEX Agent (falvex-agent)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=10

[Service]
Type=simple
Environment=NODE_ENV=production
Environment=FALVEX_ENV_FILE=/etc/falvex/agent.env
EnvironmentFile=/etc/falvex/agent.env
ExecStart=/usr/local/bin/falvex-agent

Restart=always
RestartSec=5

KillSignal=SIGTERM
KillMode=mixed
TimeoutStopSec=15

StandardOutput=journal
StandardError=journal
SyslogIdentifier=falvex-agent

StateDirectory=falvex
StateDirectoryMode=0750
LimitNOFILE=65536

PrivateTmp=true
ProtectHome=true
ProtectKernelLogs=true
RestrictRealtime=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
}

install_systemd_service() {
  local base_url="$1"
  local svc_tmp="${TMP_DIR}/falvex-agent.service"

  if download_file "${base_url}/packaging/linux/falvex-agent.service" "${svc_tmp}" 2>/dev/null && [[ -s "${svc_tmp}" ]]; then
    verify_checksum "${svc_tmp}" "packaging/linux/falvex-agent.service"
    log_info "Downloaded falvex-agent.service from release assets"
  elif download_file "${base_url}/falvex-agent.service" "${svc_tmp}" 2>/dev/null && [[ -s "${svc_tmp}" ]]; then
    verify_checksum "${svc_tmp}" "falvex-agent.service"
    log_info "Downloaded falvex-agent.service from release assets"
  else
    write_embedded_service "${svc_tmp}"
    log_info "Using embedded falvex-agent.service unit definition"
  fi

  install -d -m 0755 -o root -g root "$(dirname "${SERVICE_PATH}")"
  install -m 0644 -o root -g root "${svc_tmp}" "${SERVICE_PATH}"

  systemctl daemon-reload
  systemctl enable falvex-agent.service

  if is_truthy "${NO_START}"; then
    log_info "Service enabled (not started due to --no-start)."
  else
    systemctl restart falvex-agent.service
    log_info "Service falvex-agent.service started."
  fi
}

# ----------------------------------------------------------------------------
# Main
# ----------------------------------------------------------------------------

main() {
  parse_args "$@"
  require_root
  check_prereqs
  validate_inputs

  TMP_DIR="$(mktemp -d)"
  local base_url
  base_url="$(resolve_base_url)"

  log_info "Installing FALVEX Agent (mode=${MODE}, source=${base_url})"
  load_checksums "${base_url}"
  install_agent_artifact "${base_url}"
  write_agent_env
  install_systemd_service "${base_url}"

  printf '\n'
  log_info "Installation complete!"
  log_info "  Installed : ${INSTALL_KIND}"
  log_info "  Entrypoint: ${BIN_PATH}"
  log_info "  Config    : ${ENV_FILE}"
  log_info "  Service   : ${SERVICE_PATH}"
  printf '\nVerify status & logs:\n'
  printf '  systemctl status falvex-agent.service --no-pager\n'
  printf '  journalctl -u falvex-agent.service -f\n'
}

main "$@"
