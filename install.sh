#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
action=${1:-install}
case "$action" in devices|devices-only|allow-shared|revoke-*|install|install-*|pair|pair-*|update|auto-on|auto-off|diagnose|repair|check|status|uninstall|help) ;; *) echo 'Use install, pair, update, auto-on, auto-off, diagnose, repair, check, status, uninstall or help.' >&2; exit 2;; esac
for node in "$HOME/.tapmyai-bridge/node" "$HOME/.stratachat-bridge/node" /Applications/Strata.app/Contents/Resources/node/bin/node /Applications/Strata.app/Contents/Resources/node/node "$(command -v node || true)"; do
  if [ -x "$node" ] && "$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; then
    exec "$node" ./setup.mjs "$action"
  fi
done
# Download a private runtime only when Node is unavailable. Pin each archive before extraction.
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target=darwin-arm64; sha=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  Darwin-x86_64) target=darwin-x64; sha=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
  Linux-aarch64|Linux-arm64) target=linux-arm64; sha=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
  Linux-x86_64) target=linux-x64; sha=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
  *) echo 'Install Node.js 22+ for your architecture first.' >&2; exit 1 ;;
esac
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
version=v24.24.0
base="node-$version-$target"
echo "Downloading Node.js $version for $target"
curl -fsSL --proto '=https' --retry 2 "https://nodejs.org/dist/$version/$base.tar.gz" -o "$work/node.tar.gz"
if command -v sha256sum >/dev/null; then digest=$(sha256sum "$work/node.tar.gz")
else digest=$(shasum -a 256 "$work/node.tar.gz"); fi
[ "${digest%% *}" = "$sha" ] || { echo 'Node.js SHA-256 mismatch.' >&2; exit 1; }
tar -xzf "$work/node.tar.gz" -C "$work" "$base/bin/node"
"$work/$base/bin/node" ./setup.mjs "$action" --private-node
