#!/usr/bin/env bash
# Downloads the Open Food Facts JSONL export to .data/off/ with resume (curl -C -), retrying after drops, so a full
# pass reads it from disk (src/crawler/adapters/openfoodfacts.js) instead of re-streaming 14 GB after every drop.
# usage: scripts/fetch-off-export.sh <size in bytes> openfoodfacts-products-<YYYY-MM-DD of Last-Modified>.jsonl.gz
#   (both from: curl -sIL https://static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz)
url="https://static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz"
want="$1"; name="$2"   # expected size in bytes, final file name
mkdir -p .data/off
part=".data/off/$name.part"
for i in $(seq 1 40); do
  have=$(stat -c %s "$part" 2>/dev/null || echo 0)
  [ "$have" = "$want" ] && break
  echo "attempt $i at $have bytes $(date -u +%T)"
  curl -sS -L -A "IceCreamScout/1.0 (open data crawler)" -C - -o "$part" "$url" || sleep 30
done
have=$(stat -c %s "$part" 2>/dev/null || echo 0)
if [ "$have" = "$want" ]; then mv "$part" ".data/off/$name"; echo "DONE $name $have"; else echo "FAILED at $have of $want"; exit 1; fi
