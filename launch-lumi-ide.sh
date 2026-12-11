#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IDE_DIR="$ROOT_DIR/lumi-ide"
TARGET_WORKSPACE="${1:-$ROOT_DIR}"

if [ -f "$ROOT_DIR/.env" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "$line" ] && continue
    case "$line" in \#*) continue ;; esac
    case "$line" in export\ *) line="${line#export }" ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
      *) val="${val%%[[:space:]]#*}" ;;
    esac
    val="${val%"${val##*[![:space:]]}"}"
    if [ -n "$key" ]; then
      export "$key=$val"
    fi
  done < "$ROOT_DIR/.env"
fi

if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # Ensure Node 24.22.3 is active for any incremental build
  source "$HOME/.nvm/nvm.sh"
  nvm use 24.22.3 >/dev/null 2>&1 || true
fi

cd "$IDE_DIR"

# Incremental client compile (sub-second when nothing changed)
pnpm run build-fast --client-only

NAME="$(node -p "require('./product.json').nameLong")"
EXE_NAME="$(node -p "require('./product.json').nameShort")"
CODE_BIN="./.build/electron/$NAME.app/Contents/MacOS/$EXE_NAME"

export NODE_ENV=development
export VSCODE_DEV=1
export VSCODE_CLI=1
export ELECTRON_ENABLE_STACK_DUMPING=1
export ELECTRON_ENABLE_LOGGING=1

exec "$CODE_BIN" "$IDE_DIR" "$TARGET_WORKSPACE" --disable-extension=vscode.vscode-api-tests "${@:2}"
