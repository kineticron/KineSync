#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 1 ]]; then
  echo 'Usage: prepare-foojay.sh <local-maven-repository>' >&2
  exit 2
fi
# The published 1.0.0 implementation is self-contained (its POM has no
# dependencies). Pin bytes as well as version, without a live marker lookup.
version=1.0.0
sha256=78b86a47dfdf7697c9bd15da78983fd80da7247d6e02fc106bdf07e0388b60a8
directory="$1/org/gradle/toolchains/foojay-resolver/$version"
if [[ "${KINESYNC_BENCHMARK_RETAIN_OUTPUTS:-0}" == 1 ]]; then
  test ! -e "$directory/foojay-resolver-$version.jar" || {
    echo 'Refusing existing retained Foojay destination' >&2
    exit 1
  }
fi
mkdir -p "$directory"
temporary=$(mktemp "$directory/.download.XXXXXX")
if [[ "${KINESYNC_BENCHMARK_RETAIN_OUTPUTS:-0}" != 1 ]]; then
  trap 'rm -f -- "$temporary"' EXIT
fi
curl --fail --location --silent --show-error --retry 5 --retry-all-errors \
  --connect-timeout 20 --max-time 180 \
  "https://plugins.gradle.org/m2/org/gradle/toolchains/foojay-resolver/$version/foojay-resolver-$version.jar" \
  --output "$temporary"
echo "$sha256  $temporary" | sha256sum --check
if [[ "${KINESYNC_BENCHMARK_RETAIN_OUTPUTS:-0}" == 1 ]]; then
  (set -o noclobber; cat "$temporary" > "$directory/foojay-resolver-$version.jar")
else
  mv -- "$temporary" "$directory/foojay-resolver-$version.jar"
fi
