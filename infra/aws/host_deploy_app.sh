#!/bin/bash
# Runs ON the API host, sent over SSM by `scripts/aws/wikinaut_aws.py deploy-app`.
# Env: IMAGE (ECR image URI with tag), REGISTRY (ECR registry host), AWS_REGION,
#      UNIT_B64 (base64 of infra/aws/wikinaut.service), ORIGIN_SECRET_PARAM (SSM name of the
#      CloudFront origin secret; the app rejects /paths requests that lack it).
# Installs/updates the service unit, pulls the image, seeds the search log on first deploy,
# and restarts the API if a graph is loaded.
set -euo pipefail
: "${IMAGE:?}" "${REGISTRY:?}" "${AWS_REGION:?}" "${UNIT_B64:?}" "${ORIGIN_SECRET_PARAM:?}"

mountpoint -q /data || { echo "[ERROR] /data is not mounted"; exit 1; }

aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$REGISTRY" > /dev/null
docker pull -q "$IMAGE"

mkdir -p /etc/wikinaut
printf 'IMAGE=%s\nAWS_REGION=%s\n' "$IMAGE" "$AWS_REGION" > /etc/wikinaut/image.env
ORIGIN_SECRET=$(aws ssm get-parameter --region "$AWS_REGION" --name "$ORIGIN_SECRET_PARAM" \
  --query Parameter.Value --output text)
[ -n "$ORIGIN_SECRET" ] || { echo "[ERROR] Empty origin secret in $ORIGIN_SECRET_PARAM"; exit 1; }
(umask 077 && printf 'WIKINAUT_ORIGIN_SECRET=%s\n' "$ORIGIN_SECRET" > /etc/wikinaut/app.env)
echo "$UNIT_B64" | base64 -d > /etc/systemd/system/wikinaut.service
systemctl daemon-reload
systemctl enable wikinaut > /dev/null 2>&1

# The search log is the one file the app writes, and server.py refuses to start without it.
# Seed it from the schema baked into the image, never overwriting an existing log.
if [ ! -f /data/searches.sqlite ]; then
  echo "[INFO] Seeding an empty /data/searches.sqlite"
  docker run --rm -v /data:/data "$IMAGE" python -c \
    "import sqlite3; c = sqlite3.connect('/data/searches.sqlite'); \
c.executescript(open('/app/sql/createSearchesTable.sql').read()); c.commit()"
fi

if [ ! -f /data/sdow.sqlite ]; then
  echo "[INFO] No graph on /data yet, so the service stays down. Run: wikinaut_aws.py load-graph"
  exit 0
fi

systemctl restart wikinaut
for _ in $(seq 1 60); do
  if curl -fsS http://localhost/ok; then
    echo
    echo "[INFO] API healthy on $IMAGE"
    docker image prune -af --filter "until=168h" > /dev/null || true
    exit 0
  fi
  sleep 2
done
echo "[ERROR] API did not become healthy on $IMAGE"
journalctl -u wikinaut -n 40 --no-pager || true
exit 1
