#!/bin/bash
# Installs or updates the ABR server. Usage: KUBECONFIG=… abr-server/install.sh
set -euo pipefail
cd "$(dirname "$0")/.."
NS=gaming
# made once, never shown: the backend reads it from the same secret
kubectl -n $NS get secret nimbuz-abr-server >/dev/null 2>&1 || kubectl -n $NS create secret generic nimbuz-abr-server --from-literal=ABR_SECRET="$(openssl rand -hex 32)" >/dev/null
printf '{"type":"module"}' > "${T:=$(mktemp -d)}/package.json"; trap 'rm -rf "$T"' EXIT
kubectl -n $NS create configmap nimbuz-abr-server-app --from-file="$T/package.json" $(for f in kube.mjs leader.mjs lines.mjs server.mjs link-groups.ts; do echo "--from-file=abr-server/$f"; done) --dry-run=client -o yaml | kubectl -n $NS apply --server-side --force-conflicts -f -
kubectl -n $NS apply -f deploy/k8s/51-abr-server.yaml
kubectl -n $NS rollout restart deploy/nimbuz-abr-server >/dev/null
for i in $(seq 1 60); do
  up=$(kubectl -n $NS get pods -l app=nimbuz-abr-server --no-headers 2>/dev/null | awk '$3=="Running"' | wc -l | tr -d ' ')
  ready=$(kubectl -n $NS get pods -l app=nimbuz-abr-server --no-headers 2>/dev/null | awk '$2=="1/1"' | wc -l | tr -d ' ')
  [ "$up" = 2 ] && [ "$ready" = 1 ] && { echo "two running, one leads"; exit 0; }
  sleep 3
done
echo "not up: $up running, $ready ready"; exit 1
