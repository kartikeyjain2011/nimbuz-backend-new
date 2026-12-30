#!/bin/bash
# Installs or updates the service. Safe to run again: an existing certificate is kept (it is good for ten years).
set -euo pipefail
cd "$(dirname "$0")"; NS=nimbuz-system; NAME=temp-disk; umask 077
python3 webhook_test.py >/dev/null 2>&1 || { echo "webhook_test.py fails; nothing was changed" >&2; exit 1; }
kubectl get ns "$NS" >/dev/null 2>&1 || kubectl create ns "$NS"

if ! kubectl -n "$NS" get secret "$NAME-tls" >/dev/null 2>&1; then
  T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$NAME ca" -keyout "$T/ca.key" -out "$T/ca.crt" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$NAME.$NS.svc" -keyout "$T/tls.key" -out "$T/tls.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s.%s.svc\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$NAME" "$NS" > "$T/ext"
  openssl x509 -req -in "$T/tls.csr" -CA "$T/ca.crt" -CAkey "$T/ca.key" -CAcreateserial -days 3650 -extfile "$T/ext" -out "$T/tls.crt" 2>/dev/null
  # the key of the CA is thrown away: nobody can make a second certificate with it
  kubectl -n "$NS" create secret generic "$NAME-tls" --type=kubernetes.io/tls --from-file=tls.crt="$T/tls.crt" --from-file=tls.key="$T/tls.key" --from-file=ca.crt="$T/ca.crt"
fi
kubectl -n "$NS" create configmap "$NAME" --from-file=webhook.py --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n gaming create configmap nimbuz-temp-disk-hook --from-file=on_define_domain.py --from-file=on_define_direct.py --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl apply -f temp-disk.yaml
kubectl -n "$NS" patch deployment "$NAME" -p "{\"spec\":{\"template\":{\"metadata\":{\"annotations\":{\"nimbuz.com/code\":\"$(shasum -a 256 webhook.py | cut -c1-16)\"}}}}}" >/dev/null
kubectl -n "$NS" rollout status deployment "$NAME" --timeout=180s

CA="$(kubectl -n "$NS" get secret "$NAME-tls" -o jsonpath='{.data.ca\.crt}')"
kubectl apply -f - <<Y
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingWebhookConfiguration
metadata: { name: nimbuz-temp-disk, labels: { app.kubernetes.io/part-of: nimbuz } }
webhooks:
  - name: temp-disk.nimbuz.com
    admissionReviewVersions: [v1]
    sideEffects: None
    failurePolicy: Fail
    timeoutSeconds: 10
    clientConfig: { service: { name: $NAME, namespace: $NS, path: /mutate, port: 443 }, caBundle: $CA }
    rules: [{ operations: [CREATE], apiGroups: [""], apiVersions: [v1], resources: [pods], scope: Namespaced }]
    namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: gaming } }
    objectSelector: { matchLabels: { nimbuz.com/temp-disk: "true" } }
  - name: direct-disk.nimbuz.com
    admissionReviewVersions: [v1]
    sideEffects: None
    failurePolicy: Fail
    timeoutSeconds: 10
    clientConfig: { service: { name: $NAME, namespace: $NS, path: /direct, port: 443 }, caBundle: $CA }
    rules: [{ operations: [CREATE], apiGroups: [""], apiVersions: [v1], resources: [pods], scope: Namespaced }]
    namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: gaming } }
    objectSelector: { matchExpressions: [{ key: nimbuz.com/direct-disk, operator: Exists }] }
Y
