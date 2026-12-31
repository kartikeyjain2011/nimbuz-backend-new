#!/usr/bin/env python3
"""Lets the PC on which the games are installed write the library straight to the drives, through a helper next to it.

The helper (see "direct" in webhook.py) waits on a socket. This changes the description of the PC just before it starts:
the disk named in the label nimbuz.com/direct-disk is no longer opened by the PC itself, but asked from the helper.
KubeVirt calls this a few times for each start. When something is not as expected it stops, and so does the PC.
"""
import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET

KEEP = ("target", "boot", "alias", "address", "blockio", "serial", "iotune")


def through_helper(disk, name):
    new = ET.Element("disk", {**{k: v for k, v in disk.attrib.items() if k != "snapshot"}, "type": "network", "device": "disk"})
    old = disk.find("driver")
    queues = {k: v for k, v in (old.attrib if old is not None else {}).items() if k in ("queues", "queue_size")}
    ET.SubElement(new, "driver", {"name": "qemu", "type": "raw", "cache": "writeback", "discard": "unmap", "error_policy": "stop", **queues})
    source = ET.SubElement(new, "source", {"protocol": "nbd"})
    ET.SubElement(source, "host", {"transport": "unix", "socket": f"/run/nimbuz-direct/{name}.sock"})
    ET.SubElement(source, "reconnect", {"delay": "30"})
    for part in disk:
        if part.tag in KEEP:
            new.append(part)
    return ET.tostring(new, encoding="unicode")


def change(vmi, domain):
    name = ((vmi["metadata"].get("labels") or {}).get("nimbuz.com/direct-disk") or "")
    if [v for v in vmi["spec"]["volumes"] if v["name"] == name and "persistentVolumeClaim" in v] == []:
        raise ValueError(f"{name or 'the disk'} is not a disk from NVMesh")
    done = []

    def one(m):
        disk = ET.fromstring(m[0])
        if disk.find("alias") is None or disk.find("alias").get("name") != f"ua-{name}":
            return m[0]
        done.append(name)
        return through_helper(disk, name)

    # only the text of this disk is changed; the rest of the description stays as KubeVirt wrote it
    out = re.sub(r"<disk\b.*?</disk>", one, domain, flags=re.S)
    if done != [name]:
        raise ValueError(f"{name} was found {len(done)} times")
    return out


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--vmi", required=True)
    p.add_argument("--domain", required=True)
    a, _ = p.parse_known_args()
    try:
        print(change(json.loads(a.vmi), a.domain))
    except (ValueError, KeyError, TypeError, ET.ParseError) as e:
        sys.exit(f"nimbuz direct disk: {e}")
