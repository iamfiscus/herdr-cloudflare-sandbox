#!/usr/bin/env bash
# Install node deps and link `cf-box` onto PATH (~/.local/bin). Idempotent.
set -euo pipefail
cd "$(dirname "$0")"
node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' || { echo "herdr-cf-sandbox needs Node >= 22" >&2; exit 1; }
npm install --no-audit --no-fund --silent
mkdir -p "$HOME/.local/bin"
ln -sf "$PWD/bin/cf-box" "$HOME/.local/bin/cf-box"
echo "cf-box -> $HOME/.local/bin/cf-box"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "add ~/.local/bin to PATH to use cf-box directly" >&2 ;; esac
