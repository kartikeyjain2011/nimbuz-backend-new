#!/usr/bin/env python3
"""NVMesh groups for the shared Windows disk and the players' temporary disks (NVMesh 3.5.0 User Guide, REST API).

  np-always-on   storage servers that are not gaming servers. Gaming servers are restarted for drivers, these are not
  NP-WINDOWS     shared Windows disks: mirrored, on np-always-on, CRC Check on
  NP-TEMP-<ip>   a player's 25 GB: striped over the two drives of the server the player's PC runs on. No mirror: the
                 data is thrown away after the session, and a fault on another server can't stop the player

Run: python3 groups.py /path/to/api.sh        Safe to run again: only adds what is missing.
"""
import json
import subprocess
import sys

HOST = "oke-cpqkb4qxziq-nu3l3iqbqda-sryogz7nila-"
GAMING = {"10.0.2.15": HOST + "0", "10.0.2.233": HOST + "2", "10.0.2.165": HOST + "4"}


def api(method, path, body=None):
    out = subprocess.run(["bash", sys.argv[1], method, path] + ([json.dumps(body)] if body else []), capture_output=True, text=True, timeout=90).stdout
    answer = json.loads(out)
    if method == "POST" and not all(a.get("success") for a in answer):
        raise SystemExit(f"{path} refused: {out[:400]}")
    return answer


def add(kind, wanted):
    there = {x["_id"] for x in api("GET", f"/{kind}/all/0/200")}
    new = [w for w in wanted if w["name"] not in there]
    if new:
        api("POST", f"/{kind}/save", new)
    print(kind, "added:", [w["name"] for w in new] or "nothing, all there")


targets = [s["node_id"] for s in api("GET", "/servers/all/0/300")]
always_on = sorted(t for t in targets if t not in GAMING.values())
add("serverClasses", [
    {"name": "np-always-on", "description": "Storage servers that are not gaming servers", "targetNodes": always_on},
    *({"name": f"np-gaming-{ip.split('.')[-1]}", "description": f"Gaming server {ip} only", "targetNodes": [t]} for ip, t in GAMING.items()),
])
add("volumeProvisioningGroups", [
    {"name": "NP-WINDOWS", "description": "Shared Windows disks: mirrored, CRC Check on", "RAIDLevel": "Striped & Mirrored RAID-10", "stripeWidth": 8,
     "stripeSize": 32, "numberOfMirrors": 1, "protectionLevel": "Full Separation", "serverClasses": ["np-always-on"], "enableCrcCheck": True},
    *({"name": f"NP-TEMP-{ip.split('.')[-1]}", "description": f"Players' temporary disks on {ip}, thrown away after each session", "RAIDLevel": "Striped RAID-0",
       "stripeWidth": 2, "stripeSize": 32, "serverClasses": [f"np-gaming-{ip.split('.')[-1]}"], "enableCrcCheck": False} for ip in GAMING),
])
