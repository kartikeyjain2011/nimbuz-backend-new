"""python3 webhook_test.py"""
import base64
import copy
import json
import unittest
import xml.etree.ElementTree as ET

import on_define_direct as straight
import on_define_domain as hook
import webhook


def claim(name, **more):
    return {"name": name, "persistentVolumeClaim": {"claimName": f"pc-{name}", **more}}


POD = {"metadata": {"labels": {"nimbuz.com/temp-disk": "true"}}, "spec": {
    "volumes": [{"name": "private", "emptyDir": {}}, claim("windows"), claim("windows-temp"), claim("other")],
    "containers": [
        {"name": "compute", "image": "launcher", "volumeDevices": [{"name": n, "devicePath": f"/dev/{n}"} for n in ("windows", "windows-temp", "other")]},
        {"name": "hook-sidecar-0", "image": "shim"}],
    "initContainers": [{"name": "guest-console-log", "image": "launcher"}]}}


def applied(pod):
    pod = copy.deepcopy(pod)
    for c in webhook.patch(pod):
        *way, last = c["path"].strip("/").split("/")
        at = pod
        for w in way:
            at = at[int(w)] if isinstance(at, list) else at[w]
        if isinstance(at, list):
            at.insert(int(last), c["value"])
        else:
            at[last] = c["value"]
    return pod


class Webhook(unittest.TestCase):
    def test_the_step_comes_first_and_gets_only_the_pair(self):
        new = applied(POD)["spec"]
        wall, step = new["initContainers"][:2]
        self.assertEqual((wall["name"], step["name"]), ("network-wall", "new-temp-disk"))  # no PC without its wall
        self.assertEqual(wall["securityContext"]["capabilities"], {"drop": ["ALL"], "add": ["NET_ADMIN"]})
        self.assertNotIn("add", step["securityContext"]["capabilities"])
        self.assertNotIn("volumeDevices", wall)
        self.assertEqual(step["command"][-1], "windows")
        self.assertEqual([d["name"] for d in step["volumeDevices"]], ["windows", "windows-temp"])
        self.assertEqual(step["securityContext"]["capabilities"], {"drop": ["ALL"]})
        self.assertEqual(step["resources"]["requests"], step["resources"]["limits"])   # else no PC gets its own cores
        self.assertEqual(new["initContainers"][2:], POD["spec"]["initContainers"])
        self.assertEqual(new["containers"], POD["spec"]["containers"])

    def test_the_shared_disk_becomes_read_only_and_nothing_else(self):
        new = applied(POD)["spec"]["volumes"]
        self.assertTrue(new[1]["persistentVolumeClaim"]["readOnly"])
        self.assertEqual([new[i] for i in (0, 2, 3)], [POD["spec"]["volumes"][i] for i in (0, 2, 3)])

    def test_without_other_first_steps(self):
        pod = copy.deepcopy(POD)
        del pod["spec"]["initContainers"]
        self.assertEqual(len(applied(pod)["spec"]["initContainers"]), 2)

    def test_two_shared_disks(self):
        pod = copy.deepcopy(POD)
        pod["spec"]["volumes"] += [claim("library", readOnly=True), claim("library-temp")]
        pod["spec"]["containers"][0]["volumeDevices"] += [{"name": n, "devicePath": f"/dev/{n}"} for n in ("library", "library-temp")]
        self.assertEqual(applied(pod)["spec"]["initContainers"][1]["command"][-2:], ["library", "windows"])

    def refused(self, change):
        pod = copy.deepcopy(POD)
        change(pod["spec"])
        r = webhook.answer({"request": {"uid": "u", "object": pod}})["response"]
        self.assertFalse(r["allowed"])
        self.assertNotIn("patch", r)

    def test_refused_when_anything_is_unusual(self):
        self.refused(lambda s: s["containers"].pop(1))
        self.refused(lambda s: s["containers"].pop(0))
        self.refused(lambda s: s["containers"][0].pop("volumeDevices"))
        self.refused(lambda s: s["containers"][0]["volumeDevices"].pop(0))
        self.refused(lambda s: s["containers"][0]["volumeDevices"].pop(1))
        self.refused(lambda s: s["containers"][0]["volumeDevices"][1].update(devicePath="/dev/x"))
        self.refused(lambda s: s["volumes"].pop(2))
        self.refused(lambda s: s["volumes"].__setitem__(2, {"name": "windows-temp", "emptyDir": {}}))
        self.refused(lambda s: s["volumes"][2]["persistentVolumeClaim"].update(readOnly=True))
        self.refused(lambda s: s.pop("volumes"))

    def test_answer(self):
        r = webhook.answer({"request": {"uid": "u1", "object": POD}})
        self.assertEqual((r["kind"], r["response"]["uid"], r["response"]["allowed"], r["response"]["patchType"]), ("AdmissionReview", "u1", True, "JSONPatch"))
        self.assertEqual(json.loads(base64.b64decode(r["response"]["patch"])), webhook.patch(POD))


def disk(name, target):
    return f"""<disk device="disk" type="block" model="virtio-non-transitional">
			<source dev="/dev/{name}"></source>
			<target bus="virtio" dev="{target}"></target>
			<driver cache="writeback" error_policy="stop" io="threads" name="qemu" queues="16" type="raw" discard="unmap"></driver>
			<alias name="ua-{name}"></alias>
			<blockio logical_block_size="4096" physical_block_size="4096" discard_granularity="4096"></blockio>
			<boot order="1"></boot>
		</disk>"""


