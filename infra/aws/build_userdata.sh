#!/bin/bash
# @@PARAMS@@
#
# EC2 user data for the self-terminating graph-build box (docs/data-source.md, "Building on
# AWS"). `scripts/aws/wikinaut_aws.py build-graph` launches it from the stack's launch template
# and replaces the PARAMS line above with exports of:
#   DATE          YYYYMMDD Wikipedia dump to build (always explicit: see buildDatabase.sh)
#   BUCKET        the stack's graphs bucket
#   SRC_KEY       S3 key of the repo tarball (git archive of the commit to build from)
#   GIT_SHA       that commit, recorded in the manifest
#   MAX_HOURS     hard cap on the instance's life, whatever happens
#   KEEP_ON_FAIL  1 = leave the instance up after a failure for debugging over SSM
#
# Raw Wikipedia dumps are cached under s3://$BUCKET/dumps/$DATE/ (expiring after 30 days) once
# their SHA-1s verify, and restored (and re-verified) by a retry, which then skips the ~40 minute
# download from Wikimedia.
#
# Output, under s3://$BUCKET/graphs/$DATE/: wikinaut.sqlite, csr/*.npy, csr/csr_meta.json,
# build.log (refreshed every 5 minutes), and manifest.json written LAST as the
# "build complete and validated" marker. A failed build writes FAILED instead.
#
# Runs on Ubuntu 24.04 arm64 with an NVMe instance-store disk for scratch (~200 GB used).

set -euo pipefail
export HOME=${HOME:-/root}   # cloud-init may not set it; pip and the AWS CLI look for it

LOG=/var/log/wikinaut-build.log
exec > >(tee -a "$LOG") 2>&1

S3="s3://$BUCKET/graphs/$DATE"
DUMP_CACHE="s3://$BUCKET/dumps/$DATE"
DUMP_DIR=/scratch/wikinaut/scripts/dump
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
SUCCEEDED=0

# Billing guard first: the instance's shutdown behavior is terminate, so this ends it even if
# everything below hangs.
shutdown -h "+$((MAX_HOURS * 60))"

# Copies each downloaded dump that verifies against its SHA-1 to the S3 cache, skipping ones
# already there. A partial or corrupt file never verifies, so it is never cached.
cache_dumps() {
  local file name
  [ -f "$DUMP_DIR/enwiki-$DATE-sha1sums.txt" ] || return 0
  ( cd "$DUMP_DIR" && aws s3 cp "enwiki-$DATE-sha1sums.txt" "$DUMP_CACHE/" --only-show-errors )
  for file in "$DUMP_DIR"/enwiki-"$DATE"-*.sql.gz; do
    [ -f "$file" ] || continue
    name=$(basename "$file")
    aws s3 ls "$DUMP_CACHE/$name" > /dev/null 2>&1 && continue
    if ( cd "$DUMP_DIR" && grep " $name\$" "enwiki-$DATE-sha1sums.txt" | sha1sum -c --quiet - ); then
      aws s3 cp "$file" "$DUMP_CACHE/$name" --only-show-errors && echo "[INFO] Cached $name"
    fi
  done
}

finish() {
  local code=$?
  set +e
  if [ "$SUCCEEDED" != 1 ]; then
    echo "[ERROR] Graph build for $DATE failed (exit $code) at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  fi
  if command -v aws > /dev/null; then
    cache_dumps
    aws s3 cp "$LOG" "$S3/build.log" --only-show-errors
    if [ "$SUCCEEDED" != 1 ]; then
      echo "exit $code" | aws s3 cp - "$S3/FAILED" --only-show-errors
    fi
  fi
  if [ "$SUCCEEDED" = 1 ] || [ "${KEEP_ON_FAIL:-0}" != 1 ]; then
    shutdown -h now
  else
    echo "[WARN] KEEP_ON_FAIL=1: leaving the instance up (it still stops at the $MAX_HOURS h cap)"
  fi
}
trap finish EXIT

echo "[INFO] Wikinaut graph build: dump $DATE, commit $GIT_SHA, started $STARTED_AT"

#####################
#  DEPENDENCIES     #
#####################
# aria2 is deliberately NOT installed: buildDatabase.sh would then try the torrent path, and a
# torrent client uploads to peers while it downloads, which is billed EC2 egress.
export DEBIAN_FRONTEND=noninteractive
APT="apt-get -q -o DPkg::Lock::Timeout=600"
$APT update
$APT -y install git wget curl unzip pigz sqlite3 python3 python3-venv nvme-cli

curl -sSfL https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp
/tmp/aws/install
aws --version

