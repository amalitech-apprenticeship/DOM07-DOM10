#!/usr/bin/env bash
set -euo pipefail

BOOKSTORE_IMAGE="$1"
PAYMENT_IMAGE="$2"
OTEL_ENDPOINT="$3"
NET=bookstore_net


LOGS=(
    --log-opt max-size=10m
    --log-opt max-file=3
)

docker network inspect "$NET" > /dev/null 2>&1 || docker network create "$NET"

docker pull "$BOOKSTORE_IMAGE"
docker pull "$PAYMENT_IMAGE"

docker rm -f payment-service 2>/dev/null || true
docker run -d --name payment-service --network "$NET" --restart unless-stopped \
  -p 9465:9464 \
  -e OTEL_EXPORTER_OTLP_ENDPOINT=$OTEL_ENDPOINT \
  "${LOGS[@]}" \
  "$PAYMENT_IMAGE"

docker rm -f bookstore 2>/dev/null || true
docker run -d --name bookstore --network "$NET" --restart unless-stopped \
  -p 80:3000 \
  -p 9464:9464 \
  -e PAYMENT_URL=http://payment-service:4000 \
  -e OTEL_EXPORTER_OTLP_ENDPOINT=$OTEL_ENDPOINT \
  -v bookstore_data:/app/data \
  "${LOGS[@]}" \
  "$BOOKSTORE_IMAGE"

for i in $(seq 1 10); do
  if curl -fsS http://localhost/health > /dev/null; then
    echo "Deployed $BOOKSTORE_IMAGE and $PAYMENT_IMAGE"
    docker image prune -f
    exit 0
  fi
  sleep 3
done

echo "App did not respond after deploy"
docker logs --tail 50 bookstore
docker logs --tail 50 payment-service
exit 1