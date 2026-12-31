"""Makes the temporary disks of a player's PC empty again, every time the PC starts.

A PC has shared disks (Windows, the game library) that nobody may change, and next to each one a small disk of its own on
NVMesh, named "<shared disk>-temp". Everything the PC writes goes to the small one (see on_define_domain.py). This service
adds one step to the pod, before the PC starts: the old contents are thrown away and a new, empty layer is written. So a
player never gets anything of the player before, and a PC is as new after "stop, start". If the step fails, the PC doesn't
start.

Only pods with the label nimbuz.com/temp-disk (or nimbuz.com/direct-disk, see "direct") are sent here (see install.sh). When something is not as expected the PC is
refused: better no PC than one that writes to the wrong place.
"""
import base64
import http.server
import json
import re
import ssl
import sys

TEMP = "-temp"

# "blkdiscard" gives the space back to NVMesh. The new layer knows nothing about what was there: every place that isn't
# written yet is read from the shared disk. So old contents can't be seen, whatever the drives do with the space.
NEW_LAYER = r"""
set -euo pipefail
for n in "$@"; do
  t0=$(date +%s%N); shared=/dev/$n; temp=/dev/$n-temp; new=/tmp/$n.qcow2
  [ -b "$shared" ] && [ -b "$temp" ] || { echo "$n: a disk is missing"; exit 1; }
  blkdiscard -f "$temp"
  qemu-img create -q -f qcow2 -b "$shared" -F raw -o extended_l2=on,cluster_size=128k,lazy_refcounts=on "$new"
  size=$(stat -c %s "$new")
  dd if="$new" of="$temp" bs=1M conv=notrunc,fsync status=none
  cmp -n "$size" "$new" "$temp"
  echo "$n: new layer, $(( $(blockdev --getsize64 "$temp") / 1048576 )) MB, $(( ($(date +%s%N) - t0) / 1000000 )) ms"
done
"""


# A wall around the PC, in its pod and outside of Windows, so nobody on the PC can change it. The cluster's own network
# (Flannel) separates nothing. Out: the internet, never another PC, a server of ours or a private network. In: the stream
# (signalling 8443, picture and sound 47998-48020) and nothing else. Answers to what is allowed always pass.
WALL = r"""
set -euo pipefail
nft -f - <<'N'
table inet nimbuz_wall
delete table inet nimbuz_wall
table inet nimbuz_wall {
  set private { type ipv4_addr; flags interval; elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 } }
  chain pc {
    type filter hook forward priority 10; policy drop;
    ct state established,related accept
    ct state invalid drop
    iifname "k6t-*" ip daddr @private drop
    iifname "k6t-*" meta nfproto ipv4 accept
    oifname "k6t-*" tcp dport 8443 accept
    oifname "k6t-*" udp dport 47998-48020 accept
  }
}
N
nft list table inet nimbuz_wall | grep -q 'policy drop' && echo "wall is up"
"""


class Refused(Exception):
    pass


def pairs(names):
    """The shared disks among these disks: those with a "-temp" disk next to them."""
    names = set(names)
    alone = sorted(n for n in names if n.endswith(TEMP) and n[:-len(TEMP)] not in names)
    if alone:
        raise Refused(f"{alone[0]} has no shared disk next to it")
    return sorted(n for n in names if n + TEMP in names)


def patch(pod):
    """The changes to this pod, as a JSON patch."""
    spec = pod["spec"]
    main = [c for c in spec["containers"] if c["name"] == "compute"]
    if len(main) != 1:
        raise Refused("this pod is not a PC")
    if not any(c["name"].startswith("hook-sidecar-") for c in spec["containers"] + (spec.get("initContainers") or [])):
        raise Refused("the PC has no hook, so it would write to the shared disk itself")
    disks = {d["name"]: d["devicePath"] for d in main[0].get("volumeDevices") or []}
    shared = pairs(disks)
    if not shared:
        raise Refused("the PC has no temporary disk")

    changes, devices = [], []
    for name in shared:
        for n in (name, name + TEMP):
            if disks[n] != f"/dev/{n}" or not re.fullmatch(r"[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?", n):
                raise Refused(f"{n} is not where it is expected: has KubeVirt changed?")
            at = [i for i, v in enumerate(spec["volumes"]) if v["name"] == n]
            if len(at) != 1 or not spec["volumes"][at[0]].get("persistentVolumeClaim", {}).get("claimName"):
                raise Refused(f"{n} is not a disk from NVMesh")
            devices.append({"name": n, "devicePath": disks[n]})
            if n == name:   # the server itself then refuses every write to the shared disk
                changes.append({"op": "add", "path": f"/spec/volumes/{at[0]}/persistentVolumeClaim/readOnly", "value": True})
            elif spec["volumes"][at[0]]["persistentVolumeClaim"].get("readOnly"):
                raise Refused(f"{n} is read-only")

    step = {
        "name": "new-temp-disk",
        "image": main[0]["image"],
        "command": ["/bin/bash", "-c", NEW_LAYER, "new-temp-disk", *shared],
        "volumeDevices": devices,
        # the same twice: a PC only gets processor cores of its own when every container of its pod asks for exactly its limit
        "resources": {"requests": {"cpu": "500m", "memory": "256Mi"}, "limits": {"cpu": "500m", "memory": "256Mi"}},
        # a disk belongs to root until KubeVirt hands it to the PC; no other right than opening it is needed
        "securityContext": {"runAsUser": 0, "runAsGroup": 0, "runAsNonRoot": False, "allowPrivilegeEscalation": False,
                            "capabilities": {"drop": ["ALL"]}, "seccompProfile": {"type": "RuntimeDefault"}},
    }
    wall = {
        "name": "network-wall",
        "image": main[0]["image"],
        "command": ["/bin/bash", "-c", WALL],
        "resources": {"requests": {"cpu": "500m", "memory": "256Mi"}, "limits": {"cpu": "500m", "memory": "256Mi"}},
        # the one right it needs is over the network of this pod; the PC itself never gets it
        "securityContext": {"runAsUser": 0, "runAsGroup": 0, "runAsNonRoot": False, "allowPrivilegeEscalation": False,
                            "capabilities": {"drop": ["ALL"], "add": ["NET_ADMIN"]}, "seccompProfile": {"type": "RuntimeDefault"}},
    }
    if spec.get("initContainers"):
        changes += [{"op": "add", "path": "/spec/initContainers/0", "value": c} for c in (step, wall)]
    else:
        changes.append({"op": "add", "path": "/spec/initContainers", "value": [wall, step]})
    return changes


