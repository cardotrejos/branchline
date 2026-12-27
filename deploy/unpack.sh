#!/bin/sh
set -eu
if command -v sha256sum >/dev/null; then
  sha256sum -c studio.sha256
else
  shasum -a 256 -c studio.sha256
fi
mkdir -p studio
tar -xzf studio.tgz -C studio --strip-components=1
