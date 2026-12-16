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
  [[ ! -e $existing && ! -L $existing ]] || fail "Weave already exists at $existing. Quit Weave and use the disk image to update that copy in Finder."
done
tmp=$(mktemp -d "$apps/.weave-install.XXXXXXXX")
mounted=0
cleanup() {
  if (( mounted )); then
    hdiutil detach -quiet "$tmp/disk" || { echo "Eject Weave in Finder. Temporary files remain in $tmp." >&2; return; }
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
url=https://github.com/Kamentester/Weave-Terminal/releases/download/v0.1.0-preview.1/Weave.dmg
sha=233147208266a5703cf690bceb57a81f7ee7aeaf249ca1a3d31ef290316d279b
echo "Downloading the Weave preview for Apple silicon..."
curl -q --fail --location --proto '=https' --proto-redir '=https' --retry 2 --max-time 600 --output "$tmp/Weave.dmg" "$url"
actual=$(shasum -a 256 < "$tmp/Weave.dmg")
[[ ${actual%% *} == "$sha" ]] || fail "Download checksum failed. Nothing installed."
mkdir "$tmp/disk"
hdiutil attach -quiet -readonly -nobrowse -mountpoint "$tmp/disk" "$tmp/Weave.dmg"
mounted=1
ditto "$tmp/disk/$name" "$tmp/$name"
codesign --verify --strict --deep "$tmp/$name"
hdiutil detach -quiet "$tmp/disk"
mounted=0
[[ ! -e $dest && ! -L $dest ]] || fail "Another copy appeared. Stopping."
mv -n "$tmp/$name" "$apps/"
[[ ! -e "$tmp/$name" ]] || fail "Could not install Weave."
printf 'Installed %s\nOpen Weave Terminal from your Applications folder. This preview is not notarised by Apple.\n' "$dest"
)
install_weave
