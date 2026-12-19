#!/bin/sh
# ACT-1129: remove the crib-sheet noindex meta only from production builds.
# Called by the build command in netlify.toml after the site is copied to .site.
# Deploy previews, branch deploys and local builds (CONTEXT not "production") keep noindex.
# Only .site/crib-sheet/index.html and .site/crib-sheet/*/index.html are touched.
set -eu
if [ "${CONTEXT:-}" != "production" ]; then
  echo "crib-sheet indexing: CONTEXT=${CONTEXT:-}, keeping noindex on crib-sheet pages"
  exit 0
fi
n=0
for f in .site/crib-sheet/index.html .site/crib-sheet/*/index.html; do
  sed -i '/^<meta name="robots" content="noindex">$/d' "$f"
  n=$((n + 1))
done
left=$(grep -l 'name="robots" content="noindex"' .site/crib-sheet/index.html .site/crib-sheet/*/index.html | wc -l)
echo "crib-sheet indexing: production build, checked $n pages, $left still noindex"
if [ "$n" -ne 12 ] || [ "$left" -ne 0 ]; then
  echo "crib-sheet indexing: expected exactly 12 crib-sheet pages cleared; failing build"
  exit 1
fi
