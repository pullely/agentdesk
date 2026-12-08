#!/usr/bin/env bash
# Renders the PNG icons and the Open Graph image from public/favicon.svg.
# Not part of the build: the PNGs are committed. Run it by hand after changing
# the mark (macOS: headless Google Chrome renders, `sips` resizes).
#
#   apps/landing/brand/render.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
public="$here/../public"
chrome="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

shot() { # <html> <width> <height> <out>
  "$chrome" --headless=new --disable-gpu --hide-scrollbars \
    --user-data-dir="$tmp/profile" --force-device-scale-factor=1 \
    --default-background-color=00000000 \
    --window-size="$2,$3" --screenshot="$4" "file://$1" >/dev/null 2>&1
}

shot "$here/icon.html" 512 512 "$tmp/icon-512.png"
cp "$tmp/icon-512.png" "$public/icon-512.png"
sips -z 180 180 "$tmp/icon-512.png" --out "$public/apple-touch-icon.png" >/dev/null
sips -z 32 32 "$tmp/icon-512.png" --out "$public/favicon-32.png" >/dev/null
shot "$here/og-image.html" 1200 630 "$public/og-image.png"

# favicon.ico for clients that ask for /favicon.ico: one 32px PNG in an ICO
# container (ICONDIR + one ICONDIRENTRY + the PNG bytes).
node -e '
  const fs = require("fs");
  const png = fs.readFileSync(process.argv[1]);
  const h = Buffer.alloc(22);
  h.writeUInt16LE(0, 0); h.writeUInt16LE(1, 2); h.writeUInt16LE(1, 4);
  h.writeUInt8(32, 6); h.writeUInt8(32, 7); h.writeUInt8(0, 8); h.writeUInt8(0, 9);
  h.writeUInt16LE(1, 10); h.writeUInt16LE(32, 12);
  h.writeUInt32LE(png.length, 14); h.writeUInt32LE(22, 18);
  fs.writeFileSync(process.argv[2], Buffer.concat([h, png]));
' "$public/favicon-32.png" "$public/favicon.ico"

for f in icon-512.png apple-touch-icon.png favicon-32.png og-image.png; do
  sips -g pixelWidth -g pixelHeight "$public/$f" | tr '\n' ' '; echo
done
