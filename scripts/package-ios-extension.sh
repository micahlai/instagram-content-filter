#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
output="${1:-$root/mobile/safari-build}"
mkdir -p "$output"
output=$(CDPATH= cd -- "$output" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

cp "$root"/extension/*.js "$root"/extension/filter.css "$stage/"
python3 - "$root/extension/manifest.json" "$stage/manifest.json" <<'PY'
import json
import sys
from pathlib import Path

source, destination = map(Path, sys.argv[1:])
manifest = json.loads(source.read_text())
manifest.pop("browser_specific_settings", None)
manifest["background"] = {"service_worker": "background.js"}
destination.write_text(json.dumps(manifest, indent=2) + "\n")
PY

xcrun safari-web-extension-packager "$stage" \
  --project-location "$output" \
  --app-name "Reels Filter Browser" \
  --bundle-identifier com.reelscompanion.Reels-Filter-Browser \
  --ios-only --swift --copy-resources --no-open --no-prompt
