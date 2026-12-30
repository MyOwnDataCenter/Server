import base64
import importlib.util
import json
import os
import socket
import sys
import tempfile
import unittest
import unittest.mock

_helper_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vm-helper.py")
if os.path.exists(_helper_path):
    _spec = importlib.util.spec_from_file_location("vm_helper", _helper_path)
    _module = importlib.util.module_from_spec(_spec)
    sys.modules["vm_helper"] = _module
    _spec.loader.exec_module(_module)

from vm_helper import HelperError, domain_xml, handle

class Status(unittest.TestCase):
    def test_status_and_rejections(self):
        log = []

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and args == ["--version"]:
                return "10.0.0\n"
            if cmd == "qemu-img" and args == ["--version"]:
                return "qemu-img version 9.0.0\n"
            if cmd == "qemu-system-x86_64":
                return '"bochs-display"\n'
            return ""

        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "vm-images"))
            out = handle("status", [], run=run, data_dir=d, kvm_path=os.path.join(d, "no-kvm"), uid=1000, uname="x86_64", meminfo="MemTotal: 8000000 kB\n")
        body = json.loads(out)
        self.assertEqual(body["libvirt"], True)
        self.assertEqual(body["kvm"], False)
        self.assertEqual(body["arch"], "amd64")
        self.assertIn("vga", body["videoModels"])
        self.assertIn("bochs", body["videoModels"])
        self.assertEqual(body["multiHeadModels"], [])
        self.assertTrue(all(c[0] != "sh" for c in log))

        with self.assertRaises(HelperError):
            handle("status", [], uid=0)
        with self.assertRaises(HelperError) as unk:
            handle("rm", ["-rf", "/"])
        self.assertIn("Unknown action", str(unk.exception))
        with self.assertRaises(HelperError):
            handle("fetch", ["../etc/passwd", "https://example.test/c.json"], uid=1000)
        with self.assertRaises(HelperError):
            handle("fetch", ["debian-12", "http://example.test/c.json"], uid=1000)
        with self.assertRaises(HelperError):
            handle("fetch", ["debian-12", "https://user:pw@example.test/c.json"], uid=1000)
        with self.assertRaises(HelperError):
            handle("start", ["not-an-id"], uid=1000)

