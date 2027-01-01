#!/usr/bin/env bash
# Screenshots of every screen of one device at real pixel sizes.
# Usage: screenshots.sh phone|small|large <products dir> <output dir>,
# with PHONE, WATCH_SMALL, WATCH_LARGE set.
set -euo pipefail
device=$1
products=$2
out=$3
mkdir -p "$out"

boot() {
  xcrun simctl boot "$1" 2>/dev/null || true # already booted
  xcrun simctl bootstatus "$1" -b
}

# A file, and text in the log; android/e2e/log-pictures.mjs turns that back into files.
shoot() { # simulator, name
  xcrun simctl io "$1" screenshot "$out/$2.png"
  echo "shot $2 at $SECONDS s"
  base64 -i "$out/$2.png" | tr -d '\n' | fold -w 4000 | while IFS= read -r part || [ -n "$part" ]; do
    echo "PNG $2 $part"
  done
}

if [ "$device" = phone ]; then
  boot "$PHONE"
  xcrun simctl install "$PHONE" "$products/Debug-iphonesimulator/App.app"
  xcrun simctl launch "$PHONE" app.golftrax
  sleep 20
  shoot "$PHONE" iphone-home
else
  if [ "$device" = small ]; then watch=$WATCH_SMALL; else watch=$WATCH_LARGE; fi
  boot "$watch"
  xcrun simctl install "$watch" "$products/Debug-watchsimulator/GolfTraxWatch.app"
  for screen in waiting hole par3 saved other holes conflict review confirm finished dimmed; do
    xcrun simctl launch --terminate-running-process "$watch" app.golftrax.watchkitapp -GTSample "$screen"
    sleep 5
    shoot "$watch" "watch-$device-$screen"
  done
fi
