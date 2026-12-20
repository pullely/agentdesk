#!/bin/sh
# Install the desky CLI on macOS or Linux:
#
#   curl -fsSL https://desky.work/install.sh | sh
#
# Settings (environment variables):
#   DESKY_VERSION      a version such as 0.1.0 (default: the latest release)
#   DESKY_INSTALL_DIR  where to put the binary (default: ~/.local/bin)
#
# It downloads the release archive for your platform from GitHub
# (github.com/pullely/agentdesk), checks it against the release's SHA256SUMS,
# and installs one binary, `desky`. Nothing else is changed.
set -eu

REPO="pullely/agentdesk"
INSTALL_DIR="${DESKY_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${DESKY_VERSION:-latest}"

say() { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "this installer needs $1"; }

need curl
need tar
need uname

os="$(uname -s)"
arch="$(uname -m)"
case "$os" in
  Linux) os_part="unknown-linux-musl" ;;
  Darwin) os_part="apple-darwin" ;;
  MINGW* | MSYS* | CYGWIN*)
    fail "on Windows, run this in PowerShell instead: irm https://desky.work/install.ps1 | iex" ;;
  *) fail "unsupported system: $os (desky runs on macOS, Linux and Windows)" ;;
esac
case "$arch" in
  x86_64 | amd64) arch_part="x86_64" ;;
  arm64 | aarch64) arch_part="aarch64" ;;
  *) fail "unsupported processor: $arch (desky runs on x86_64 and arm64)" ;;
esac
# Rosetta: an arm64 Mac running this script as x86_64 still gets the native binary.
if [ "$os" = "Darwin" ] && [ "$arch_part" = "x86_64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
  arch_part="aarch64"
fi
target="${arch_part}-${os_part}"
archive="desky-${target}.tar.gz"

case "$VERSION" in
  latest) base="https://github.com/${REPO}/releases/latest/download" ;;
  desky-cli-v*) base="https://github.com/${REPO}/releases/download/${VERSION}" ;;
  v*) base="https://github.com/${REPO}/releases/download/desky-cli-${VERSION}" ;;
  *) base="https://github.com/${REPO}/releases/download/desky-cli-v${VERSION}" ;;
esac

tmp="$(mktemp -d 2>/dev/null || mktemp -d -t desky)"
trap 'rm -rf "$tmp"' EXIT
# Ctrl-C or a kill stops here, cleans up and says so. (A trap that only
# cleaned up let the script carry on to tar with the download gone.)
trap 'printf '"'"'\nerror: stopped before desky was installed\n'"'"' >&2; exit 130' INT TERM

# Fail rather than hang on a stalled connection: 20 s to connect, and the
# download is abandoned if it moves under 1 KB/s for 60 s.
CURL_OPTS="-fL --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60"
# A progress bar when someone is watching (stderr is a terminal), else quiet.
if [ -t 2 ]; then
  progress="--progress-bar"
else
  progress="-sS"
fi

say "Downloading desky (${VERSION}) for ${target}"
say "  from ${base}/${archive}"
# shellcheck disable=SC2086 # CURL_OPTS holds several options on purpose
curl $CURL_OPTS $progress -o "$tmp/$archive" "$base/$archive" || fail "could not download ${base}/${archive}"

# shellcheck disable=SC2086
if curl $CURL_OPTS -sS -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" 2>/dev/null; then
  expected="$(grep " $archive\$" "$tmp/SHA256SUMS" | awk '{print $1}')"
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$tmp/$archive" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$tmp/$archive" | awk '{print $1}')"
  else
    actual=""
  fi
  if [ -n "$expected" ] && [ -n "$actual" ]; then
    [ "$expected" = "$actual" ] || fail "checksum mismatch for $archive; nothing was installed"
    say "Checksum verified."
  fi
fi

tar -xzf "$tmp/$archive" -C "$tmp" || fail "could not unpack $archive; nothing was installed"
[ -f "$tmp/desky" ] || fail "the archive did not contain desky"

mkdir -p "$INSTALL_DIR"
if command -v install >/dev/null 2>&1; then
  install -m 0755 "$tmp/desky" "$INSTALL_DIR/desky"
else
  cp "$tmp/desky" "$INSTALL_DIR/desky"
  chmod 0755 "$INSTALL_DIR/desky"
fi

say "Installed $("$INSTALL_DIR/desky" --version) to $INSTALL_DIR/desky"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *)
    say ""
    say "$INSTALL_DIR is not on your PATH. Add it, for example:"
    say "  echo 'export PATH=\"$INSTALL_DIR:\$PATH\"' >> ~/.profile"
    ;;
esac
say ""
say "Next: desky login"