# For the PC on which the games are installed. Through the server's memory NVMesh gets everything in pieces of 4 KB, which
# is slow (about 190 MB/s, and 159 ms to save one small file). Straight to the drives is fast, but NVMesh refuses pieces
# that aren't aligned in memory, and Windows sends those. So a helper next to the PC takes them (NBD, on a socket in the
# pod), puts each in aligned memory of its own and writes it straight. The PC talks to it: see on_define_direct.py.
#
# When the pod is told to stop, Windows is still shutting down and writing. So the helper only stops after the PC has let
# go of the disk: qemu-nbd ends by itself when its last user is gone, and the shell notes the signal until then.
DIRECT = "nimbuz.com/direct-disk"
ROOM = "/run/nimbuz-direct"
SERVE = r"""
stop=; trap 'stop=1' TERM; umask 000; s=/run/nimbuz-direct/$1.sock
while [ -z "$stop" ]; do
  rm -f "$s"; qemu-nbd -f raw --cache=none --aio=threads --discard=unmap -e 4 -k "$s" "/dev/$1" || { echo "stopped: $?"; sleep 1; }
done
"""


def direct(pod):
    """The changes for a PC whose disk (named in the label) is written straight to the drives."""
    spec, name = pod["spec"], pod["metadata"]["labels"][DIRECT]
    main = [i for i, c in enumerate(spec["containers"]) if c["name"] == "compute"]
    if len(main) != 1:
        raise Refused("this pod is not a PC")
    pc = spec["containers"][main[0]]
    if not any(c["name"].startswith("hook-sidecar-") for c in spec["containers"] + (spec.get("initContainers") or [])):
        raise Refused("the PC has no hook, so it would not use the helper")
    disks = {d["name"]: d["devicePath"] for d in pc.get("volumeDevices") or []}
    if disks.get(name) != f"/dev/{name}" or name + TEMP in disks or not re.fullmatch(r"[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?", name):
        raise Refused(f"{name} is not a disk that can be written straight")
    room = {"name": "nimbuz-direct", "mountPath": ROOM}
    helper = {
        "name": "direct-disk",
        "image": pc["image"],
        "command": ["/bin/bash", "-c", SERVE, "direct-disk", name],
        "volumeDevices": [{"name": name, "devicePath": disks[name]}],
        "volumeMounts": [room],
        "resources": {"requests": {"cpu": "4", "memory": "2Gi"}, "limits": {"cpu": "4", "memory": "2Gi"}},
        "securityContext": {"runAsUser": 0, "runAsGroup": 0, "runAsNonRoot": False, "allowPrivilegeEscalation": False,
                            "capabilities": {"drop": ["ALL"]}, "seccompProfile": {"type": "RuntimeDefault"}},
    }
    return [{"op": "add", "path": "/spec/volumes/-", "value": {"name": "nimbuz-direct", "emptyDir": {}}},
            {"op": "add", "path": f"/spec/containers/{main[0]}/volumeMounts/-", "value": room},
            {"op": "add", "path": "/spec/containers/-", "value": helper}]


WAYS = {"/mutate": patch, "/direct": direct}


def answer(review, way=patch):
    request = review["request"]
    out = {"uid": request["uid"], "allowed": True}
    try:
        out["patchType"] = "JSONPatch"
        out["patch"] = base64.b64encode(json.dumps(way(request["object"])).encode()).decode()
    except (Refused, KeyError, TypeError, AttributeError) as e:
        out = {"uid": request["uid"], "allowed": False, "status": {"code": 422, "message": f"nimbuz temp disk: {e}"}}
    return {"apiVersion": "admission.k8s.io/v1", "kind": "AdmissionReview", "response": out}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 15

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.reply(200 if self.path == "/healthz" else 404, {})

    def do_POST(self):
        size = int(self.headers.get("Content-Length") or 0)
        way = WAYS.get(self.path.split("?")[0])
        if not way or not 0 < size < 4_000_000:
            return self.reply(400, {})
        try:
            result = answer(json.loads(self.rfile.read(size)), way)
        except (ValueError, KeyError, TypeError) as e:
            return self.reply(400, {"error": str(e)})
        r = result["response"]
        print(r["uid"], "changed" if r["allowed"] else r["status"]["message"], flush=True)
        self.reply(200, result)

    def log_message(self, *_):
        pass


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def finish_request(self, request, client_address):
        # the handshake belongs in the request's own thread, so one slow caller can't hold up the others
        request.settimeout(15)
        super().finish_request(self.tls.wrap_socket(request, server_side=True), client_address)

    def handle_error(self, request, client_address):
        print("connection:", sys.exc_info()[1], file=sys.stderr, flush=True)


if __name__ == "__main__":
    server = Server(("", 8443), Handler)
    server.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.tls.minimum_version = ssl.TLSVersion.TLSv1_2
    server.tls.load_cert_chain("/tls/tls.crt", "/tls/tls.key")
    print("ready", flush=True)
    server.serve_forever()
