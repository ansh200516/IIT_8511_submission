#!/usr/bin/env bash
# Build (or rebuild) the live demo repository for Lumi's adaptive companion.
#
#   demo-workspace/scripts/prepare_demo.sh [target]     default target: ~/lumi-demo/shopcore
#
# The sources stay tracked as plain files in this repo; the demo repo gets its own git history
# (several authors, so `git blame` familiarity matches each ticket) outside the project.
# Running it again resets the demo to the starting state.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${1:-$HOME/lumi-demo/shopcore}"

case "$DEST" in
	*/lumi-demo/*|/tmp/*|/private/tmp/*) ;;
	*) echo "Refusing to reset $DEST: the target must be inside a lumi-demo folder or /tmp." >&2; exit 1 ;;
esac

# The tests need pytest, and the first python3 on PATH often lacks it (Homebrew's does): find one
# that has it and give the demo its own .venv built on it, so every shell runs the same Python.
find_python() {
	local candidate
	for candidate in "${LUMI_DEMO_PYTHON:-}" python3 python3.13 python3.12 python3.11 \
		"$HOME/miniconda3/bin/python3" "$HOME/anaconda3/bin/python3" "$HOME/miniforge3/bin/python3" \
		/opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
		[ -n "$candidate" ] || continue
		if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import pytest' >/dev/null 2>&1; then
			command -v "$candidate"
			return 0
		fi
	done
	return 1
}
PYTHON="$(find_python)" || { echo "No Python with pytest found: run 'pip install pytest', or set LUMI_DEMO_PYTHON." >&2; exit 1; }

rm -rf "$DEST"
mkdir -p "$DEST"
rsync -a --exclude scripts --exclude __pycache__ --exclude .pytest_cache --exclude .lumi/audit --exclude .venv "$SRC/" "$DEST/"
python3 "$SRC/scripts/seed_history.py" "$DEST"
install -m 755 "$SRC/scripts/hooks/pre-commit" "$DEST/.git/hooks/pre-commit"

"$PYTHON" -m venv --system-site-packages "$DEST/.venv"
printf '#!/bin/sh\nexec "$(dirname "$0")/python" -m pytest "$@"\n' > "$DEST/.venv/bin/pytest"
chmod 755 "$DEST/.venv/bin/pytest"
"$DEST/.venv/bin/python" -m pytest --version >/dev/null
echo "Tests run with $PYTHON (through $DEST/.venv)"

echo "Demo repository ready: $DEST"
echo "Open it with: ./launch-lumi-ide.sh \"$DEST\""
