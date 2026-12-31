#!/usr/bin/env bash
# Installs everything this project needs. Safe to run again: finished steps are skipped.
#   ./setup.sh           everything
#   ./setup.sh --light   without the song splitter (saves about 1 GB)
set -euo pipefail
cd "$(dirname "$0")"
light=false; [ "${1:-}" = "--light" ] && light=true
say() { printf '\n==> %s\n' "$1"; }
need() { printf '\nNEEDS YOU: %s\n\n    %s\n\nThen run ./setup.sh again.\n' "$1" "$2"; exit 1; }

node_ok() { command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)'; }
python_ok() {
  local p
  for p in python3.14 python3.13 python3; do
    command -v "$p" >/dev/null && "$p" -c 'import sys; sys.exit(sys.version_info[:2] not in ((3, 13), (3, 14)))' 2>/dev/null && return 0
  done
  return 1
}
os=$(uname -s)
if [ "$os" = Darwin ] && [ "$(uname -m)" = x86_64 ] && ! $light; then
  say 'Intel Mac: the song splitter has no Intel version, so it is left out.'
  light=true
fi

missing=()
node_ok || missing+=(node)
command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null || missing+=(ffmpeg)
$light || python_ok || missing+=(python)

if [ ${#missing[@]} -gt 0 ]; then
  if [ "$os" = Darwin ]; then
    command -v brew >/dev/null || need 'Homebrew is missing. It asks for your Mac password, so paste this in Terminal yourself:' \
      '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
    say "Installing ${missing[*]} with Homebrew"
    for m in "${missing[@]}"; do
      if [ "$m" = python ]; then brew install python@3.14; else brew install "$m"; fi
    done
  elif [ "$os" = Linux ]; then
    printf '\nMissing: %s\n' "${missing[*]}"
    if command -v pacman >/dev/null; then fix='sudo pacman -S --needed nodejs npm ffmpeg python'
    elif command -v dnf >/dev/null; then fix='sudo dnf install nodejs npm ffmpeg-free python3'
    elif command -v apt-get >/dev/null; then fix='sudo apt-get install ffmpeg python3 python3-venv   # Node 22.19+ from https://nodejs.org, Python 3.13 from: uv python install 3.13'
    else fix='Install Node 22.19+, FFmpeg and Python 3.13 or 3.14'; fi
    need 'Installing system packages asks for your password, so run this yourself:' "$fix"
  else
    need 'Only macOS and Linux are supported. On Windows, use WSL:' 'wsl --install'
  fi
fi

say 'Installing the music engine'
npm ci --no-audit --no-fund

if ! $light; then
  if [ -e .data/demucs/ready ]; then say 'Song splitter: already installed'
  else say 'Installing the song splitter (about 1 GB, a few minutes)'; node mcp/studio.mjs song-setup; fi
fi

say 'Testing a hook video and a stems video'
node mcp/studio.mjs video hardtekk-sessions/relay --mode hook --check >/dev/null
node mcp/studio.mjs video hardtekk-sessions/relay --mode stems --check >/dev/null
printf '\nREADY\n'
