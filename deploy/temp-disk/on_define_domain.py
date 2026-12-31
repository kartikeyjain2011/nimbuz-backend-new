#!/usr/bin/env python3
"""Lets a PC use a shared disk without ever writing to it: everything it writes goes to its own "<disk>-temp" disk.

KubeVirt can do this only with a file on the server's own slow disk, and without a limit. So this small program changes
the description of the PC just before it starts: disk "windows" becomes a layer on /dev/windows-temp with /dev/windows
under it, read-only. The layer itself was made empty a moment before (webhook.py).

KubeVirt calls it a few times for each start, also with a description that was changed already, so a disk is always
described anew from its name and never from what is there. When something is not as expected it stops, and so does the PC.
"""
import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET

TEMP = "-temp"
KEEP = ("target", "boot", "alias", "address", "blockio", "serial", "iotune")


def layered(disk, name):
    """The same disk for the PC, but a layer over the shared one."""
    new = ET.Element("disk", {**disk.attrib, "type": "block", "device": "disk"})
    old = disk.find("driver")
    # Nothing here has to survive a power cut, so the PC never waits for the drives ("unsafe"). It must go through the
    # server's memory: NVMesh refuses direct requests that aren't aligned to 4 KB, and Windows sends those.
    driver = {k: v for k, v in (old.attrib if old is not None else {}).items() if k in ("queues", "iothread", "queue_size")}
    ET.SubElement(new, "driver", {"name": "qemu", "type": "qcow2", "cache": "unsafe", "io": "threads", "discard": "unmap",
                                  "error_policy": "stop", **driver})
    ET.SubElement(new, "source", {"dev": f"/dev/{name}{TEMP}"})
    under = ET.SubElement(new, "backingStore", {"type": "block"})
    ET.SubElement(under, "format", {"type": "raw"})
    ET.SubElement(under, "source", {"dev": f"/dev/{name}"})
    ET.SubElement(under, "backingStore")
    for part in disk:
        if part.tag in KEEP:
            new.append(part)
    return ET.tostring(new, encoding="unicode")


def change(vmi, domain):
    volumes = {v["name"]: v for v in vmi["spec"]["volumes"]}
    shared = [n for n in volumes if n + TEMP in volumes]
    if not shared:
        raise ValueError("the PC has no temporary disk")
    for n in shared:
        if any("persistentVolumeClaim" not in volumes[d] for d in (n, n + TEMP)):
            raise ValueError(f"{n} is not a disk from NVMesh")
    done = []

    def one(match):
        disk = ET.fromstring(match.group(0))
        alias = disk.find("alias")
        name = re.sub("^ua-", "", alias.get("name", "")) if alias is not None else ""
        if name in shared:
            done.append(name)
            return layered(disk, name)
        return "" if name.endswith(TEMP) and name[:-len(TEMP)] in shared else match.group(0)

    # only the disks are touched; the rest of the description stays exactly as KubeVirt wrote it
    out = re.sub(r"<disk\b.*?</disk>", one, domain, flags=re.S)
    if sorted(done) != sorted(shared):
        raise ValueError(f"expected the disks {sorted(shared)}, found {sorted(done)}")
    ET.fromstring(out)
    return out


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--vmi", required=True)
    a.add_argument("--domain", required=True)
    args = a.parse_args()
    result = change(json.loads(args.vmi), args.domain)
    print("disks are layered", file=sys.stderr)
    sys.stdout.write(result)