VMI = {"spec": {"volumes": [claim("windows"), claim("windows-temp"), {"name": "seed", "cloudInitNoCloud": {}}]}}
HEAD = '<domain type="kvm" xmlns:qemu="http://libvirt.org/schemas/domain/qemu/1.0">\n<metadata><kubevirt xmlns="http://kubevirt.io"><uid>1</uid></kubevirt></metadata><devices>'
TAIL = '<controller type="usb" index="0"></controller></devices><qemu:commandline></qemu:commandline></domain>'
DOMAIN = HEAD + disk("windows", "vda") + disk("windows-temp", "vdb") + disk("seed", "vdc") + TAIL


class Hook(unittest.TestCase):
    def test_the_disk_is_a_layer_and_the_rest_stays(self):
        out = hook.change(VMI, DOMAIN)
        self.assertTrue(out.startswith(HEAD) and out.endswith(disk("seed", "vdc") + TAIL))
        disks = ET.fromstring(out).findall("devices/disk")
        self.assertEqual([d.find("alias").get("name") for d in disks], ["ua-windows", "ua-seed"])
        d = disks[0]
        self.assertEqual(d.find("source").attrib, {"dev": "/dev/windows-temp"})
        self.assertEqual(d.find("backingStore/source").attrib, {"dev": "/dev/windows"})
        self.assertEqual((d.find("backingStore").get("type"), d.find("backingStore/format").get("type")), ("block", "raw"))
        self.assertIsNotNone(d.find("backingStore/backingStore"))
        self.assertEqual(d.find("driver").attrib, {"name": "qemu", "type": "qcow2", "cache": "unsafe", "io": "threads", "discard": "unmap", "error_policy": "stop", "queues": "16"})
        self.assertEqual((d.find("target").get("dev"), d.find("boot").get("order"), d.find("blockio").get("logical_block_size")), ("vda", "1", "4096"))

    def test_the_same_again_the_second_time(self):
        once = hook.change(VMI, DOMAIN)
        self.assertEqual(hook.change(VMI, once), once)

    def test_stops_when_anything_is_unusual(self):
        for vmi, domain in ((VMI, HEAD + disk("seed", "vdc") + TAIL), (VMI, DOMAIN.replace("ua-windows\"", "ua-x\"")),
                            ({"spec": {"volumes": [claim("windows")]}}, DOMAIN), ({"spec": {"volumes": [claim("windows"), {"name": "windows-temp", "emptyDisk": {}}]}}, DOMAIN)):
            with self.assertRaises(ValueError):
                hook.change(vmi, domain)


class Direct(unittest.TestCase):
    pod = {"metadata": {"labels": {"nimbuz.com/direct-disk": "library"}}, "spec": {"volumes": [claim("windows"), claim("library")], "containers": [
        {"name": "compute", "image": "launcher", "volumeMounts": [], "volumeDevices": [{"name": n, "devicePath": f"/dev/{n}"} for n in ("windows", "library")]},
        {"name": "hook-sidecar-0", "image": "shim"}]}}

    def test_a_helper_with_only_this_disk(self):
        changes = webhook.direct(self.pod)
        helper = changes[2]["value"]
        self.assertEqual(helper["volumeDevices"], [{"name": "library", "devicePath": "/dev/library"}])
        self.assertEqual(helper["resources"]["requests"], helper["resources"]["limits"])
        self.assertEqual(changes[1]["path"], "/spec/containers/0/volumeMounts/-")
        self.assertTrue(webhook.answer({"request": {"uid": "u", "object": self.pod}}, webhook.direct)["response"]["allowed"])

    def test_refused_when_unusual(self):
        for change in (lambda p: p["metadata"]["labels"].update({"nimbuz.com/direct-disk": "other"}), lambda p: p["spec"]["containers"].pop(1),
                       lambda p: p["spec"]["containers"][0]["volumeDevices"].append({"name": "library-temp", "devicePath": "/dev/library-temp"})):
            pod = copy.deepcopy(self.pod)
            change(pod)
            self.assertFalse(webhook.answer({"request": {"uid": "u", "object": pod}}, webhook.direct)["response"]["allowed"])

    def test_the_pc_asks_the_helper(self):
        vmi = {"metadata": {"labels": {"nimbuz.com/direct-disk": "library"}}, "spec": {"volumes": [claim("windows"), claim("library")]}}
        domain = HEAD + disk("windows", "vda") + disk("library", "vdb") + TAIL
        out = straight.change(vmi, domain)
        self.assertTrue(out.startswith(HEAD + disk("windows", "vda")) and out.endswith(TAIL))
        d = ET.fromstring(out).findall("devices/disk")[1]
        self.assertEqual((d.get("type"), d.find("source").attrib, d.find("source/host").get("socket")), ("network", {"protocol": "nbd"}, "/run/nimbuz-direct/library.sock"))
        self.assertEqual((d.find("target").get("dev"), d.find("driver").get("queues"), d.find("driver").get("io")), ("vdb", "16", None))
        self.assertEqual(straight.change(vmi, out), out)
        with self.assertRaises(ValueError):
            straight.change(vmi, HEAD + disk("windows", "vda") + TAIL)


if __name__ == "__main__":
    unittest.main()