class Lifecycle(unittest.TestCase):
    def test_fetch_disk_seed_define_power_and_ga(self):
        log = []
        files = {}

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and args[:2] == ["-c", "qemu:///session"] and args[2] == "list":
                return " Id   Name              State\n---------------------------------\n -    omarchy-abcd1234   shut off\n -    win11             shut off\n"
            if cmd == "virsh" and "domuuid" in args:
                raise HelperError("no domain")
            if cmd == "virsh" and "qemu-agent-command" in args:
                return args[-1]
            return ""

        with tempfile.TemporaryDirectory() as d:
            import hashlib
            digest = hashlib.sha256(b"image-bytes").hexdigest()
            catalog = json.dumps({"version": 1, "images": [{"id": "debian-12", "arch": "amd64", "kind": "cloud", "url": "https://example.test/os.qcow2", "sha256": digest}]}).encode()

            def fetch_ok(url):
                if url.endswith("catalog.json"):
                    return catalog
                return b"image-bytes"

            path = handle("fetch", ["debian-12", "https://example.test/catalog.json"], run=run, fetch=fetch_ok, data_dir=d, uid=1000, uname="x86_64")
            self.assertTrue(path.endswith("/vm-images/debian-12"))
            encrypted = json.dumps({"version": 1, "images": [], "encryptedImages": [{"id": "omarchy-4.6.1-amd64", "arch": "amd64", "kind": "iso", "install": "omarchy", "url": "https://example.test/os.iso", "sha256": digest}]}).encode()

            def fetch_encrypted(url):
                if url.endswith("catalog.json"):
                    return encrypted
                return b"image-bytes"

            enc_path = handle("fetch", ["omarchy-4.6.1-amd64", "https://example.test/catalog.json"], run=run, fetch=fetch_encrypted, data_dir=d, uid=1000, uname="x86_64")
            self.assertTrue(enc_path.endswith("/vm-images/omarchy-4.6.1-amd64"))
            bad = json.dumps({"version": 1, "images": [{"id": "debian-12", "arch": "amd64", "kind": "cloud", "url": "https://example.test/os.qcow2", "sha256": "00" * 32}]}).encode()
            with self.assertRaises(HelperError) as mismatch:
                handle("fetch", ["debian-12", "https://example.test/catalog.json"], run=run, fetch=lambda url: bad if url.endswith("catalog.json") else b"image-bytes", data_dir=d, uid=1000)
            self.assertIn("checksum", str(mismatch.exception))

            handle("disk-create", ["abcd1234", "8", "debian-12"], run=run, data_dir=d, uid=1000)
            self.assertTrue(any(c[0] == "qemu-img" and "convert" in c for c in log))
            self.assertTrue(os.path.exists(os.path.join(d, "vms", "abcd1234", "disk.qcow2")))
            seed = json.dumps({"label": "cidata", "files": {"user-data": "#cloud-config\n", "meta-data": "instance-id: abcd1234\n"}})
            handle("seed", ["abcd1234", "seed"], stdin=seed, run=run, data_dir=d, uid=1000)
            self.assertTrue(any(c[0] == "xorriso" and "cidata" in c for c in log))
            spec = {
                "id": "abcd1234", "name": "Box", "memoryMb": 2048, "sockets": 1, "cores": 2,
                "cpuType": "host", "mac": "52:54:00:11:22:33", "firmware": "bios", "arch": "amd64",
                "machineType": "q35", "nic": "virtio", "video": "vga", "kvm": False, "tablet": True,
                "acpi": True, "agent": True, "bootMenu": False, "notes": "", "linkDown": False,
                "boot": ["disk0"],
                "disks": [
                    {"id": "disk0", "device": "disk", "bus": "virtio", "format": "qcow2", "file": "disk.qcow2"},
                    {"id": "seed", "device": "cdrom", "bus": "sata", "format": "raw", "role": "seed", "file": "seed.iso"},
                ],
                "portForwards": [{"protocol": "tcp", "hostPort": 40022, "guestPort": 22}],
            }
            open(os.path.join(d, "vms", "abcd1234", "seed.iso"), "wb").close()
            handle("define", ["abcd1234"], stdin=json.dumps(spec), run=run, data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            with open(os.path.join(d, "vms", "abcd1234", "domain.xml"), encoding="utf-8") as xml_file:
                xml = xml_file.read()
            self.assertIn("<backend type='passt'/>", xml)
            self.assertNotIn("qemu-xhci", xml)
            self.assertIn("vnc.sock", xml)
            self.assertNotIn("port=", xml.split("<graphics")[1].split("/>")[0])
            self.assertIn("org.qemu.guest_agent.0", xml)
            define = [c for c in log if c[0] == "virsh" and "define" in c][-1]
            self.assertEqual(define[1:3], ["-c", "qemu:///session"])
            listed = json.loads(handle("state", [], run=run, data_dir=d, uid=1000))
            self.assertEqual(listed, {"omarchy-abcd1234": "shut off"})
            self.assertNotIn("win11", listed)
            secret = "sudo-secret"
            payload = json.dumps({"path": "/usr/bin/sudo", "args": ["-S", "true"], "input": secret, "capture": True})
            out = handle("ga-exec", ["abcd1234"], stdin=payload, run=run, data_dir=d, uid=1000)
            ga = [c for c in log if "qemu-agent-command" in c][-1]
            blob = ga[-1]
            self.assertNotIn(secret, " ".join(ga[:-1]))
            self.assertNotIn(secret, blob)
            body = json.loads(blob)
            self.assertEqual(body["execute"], "guest-exec")
            import base64
            self.assertEqual(base64.b64decode(body["arguments"]["input-data"]).decode(), secret)

class BadBootList(unittest.TestCase):
    def test_boot_entries_that_are_not_text_get_a_plain_error(self):
        spec = {
            "id": "abcd1234", "name": "Box", "memoryMb": 2048, "sockets": 1, "cores": 2,
            "cpuType": "host", "mac": "52:54:00:11:22:33", "firmware": "bios", "arch": "amd64",
            "machineType": "q35", "nic": "virtio", "video": "vga", "kvm": False, "tablet": True,
            "acpi": True, "agent": False, "bootMenu": False, "notes": "",
            "disks": [{"id": "disk0", "device": "disk", "bus": "virtio", "format": "qcow2", "file": "disk.qcow2"}],
        }
        for boot in ([["disk0"]], [{"a": 1}], [1], [None]):
            with self.subTest(boot=boot):
                with self.assertRaises(HelperError) as err:
                    handle("define", ["abcd1234"], stdin=json.dumps(dict(spec, boot=boot)), uid=1000, uname="x86_64")
                self.assertIn("Invalid boot", str(err.exception))

class NixosShare(unittest.TestCase):
    def test_write_read_and_define_mounts_9p(self):
        log = []

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "domuuid" in args:
                raise HelperError("no domain")
            return ""

        with tempfile.TemporaryDirectory() as d:
            guest = "abcd1234"
            os.makedirs(os.path.join(d, "vms", guest))
            open(os.path.join(d, "vms", guest, "disk.qcow2"), "wb").close()
            cfg = '{ config, pkgs, ... }:\n{\n  system.stateVersion = "24.11";\n}\n'
            out = handle(
                "write-nixos-config",
                [guest],
                stdin=json.dumps({"configuration": cfg, "cacheConf": "extra-substituters = https://cache.example.test\n"}),
                data_dir=d,
                uid=1000,
            )
            body = json.loads(out)
            self.assertTrue(body["ok"])
            share = os.path.join(d, "nixos-configs", guest)
            self.assertTrue(os.path.isfile(os.path.join(share, "configuration.nix")))
            with open(os.path.join(share, "nix-cache.conf"), encoding="utf-8") as fh:
                self.assertIn("cache.example.test", fh.read())
            read = json.loads(handle("read-nixos-config", [guest], data_dir=d, uid=1000))
            self.assertTrue(read["present"])
            self.assertIn("24.11", read["config"])

            spec = {
                "id": guest, "name": "Nix", "memoryMb": 2048, "sockets": 1, "cores": 2,
                "cpuType": "host", "mac": "52:54:00:11:22:33", "firmware": "bios", "arch": "amd64",
                "machineType": "q35", "nic": "virtio", "video": "vga", "kvm": False, "tablet": True,
                "acpi": True, "agent": False, "bootMenu": False, "notes": "",
                "boot": ["disk0"],
                "disks": [{"id": "disk0", "device": "disk", "bus": "virtio", "format": "qcow2", "file": "disk.qcow2"}],
                "filesystems": [{"source": "nixos-config", "target": "modc-nixos-config", "readonly": True}],
            }
            handle("define", [guest], stdin=json.dumps(spec), run=run, data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            with open(os.path.join(d, "vms", guest, "domain.xml"), encoding="utf-8") as xml_file:
                xml = xml_file.read()
            self.assertIn("<driver type='path' wrpolicy='immediate'/>", xml)
            self.assertNotIn("virtio-9p", xml)
            self.assertIn("modc-nixos-config", xml)
            self.assertIn(share, xml)
            with self.assertRaises(HelperError) as bad:
                handle(
                    "define",
                    [guest],
                    stdin=json.dumps(dict(spec, filesystems=[{"source": "/etc", "target": "modc-nixos-config", "readonly": True}])),
                    run=run,
                    data_dir=d,
                    uid=1000,
                    uname="x86_64",
                    kvm_path=os.path.join(d, "no-kvm"),
                )
            self.assertIn("Invalid filesystem", str(bad.exception))

class NixosShare(unittest.TestCase):
    def test_write_read_and_define_mounts_9p(self):
        log = []

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "domuuid" in args:
                raise HelperError("no domain")
            return ""

        with tempfile.TemporaryDirectory() as d:
            guest = "abcd1234"
            os.makedirs(os.path.join(d, "vms", guest))
            open(os.path.join(d, "vms", guest, "disk.qcow2"), "wb").close()
            cfg = '{ config, pkgs, ... }:\n{\n  system.stateVersion = "24.11";\n}\n'
            out = handle(
                "write-nixos-config",
                [guest],
                stdin=json.dumps({"configuration": cfg, "cacheConf": "extra-substituters = https://cache.example.test\n"}),
                data_dir=d,
                uid=1000,
            )
            body = json.loads(out)
            self.assertTrue(body["ok"])
            share = os.path.join(d, "nixos-configs", guest)
            self.assertTrue(os.path.isfile(os.path.join(share, "configuration.nix")))
            with open(os.path.join(share, "nix-cache.conf"), encoding="utf-8") as fh:
                self.assertIn("cache.example.test", fh.read())
            read = json.loads(handle("read-nixos-config", [guest], data_dir=d, uid=1000))
            self.assertTrue(read["present"])
            self.assertIn("24.11", read["config"])

            spec = {
                "id": guest, "name": "Nix", "memoryMb": 2048, "sockets": 1, "cores": 2,
                "cpuType": "host", "mac": "52:54:00:11:22:33", "firmware": "bios", "arch": "amd64",
                "machineType": "q35", "nic": "virtio", "video": "vga", "kvm": False, "tablet": True,
                "acpi": True, "agent": False, "bootMenu": False, "notes": "",
                "boot": ["disk0"],
                "disks": [{"id": "disk0", "device": "disk", "bus": "virtio", "format": "qcow2", "file": "disk.qcow2"}],
                "filesystems": [{"source": "nixos-config", "target": "modc-nixos-config", "readonly": True}],
            }
            handle("define", [guest], stdin=json.dumps(spec), run=run, data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            with open(os.path.join(d, "vms", guest, "domain.xml"), encoding="utf-8") as xml_file:
                xml = xml_file.read()
            self.assertIn("<driver type='path' wrpolicy='immediate'/>", xml)
            self.assertNotIn("virtio-9p", xml)
            self.assertIn("modc-nixos-config", xml)
            self.assertIn(share, xml)
            with self.assertRaises(HelperError) as bad:
                handle(
                    "define",
                    [guest],
                    stdin=json.dumps(dict(spec, filesystems=[{"source": "/etc", "target": "modc-nixos-config", "readonly": True}])),
                    run=run,
                    data_dir=d,
                    uid=1000,
                    uname="x86_64",
                    kvm_path=os.path.join(d, "no-kvm"),
                )
            self.assertIn("Invalid filesystem", str(bad.exception))

    def test_undefine_removes_the_nixos_share_and_does_not_create_one(self):
        defined = {"live": True}

        def run(cmd, args, input=None):
            if "list" in args:
                if defined["live"]:
                    return " Id   Name                 State\n--------------------------------------\n -    omarchy-abcd1234     shut off\n"
                return " Id   Name                 State\n--------------------------------------\n"
            if "undefine" in args:
                defined["live"] = False
            return ""

        with tempfile.TemporaryDirectory() as d:
            guest = "abcd1234"
            os.makedirs(os.path.join(d, "vms", guest))
            open(os.path.join(d, "vms", guest, "disk.qcow2"), "wb").close()
            share = os.path.join(d, "nixos-configs", guest)
            os.makedirs(share)
            with open(os.path.join(share, "configuration.nix"), "w", encoding="utf-8") as fh:
                fh.write("# guest\n")
            kept = os.path.join(d, "nixos-configs", "eeeeeeee")
            os.makedirs(kept)
            named = os.path.join(d, "nixos-configs", "nixos-1")
            os.makedirs(named)
            outside = os.path.join(d, "outside")
            os.makedirs(outside)
            with open(os.path.join(outside, "keep"), "w", encoding="utf-8") as fh:
                fh.write("stay\n")
            os.symlink(outside, os.path.join(d, "nixos-configs", "bbbbbbbb"))
            self.assertEqual(handle("undefine", [guest], run=run, data_dir=d, uid=1000), "ok")
            self.assertFalse(os.path.exists(os.path.join(d, "vms", guest)))
            self.assertFalse(os.path.exists(share))
            self.assertTrue(os.path.isdir(kept))
            self.assertTrue(os.path.isdir(named))
            self.assertTrue(os.path.islink(os.path.join(d, "nixos-configs", "bbbbbbbb")))
            with open(os.path.join(outside, "keep"), encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "stay\n")

        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(handle("undefine", ["abcd1234"], run=lambda cmd, args, input=None: "", data_dir=d, uid=1000), "ok")
            self.assertFalse(os.path.exists(os.path.join(d, "nixos-configs")))

    def test_drop_domain_undefines_and_keeps_the_guest_folder(self):
        calls = []

        defined = {"live": True}

        def run(cmd, args, input=None):
            calls.append([cmd, *args])
            if "list" in args:
                if defined["live"]:
                    return " Id   Name                 State\n--------------------------------------\n -    omarchy-abcd1234     paused\n"
                return " Id   Name                 State\n--------------------------------------\n"
            if "undefine" in args:
                defined["live"] = False
            return ""

        with tempfile.TemporaryDirectory() as d:
            guest = "abcd1234"
            folder = os.path.join(d, "vms", guest)
            os.makedirs(folder)
            disk = os.path.join(folder, "disk.qcow2")
            with open(disk, "wb") as fh:
                fh.write(b"disk")
            self.assertEqual(handle("drop-domain", [guest], run=run, data_dir=d, uid=1000), "ok")
            self.assertTrue(os.path.isfile(disk))
            self.assertTrue(any(row[0] == "virsh" and "destroy" in row and "omarchy-abcd1234" in row for row in calls))
            self.assertTrue(any(row[0] == "virsh" and "undefine" in row and "omarchy-abcd1234" in row for row in calls))

    def test_drop_domain_fails_when_the_domain_is_still_defined(self):
        def run(cmd, args, input=None):
            if "list" in args:
                return " Id   Name                 State\n--------------------------------------\n -    omarchy-abcd1234     shut off\n"
            return ""

        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(HelperError):
                handle("drop-domain", ["abcd1234"], run=run, data_dir=d, uid=1000)

class SeedFileNames(unittest.TestCase):
    def test_a_seed_file_name_that_starts_with_a_dash_is_refused(self):
        calls = []

        def run(cmd, args, input=None):
            calls.append([cmd, *args])
            return ""

        with tempfile.TemporaryDirectory() as d:
            for name in ("-quiet", "-o", "--help"):
                body = json.dumps({"label": "cidata", "files": {"user-data": "#cloud-config\n", name: "x"}})
                with self.assertRaises(HelperError) as err:
                    handle("seed", ["abcd1234", "seed"], stdin=body, run=run, data_dir=d, uid=1000)
                self.assertIn("Invalid seed", str(err.exception))
        self.assertEqual(calls, [])

class GuestExecPath(unittest.TestCase):
    def test_basename_commands_and_rejections(self):
        log = []

        def run(cmd, args, input=None):
            log.append(args[-1] if args else "")
            if cmd == "virsh" and "qemu-agent-command" in args:
                return '{"return":{"pid":7}}'
            return ""

        with tempfile.TemporaryDirectory() as d:
            for path in ("loginctl", "bash", "runuser", "powershell.exe", "/usr/bin/sudo"):
                out = handle(
                    "ga-exec",
                    ["abcd1234"],
                    stdin=json.dumps({"path": path, "args": ["-n"]}),
                    run=run,
                    data_dir=d,
                    uid=1000,
                )
                self.assertEqual(json.loads(out)["pid"], 7)
                body = json.loads(log[-1])
                self.assertEqual(body["arguments"]["path"], path)
            for path in ("../bin/sh", "bash -c", "", "/tmp/foo bar", ".", "..", "C:\\Windows\\System32\\powershell.exe"):
                with self.assertRaises(HelperError) as err:
                    handle("ga-exec", ["abcd1234"], stdin=json.dumps({"path": path}), run=run, data_dir=d, uid=1000)
                self.assertIn("Invalid path", str(err.exception))

def _shut_off_list():
    return " Id   Name              State\n---------------------------------\n -    omarchy-abcd1234   shut off\n"

class RemoteGuestFiles(unittest.TestCase):
    def test_extra_disk_resize_delete_and_blank_cd_stay_in_the_guest_dir(self):
        log = []

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "list" in args:
                return _shut_off_list()
            return ""

        with tempfile.TemporaryDirectory() as d:
            guest = os.path.join(d, "vms", "abcd1234")
            handle("disk-add", ["abcd1234", "disk1.qcow2", "2"], run=run, data_dir=d, uid=1000)
            self.assertTrue(os.path.isfile(os.path.join(guest, "disk1.qcow2")))
            self.assertTrue(any(c[0] == "qemu-img" and c[1] == "create" and c[-2].endswith("/disk1.qcow2.part") for c in log))
            outside = os.path.join(d, "outside.qcow2")
            with open(outside, "w", encoding="utf-8") as fh:
                fh.write("keep")
            os.symlink(outside, os.path.join(guest, "evil.qcow2"))
            for bad in ("../outside.qcow2", "evil.qcow2", "..", "disk.qcow2/../../etc/passwd", "not-a-qcow"):
                with self.assertRaises(HelperError):
                    handle("disk-add", ["abcd1234", bad, "1"], run=run, data_dir=d, uid=1000)
            self.assertEqual(open(outside, encoding="utf-8").read(), "keep")
            log.clear()
            handle("disk-resize", ["abcd1234", "disk1.qcow2", "4"], run=run, data_dir=d, uid=1000)
            self.assertEqual(log[-1][0], "qemu-img")
            self.assertEqual(log[-1][1], "resize")
            self.assertTrue(log[-1][2].endswith("/vms/abcd1234/disk1.qcow2"))
            log.clear()
            handle("disk-resize", ["abcd1234", "disk1.qcow2", "5", "vdb"], run=run, data_dir=d, uid=1000)
            self.assertEqual(log[-1][:6], ["virsh", "-c", "qemu:///session", "blockresize", "omarchy-abcd1234", "vdb"])
            self.assertTrue(all(c[0] != "sh" for c in log))
            with self.assertRaises(HelperError):
                handle("disk-resize", ["abcd1234", "../outside.qcow2", "4"], run=run, data_dir=d, uid=1000)
            self.assertEqual(open(outside, encoding="utf-8").read(), "keep")
            handle("blank-file", ["abcd1234", "cd0.iso"], run=run, data_dir=d, uid=1000)
            self.assertEqual(os.path.getsize(os.path.join(guest, "cd0.iso")), 0)
            with self.assertRaises(HelperError):
                handle("blank-file", ["abcd1234", "../cd0.iso"], run=run, data_dir=d, uid=1000)
            handle("disk-delete", ["abcd1234", "disk1.qcow2"], run=run, data_dir=d, uid=1000)
            self.assertFalse(os.path.exists(os.path.join(guest, "disk1.qcow2")))
            with self.assertRaises(HelperError):
                handle("disk-delete", ["abcd1234", "evil.qcow2"], run=run, data_dir=d, uid=1000)
            self.assertEqual(open(outside, encoding="utf-8").read(), "keep")
            seed = os.path.join(guest, "seed.iso")
            with open(seed, "w", encoding="utf-8") as fh:
                fh.write("disk-passphrase")
            handle("disk-delete", ["abcd1234", "seed.iso"], run=run, data_dir=d, uid=1000)
            self.assertFalse(os.path.exists(seed))
            handle("disk-delete", ["abcd1234", "seed.iso"], run=run, data_dir=d, uid=1000)
            os.symlink(outside, seed)
            with self.assertRaises(HelperError):
                handle("disk-delete", ["abcd1234", "seed.iso"], run=run, data_dir=d, uid=1000)
            with open(outside, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "keep")
            self.assertTrue(os.path.islink(seed))
            with self.assertRaises(HelperError):
                handle("disk-delete", ["abcd1234", "../seed.iso"], run=run, data_dir=d, uid=1000)
            with open(outside, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "keep")

    def test_managedsave_snapshots_monitor_and_usb_do_not_use_a_shell(self):
        log = []

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "list" in args:
                return _shut_off_list()
            if cmd == "qemu-img" and args[:2] == ["snapshot", "-l"]:
                return "Snapshot list:\n1         before                  0  2024-01-01 00:00:00   00:00:00.000\n"
            if cmd == "virsh" and "qemu-monitor-command" in args:
                return "status ok\n"
            return ""

        with tempfile.TemporaryDirectory() as d:
            guest = os.path.join(d, "vms", "abcd1234")
            os.makedirs(guest)
            open(os.path.join(guest, "disk.qcow2"), "wb").close()
            open(os.path.join(guest, "disk1.qcow2"), "wb").close()
            handle("managedsave", ["abcd1234"], run=run, data_dir=d, uid=1000)
            self.assertEqual(log[-1], ["virsh", "-c", "qemu:///session", "managedsave", "omarchy-abcd1234"])
            body = json.dumps({"files": ["disk.qcow2", "disk1.qcow2"]})
            handle("snap-create", ["abcd1234", "before"], stdin=body, run=run, data_dir=d, uid=1000)
            created = [c for c in log if c[0] == "qemu-img" and c[1:3] == ["snapshot", "-c"]]
            self.assertEqual(len(created), 2)
            self.assertTrue(all(c[4].startswith(guest + os.sep) for c in created))
            listed = handle("snap-list", ["abcd1234", "disk.qcow2"], run=run, data_dir=d, uid=1000)
            self.assertIn("Snapshot list", listed)
            handle("snap-apply", ["abcd1234", "before"], stdin=body, run=run, data_dir=d, uid=1000)
            handle("snap-delete", ["abcd1234", "before"], stdin=body, run=run, data_dir=d, uid=1000)
            with self.assertRaises(HelperError):
                handle("snap-create", ["abcd1234", "before"], stdin=json.dumps({"files": ["../disk.qcow2"]}), run=run, data_dir=d, uid=1000)
            out = handle("monitor", ["abcd1234"], stdin=json.dumps({"command": "info status"}), run=run, data_dir=d, uid=1000)
            self.assertIn("status ok", out)
            mon = [c for c in log if "qemu-monitor-command" in c][-1]
            self.assertEqual(mon, ["virsh", "-c", "qemu:///session", "qemu-monitor-command", "omarchy-abcd1234", "--hmp", "info status"])
            with self.assertRaises(HelperError):
                handle("monitor", ["abcd1234"], stdin=json.dumps({"command": "migrate exec:cat /etc/passwd"}), run=run, data_dir=d, uid=1000)
            self.assertTrue(all(c[0] != "sh" and "bash" not in c for c in log))
            sysfs = os.path.join(d, "sys")
            dev = os.path.join(sysfs, "1-1")
            os.makedirs(dev)
            for name, text in (("idVendor", "10c4"), ("idProduct", "ea60"), ("serial", "0001"), ("product", "CP2102"), ("manufacturer", "Silicon Labs"), ("busnum", "1"), ("devnum", "4"), ("bDeviceClass", "00")):
                with open(os.path.join(dev, name), "w", encoding="utf-8") as fh:
                    fh.write(text + "\n")
            hub = os.path.join(sysfs, "1-0")
            os.makedirs(hub)
            with open(os.path.join(hub, "bDeviceClass"), "w", encoding="utf-8") as fh:
                fh.write("09\n")
            with open(os.path.join(hub, "idVendor"), "w", encoding="utf-8") as fh:
                fh.write("1d6b\n")
            with open(os.path.join(hub, "idProduct"), "w", encoding="utf-8") as fh:
                fh.write("0002\n")
            listed = json.loads(handle("usb-list", [], run=run, data_dir=d, uid=1000, sysfs=sysfs))
            self.assertEqual(len(listed["devices"]), 1)
            row = listed["devices"][0]
            self.assertEqual(row["vendorId"], "10c4")
            self.assertEqual(row["productId"], "ea60")
            self.assertEqual(row["bus"], "1")
            self.assertEqual(row["device"], "4")
            self.assertEqual(row["serial"], "0001")
            handle("attach-device", ["abcd1234"], stdin=json.dumps({"vendorId": "10c4", "productId": "ea60", "serial": "0001"}), run=run, data_dir=d, uid=1000)
            xml = open(os.path.join(guest, "usb-hostdev.xml"), encoding="utf-8").read()
            self.assertIn("<vendor id='0x10c4'/>", xml)
            self.assertIn("<product id='0xea60'/>", xml)
            self.assertIn("<serial>0001</serial>", xml)
            attached = [c for c in log if "attach-device" in c][-1]
            self.assertEqual(attached[:5], ["virsh", "-c", "qemu:///session", "attach-device", "omarchy-abcd1234"])
            self.assertIn("--live", attached)
            self.assertTrue(all(c[0] != "sh" for c in log))

    def test_backup_and_clone_keep_images_on_this_computer(self):
        log = []

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "list" in args:
                return _shut_off_list()
            if cmd == "qemu-img" and args[0] == "convert":
                return ""
            return ""

        with tempfile.TemporaryDirectory() as d:
            guest = os.path.join(d, "vms", "abcd1234")
            os.makedirs(guest)
            open(os.path.join(guest, "disk.qcow2"), "wb").close()
            open(os.path.join(guest, "seed.iso"), "wb").close()
            meta = {"format": 1, "sourceId": "abcd1234", "createdAt": 1, "notes": "n", "live": False, "machine": {"id": "abcd1234", "name": "Box", "hostId": "abc123abc123"}, "disks": ["disk0"]}
            handle(
                "backup",
                ["abcd1234", "101-box-20260101-000000"],
                stdin=json.dumps({"live": False, "disks": [{"id": "disk0", "file": "disk.qcow2", "target": "vda"}], "meta": meta}),
                run=run,
                data_dir=d,
                uid=1000,
            )
            backup = os.path.join(d, "vms", "backups", "101-box-20260101-000000")
            self.assertTrue(os.path.isdir(backup))
            self.assertTrue(os.path.isfile(os.path.join(backup, "machine.json")))
            convert = [c for c in log if c[0] == "qemu-img" and c[1] == "convert"][-1]
            # An ordinary copy keeps qemu-img's lock: it refuses a disk a running VM is writing.
            self.assertNotIn("-U", convert)
            self.assertIn("-c", convert)
            self.assertTrue(convert[convert.index("-O") + 2].startswith(guest + os.sep))
            self.assertTrue(any(part.startswith(backup + os.sep) for part in convert))
            self.assertNotIn("hunter2", json.dumps(meta))
            handle(
                "backup",
                ["abcd1234", "101-box-20260101-000001"],
                stdin=json.dumps({"live": False, "paused": True, "disks": [{"id": "disk0", "file": "disk.qcow2", "target": "vda"}], "meta": meta}),
                run=run,
                data_dir=d,
                uid=1000,
            )
            paused = [c for c in log if c[0] == "qemu-img" and c[1] == "convert"][-1]
            self.assertIn("-U", paused)
            with self.assertRaises(HelperError):
                handle("backup", ["abcd1234", "101-box-20260101-000002"], stdin=json.dumps({"live": False, "paused": "yes", "disks": [{"id": "disk0", "file": "disk.qcow2", "target": "vda"}], "meta": meta}), run=run, data_dir=d, uid=1000)
            copied = handle("guest-copy", [], stdin=json.dumps({"sourceId": "abcd1234", "destId": "bbbb2222", "disks": ["disk.qcow2"], "files": ["seed.iso"]}), run=run, data_dir=d, uid=1000)
            self.assertEqual(copied, "ok")
            self.assertTrue(os.path.isdir(os.path.join(d, "vms", "bbbb2222")))
            with self.assertRaises(HelperError):
                handle("guest-copy", [], stdin=json.dumps({"sourceId": "abcd1234", "destId": "cccc3333", "disks": ["../outside.qcow2"], "files": []}), run=run, data_dir=d, uid=1000)
            self.assertFalse(os.path.isdir(os.path.join(d, "vms", "cccc3333")))
            listed = json.loads(handle("backup-list", [], run=run, data_dir=d, uid=1000))
            ids = [row["id"] for row in listed]
            self.assertIn("101-box-20260101-000000", ids)
            self.assertIn("101-box-20260101-000001", ids)
            first = next(row for row in listed if row["id"] == "101-box-20260101-000000")
            self.assertEqual(first["sourceId"], "abcd1234")
            handle("backup-delete", ["101-box-20260101-000000"], run=run, data_dir=d, uid=1000)
            self.assertFalse(os.path.exists(backup))

    def test_backup_retag_changes_source_id_and_leaves_the_rest(self):
        with tempfile.TemporaryDirectory() as d:
            folder = os.path.join(d, "vms", "backups", "101-box-20260101-000000")
            os.makedirs(folder)
            meta = {"format": 1, "sourceId": "abcd1234", "createdAt": 9, "notes": "keep", "live": False, "machine": {"id": "abcd1234", "name": "Box", "vmid": 101}, "disks": ["disk0"]}
            with open(os.path.join(folder, "machine.json"), "w", encoding="utf-8") as fh:
                json.dump(meta, fh)
            handle("backup-retag", ["101-box-20260101-000000", "ffff9999"], data_dir=d, uid=1000)
            with open(os.path.join(folder, "machine.json"), encoding="utf-8") as fh:
                next_meta = json.load(fh)
            self.assertEqual(next_meta["sourceId"], "ffff9999")
            self.assertEqual(next_meta["notes"], "keep")
            self.assertEqual(next_meta["createdAt"], 9)
            self.assertEqual(next_meta["machine"]["name"], "Box")
            self.assertEqual(next_meta["disks"], ["disk0"])

    def test_backup_chunk_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            folder = os.path.join(d, "vms", "backups", "move-abcd1234")
            os.makedirs(folder)
            with open(os.path.join(folder, "disk0.qcow2"), "wb") as fh:
                fh.write(b"abcdef")
            listed = json.loads(handle("backup-files", ["move-abcd1234"], data_dir=d, uid=1000))
            disk = os.path.join(folder, "disk0.qcow2")
            self.assertEqual(listed["files"], [{"name": "disk0.qcow2", "size": 6, "mtimeMs": os.stat(disk).st_mtime_ns // 1_000_000}])
            chunk = json.loads(handle("backup-chunk", ["move-abcd1234"], stdin=json.dumps({"name": "disk0.qcow2", "offset": 0, "length": 4}), data_dir=d, uid=1000))
            self.assertEqual(base64.b64decode(chunk["data"]), b"abcd")
            self.assertEqual(chunk["bytes"], 4)
            self.assertFalse(chunk["eof"])
        with tempfile.TemporaryDirectory() as dest:
            handle("backup-put", ["move-abcd1234"], stdin=json.dumps({"name": "disk0.qcow2", "offset": 0, "data": base64.b64encode(b"abcd").decode("ascii")}), data_dir=dest, uid=1000)
            with open(os.path.join(dest, "vms", "backups", "move-abcd1234", "disk0.qcow2"), "rb") as fh:
                self.assertEqual(fh.read(), b"abcd")

class MigrateProbe(unittest.TestCase):
    def test_migrate_probe_allows_a_paused_copy(self):
        report = json.loads(handle("migrate-probe", [], uid=1000))
        self.assertIs(report["ok"], True)

def _domain_spec(arch, **extra):
    spec = {
        "id": "abcd1234", "name": "Box", "memoryMb": 512, "sockets": 1, "cores": 1,
        "cpuType": "host", "mac": "52:54:00:11:22:33", "firmware": "efi", "arch": arch,
        "machineType": "virt" if arch == "arm64" else "q35", "nic": "virtio", "video": "virtio",
        "kvm": False, "tablet": True, "acpi": True, "agent": False, "bootMenu": False,
        "notes": "", "linkDown": False, "boot": ["disk0"],
        "disks": [{"id": "disk0", "device": "disk", "bus": "virtio", "format": "qcow2"}],
    }
    spec.update(extra)
    return spec

class ArmUsbController(unittest.TestCase):
    def test_an_arm_tablet_gets_a_usb_controller_and_an_x86_machine_does_not(self):
        arm = domain_xml(_domain_spec("arm64"), "/tmp/guest", False, "", {})
        self.assertIn("<controller type='usb' model='qemu-xhci'/>", arm)
        self.assertLess(arm.index("qemu-xhci"), arm.index("<input type='tablet'"))
        passed = domain_xml(_domain_spec("arm64", tablet=False, usbDevices=[{"vendorId": "1234", "productId": "5678"}]), "/tmp/guest", False, "", {})
        self.assertIn("qemu-xhci", passed)
        self.assertNotIn("<input type='tablet'", passed)
        x86 = domain_xml(_domain_spec("amd64", usbDevices=[{"vendorId": "1234", "productId": "5678"}]), "/tmp/guest", False, "", {})
        self.assertNotIn("qemu-xhci", x86)
        self.assertIn("<input type='tablet'", x86)

class ExtraMonitors(unittest.TestCase):
    def test_three_monitors_keep_a_display_that_can_show_them(self):
        for video in ("virtio", "qxl"):
            xml = domain_xml(_domain_spec("amd64", video=video, monitors=3), "/tmp/guest", False, "", {})
            self.assertIn("<video><model type='%s' heads='3'/></video>" % video, xml)
            self.assertIn("vnc-1.sock,display=video0,head=1", xml)
            self.assertIn("vnc-2.sock,display=video0,head=2", xml)
            self.assertNotIn("vnc-3.sock", xml)
            if video == "virtio":
                self.assertIn("virtio-multi-output", xml)
            else:
                self.assertNotIn("virtio-multi-output", xml)
        for video in ("vga", "bochs", "cirrus"):
            xml = domain_xml(_domain_spec("amd64", video=video, monitors=3), "/tmp/guest", False, "", {})
            self.assertIn("<video><model type='%s'/></video>" % video, xml)
            self.assertNotIn("heads=", xml)
            self.assertNotIn("qemu:commandline", xml)
        one = domain_xml(_domain_spec("amd64", video="vga"), "/tmp/guest", False, "", {})
        self.assertIn("<video><model type='vga'/></video>", one)
        self.assertNotIn("qemu:commandline", one)

    def test_status_names_the_cards_whose_device_has_max_outputs(self):
        def run(cmd, args, input=None):
            if cmd == "virsh" and args == ["--version"]:
                return "10.0.0\n"
            if cmd == "qemu-img" and args == ["--version"]:
                return "qemu-img version 9.0.0\n"
            if cmd == "qemu-system-x86_64" and args == ["-device", "help"]:
                return '"bochs-display"\n"virtio-vga"\n"qxl-vga"\n"cirrus-vga"\n'
            if cmd == "qemu-system-x86_64" and args[1] in ("virtio-vga,help", "qxl-vga,help"):
                return "max_outputs=<uint32> - (default: 1)\n"
            return ""

        with tempfile.TemporaryDirectory() as d:
            out = handle("status", [], run=run, data_dir=d, kvm_path=os.path.join(d, "no-kvm"), uid=1000, uname="x86_64", meminfo="MemTotal: 8000000 kB\n")
        body = json.loads(out)
        self.assertEqual(body["multiHeadModels"], ["virtio", "qxl"])

    def test_a_failed_display_probe_is_left_out_of_the_answer(self):
        def run(cmd, args, input=None):
            if cmd == "virsh" and args == ["--version"]:
                return "10.0.0\n"
            if cmd == "qemu-img" and args == ["--version"]:
                return "qemu-img version 9.0.0\n"
            if cmd == "qemu-system-x86_64" and args == ["-device", "help"]:
                return '"virtio-vga"\n'
            if cmd == "qemu-system-x86_64":
                raise HelperError("timed out")
            return ""

        with tempfile.TemporaryDirectory() as d:
            out = handle("status", [], run=run, data_dir=d, kvm_path=os.path.join(d, "no-kvm"), uid=1000, uname="x86_64", meminfo="MemTotal: 8000000 kB\n")
        body = json.loads(out)
        self.assertIn("virtio", body["videoModels"])
        self.assertNotIn("multiHeadModels", body)

    def test_a_missing_card_does_not_drop_the_cards_that_answered(self):
        def run(cmd, args, input=None):
            if cmd == "virsh" and args == ["--version"]:
                return "10.0.0\n"
            if cmd == "qemu-img" and args == ["--version"]:
                return "qemu-img version 9.0.0\n"
            if cmd == "qemu-system-x86_64" and args == ["-device", "help"]:
                return '"qxl-vga"\n'
            if cmd == "qemu-system-x86_64" and args == ["-device", "qxl-vga,help"]:
                return "max_outputs=<uint32> - (default: 1)\n"
            if cmd == "qemu-system-x86_64" and args == ["-device", "virtio-vga,help"]:
                raise HelperError("No such device")
            return ""

        with tempfile.TemporaryDirectory() as d:
            out = handle("status", [], run=run, data_dir=d, kvm_path=os.path.join(d, "no-kvm"), uid=1000, uname="x86_64", meminfo="MemTotal: 8000000 kB\n")
        body = json.loads(out)
        self.assertEqual(body["videoModels"], ["vga", "qxl", "none"])
        self.assertEqual(body["multiHeadModels"], ["qxl"])

    def test_an_arm_computer_reports_virtio_as_the_multi_head_display(self):
        log = []

        def run(cmd, args, input=None):
            log.append(cmd)
            if cmd == "virsh" and args == ["--version"]:
                return "10.0.0\n"
            if cmd == "qemu-img" and args == ["--version"]:
                return "qemu-img version 9.0.0\n"
            return ""

        with tempfile.TemporaryDirectory() as d:
            out = handle("status", [], run=run, data_dir=d, kvm_path=os.path.join(d, "no-kvm"), uid=1000, uname="aarch64", meminfo="MemTotal: 8000000 kB\n")
        body = json.loads(out)
        self.assertEqual(body["videoModels"], ["virtio", "none"])
        self.assertEqual(body["multiHeadModels"], ["virtio"])
        self.assertNotIn("qemu-system-x86_64", log)

    def test_an_arm_guest_prepares_the_monitor_wrapper_when_video_is_forced_to_virtio(self):
        spec = _domain_spec("arm64", video="vga", monitors=2, machineType="q35")
        spec["disks"] = [{"id": "disk0", "device": "disk", "bus": "virtio", "format": "qcow2", "file": "disk0.qcow2"}]
        with tempfile.TemporaryDirectory() as d:
            helper_dir = os.path.join(d, "helper")
            os.makedirs(helper_dir)
            helper_copy = os.path.join(helper_dir, "vm-helper.py")
            with open(_helper_path, "rb") as src, open(helper_copy, "wb") as dst:
                dst.write(src.read())
            copied = importlib.util.spec_from_file_location("vm_helper_arm_copy", helper_copy)
            module = importlib.util.module_from_spec(copied)
            copied.loader.exec_module(module)
            guest = os.path.join(d, "vms", "abcd1234")
            os.makedirs(guest)
            with open(os.path.join(guest, "disk0.qcow2"), "wb") as fh:
                fh.write(b"disk")
            source = os.path.join(os.path.dirname(os.path.abspath(__file__)), "virtio-multi-output")
            wrapper = os.path.join(helper_dir, "virtio-multi-output")

            def run(cmd, args, input=None):
                return ""

            # The copied helper can only see the wrapper beside the original connector files
            # through the same fallback a source checkout uses. A remote install has neither
            # unless define prepares the file beside vm-helper.py.
            os.makedirs(os.path.join(d, "omarchyd"))
            with open(source, "rb") as src, open(os.path.join(d, "omarchyd", "virtio-multi-output"), "wb") as dst:
                dst.write(src.read())
            out = module.handle("define", ["abcd1234"], stdin=json.dumps(spec), run=run, data_dir=d, kvm_path=os.path.join(d, "no-kvm"), uid=1000, uname="aarch64")
            self.assertEqual(out, "ok")
            self.assertTrue(os.path.isfile(wrapper))

    def test_a_later_monitor_uses_its_own_socket_inside_the_guest_folder(self):
        with tempfile.TemporaryDirectory() as d:
            guest = os.path.join(d, "vms", "abcd1234")
            os.makedirs(guest)
            path = os.path.join(guest, "vnc-1.sock")
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.bind(path)
            try:
                out = handle("vnc-path", ["abcd1234.2"], run=lambda *args, **kwargs: "", data_dir=d, uid=1000)
                self.assertEqual(os.path.realpath(out.strip()), os.path.realpath(path))
                with self.assertRaises(HelperError):
                    handle("vnc-path", ["abcd1234.9"], run=lambda *args, **kwargs: "", data_dir=d, uid=1000)
            finally:
                sock.close()

class GuestLanProtect(unittest.TestCase):
    def setUp(self):
        self.enterContext(unittest.mock.patch.object(socket, "gethostname", return_value="machine-abcd1234"))

    def test_an_ordinary_vm_has_its_mdns_turned_off(self):
        log = []
        with unittest.mock.patch.object(socket, "gethostname", return_value="desk"):
            with tempfile.TemporaryDirectory() as d:
                guest = self._guest(d)
                self.assertEqual(handle("start", [guest], run=self._agent_run(log), data_dir=d, uid=1000), "ok")
                execs = self._execs(log)
                self.assertTrue(any(cmd["path"] == "systemctl" and cmd["args"][:1] == ["mask"] and "avahi-daemon.service" in cmd["args"] for cmd in execs))

    def _guest(self, data_dir, guest="abcd1234"):
        os.makedirs(os.path.join(data_dir, "vms", guest), exist_ok=True)
        return guest

    def _agent_run(self, log, *, os_id="ubuntu", ping=True, exec_exit=0):
        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "qemu-agent-command" in args:
                payload = json.loads(args[-1])
                execute = payload.get("execute")
                if execute == "guest-ping":
                    if not ping:
                        raise HelperError("guest agent is not connected")
                    return json.dumps({"return": {}})
                if execute == "guest-get-osinfo":
                    return json.dumps({"return": {"id": os_id}})
                if execute == "guest-exec":
                    return json.dumps({"return": {"pid": 7}})
                if execute == "guest-exec-status":
                    err = "" if exec_exit == 0 else "Unit avahi-daemon.service not found."
                    return json.dumps({"return": {"exited": True, "exitcode": exec_exit, "out-data": "", "err-data": err}})
            return ""
        return run

    def _execs(self, log):
        out = []
        for row in log:
            if "qemu-agent-command" not in row:
                continue
            payload = json.loads(row[-1])
            if payload.get("execute") != "guest-exec":
                continue
            args = payload.get("arguments") or {}
            out.append({"path": args.get("path"), "args": args.get("arg") or []})
        return out

    def test_start_masks_avahi_when_lan_identity_is_off(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            guest = self._guest(d)
            self.assertEqual(handle("start", [guest], run=self._agent_run(log), data_dir=d, uid=1000), "ok")
            execs = self._execs(log)
            self.assertTrue(any(cmd["path"] == "systemctl" and cmd["args"][:1] == ["mask"] and "avahi-daemon.service" in cmd["args"] for cmd in execs))

    def test_start_skips_mdns_mask_when_lan_identity_is_on(self):
        # (A LAN-identity guest may not be named like this computer, so the computer has another name.)
        self.enterContext(unittest.mock.patch.object(socket, "gethostname", return_value="desk"))
        log = []
        with tempfile.TemporaryDirectory() as d:
            guest = self._guest(d)
            with open(os.path.join(d, "vms", guest, "guest-lan.json"), "w", encoding="utf-8") as fh:
                json.dump({"lanIdentity": True, "osId": "ubuntu-24.04-server-amd64"}, fh)
            self.assertEqual(handle("start", [guest], run=self._agent_run(log), data_dir=d, uid=1000), "ok")
            execs = self._execs(log)
            self.assertFalse(any(cmd["path"] == "systemctl" and "mask" in cmd["args"] for cmd in execs))

    def test_windows_start_without_agent_does_not_fail(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            guest = self._guest(d)
            with open(os.path.join(d, "vms", guest, "guest-lan.json"), "w", encoding="utf-8") as fh:
                json.dump({"lanIdentity": False, "osId": "local:Win11_25H2_English_x64.iso"}, fh)
            self.assertEqual(handle("start", [guest], run=self._agent_run(log, os_id="mswindows", ping=False), data_dir=d, uid=1000), "ok")

    def test_windows_start_runs_mdns_off_commands(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            guest = self._guest(d)
            with open(os.path.join(d, "vms", guest, "guest-lan.json"), "w", encoding="utf-8") as fh:
                json.dump({"osId": "local:Win11_25H2_English_x64.iso"}, fh)
            self.assertEqual(handle("start", [guest], run=self._agent_run(log, os_id="mswindows"), data_dir=d, uid=1000), "ok")
            paths = [cmd["path"] for cmd in self._execs(log)]
            self.assertIn("reg.exe", paths)
            self.assertIn("powershell.exe", paths)

    def test_alpine_start_uses_openrc(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            guest = self._guest(d)
            with open(os.path.join(d, "vms", guest, "guest-lan.json"), "w", encoding="utf-8") as fh:
                json.dump({"osId": "alpine-3.24.1-amd64", "familyId": "alpine"}, fh)
            self.assertEqual(handle("start", [guest], run=self._agent_run(log, os_id="alpine"), data_dir=d, uid=1000), "ok")
            execs = self._execs(log)
            self.assertTrue(any(cmd["path"] == "rc-service" and cmd["args"] == ["avahi-daemon", "stop"] for cmd in execs))
            self.assertFalse(any(cmd["path"] == "systemctl" and "mask" in cmd["args"] for cmd in execs))

    def test_missing_avahi_does_not_fail_start(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            guest = self._guest(d)
            self.assertEqual(handle("start", [guest], run=self._agent_run(log, exec_exit=1), data_dir=d, uid=1000), "ok")

    def test_reboot_masks_avahi_when_lan_identity_is_off(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            guest = self._guest(d)
            self.assertEqual(handle("reboot", [guest], run=self._agent_run(log), data_dir=d, uid=1000), "ok")
            execs = self._execs(log)
            self.assertTrue(any(cmd["path"] == "systemctl" and cmd["args"][:1] == ["mask"] and "avahi-daemon.service" in cmd["args"] for cmd in execs))

    def test_guest_exec_accepts_mdns_command_basenames(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            for path, args in (
                ("systemctl", ["mask", "avahi-daemon.service", "avahi-daemon.socket"]),
                ("reg.exe", ["add", "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Dnscache\\Parameters", "/v", "EnableMDNS", "/t", "REG_DWORD", "/d", "0", "/f"]),
                ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Restart-Service -Name Dnscache -Force"]),
                ("rc-service", ["avahi-daemon", "stop"]),
                ("rc-update", ["del", "avahi-daemon"]),
            ):
                out = handle("ga-exec", ["abcd1234"], stdin=json.dumps({"path": path, "args": args}), run=self._agent_run(log), data_dir=d, uid=1000)
                self.assertEqual(json.loads(out)["pid"], 7)

class GuestLanIdentity(unittest.TestCase):
    def _spec(self, **extra):
        spec = {
            "id": "abcd1234", "name": "Box", "memoryMb": 2048, "sockets": 1, "cores": 2,
            "cpuType": "host", "mac": "52:54:00:11:22:33", "firmware": "bios", "arch": "amd64",
            "machineType": "q35", "nic": "virtio", "video": "vga", "kvm": False, "tablet": True,
            "acpi": True, "agent": True, "bootMenu": False, "notes": "", "linkDown": False,
            "boot": ["disk0"],
            "disks": [
                {"id": "disk0", "device": "disk", "bus": "virtio", "format": "qcow2", "file": "disk.qcow2"},
            ],
            "portForwards": [{"protocol": "tcp", "hostPort": 40022, "guestPort": 22}],
        }
        spec.update(extra)
        return spec

    def _run(self, log, *, wireless=False, sysfs_wireless=False):
        iface = "wlan0" if wireless or sysfs_wireless else "enp5s0"

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "domuuid" in args:
                raise HelperError("no domain")
            if cmd == "ls" and args and str(args[-1]).endswith("/wireless"):
                if sysfs_wireless:
                    return "phy80211\n"
                raise HelperError("ls: cannot access wireless: No such file or directory")
            if cmd == "ip" and args[:4] == ["-o", "route", "show", "default"]:
                return "default via 192.168.1.1 dev %s\n" % iface
            if cmd == "ip" and args[:2] == ["-j", "link"]:
                return json.dumps([{"ifname": iface, "link_type": "ether", "ifindex": 12}])
            if cmd == "ip" and args[:2] == ["-d", "link"]:
                return "%s: <BROADCAST,MULTICAST,UP> mtu 1500%s\n" % (iface, " wifi" if wireless else "")
            if cmd == "ip" and args[:2] == ["link", "show"]:
                raise HelperError("Device does not exist")
            if cmd == "iw":
                if wireless:
                    return "Interface %s\n\ttype managed\n" % iface
                raise HelperError("iw: not a wireless interface")
            if cmd == "sudo":
                if "lan-macvtap-add" in args:
                    return args[args.index("lan-macvtap-add") + 2] + "\n"
                return "ok\n"
            return ""

        return run

    def test_define_with_lan_identity_uses_ethernet_and_asks_the_helper(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "vms", "abcd1234"))
            open(os.path.join(d, "vms", "abcd1234", "disk.qcow2"), "wb").close()
            handle("define", ["abcd1234"], stdin=json.dumps(self._spec(lanIdentity=True)), run=self._run(log), data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            with open(os.path.join(d, "vms", "abcd1234", "domain.xml"), encoding="utf-8") as xml_file:
                xml = xml_file.read()
            self.assertIn("<interface type='ethernet'>", xml)
            self.assertIn("dev='mv-abcd1234'", xml)
            self.assertNotIn("backend type='passt'", xml)
            self.assertTrue(any(row[0] == "sudo" and "lan-macvtap-add" in row and "mv-abcd1234" in row for row in log))

    def test_define_without_lan_identity_keeps_passt(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "vms", "abcd1234"))
            open(os.path.join(d, "vms", "abcd1234", "disk.qcow2"), "wb").close()
            handle("define", ["abcd1234"], stdin=json.dumps(self._spec()), run=self._run(log), data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            with open(os.path.join(d, "vms", "abcd1234", "domain.xml"), encoding="utf-8") as xml_file:
                xml = xml_file.read()
            self.assertIn("<backend type='passt'/>", xml)
            self.assertNotIn("interface type='ethernet'", xml)
            self.assertFalse(any(row[0] == "sudo" for row in log))

    def test_define_with_lan_identity_on_wifi_is_refused(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "vms", "abcd1234"))
            open(os.path.join(d, "vms", "abcd1234", "disk.qcow2"), "wb").close()
            with self.assertRaises(HelperError) as err:
                handle("define", ["abcd1234"], stdin=json.dumps(self._spec(lanIdentity=True)), run=self._run(log, wireless=True), data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            self.assertIn("A wired connection is needed.", str(err.exception))

    def test_define_with_lan_identity_is_refused_when_only_sysfs_reports_wifi(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "vms", "abcd1234"))
            open(os.path.join(d, "vms", "abcd1234", "disk.qcow2"), "wb").close()
            with self.assertRaises(HelperError) as err:
                handle("define", ["abcd1234"], stdin=json.dumps(self._spec(lanIdentity=True)), run=self._run(log, sysfs_wireless=True), data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            self.assertIn("A wired connection is needed.", str(err.exception))

    def test_undefine_with_lan_identity_removes_the_macvtap(self):
        log = []
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "vms", "abcd1234"))
            open(os.path.join(d, "vms", "abcd1234", "disk.qcow2"), "wb").close()
            handle("define", ["abcd1234"], stdin=json.dumps(self._spec(lanIdentity=True)), run=self._run(log), data_dir=d, uid=1000, uname="x86_64", kvm_path=os.path.join(d, "no-kvm"))
            handle("undefine", ["abcd1234"], run=self._run(log), data_dir=d, uid=1000)
            self.assertTrue(any(row[0] == "sudo" and "lan-macvtap-del" in row and "mv-abcd1234" in row for row in log))

    def test_inspect_reports_guest_ipv4_when_the_agent_answers(self):
        log = []

        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "virsh" and "list" in args:
                return " Id   Name              State\n----------------------------------\n 1    omarchy-abcd1234   running\n"
            if cmd == "virsh" and "domifaddr" in args:
                return " Name       MAC address          Protocol     Address\n-------------------------------------------------------------------------------\n vnet0      52:54:00:11:22:33    ipv4         192.168.1.40/24\n lo         00:00:00:00:00:00    ipv4         127.0.0.1/8\n"
            if cmd == "qemu-img":
                return '{"virtualGb": 10, "usedGb": 1}\n'
            return ""

        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "vms", "abcd1234"))
            open(os.path.join(d, "vms", "abcd1234", "disk.qcow2"), "wb").close()
            body = json.loads(handle("inspect", ["abcd1234"], run=run, data_dir=d, uid=1000))
        self.assertEqual(body["state"], "running")
        self.assertEqual(body["guestIps"], ["192.168.1.40"])
        self.assertTrue(any(row[0] == "virsh" and "domifaddr" in row and "--source" in row and "agent" in row for row in log))

    def test_lan_helper_uses_systemd_run_when_no_new_privs_is_set(self):
        import vm_helper
        argv = vm_helper.helper_exec_argv(
            "sudo",
            ["-n", vm_helper.LAN_HELPER, "lan-macvtap-add", "enp5s0", "mv-abcd1234", "chris"],
            no_new_privs=True,
            systemd_run="/usr/bin/systemd-run",
        )
        self.assertEqual(argv[0], "/usr/bin/systemd-run")
        self.assertIn("--user", argv)
        self.assertIn("--pipe", argv)
        self.assertIn("--wait", argv)
        self.assertIn("--collect", argv)
        self.assertNotIn("--pty", argv)
        self.assertIn("KillMode=process", argv)
        self.assertEqual(argv[argv.index("--") + 1:], ["sudo", "-n", vm_helper.LAN_HELPER, "lan-macvtap-add", "enp5s0", "mv-abcd1234", "chris"])
        plain = vm_helper.helper_exec_argv(
            "sudo",
            ["-n", vm_helper.LAN_HELPER, "lan-macvtap-add", "enp5s0", "mv-abcd1234", "chris"],
            no_new_privs=False,
            systemd_run="/usr/bin/systemd-run",
        )
        self.assertEqual(plain, ["sudo", "-n", vm_helper.LAN_HELPER, "lan-macvtap-add", "enp5s0", "mv-abcd1234", "chris"])

if __name__ == "__main__":
    unittest.main()


class MacvtapMac(unittest.TestCase):
    # A macvtap delivers by destination MAC: one left from before a MAC change must get the new one.
    def _run(self, shown, log):
        def run(cmd, args, input=None):
            log.append([cmd, *args])
            if cmd == "ip" and args[:2] == ["link", "show"]:
                return shown
            if cmd == "ip" and args[:4] == ["-o", "route", "show", "default"]:
                return "default via 192.168.1.1 dev enp5s0\n"
            if cmd == "ip" and args[:2] == ["-j", "link"]:
                return json.dumps([{"ifname": "enp5s0", "link_type": "ether", "ifindex": 2}])
            if cmd == "ip" and args[:2] == ["-d", "link"]:
                return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
            if cmd in ("iw", "ls"):
                raise HelperError("not a wireless interface")
            return ""
        return run

    def test_existing_macvtap_with_the_vms_mac_is_reused(self):
        import vm_helper
        log = []
        shown = "9: mv-abcd1234@enp5s0: <UP>\n    link/ether 52:54:00:11:22:33 brd ff:ff:ff:ff:ff:ff\n"
        with unittest.mock.patch.object(vm_helper.socket, "gethostname", return_value="desk"):
            vm_helper.ensure_macvtap(self._run(shown, log), {"id": "abcd1234", "name": "web", "mac": "52:54:00:11:22:33"})
        self.assertFalse(any(c[0] == "sudo" for c in log))

    def test_existing_macvtap_with_an_old_mac_gets_the_new_one(self):
        import vm_helper
        log = []
        shown = "9: mv-abcd1234@enp5s0: <UP>\n    link/ether 52:54:00:aa:bb:cc brd ff:ff:ff:ff:ff:ff\n"
        with unittest.mock.patch.object(vm_helper.socket, "gethostname", return_value="desk"):
            vm_helper.ensure_macvtap(self._run(shown, log), {"id": "abcd1234", "name": "web", "mac": "52:54:00:11:22:33"})
        add = [c for c in log if c[0] == "sudo" and "lan-macvtap-add" in c]
        self.assertEqual(len(add), 1)
        self.assertEqual(add[0][-1], "52:54:00:11:22:33")
