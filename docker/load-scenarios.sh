#!/bin/sh
set -eu
if [ "${1:-}" = --runtime ]; then
  rm -rf "$2/_lib" "$2/_profiles" "$2/_schema" "$2/version.txt"
  cp -r /scenarios/_lib /scenarios/_profiles /scenarios/_schema /scenarios/version.txt "$2/"
  exit 0
fi
dest="$1"
repo=/restless/repo
set -- "$repo"/_registry.*.js
[ "$#" -eq 1 ] && [ -f "$1" ] || { echo "$repo must hold exactly one _registry.<repo>.js" >&2; exit 1; }
registry="$(basename "$1")"
name="${registry#_registry.}"
name="${name%.js}"
case "$name" in '' | *[!a-z0-9-]*) echo "scenario repo name \"$name\" must be lowercase letters, digits and dashes" >&2; exit 1 ;; esac
[ -e "$dest/$registry" ] && { echo "two scenario images are both named $name" >&2; exit 1; }
set -- "$repo"/scenarios/*/
[ -d "$1" ] || { echo "$name has no scenarios" >&2; exit 1; }
for dir in "$@"; do
  scenario="$(basename "$dir")"
  [ -e "$dest/$scenario" ] && { echo "scenario $scenario from $name is already loaded from another image" >&2; exit 1; }
done
# The folder outlives an init container restart, so nothing reaches $dest until every copy has worked.
stage="$dest/.stage-$name"
rm -rf "$stage"
mkdir "$stage"
for dir in "$@"; do cp -r "$dir" "$stage/$(basename "$dir")"; done
cp "$repo/$registry" "$repo/restless-scenarios.yaml" "$stage/"
for dir in "$@"; do basename "$dir"; done > "$stage/scenarios.txt"
mkdir -p "$dest/_repos"
# shortcut: a crash between these moves fails every retry with "already loaded"; the moves take milliseconds.
for dir in "$@"; do mv "$stage/$(basename "$dir")" "$dest/"; done
mv "$stage/scenarios.txt" "$dest/_repos/$name.scenarios"
mv "$stage/restless-scenarios.yaml" "$dest/_repos/$name.yaml"
mv "$stage/$registry" "$dest/"
rmdir "$stage"
