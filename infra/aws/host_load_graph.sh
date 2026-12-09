#!/bin/bash
# Runs ON the API host, sent over SSM by `scripts/aws/wikinaut_aws.py load-graph`.
# Env: BUCKET, DATE (YYYYMMDD of a build whose manifest.json exists in S3).
#      Or MODE=rollback alone: swap the live graph with /data/previous/ (run it again to undo).
#
# Swaps a validated graph build onto /data with a rollback path:
#   1. download the build to /data/staging/<DATE>/ and verify every file against the manifest;
#   2. stop the API, move the live sdow.sqlite + csr/ to /data/previous/, move the staged ones
#      into place (wikinaut.sqlite is renamed to sdow.sqlite here, deliberately: the build and
#      the app use different names, see docs/data-source.md);
#   3. start the API and wait for /ok to report the new graph_date; if it doesn't, put the
#      previous graph back and restart.
# Downtime is the stop/start (~10-20 s). The previous graph stays in /data/previous/ until the
# next load, for `wikinaut_aws.py rollback-graph`.
set -euo pipefail

exec 9> /run/wikinaut-load-graph.lock
flock -n 9 || { echo "[ERROR] Another graph load is already running"; exit 1; }

mountpoint -q /data || { echo "[ERROR] /data is not mounted"; exit 1; }
[ -f /etc/wikinaut/image.env ] || { echo "[ERROR] Run deploy-app before load-graph"; exit 1; }

if [ "${MODE:-load}" = rollback ]; then
  [ -f /data/previous/sdow.sqlite ] || { echo "[ERROR] No previous graph to roll back to"; exit 1; }
  echo "[INFO] Swapping the live graph with /data/previous"
  systemctl stop wikinaut || true
  mkdir -p /data/swap
  for item in sdow.sqlite csr graph-manifest.json; do
    [ -e "/data/$item" ] && mv "/data/$item" "/data/swap/$item"
    [ -e "/data/previous/$item" ] && mv "/data/previous/$item" "/data/$item"
    [ -e "/data/swap/$item" ] && mv "/data/swap/$item" "/data/previous/$item"
  done
  rmdir /data/swap
  systemctl start wikinaut
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 5 http://localhost/ok; then echo; exit 0; fi
    sleep 2
  done
  echo "[ERROR] API did not come back after the rollback"
  journalctl -u wikinaut -n 40 --no-pager || true
  exit 1
fi

: "${BUCKET:?}" "${DATE:?}"

PREFIX="s3://$BUCKET/graphs/$DATE"
STAGE="/data/staging/$DATE"
EXPECTED_GRAPH_DATE="${DATE:0:4}-${DATE:4:2}-${DATE:6:2}"

# Only one previous generation is kept: the disk holds the live graph plus one staged one.
rm -rf /data/staging /data/previous
mkdir -p "$STAGE"

aws s3 cp "$PREFIX/manifest.json" "$STAGE/manifest.json" --only-show-errors
NEEDED=$(python3 -c "import json, sys; \
print(sum(f['bytes'] for f in json.load(open(sys.argv[1]))['files']))" "$STAGE/manifest.json")
AVAILABLE=$(df --output=avail -B1 /data | tail -1)
if [ "$AVAILABLE" -lt $((NEEDED + 2 * 1024 * 1024 * 1024)) ]; then
  echo "[ERROR] /data has $AVAILABLE bytes free; the build needs $NEEDED plus 2 GiB headroom"
  exit 1
fi

echo "[INFO] Downloading graph $DATE ($((NEEDED / 1024 / 1024)) MiB)"
aws s3 cp "$PREFIX/" "$STAGE/" --recursive --only-show-errors \
  --exclude 'build.log' --exclude 'manifest.json' --exclude 'FAILED'

echo "[INFO] Verifying checksums"
python3 - "$STAGE" <<'PY'
import hashlib, json, os, sys

stage = sys.argv[1]
manifest = json.load(open(os.path.join(stage, 'manifest.json')))
for entry in manifest['files']:
  path = os.path.join(stage, entry['path'])
  digest = hashlib.sha256()
  with open(path, 'rb') as artifact:
    for chunk in iter(lambda: artifact.read(8 << 20), b''):
      digest.update(chunk)
  if os.path.getsize(path) != entry['bytes'] or digest.hexdigest() != entry['sha256']:
    sys.exit('[ERROR] checksum mismatch: ' + entry['path'])
print('[INFO] All {0} files match the manifest'.format(len(manifest['files'])))
PY

ok_graph_date() {
  curl -fsS --max-time 5 http://localhost/ok 2> /dev/null \
    | python3 -c "import json, sys; print(json.load(sys.stdin).get('graph_date', ''))" 2> /dev/null
}

wait_for_graph_date() {
  local expected=$1
  for _ in $(seq 1 60); do
    if [ "$(ok_graph_date)" = "$expected" ]; then return 0; fi
    sleep 2
  done
  return 1
}

echo "[INFO] Swapping graphs"
systemctl stop wikinaut || true
mkdir -p /data/previous
[ -f /data/sdow.sqlite ] && mv /data/sdow.sqlite /data/previous/sdow.sqlite
[ -d /data/csr ] && mv /data/csr /data/previous/csr
mv "$STAGE/wikinaut.sqlite" /data/sdow.sqlite
mv "$STAGE/csr" /data/csr
systemctl start wikinaut

if wait_for_graph_date "$EXPECTED_GRAPH_DATE"; then
  [ -f /data/graph-manifest.json ] && mv /data/graph-manifest.json /data/previous/graph-manifest.json
  mv "$STAGE/manifest.json" /data/graph-manifest.json
  rm -rf /data/staging
  # Pull the CSR arrays into the page cache now rather than on the first players' searches.
  cat /data/csr/*.npy > /dev/null
  echo "[INFO] Serving graph $DATE (graph_date $EXPECTED_GRAPH_DATE)"
  docker logs wikinaut 2>&1 | grep -E 'CSR|SQLite links' | tail -1 || true
  exit 0
fi

echo "[ERROR] API did not come up on graph $DATE; restoring the previous graph"
journalctl -u wikinaut -n 40 --no-pager || true
systemctl stop wikinaut || true
rm -rf /data/sdow.sqlite /data/csr
[ -f /data/previous/sdow.sqlite ] && mv /data/previous/sdow.sqlite /data/sdow.sqlite
[ -d /data/previous/csr ] && mv /data/previous/csr /data/csr
systemctl start wikinaut || true
exit 1
