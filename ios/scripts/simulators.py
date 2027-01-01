#!/usr/bin/env python3
"""Create an iPhone simulator with two Apple Watches paired to it.

Prints KEY=value lines for $GITHUB_ENV: PHONE, WATCH_SMALL, WATCH_LARGE.
Picks runtimes the selected Xcode can use, so a new runner image needs no edits.
"""
import json
import subprocess
import sys

PHONES = ["iPhone 18 Pro Max", "iPhone 17 Pro Max", "iPhone 17"]
# 41 mm is the smallest size promised; if this Xcode no longer has one, 40 mm is stricter.
SMALL = ["Apple Watch Series 9 (41mm)", "Apple Watch SE 3 (40mm)", "Apple Watch SE (40mm) (2nd generation)"]
LARGE = ["Apple Watch Series 12 (46mm)", "Apple Watch Series 11 (46mm)", "Apple Watch Series 10 (46mm)"]


def run(*command):
    done = subprocess.run(command, capture_output=True, text=True)
    if done.returncode != 0:
        sys.exit(f"{' '.join(command)} failed:\n{done.stderr}")
    return done.stdout.strip()


def version(text):
    return tuple(int(part) for part in text.split("."))


def create(platform, sdk, label, names):
    limit = version(run("xcrun", "--sdk", sdk, "--show-sdk-version"))[:2]
    runtimes = json.loads(run("xcrun", "simctl", "list", "runtimes", "-j"))["runtimes"]
    usable = [
        r for r in runtimes
        if r["isAvailable"]
        and r["identifier"].split(".")[-1].startswith(platform + "-")
        and version(r["version"])[:2] <= limit
    ]
    usable.sort(key=lambda r: version(r["version"]), reverse=True)
    for name in names:
        for runtime in usable:
            for kind in runtime.get("supportedDeviceTypes", []):
                if kind["name"] == name:
                    udid = run("xcrun", "simctl", "create", label, kind["identifier"], runtime["identifier"])
                    print(f"{label}: {name}, {platform} {runtime['version']}, {udid}", file=sys.stderr)
                    return udid
    sys.exit(f"no {platform} simulator among {names} (SDK {limit}, runtimes {[r['version'] for r in usable]})")


phone = create("iOS", "iphonesimulator", "GT iPhone", PHONES)
small = create("watchOS", "watchsimulator", "GT Watch small", SMALL)
large = create("watchOS", "watchsimulator", "GT Watch large", LARGE)
for watch in (large, small):
    run("xcrun", "simctl", "pair", watch, phone)
print(f"PHONE={phone}\nWATCH_SMALL={small}\nWATCH_LARGE={large}")