#####################
#  SCRATCH DISK     #
#####################
# The instance store is fast and free but ephemeral, which suits the pipeline's intermediates.
SCRATCH_DEVICE=$(lsblk -dpno NAME,MODEL | awk '/Instance Storage/ {print $1; exit}')
if [ -z "$SCRATCH_DEVICE" ]; then
  echo "[ERROR] No NVMe instance-store disk found; use an instance type with a 'd' (e.g. r6gd)."
  exit 1
fi
mkfs.ext4 -F -q -E nodiscard "$SCRATCH_DEVICE"
mkdir -p /scratch
mount -o noatime "$SCRATCH_DEVICE" /scratch
mkdir -p /scratch/tmp
export TMPDIR=/scratch/tmp   # GNU sort spills here
df -h /scratch
free -g

# Ship progress to S3 so `wikinaut_aws.py build-status` can show it.
( while sleep 300; do aws s3 cp "$LOG" "$S3/build.log" --only-show-errors || true; done ) &

#####################
#  SOURCE + PYTHON  #
#####################
aws s3 cp "s3://$BUCKET/$SRC_KEY" /scratch/src.tar.gz --only-show-errors
mkdir -p /scratch/wikinaut
tar -xzf /scratch/src.tar.gz -C /scratch/wikinaut

# Restore cached dumps from an earlier attempt. Anything that fails its SHA-1 is deleted, so
# buildDatabase.sh downloads it afresh (it skips files that already exist without re-checking).
mkdir -p "$DUMP_DIR"
if aws s3 cp "$DUMP_CACHE/enwiki-$DATE-sha1sums.txt" "$DUMP_DIR/" --only-show-errors 2> /dev/null; then
  aws s3 cp "$DUMP_CACHE/" "$DUMP_DIR/" --recursive --only-show-errors
  for file in "$DUMP_DIR"/enwiki-"$DATE"-*.sql.gz; do
    [ -f "$file" ] || continue
    name=$(basename "$file")
    if ( cd "$DUMP_DIR" && grep " $name\$" "enwiki-$DATE-sha1sums.txt" | sha1sum -c --quiet - ); then
      echo "[INFO] Restored $name from the dump cache"
    else
      echo "[WARN] Cached $name failed its SHA-1; it will be downloaded again"
      rm -f "$file"
    fi
  done
fi

python3 -m venv /scratch/venv
/scratch/venv/bin/pip install -q -r /scratch/wikinaut/requirements.txt
export PATH=/scratch/venv/bin:$PATH   # buildDatabase.sh and the CSR build call `python3`

#####################
#  BUILD            #
#####################
cd /scratch/wikinaut/scripts
STAGE_START=$SECONDS
WIKINAUT_SKIP_GZ=1 ./buildDatabase.sh "$DATE"
SQLITE_SECONDS=$((SECONDS - STAGE_START))

STAGE_START=$SECONDS
python3 build_csr_graph.py dump/wikinaut.sqlite dump/csr
CSR_SECONDS=$((SECONDS - STAGE_START))

#####################
#  VALIDATE         #
#####################
python3 validate_graph.py dump/wikinaut.sqlite dump/csr --expect-dump-date "$DATE" \
  --stats-out /scratch/stats.json

#####################
#  UPLOAD           #
#####################
# Artifacts first, manifest last: a manifest's presence means everything it lists is in S3.
aws s3 cp dump/wikinaut.sqlite "$S3/wikinaut.sqlite" --only-show-errors
aws s3 cp dump/csr/ "$S3/csr/" --recursive --only-show-errors

python3 - "$DATE" "$GIT_SHA" "$STARTED_AT" "$SQLITE_SECONDS" "$CSR_SECONDS" > /scratch/manifest.json <<'PY'
import datetime, hashlib, json, os, sys

date, git_sha, started_at, sqlite_seconds, csr_seconds = sys.argv[1:]
files = []
for path in ['wikinaut.sqlite'] + sorted('csr/' + name for name in os.listdir('dump/csr')):
  digest = hashlib.sha256()
  with open(os.path.join('dump', path), 'rb') as artifact:
    for chunk in iter(lambda: artifact.read(8 << 20), b''):
      digest.update(chunk)
  files.append({'path': path, 'bytes': os.path.getsize(os.path.join('dump', path)),
                'sha256': digest.hexdigest()})

print(json.dumps({
    'dump_date': date,
    'git_sha': git_sha,
    'started_at': started_at,
    'finished_at': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
    'durations_seconds': {'sqlite': int(sqlite_seconds), 'csr': int(csr_seconds)},
    'stats': json.load(open('/scratch/stats.json')),
    'files': files,
}, indent=2))
PY
cat /scratch/manifest.json
aws s3 cp /scratch/manifest.json "$S3/manifest.json" --only-show-errors

SUCCEEDED=1
echo "[INFO] Graph build for $DATE complete: $S3/manifest.json"
