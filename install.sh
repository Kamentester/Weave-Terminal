#!/bin/bash
# Install Weave for the current Mac user. Existing copies stay in place.
install_weave() (
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $(uname -s) == Darwin && $(sysctl -n hw.optional.arm64) == 1 ]] || fail "Weave requires a Mac with Apple silicon."
version=$(sw_vers -productVersion)
(( ${version%%.*} >= 14 )) || fail "Weave requires macOS 14 or later."
(( EUID != 0 )) || fail "Run this as your own Mac account, without sudo."
[[ $HOME == /* && -d $HOME ]] || fail "Cannot find your home folder."
apps="$HOME/Applications"
name="Weave Terminal.app"
dest="$apps/$name"
[[ ! -L $apps ]] || fail "Choose a regular Applications folder in Finder."
mkdir -p "$apps"
for existing in "$dest" "/Applications/$name"; do
  [[ ! -e $existing && ! -L $existing ]] || fail "Weave already exists at $existing. Move the existing app aside in Finder before building another copy."
done
tmp=$(mktemp -d "$apps/.weave-install.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
[[ $(uname -m) == arm64 ]] || fail "Open Terminal without Rosetta and try again."
xcode-select -p >/dev/null 2>&1 && xcrun --find swiftc >/dev/null 2>&1 || fail "Install Apple's Command Line Tools with xcode-select --install, then try again."
export TMPDIR="$tmp/"
export GIT_TERMINAL_PROMPT=0
commit=de743f3db4ef7c649f76ec1bb716b6b8a36bd1bd
echo "1/4  Getting the Weave source..."
git init -q "$tmp/source"
git -C "$tmp/source" fetch -q --depth=1 https://github.com/Kamentester/Weave-Terminal.git "$commit"
[[ $(git -C "$tmp/source" rev-parse FETCH_HEAD) == "$commit" ]] || fail "Unexpected source revision."
git -C "$tmp/source" checkout -q --detach "$commit"
download() {
  curl -qfsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 600 -o "$2" "$1"
  actual=$(shasum -a 256 < "$2")
  [[ ${actual%% *} == "$3" ]] || fail "Download checksum failed. Nothing installed."
}
echo "2/4  Checking the Node runtime and terminal library..."
download https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz "$tmp/node.tgz" a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14
download https://github.com/Lakr233/libghostty-spm/releases/download/upstream.e92100b9874c/GhosttyKit.xcframework.zip "$tmp/kit.zip" a80aeef0fe520f19d394a0cb692ec02070e7a63987d6fc3305d7bb1ca6dc97aa
mkdir "$tmp/node" "$tmp/runtime"
tar -xzf "$tmp/node.tgz" -C "$tmp/node" --strip-components 1
export PATH="$tmp/node/bin:$PATH"
cp "$tmp/node/bin/node" "$tmp/runtime/node"
cp "$tmp/node/LICENSE" "$tmp/runtime/NODE-LICENSE.txt"
echo "3/4  Building Weave on your Mac..."
(
  cd "$tmp/source/ts"
  npm ci --no-update-notifier --ignore-scripts --no-audit --no-fund --include=dev --cache "$tmp/npm-cache"
  node node_modules/typescript/bin/tsc
  node scripts/ghostty-mac.mjs "$tmp/$name" "$tmp/kit.zip" "$tmp/runtime"
)
echo "4/4  Verifying the local build..."
codesign --verify --strict --deep "$tmp/$name"
"$tmp/$name/Contents/Resources/runtime/node" "$tmp/$name/Contents/Resources/Weave/ts/dist/index.js" --help >/dev/null
[[ ! -e $dest && ! -L $dest ]] || fail "Another copy appeared. Stopping."
mv -n "$tmp/$name" "$apps/"
[[ ! -e "$tmp/$name" ]] || fail "Could not install Weave."
printf 'Installed %s\nOpen Weave Terminal from your Applications folder. This copy was built and signed locally.\n' "$dest"
)
install_weave
