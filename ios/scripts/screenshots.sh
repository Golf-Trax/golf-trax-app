#!/usr/bin/env bash
# Screenshots of every screen at real pixel sizes.
# Usage: screenshots.sh <products dir> <output dir>, with PHONE, WATCH_SMALL, WATCH_LARGE set.
set -euo pipefail
products=$1
out=$2
mkdir -p "$out"

# Into the log as text too; android/e2e/log-pictures.mjs turns it back into files.
print_picture() {
  base64 -i "$out/$1.png" | tr -d '\n' | fold -w 4000 | while IFS= read -r part || [ -n "$part" ]; do
    echo "PNG $1 $part"
  done
}

boot() {
  xcrun simctl boot "$1" 2>/dev/null || true # already booted
  xcrun simctl bootstatus "$1" -b
}

boot "$PHONE"
xcrun simctl install "$PHONE" "$products/Debug-iphonesimulator/App.app"
xcrun simctl launch "$PHONE" app.golftrax
sleep 15
xcrun simctl io "$PHONE" screenshot "$out/iphone-home.png"
echo "shot iphone-home at $SECONDS s"

for size in small large; do
  if [ "$size" = small ]; then watch=$WATCH_SMALL; else watch=$WATCH_LARGE; fi
  boot "$watch"
  xcrun simctl install "$watch" "$products/Debug-watchsimulator/GolfTraxWatch.app"
  for screen in waiting hole par3 saved other holes conflict review confirm finished dimmed; do
    xcrun simctl launch --terminate-running-process "$watch" app.golftrax.watchkitapp -GTSample "$screen"
    sleep 5
    xcrun simctl io "$watch" screenshot "$out/watch-$size-$screen.png"
    echo "shot watch-$size-$screen at $SECONDS s"
    print_picture "watch-$size-$screen"
  done
done
sips -g pixelWidth -g pixelHeight "$out"/*.png
