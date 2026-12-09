#!/usr/bin/env bash
# Covise setup: builds the extension from this checkout and installs it into VS Code.
#
#   ./scripts/setup.sh                 check requirements, build, install, fetch the Docker images
#   ./scripts/setup.sh --skip-images   same, without downloading the load-test and chaos images
#   ./scripts/setup.sh --build-only    build covise.vsix, do not install it
#
# Works on Linux and macOS, and on Windows from Git Bash or WSL.
# Set CODE=/path/to/code if VS Code's `code` command is not on your PATH.
set -euo pipefail

SKIP_IMAGES=0
BUILD_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --skip-images) SKIP_IMAGES=1 ;;
    --build-only) BUILD_ONLY=1 ;;
    -h | --help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (see --help)" >&2
      exit 2
      ;;
  esac
done

# The images load tests and network faults run in. Pinned: Covise never downloads them itself.
K6_IMAGE="grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e"
NETEM_BASE="nginx:1.29-alpine"

cd "$(dirname "$0")/.."

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() {
  printf '  \033[31m✗\033[0m %s\n' "$*" >&2
  exit 1
}

bold "Checking requirements"

command -v node >/dev/null 2>&1 || fail "Node.js is not installed. Install Node.js 20 or newer from https://nodejs.org, then run this again."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || fail "Node.js $(node -v) is too old: Covise needs 20 or newer (https://nodejs.org)."
ok "Node.js $(node -v)"
command -v npm >/dev/null 2>&1 || fail "npm is not installed (it comes with Node.js)."
ok "npm $(npm -v)"

if [ "$BUILD_ONLY" -eq 0 ]; then
  if [ -z "${CODE:-}" ]; then
    if command -v code >/dev/null 2>&1; then
      CODE="code"
    elif [ -x "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]; then
      CODE="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
    else
      fail "VS Code's \`code\` command was not found. Install VS Code (https://code.visualstudio.com); on macOS, open it and run \"Shell Command: Install 'code' command in PATH\" from the Command Palette. Or set CODE=/path/to/code."
    fi
  fi
  ok "VS Code $("$CODE" --version | head -n 1)"
fi

DOCKER_OK=0
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  if docker compose version >/dev/null 2>&1; then
    DOCKER_OK=1
    ok "Docker $(docker version --format '{{.Server.Version}}') with Compose"
  else
    warn "Docker is running but Docker Compose v2 is missing: running a design needs it (https://docs.docker.com/compose/install/)."
  fi
elif command -v docker >/dev/null 2>&1; then
  warn "Docker is installed but not running (or you lack permission). Start Docker to run designs; designing and generating code work without it."
else
  warn "Docker is not installed. Designing and generating code work without it; running a design needs Docker (https://docs.docker.com/get-docker/)."
fi

if command -v uv >/dev/null 2>&1; then
  ok "uv $(uv --version | cut -d' ' -f2) (for code analysis)"
elif python3 -c 'import libcst' >/dev/null 2>&1; then
  ok "Python with libcst (for code analysis)"
else
  warn "No uv, and no Python with libcst: code analysis (findings in your code, code lenses, load tests' route discovery) stays off. Install uv: https://docs.astral.sh/uv/getting-started/installation/"
fi

bold "Installing dependencies"
npm ci --no-audit --no-fund

bold "Building the extension"
npm run package
VSIX="$(pwd)/covise.vsix"
[ -f "$VSIX" ] || fail "The build did not produce covise.vsix."
ok "Built $VSIX"

if [ "$BUILD_ONLY" -eq 0 ]; then
  bold "Installing into VS Code"
  EXTRA=()
  # For testing this script without touching your VS Code: CODE_EXTENSIONS_DIR=/some/dir.
  [ -n "${CODE_EXTENSIONS_DIR:-}" ] && EXTRA=(--extensions-dir "$CODE_EXTENSIONS_DIR")
  "$CODE" ${EXTRA[@]+"${EXTRA[@]}"} --install-extension "$VSIX" --force
  ok "Covise is installed"
fi

if [ "$SKIP_IMAGES" -eq 0 ] && [ "$DOCKER_OK" -eq 1 ]; then
  bold "Fetching the Docker images for load tests and network faults"
  docker pull "$K6_IMAGE" >/dev/null && ok "load generator (k6 v2.4.0)"
  docker pull "$NETEM_BASE" >/dev/null && ok "network-fault helper base ($NETEM_BASE)"
fi

bold "Done"
cat <<'EOF'

Next:
  1. Open (or restart) VS Code, then open an empty folder.
  2. Run "Covise: New System" from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on a Mac).
     For an existing system.yaml, use "Covise: Open in Designer".
  3. Add blocks from the library, connect them, then Generate Code and Run System.

New to Covise? Follow docs/tutorial.md. To connect an AI agent, run "Covise: Connect an AI Agent (MCP)".
EOF
