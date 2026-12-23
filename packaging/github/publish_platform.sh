#!/usr/bin/env bash
# Upload one platform's installer artifacts to the current GitHub Release.
set -euo pipefail

dir="${1:?platform artifact directory}"
tag="${2:?release tag}"
limit=$((2 * 1024 * 1024 * 1024))

mkdir -p checksums updater-artifacts
mapfile -t files < <(find "$dir" -type f | sort)
if [ "${#files[@]}" -eq 0 ]; then
  echo "no files in $dir" >&2
  exit 1
fi

for path in "${files[@]}"; do
  size="$(stat -c%s "$path")"
  echo "$path $size"
  if [ "$size" -ge "$limit" ]; then
    echo "$(basename "$path") is $size bytes; GitHub Releases require files under 2 GiB" >&2
    exit 1
  fi
  name="$(basename "$path")"
  case "$name" in
    SHA256SUMS-*)
      cp "$path" "checksums/$name"
      ;;
  esac
  case "$name" in
    *.app.tar.gz|*.app.tar.gz.sig|*.AppImage|*.AppImage.sig|*setup.exe|*setup.exe.sig)
      cp "$path" "updater-artifacts/$name"
      ;;
  esac
done

gh release upload "$tag" "${files[@]}" --clobber
rm -rf "$dir"
df -h
