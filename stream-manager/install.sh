#!/bin/bash
# Installs or updates the stream manager. Usage: KUBECONFIG=… stream-manager/install.sh <stream-host-x.y.z.zip> <Update-NimbuzHost.ps1>
set -euo pipefail
cd "$(dirname "$0")/.."
ZIP="$1" UPDATER="$2" NS=gaming
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
NAME="$(basename "$ZIP")"
[[ "$NAME" =~ ^stream-host-[0-9]+\.[0-9]+\.[0-9]+\.zip$ ]] || { echo "the release must be called stream-host-x.y.z.zip"; exit 1; }
split -b 700000 -d -a 1 "$ZIP" "$T/$NAME."
[ "$(ls "$T" | wc -l | tr -d ' ')" -le 2 ] || { echo "the release is too large for two ConfigMaps"; exit 1; }
[ -e "$T/$NAME.1" ] || : > "$T/empty.1"
apply() { kubectl -n $NS create configmap "$@" --dry-run=client -o yaml | kubectl -n $NS apply --server-side --force-conflicts -f - ; }
apply nimbuz-stream-manager-app --from-file=stream-manager/kube.mjs --from-file=stream-manager/guest.mjs --from-file=stream-manager/leader.mjs --from-file=stream-manager/pc.mjs --from-file=stream-manager/pool.mjs --from-file=stream-manager/server.mjs
apply nimbuz-stream-manager-agent --from-file=deploy/agent/nimbuz-library.ps1 --from-file=deploy/agent/NimbuzSeat.cs --from-file=deploy/agent/SteamOwned.cs
apply nimbuz-stream-manager-engine-0 --from-file="$T/$NAME.0" --from-file=Update-NimbuzHost.ps1="$UPDATER"
apply nimbuz-stream-manager-engine-1 --from-file="$(ls "$T"/*.1)"
kubectl -n $NS apply -f deploy/k8s/50-stream-manager.yaml
kubectl -n $NS rollout restart deploy/nimbuz-stream-manager >/dev/null
kubectl -n $NS rollout status deploy/nimbuz-stream-manager --timeout=180s
