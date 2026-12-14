#!/bin/sh
# k6 can't list a folder, so the registry that imports every scenario image's own registry is written here.
set -eu
dir="$1"
out="$dir/_registry.js"
parts=
i=0
{
  for f in "$dir"/_registry.*.js; do
    echo "import { registry as r$i } from './$(basename "$f")';"
    parts="$parts r$i,"
    i=$((i + 1))
  done
  cat <<JS
export const registry = Object.create(null);
for (const part of [$parts]) {
  for (const [name, entry] of Object.entries(part)) {
    if (name in registry) throw new Error('scenario ' + name + ' comes from two scenario images');
    registry[name] = entry;
  }
}
JS
} > "$out"
