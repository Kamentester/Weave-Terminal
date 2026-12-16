#!/bin/bash
set -e

PURGE_DATA=false
for arg in "$@"; do
  case "$arg" in
    --purge-data) PURGE_DATA=true ;;
    --help|-h)
      echo "Usage: uninstall.sh [--purge-data]"
      echo ""
      echo "Options:"
      echo "  --purge-data  Also remove config (~/.config/weave) and memory files"
      echo ""
      echo "By default, only the binary, build artefacts, and node_modules are removed."
      echo "Your config and project memory are preserved."
      exit 0
      ;;
  esac
done

echo "Uninstalling weave..."
echo ""

# What will be removed (always)
echo "Will remove:"
echo "  - Binary: ~/.local/bin/weave"
echo "  - npm global link: weave"
echo "  - Build artefacts: $(dirname "$0")/dist"
echo "  - Dependencies: $(dirname "$0")/node_modules"

# What will be removed (only with --purge-data)
if [ "$PURGE_DATA" = true ]; then
  echo "  - Config: ~/.config/weave"
  echo "  - Local config: ~/.weave"
fi

echo ""

# 1. Remove global npm link
echo "Removing global npm link..."
npm uninstall -g weave 2>/dev/null || true

# 2. Remove binary symlink
echo "Removing binary..."
rm -f ~/.local/bin/weave 2>/dev/null || true

# 3. Remove compiled dist
echo "Removing dist..."
rm -rf "$(dirname "$0")/dist"

# 4. Remove node_modules
echo "Removing node_modules..."
rm -rf "$(dirname "$0")/node_modules"

# 5. Only remove config and memory with --purge-data
if [ "$PURGE_DATA" = true ]; then
  echo "Removing config..."
  rm -rf ~/.config/weave

  echo "Removing local config..."
  rm -rf ~/.weave
fi

echo ""
echo "Done. weave has been uninstalled."
echo "Project source at $(dirname "$0") was kept."

if [ "$PURGE_DATA" = false ]; then
  echo ""
  echo "Your config and memory were preserved."
  echo "To also remove them, run: uninstall.sh --purge-data"
fi
