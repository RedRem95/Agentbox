#!/usr/bin/env bash
# Checks that a release tag matches the version and prints the version (tag without "v").
#
#   check-version.sh v0.4.0-rc.1
#
# - the tag must be semver (vX.Y.Z or vX.Y.Z-pre), otherwise the image tags can't be derived
# - the version lives only in the root package.json and must be written exactly like the tag
set -euo pipefail

tag=${1:?usage: check-version.sh <tag>}
version=${tag#v}
pkg=${PACKAGE_JSON:-package.json}
fail() { echo "::error::$*" >&2; exit 1; }

[[ "$tag" == v* ]] || fail "Tag $tag must start with v (e.g. v0.4.0)"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$ ]] \
  || fail "Tag $tag is not semver (vX.Y.Z or vX.Y.Z-rc.1)"

current=$(jq -r '.version // empty' "$pkg")
[[ -n "$current" ]] || fail "$pkg has no version"
[[ "$current" == "$version" ]] || fail "Release $tag does not match the version in $pkg ($current)"
echo "$version"
