import copy
import json
import os
import re
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

LSBLK = {
    "blockdevices": [
        {"name": "nvme0n1", "path": "/dev/nvme0n1", "type": "disk", "size": 512000000000, "children": [
            {"name": "nvme0n1p2", "path": "/dev/nvme0n1p2", "type": "part", "fstype": "btrfs", "uuid": "11111111-1111-1111-1111-111111111111", "mountpoints": ["/", "/home"]}
        ]},
        {"name": "sda", "path": "/dev/sda", "type": "disk", "size": 4000000000000, "rota": True, "serial": "WD-A", "children": []},
        {"name": "sdb", "path": "/dev/sdb", "type": "disk", "size": 4000000000000, "rota": True, "serial": "WD-B", "children": []},
        {"name": "sdc", "path": "/dev/sdc", "type": "disk", "size": 2000000000000, "model": "WDC  ", "serial": "WD123", "rota": True, "tran": "sata", "children": [
            {"name": "sdc1", "path": "/dev/sdc1", "type": "part", "fstype": "ntfs", "mountpoints": [None]}
        ]},
        {"name": "sdd", "path": "/dev/sdd", "type": "disk", "size": 500000000000, "rota": False, "serial": "SSD-1", "children": []},
        {"name": "sde", "path": "/dev/sde", "type": "disk", "size": 1000000000000, "rota": True, "serial": "WD-E", "children": [
            {"name": "sde1", "path": "/dev/sde1", "type": "part", "fstype": "btrfs", "uuid": "44444444-4444-4444-4444-444444444444", "label": "old", "mountpoints": [None]}
        ]},
        {"name": "loop0", "path": "/dev/loop0", "type": "disk", "size": 1000000, "children": []},
    ]
}

class Fake:
    def __init__(self, lsblk=None):
        self.log = []
        self.files = {"/etc/fstab": "UUID=1111 / btrfs defaults 0 0\n"}
        self.lsblk = lsblk if lsblk is not None else LSBLK

    def run(self, cmd, args):
        self.log.append([cmd, *args])
        if cmd == "lsblk":
            return json.dumps(self.lsblk)
        if cmd == "wipefs":
            return json.dumps({"signatures": []})
        if cmd == "blkid":
            return "33333333-3333-3333-3333-333333333333\n"
        if cmd == "zpool":
            raise Exception("zpool: not found")
        if cmd == "btrfs":
            if args[:2] == ["filesystem", "df"]:
                return "Data, RAID1: total=100, used=10\n"
            if args[:2] == ["device", "stats"]:
                return "[/dev/sda].write_io_errs  0\n[/dev/sdb].write_io_errs  0\n"
            if args[:2] == ["scrub", "status"]:
                return "Status: never\nError summary: no errors found\n"
            return ""
        return ""

def zfs_member_lsblk():
    tree = copy.deepcopy(LSBLK)
    sdb = next(d for d in tree["blockdevices"] if d["path"] == "/dev/sdb")
    sdb["children"] = [{
        "name": "sdb1",
        "path": "/dev/sdb1",
        "type": "part",
        "fstype": "zfs_member",
        "label": "tank",
        "uuid": "111",
        "mountpoints": [None],
    }]
    return tree

def run_with_zpool_list(fake, text):
    def run(cmd, args):
        if cmd == "zpool" and list(args)[:4] == ["list", "-H", "-o", "name"]:
            fake.log.append([cmd, *list(args)])
            return text
        if cmd == "zpool" and list(args)[:1] == ["get"] and "guid" in list(args):
            fake.log.append([cmd, *list(args)])
            return "111\n" if str(text).strip() else ""
        return fake.run(cmd, args)

    return run

class Helper(unittest.TestCase):
    def setUp(self):
        from helper import handle
        self.handle = handle
        self.fake = Fake()
        self.kw = dict(run=self.fake.run, user={"name": "chris", "uid": 1000, "home": "/home/chris"}, files=self.fake.files)

    def test_ping(self):
        self.assertEqual(self.handle("ping", [], **self.kw), "ok")

    def test_incus_allow_backups_sets_this_users_project(self):
        self.assertEqual(self.handle("incus-allow-backups", [], **self.kw), "ok")
        self.assertEqual(self.fake.log[-3:], [
            ["incus", "project", "set", "user-1000", "restricted.backups=allow"],
            ["incus", "project", "set", "user-1000", "restricted.snapshots=allow"],
            ["incus", "project", "set", "user-1000", "restricted.devices.proxy=allow"],
        ])

    def test_refuse_system_and_junk(self):
        with self.assertRaisesRegex(Exception, "holds the system"):
            self.handle("format", ["/dev/nvme0n1", "blank"], **self.kw)
        with self.assertRaisesRegex(Exception, "Not a drive"):
            self.handle("format", ["../../etc/passwd", "blank"], **self.kw)
        with self.assertRaisesRegex(Exception, "blank, ext4 or exfat"):
            self.handle("format", ["/dev/sdc", "ntfs"], **self.kw)
        self.assertFalse(any(x[0] == "wipefs" for x in self.fake.log))

    def test_format_refuses_disks_in_use_by_encryption_lvm_or_raid(self):
        from helper import HelperError
        busy = copy.deepcopy(LSBLK)
        busy["blockdevices"].append({"name": "sdf", "path": "/dev/sdf", "type": "disk", "size": 4000000000000, "children": [
            {"name": "sdf1", "path": "/dev/sdf1", "type": "part", "fstype": "crypto_LUKS", "mountpoints": [None], "children": [
                {"name": "luks-x", "path": "/dev/mapper/luks-x", "type": "crypt", "fstype": "ext4", "mountpoints": [None]}]}]})
        busy["blockdevices"].append({"name": "sdg", "path": "/dev/sdg", "type": "disk", "size": 4000000000000, "fstype": "linux_raid_member", "children": [
            {"name": "md0", "path": "/dev/md0", "type": "raid1", "mountpoints": [None]}]})
        fake = Fake(busy)
        kw = dict(self.kw, run=fake.run, files=fake.files)
        for dev in ("/dev/sdf", "/dev/sdg"):
            with self.assertRaisesRegex(HelperError, "encryption, LVM or RAID"):
                self.handle("format", [dev, "blank"], **kw)
        self.assertFalse(any(c[0] == "wipefs" and "-a" in c for c in fake.log))

    def test_format_blank_then_ext4(self):
        self.assertEqual(self.handle("format", ["/dev/sdc", "blank"], **self.kw), "ok")
        self.assertIn(["wipefs", "-a", "/dev/sdc"], self.fake.log)
        self.fake.log.clear()
        self.handle("format", ["/dev/sdc", "ext4"], **self.kw)
        self.assertTrue(any(x[0] == "mkfs.ext4" for x in self.fake.log))

    def test_disks_roles_and_skips_loop(self):
        out = json.loads(self.handle("disks", [], **self.kw))
        names = [d["name"] for d in out]
        self.assertNotIn("loop0", names)
        by = {d["name"]: d for d in out}
        self.assertEqual(by["nvme0n1"]["role"], "system")
        self.assertTrue(by["nvme0n1"]["mounted"])
        self.assertIn("/", by["nvme0n1"]["mounts"])
        self.assertEqual(by["sdc"]["role"], "data")
        self.assertFalse(by["sdc"]["mounted"])
        self.assertEqual(by["sdc"]["path"], "/dev/sdc")
        self.assertTrue(by["sdc"]["id"])
        self.assertEqual(by["sdc"]["model"], "WDC")
        self.assertEqual(by["sdc"]["kind"], "hdd")
        self.assertIn("mounted", by["sdc"])
        self.assertIn("health", by["sdc"])

    def test_pool_create_blank_only_writes_fstab(self):
        with self.assertRaisesRegex(Exception, "Pool names"):
            self.handle("pool-create", ["Bad Name", "single", "/dev/sda"], **self.kw)
        with self.assertRaisesRegex(Exception, "holds the system"):
            self.handle("pool-create", ["tank", "single", "/dev/nvme0n1"], **self.kw)
        with self.assertRaisesRegex(Exception, "isn’t blank"):
            self.handle("pool-create", ["tank", "single", "/dev/sdc"], **self.kw)
        self.assertFalse(any(x[0] == "mkfs.btrfs" for x in self.fake.log))
        out = json.loads(self.handle("pool-create", ["tank", "raid1", "/dev/sda", "/dev/sdb"], **self.kw))
        self.assertEqual(out["mountpoint"], "/home/chris/Pools/tank")
        self.assertTrue(any(x[0] == "mkfs.btrfs" and "raid1" in x and "/dev/sda" in x for x in self.fake.log))
        self.assertIn("# omarchy-connector pool tank", self.fake.files["/etc/fstab"])
        self.assertIn("/home/chris/Pools/tank", self.fake.files["/etc/fstab"])
        self.assertTrue(any(x[0] == "mount" and "/home/chris/Pools/tank" in x for x in self.fake.log))

    def test_sleep_hdd_writes_udev_and_refuses_system(self):
        with self.assertRaisesRegex(Exception, "holds the system"):
            self.handle("sleep", ["/dev/nvme0n1", "20"], **self.kw)
        with self.assertRaisesRegex(Exception, "Only spinning"):
            self.handle("sleep", ["/dev/sdd", "20"], **self.kw)
        with self.assertRaisesRegex(Exception, "0, 10, 20"):
            self.handle("sleep", ["/dev/sda", "15"], **self.kw)
        self.assertEqual(self.handle("sleep", ["/dev/sda", "20"], **self.kw), "ok")
        self.assertIn(["hdparm", "-S", "240", "/dev/sda"], self.fake.log)
        udev = self.fake.files["/etc/udev/rules.d/69-omarchy-connector-sleep.rules"]
        self.assertIn('ENV{ID_SERIAL_SHORT}=="WD-A"', udev)
        self.assertIn("hdparm -S 240", udev)
        disks = json.loads(self.handle("disks", [], **self.kw))
        by = {d["name"]: d for d in disks}
        self.assertEqual(by["sda"]["sleepMinutes"], 20)

    def test_zfs_available_is_no_when_zpool_missing(self):
        self.assertEqual(self.handle("zfs-available", [], **self.kw), "no")

    def test_pools_and_importable_match_host_shape(self):
        self.handle("pool-create", ["tank", "raid1", "/dev/sda", "/dev/sdb"], **self.kw)
        pools = json.loads(self.handle("pools", [], **self.kw))
        self.assertEqual(len(pools), 1)
        p = pools[0]
        self.assertEqual(p["kind"], "btrfs")
        self.assertEqual(p["name"], "tank")
        self.assertEqual(p["uuid"], "33333333-3333-3333-3333-333333333333")
        self.assertEqual(p["mountpoint"], "/home/chris/Pools/tank")
        self.assertEqual(p["folder"], "/Home/Pools/tank")
        found = json.loads(self.handle("importable", [], **self.kw))
        self.assertTrue(any(i["kind"] == "btrfs" and i["uuid"] == "44444444-4444-4444-4444-444444444444" for i in found))

    def test_mount_refuses_system_pool_blank_mounted_and_junk(self):
        with self.assertRaisesRegex(Exception, "holds the system"):
            self.handle("mount", ["/dev/nvme0n1"], **self.kw)
        self.fake.files["/etc/fstab"] = "UUID=44444444-4444-4444-4444-444444444444 /home/chris/Pools/old btrfs d 0 0 # omarchy-connector pool old\n"
        with self.assertRaisesRegex(Exception, "is in a pool"):
            self.handle("mount", ["/dev/sde"], **self.kw)
        with self.assertRaisesRegex(Exception, "Nothing to mount"):
            self.handle("mount", ["/dev/sdb"], **self.kw)
        with self.assertRaisesRegex(Exception, "Not a drive"):
            self.handle("mount", ["/etc/passwd"], **self.kw)
        mounted = copy.deepcopy(LSBLK)
        mounted["blockdevices"][3]["children"][0]["mountpoints"] = ["/run/media/chris/WINDOWS"]
        fake = Fake(mounted)
        kw = dict(run=fake.run, user=self.kw["user"], files=fake.files)
        with self.assertRaisesRegex(Exception, "already mounted"):
            self.handle("mount", ["/dev/sdc"], **kw)
        self.assertFalse(any(x[0] == "mount" for x in fake.log))

    def test_mount_ntfs_and_btrfs_at_run_media(self):
        self.assertEqual(self.handle("mount", ["/dev/sdc"], **self.kw), "ok")
        self.assertIn(["mount", "-o", "nosuid,nodev,uid=1000,gid=1000", "/dev/sdc1", "/run/media/chris/sdc1"], self.fake.log)
        self.fake.log.clear()
        self.assertEqual(self.handle("mount", ["/dev/sde"], **self.kw), "ok")
        self.assertIn(["mount", "-o", "nosuid,nodev", "/dev/sde1", "/run/media/chris/old"], self.fake.log)

    def test_mount_fat_chown_after_mount_is_skipped(self):
        mounted = set()
        chowns = []

        def run(cmd, args):
            if cmd == "mount":
                mounted.add(args[-1])
            return self.fake.run(cmd, args)

        def chown(path, uid, gid):
            if path in mounted:
                raise OSError(1, "Operation not permitted")
            chowns.append((path, uid, gid))

        kw = dict(self.kw, run=run, chown=chown)
        self.assertEqual(self.handle("mount", ["/dev/sdc"], **kw), "ok")
        self.assertIn(("/run/media/chris/sdc1", 1000, 1000), chowns)
        self.assertIn(("/run/media/chris", 1000, 1000), chowns)

    def test_mount_skips_luks_and_swap(self):
        lsblk = copy.deepcopy(LSBLK)
        lsblk["blockdevices"].append({
            "name": "sdf", "path": "/dev/sdf", "type": "disk", "size": 1000000000, "children": [
                {"name": "sdf1", "path": "/dev/sdf1", "type": "part", "fstype": "crypto_LUKS", "mountpoints": [None]},
                {"name": "sdf2", "path": "/dev/sdf2", "type": "part", "fstype": "swap", "mountpoints": [None]},
                {"name": "sdf3", "path": "/dev/sdf3", "type": "part", "fstype": "LVM2_member", "mountpoints": [None]},
            ]
        })
        fake = Fake(lsblk)
        kw = dict(run=fake.run, user=self.kw["user"], files=fake.files)
        with self.assertRaisesRegex(Exception, "Nothing to mount"):
            self.handle("mount", ["/dev/sdf"], **kw)
        self.assertFalse(any(x[0] == "mount" for x in fake.log))

    def test_mount_sanitizes_label(self):
        lsblk = copy.deepcopy(LSBLK)
        lsblk["blockdevices"].append({
            "name": "sdg", "path": "/dev/sdg", "type": "disk", "size": 1000000000, "fstype": "ext4",
            "uuid": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "label": "My Disk / 2", "mountpoints": [None], "children": [],
        })
        fake = Fake(lsblk)
        kw = dict(run=fake.run, user=self.kw["user"], files=fake.files)
        self.assertEqual(self.handle("mount", ["/dev/sdg"], **kw), "ok")
        self.assertIn(["mount", "-o", "nosuid,nodev", "/dev/sdg", "/run/media/chris/My_Disk_2"], fake.log)

    def test_pmem_info_comes_from_ndctl_and_pmem_drives_mount_with_dax(self):
        pmem = {"name": "pmem0", "path": "/dev/pmem0", "type": "disk", "size": 267409948672, "rota": False, "fstype": "ext4",
                "uuid": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "mountpoints": [None], "children": []}
        lsblk = copy.deepcopy(LSBLK)
        lsblk["blockdevices"].append(pmem)
        fake = Fake(lsblk)

        def run(cmd, args):
            if cmd == "ndctl":
                return json.dumps({"dimms": [{"dev": "nmem0", "id": "8089-a2-2214-00005529"}], "regions": []})
            return fake.run(cmd, args)

        kw = dict(run=run, user=self.kw["user"], files=fake.files)
        self.assertIn("8089-a2-2214-00005529", self.handle("pmem-info", [], **kw))
        disks = {d["name"]: d for d in json.loads(self.handle("disks", [], **kw))}
        self.assertEqual(disks["pmem0"]["kind"], "pmem")
        self.assertEqual(self.handle("mount", ["/dev/pmem0"], **kw), "ok")
        self.assertIn(["mount", "-o", "nosuid,nodev,dax", "/dev/pmem0", "/run/media/chris/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"], fake.log)
        self.handle("smart", ["/dev/pmem0"], **kw)
        self.assertIn(["smartctl", "-d", "intellipm", "-j", "-a", "/dev/pmem0"], fake.log)

    def test_names_and_ids_with_a_trailing_newline_are_refused(self):
        with self.assertRaisesRegex(Exception, "Pool names"):
            self.handle("pool-create", ["tank\n", "single", "/dev/sda"], **self.kw)
        self.assertEqual(self.fake.files["/etc/fstab"], "UUID=1111 / btrfs defaults 0 0\n")
        with self.assertRaisesRegex(Exception, "Pool names"):
            self.handle("pool-import", ["old\n", "44444444-4444-4444-4444-444444444444"], **self.kw)
        with self.assertRaisesRegex(Exception, "Choose a filesystem"):
            self.handle("pool-import", ["old", "44444444-4444-4444-4444-444444444444\n"], **self.kw)
        with self.assertRaisesRegex(Exception, "Not a drive"):
            self.handle("smart", ["/dev/sda\n"], **self.kw)
        lsblk = copy.deepcopy(LSBLK)
        next(d for d in lsblk["blockdevices"] if d["path"] == "/dev/sda")["serial"] = "WD-A\n"
        fake = Fake(lsblk)
        kw = dict(run=fake.run, user=self.kw["user"], files=fake.files)
        with self.assertRaisesRegex(Exception, "serial number"):
            self.handle("sleep", ["/dev/sda", "10"], **kw)
        self.assertFalse(any(x[0] == "hdparm" for x in fake.log))

    def test_pool_add_forget_and_scrub(self):
        self.handle("pool-create", ["tank", "single", "/dev/sda"], **self.kw)
        self.assertEqual(self.handle("pool-add", ["tank", "/dev/sdb"], **self.kw), "ok")
        self.assertTrue(any(x[:3] == ["btrfs", "device", "add"] and "/dev/sdb" in x for x in self.fake.log))
        self.assertEqual(self.handle("pool-scrub", ["tank"], **self.kw), "ok")
        self.assertTrue(any(x[:3] == ["btrfs", "scrub", "start"] for x in self.fake.log))
        self.assertEqual(self.handle("pool-forget", ["tank"], **self.kw), "ok")
        self.assertNotIn("# omarchy-connector pool tank", self.fake.files["/etc/fstab"])

    def test_format_and_umount_refuse_imported_zfs_pool(self):
        fake = Fake(zfs_member_lsblk())
        kw = dict(run=run_with_zpool_list(fake, "tank\n"), user=self.kw["user"], files=fake.files)
        with self.assertRaisesRegex(Exception, r"/dev/sdb is in a pool"):
            self.handle("format", ["/dev/sdb", "blank"], **kw)
        with self.assertRaisesRegex(Exception, r"/dev/sdb is in a pool"):
            self.handle("umount", ["/dev/sdb"], **kw)
        self.assertFalse(any(c[0] == "wipefs" and "-a" in c for c in fake.log))

    def test_format_allows_zfs_member_when_pool_not_imported(self):
        tree = zfs_member_lsblk()
        missing = Fake(tree)
        kw = dict(run=missing.run, user=self.kw["user"], files=missing.files)
        self.assertEqual(self.handle("format", ["/dev/sdb", "blank"], **kw), "ok")
        self.assertIn(["wipefs", "-a", "/dev/sdb"], missing.log)
        empty = Fake(tree)
        kw = dict(run=run_with_zpool_list(empty, ""), user=self.kw["user"], files=empty.files)
        self.assertEqual(self.handle("format", ["/dev/sdb", "blank"], **kw), "ok")
        self.assertIn(["wipefs", "-a", "/dev/sdb"], empty.log)

    def test_mmcblk_whole_disks_allowed_and_boot_rpmb_hidden(self):
        from helper import HelperError
        lsblk = {
            "blockdevices": [
                {
                    "name": "mmcblk0", "path": "/dev/mmcblk0", "type": "disk", "size": 62534975488, "rota": False, "tran": "mmc", "serial": "SD1",
                    "children": [{"name": "mmcblk0p1", "path": "/dev/mmcblk0p1", "type": "part", "fstype": "exfat", "label": "SDCARD", "mountpoints": [None]}],
                },
                {"name": "mmcblk0boot0", "path": "/dev/mmcblk0boot0", "type": "disk", "size": 4194304, "rota": False, "mountpoints": [None]},
                {"name": "mmcblk0boot1", "path": "/dev/mmcblk0boot1", "type": "disk", "size": 4194304, "rota": False, "mountpoints": [None]},
                {"name": "mmcblk0rpmb", "path": "/dev/mmcblk0rpmb", "type": "disk", "size": 4194304, "rota": False, "mountpoints": [None]},
            ]
        }
        mounted = [False]
        log = []

        def run(cmd, args):
            log.append([cmd, *args])
            if cmd == "lsblk":
                data = copy.deepcopy(lsblk)
                if mounted[0]:
                    data["blockdevices"][0]["children"][0]["mountpoints"] = ["/run/media/chris/SDCARD"]
                return json.dumps(data)
            if cmd == "wipefs":
                return json.dumps({"signatures": []})
            if cmd == "zpool":
                raise HelperError("zpool: not found")
            if cmd == "smartctl":
                return json.dumps({"smart_status": {"passed": True}})
            return ""

        kw = dict(run=run, user=self.kw["user"], files={})
        disks = json.loads(self.handle("disks", [], **kw))
        self.assertEqual([(d["name"], d["role"]) for d in disks], [("mmcblk0", "data")])
        for bad in ("/dev/mmcblk0p1", "/dev/mmcblk0boot0", "/dev/mmcblk0rpmb"):
            with self.assertRaisesRegex(HelperError, "Not a drive"):
                self.handle("mount", [bad], **kw)
            with self.assertRaisesRegex(HelperError, "Not a drive"):
                self.handle("format", [bad, "blank"], **kw)
        self.assertEqual(self.handle("mount", ["/dev/mmcblk0"], **kw), "ok")
        self.assertIn(["mount", "-o", "nosuid,nodev,uid=1000,gid=1000", "/dev/mmcblk0p1", "/run/media/chris/SDCARD"], log)
        mounted[0] = True
        self.assertEqual(self.handle("umount", ["/dev/mmcblk0"], **kw), "ok")
        self.assertIn(["umount", "/run/media/chris/SDCARD"], log)
        mounted[0] = False
        self.assertEqual(self.handle("format", ["/dev/mmcblk0", "blank"], **kw), "ok")
        self.assertIn(["wipefs", "-a", "/dev/mmcblk0"], log)

    def test_failed_pool_mount_rolls_back_fstab_and_forget_handles_unmounted(self):
        from helper import HelperError
        fail_mount = [True]

        def run(cmd, args):
            if cmd == "mount" and fail_mount[0]:
                raise HelperError("mount: wrong fs type, bad option, bad superblock")
            if cmd == "umount":
                raise HelperError("umount: /home/chris/Pools/old: not mounted.")
            return self.fake.run(cmd, args)

        kw = dict(self.kw, run=run)
        with self.assertRaisesRegex(HelperError, "wrong fs type"):
            self.handle("pool-import", ["old", "44444444-4444-4444-4444-444444444444"], **kw)
        self.assertEqual(self.fake.files["/etc/fstab"], "UUID=1111 / btrfs defaults 0 0\n")

        fail_mount[0] = False
        self.assertEqual(self.handle("pool-import", ["old", "44444444-4444-4444-4444-444444444444"], **kw), "ok")
        self.assertIn("# omarchy-connector pool old", self.fake.files["/etc/fstab"])
        self.assertEqual(self.handle("pool-forget", ["old"], **kw), "ok")
        self.assertNotIn("# omarchy-connector pool old", self.fake.files["/etc/fstab"])

        fail_mount[0] = True
        with self.assertRaisesRegex(HelperError, "wrong fs type"):
            self.handle("pool-create", ["tank", "single", "/dev/sda"], **kw)
        self.assertEqual(self.fake.files["/etc/fstab"], "UUID=1111 / btrfs defaults 0 0\n")

    def test_zfs_export_keeps_bind_mount_and_fstab_when_export_fails(self):
        from helper import HelperError
        fstab_before = "UUID=1 / ext4 defaults 0 0\n/tank /home/chris/Pools/tank none bind,nosuid,nodev,nofail,x-systemd.requires=zfs-mount.service 0 0 # omarchy-connector zfs tank\n"
        files = {"/etc/fstab": fstab_before}
        log = []
        mode = ["busy-export"]

        def run(cmd, args):
            log.append([cmd, *args])
            if cmd == "zpool" and args[:1] == ["list"]:
                return "tank\n"
            if cmd == "umount" and mode[0] == "busy-umount":
                raise HelperError("umount: /home/chris/Pools/tank: target is busy.")
            if cmd == "umount" and mode[0] == "not-mounted":
                raise HelperError("umount: /home/chris/Pools/tank: not mounted.")
            if cmd == "zpool" and args[:1] == ["export"] and mode[0] == "busy-export":
                raise HelperError("zpool: pool is busy")
            return ""

        kw = dict(run=run, user=self.kw["user"], files=files)
        with self.assertRaisesRegex(HelperError, "in use"):
            self.handle("zfs-export", ["tank"], **kw)
        self.assertEqual(files["/etc/fstab"], fstab_before)
        self.assertFalse(any(c[0] == "umount" for c in log))
        self.assertFalse(any(c[0] == "mount" for c in log))
        self.assertIn(["zpool", "export", "tank"], log)

        log.clear()
        mode[0] = "busy-umount"
        with self.assertRaisesRegex(HelperError, "in use"):
            self.handle("zfs-export", ["tank"], **kw)
        self.assertEqual(files["/etc/fstab"], fstab_before)
        export_idx = log.index(["zpool", "export", "tank"])
        umount_idx = next(i for i, c in enumerate(log) if c[0] == "umount" and c[-1] == "/home/chris/Pools/tank")
        self.assertLess(export_idx, umount_idx)

        for success_mode in ("ok", "not-mounted"):
            files["/etc/fstab"] = fstab_before
            log.clear()
            mode[0] = success_mode
            self.assertEqual(self.handle("zfs-export", ["tank"], **kw), "ok")
            self.assertEqual(files["/etc/fstab"], "UUID=1 / ext4 defaults 0 0\n")
            export_idx = log.index(["zpool", "export", "tank"])
            umount_idx = next(i for i, c in enumerate(log) if c[0] == "umount")
            self.assertLess(export_idx, umount_idx)
            self.assertIn(["systemctl", "daemon-reload"], log)

    def test_zfs_long_pool_names_work_across_import_scrub_and_export(self):
        from helper import HelperError
        imported = set()
        files = {"/etc/fstab": ""}

        def run(cmd, args):
            if cmd == "zpool" and args[:1] == ["list"]:
                return "\n".join(sorted(imported)) + ("\n" if imported else "")
            if cmd == "zfs" and args[:1] == ["list"]:
                return "%s\t/pools/%s\ton\n" % (args[-1], args[-1])
            return ""

        kw = dict(run=run, user=self.kw["user"], files=files)
        for name in ("backup-archive-2019-photos-and-videos", "a" * 64):
            imported.clear()
            self.assertEqual(self.handle("zfs-import", [name], **kw), "ok")
            imported.add(name)
            self.assertEqual(self.handle("zfs-scrub", [name], **kw), "ok")
            self.assertEqual(self.handle("zfs-export", [name], **kw), "ok")
        too_long = "a" * 65
        imported.add(too_long)
        for verb in ("zfs-import", "zfs-scrub", "zfs-export"):
            with self.assertRaisesRegex(HelperError, "Bad pool name"):
                self.handle(verb, [too_long], **kw)

    def test_zfs_import_uses_rbind_and_export_uses_recursive_umount(self):
        imported = set()
        files = {"/etc/fstab": ""}
        log = []

        def run(cmd, args):
            log.append([cmd, *args])
            if cmd == "zpool" and args[:1] == ["list"]:
                return "\n".join(sorted(imported)) + ("\n" if imported else "")
            if cmd == "zfs" and args[:1] == ["list"]:
                return "tank\t/tank\ton\ntank/media\t/tank/media\ton\n"
            return ""

        kw = dict(run=run, user=self.kw["user"], files=files)
        self.assertEqual(self.handle("zfs-import", ["tank"], **kw), "ok")
        self.assertRegex(files["/etc/fstab"], r"^/tank /home/chris/Pools/tank none rbind,nosuid,nodev,nofail,x-systemd\.requires=zfs-mount\.service 0 0 # omarchy-connector zfs tank\n$")
        self.assertIn(["mount", "/home/chris/Pools/tank"], log)

        imported.add("tank")
        log.clear()
        self.assertEqual(self.handle("zfs-export", ["tank"], **kw), "ok")
        self.assertIn(["umount", "-R", "/home/chris/Pools/tank"], log)

    def test_smart_uses_standby_flag_and_disks_caches_and_preserves_reading(self):
        lsblk = {
            "blockdevices": [
                {"name": "sda", "path": "/dev/sda", "type": "disk", "size": 4000000000000, "rota": True, "serial": "WD-A", "children": []},
                {"name": "sdb", "path": "/dev/sdb", "type": "disk", "size": 4000000000000, "rota": True, "serial": "WD-B", "children": []},
            ]
        }
        clock = [1000000.0]
        sda_standby = [False]
        smart_log = []
        standby_json = json.dumps({"smartctl": {"exit_status": 2, "messages": [{"string": "Device is in STANDBY mode, exit(2)"}]}})

        def run(cmd, args):
            if cmd == "lsblk":
                return json.dumps(lsblk)
            if cmd == "smartctl":
                smart_log.append([cmd, *args])
                if args[-1] == "/dev/sda" and not sda_standby[0]:
                    return json.dumps({"smart_status": {"passed": True}, "temperature": {"current": 34}, "power_on_time": {"hours": 9000}})
                return standby_json
            return ""

        files = {}
        kw = dict(run=run, user=self.kw["user"], files=files, now=lambda: clock[0])

        res = json.loads(self.handle("smart", ["/dev/sda"], **kw))
        self.assertTrue(res["smart_status"]["passed"])
        self.assertEqual(smart_log[-1], ["smartctl", "-n", "standby", "-j", "-a", "/dev/sda"])
        smart_log.clear()

        disks = {d["name"]: d for d in json.loads(self.handle("disks", [], **kw))}
        self.assertEqual(disks["sda"]["health"]["temperature"], 34)
        self.assertIsNone(disks["sdb"]["health"])
        self.assertEqual(len(smart_log), 2)
        self.assertTrue(all(c[:3] == ["smartctl", "-n", "standby"] for c in smart_log))

        clock[0] += 30
        smart_log.clear()
        disks = {d["name"]: d for d in json.loads(self.handle("disks", [], **kw))}
        self.assertEqual(disks["sda"]["health"]["temperature"], 34)
        self.assertEqual(smart_log, [])

        clock[0] += 660
        sda_standby[0] = True
        disks = {d["name"]: d for d in json.loads(self.handle("disks", [], **kw))}
        self.assertEqual(disks["sda"]["health"]["temperature"], 34)
        self.assertTrue(disks["sda"]["health"]["passed"])
        self.assertIsNone(disks["sdb"]["health"])
        self.assertEqual(len(smart_log), 2)

        clock[0] += 30
        smart_log.clear()
        self.handle("disks", [], **kw)
        self.assertEqual(smart_log, [])

    def test_disks_marks_zfs_drive_as_pool_only_when_imported(self):
        from helper import HelperError
        lsblk = {
            "blockdevices": [
                {
                    "name": "sdb", "path": "/dev/sdb", "type": "disk", "size": 4000787030016, "rota": True, "tran": "sata",
                    "model": "WDC WD40EFRX", "serial": "WD-1", "mountpoints": [None],
                    "children": [{"name": "sdb1", "path": "/dev/sdb1", "type": "part", "size": 4000777252864, "fstype": "zfs_member", "label": "tank", "uuid": "123456", "mountpoints": [None]}],
                }
            ]
        }
        zpool_out = [None]

        def run(cmd, args):
            if cmd == "lsblk":
                return json.dumps(lsblk)
            if cmd == "zpool" and args[:1] == ["list"]:
                if zpool_out[0] is None:
                    raise HelperError("no zpool")
                return zpool_out[0]
            if cmd == "zpool" and args[:1] == ["get"]:
                return "123456\n" if zpool_out[0] and "tank" in zpool_out[0] else ""
            return ""

        kw = dict(run=run, user=self.kw["user"], files={})
        for not_imported in (None, ""):
            zpool_out[0] = not_imported
            d = json.loads(self.handle("disks", [], **kw))[0]
            self.assertEqual(d["role"], "data")
            self.assertIsNone(d["pool"])
            self.assertEqual(d["zfs"], {"pool": "tank"})

        zpool_out[0] = "tank\n"
        d = json.loads(self.handle("disks", [], **kw))[0]
        self.assertEqual(d["role"], "pool")
        self.assertEqual(d["pool"], "tank")
        self.assertIsNone(d["zfs"])

    def test_zfs_status_ignores_logs_cache_spares_special_and_dedup(self):
        status_with_aux = """  pool: tank
 state: ONLINE
  scan: scrub repaired 0B in 00:10:00 with 0 errors on Sun Nov  1 00:24:02 2026
config:

\tNAME                                          STATE     READ WRITE CKSUM
\ttank                                          ONLINE       0     0     0
\t  raidz1-0                                    ONLINE       0     0     0
\t    /dev/disk/by-id/ata-A-part1               ONLINE       0     0     0
\t    /dev/disk/by-id/ata-B-part1               ONLINE       0     0     0
\t    /dev/disk/by-id/ata-C-part1               ONLINE       0     0     0
\tlogs
\t  mirror-1                                    ONLINE       0     0     0
\t    /dev/disk/by-id/nvme-L1-part1             ONLINE       0     0     0
\t    /dev/disk/by-id/nvme-L2-part1             ONLINE       0     0     0
\tspecial
\t  mirror-2                                    ONLINE       0     0     0
\t    /dev/disk/by-id/nvme-S1-part1             ONLINE       0     0     0
\t    /dev/disk/by-id/nvme-S2-part1             ONLINE       0     0     0
\tdedup
\t  mirror-3                                    ONLINE       0     0     0
\t    /dev/disk/by-id/nvme-D1-part1             ONLINE       0     0     0
\t    /dev/disk/by-id/nvme-D2-part1             ONLINE       0     0     0
\tcache
\t  /dev/disk/by-id/nvme-C1-part1               ONLINE       0     0     0
\tspares
\t  /dev/disk/by-id/ata-SPARE-part1             AVAIL

errors: No known data errors
"""
        mixed_data = """  pool: mix
 state: ONLINE
config:

\tNAME                                STATE     READ WRITE CKSUM
\tmix                                 ONLINE       0     0     0
\t  raidz1-0                          ONLINE       0     0     0
\t    /dev/disk/by-id/ata-1           ONLINE       0     0     0
\t    /dev/disk/by-id/ata-2           ONLINE       0     0     0
\t    /dev/disk/by-id/ata-3           ONLINE       0     0     0
\t  mirror-1                          ONLINE       0     0     0
\t    /dev/disk/by-id/ata-4           ONLINE       0     0     0
\t    /dev/disk/by-id/ata-5           ONLINE       0     0     0

errors: No known data errors
"""

        def run(cmd, args):
            if cmd == "zpool" and args[:1] == ["list"]:
                return "tank\t8000\t1000\t7000\tONLINE\nmix\t9000\t1000\t8000\tONLINE\n"
            if cmd == "zpool" and args[:1] == ["status"]:
                return mixed_data if args[-1] == "mix" else status_with_aux
            if cmd == "zfs":
                return "/tank\n"
            return ""

        pools = {p["name"]: p for p in json.loads(self.handle("zfs-pools", [], run=run, user=self.kw["user"], files={}))}
        self.assertEqual(pools["tank"]["layout"], "raidz1")
        self.assertEqual(
            [d["path"] for d in pools["tank"]["devices"]],
            ["/dev/disk/by-id/ata-A-part1", "/dev/disk/by-id/ata-B-part1", "/dev/disk/by-id/ata-C-part1"],
        )
        self.assertEqual(pools["mix"]["layout"], "mirror+raidz1")
        self.assertEqual(len(pools["mix"]["devices"]), 5)

    def test_zfs_pools_report_usable_dataset_space(self):
        def run(cmd, args):
            if cmd == "lsblk":
                return json.dumps({"blockdevices": []})
            if cmd == "zpool":
                if args[:1] == ["version"]:
                    return "zfs-2.2.0\n"
                if args[:1] == ["list"]:
                    return "tank\t12000000000000\t4000000000000\t8000000000000\tONLINE\nfallback\t6000\t1000\t5000\tONLINE\n"
                return ""
            if cmd == "zfs":
                if args[:1] == ["get"]:
                    return "/home/chris/Pools/%s\n" % args[-1]
                if args[:1] == ["list"] and args[-1] == "tank":
                    return "2500000000000\t5500000000000\n"
                if args[:1] == ["list"] and args[-1] == "fallback":
                    return "-\t-\n"
            return ""

        kw = dict(run=run, user=self.kw["user"], files={})
        zpools = {p["name"]: p for p in json.loads(self.handle("zfs-pools", [], **kw))}
        self.assertEqual(zpools["tank"]["used"], 2500000000000)
        self.assertEqual(zpools["tank"]["free"], 5500000000000)
        self.assertEqual(zpools["tank"]["size"], 8000000000000)
        self.assertEqual(zpools["fallback"]["used"], 1000)
        self.assertEqual(zpools["fallback"]["free"], 5000)
        self.assertEqual(zpools["fallback"]["size"], 6000)

        pools = {p["name"]: p for p in json.loads(self.handle("pools", [], **kw))}
        self.assertEqual(pools["tank"]["size"], 8000000000000)
        self.assertEqual(pools["tank"]["free"], 5500000000000)

    def test_system_mounts_include_subpaths_opt_srv_nix_and_owner_home(self):
        from helper import HelperError
        sys_paths = ["/var/lib/docker", "/var/log", "/usr/local", "/opt", "/srv", "/nix", "/home/chris"]
        data_paths = ["/run/media/chris/stick", "/varnish", "/home/chris/extra"]
        all_paths = sys_paths + data_paths
        devs = [
            {
                "name": "sd%s" % chr(97 + i), "path": "/dev/sd%s" % chr(97 + i), "type": "disk", "size": 1000000000000, "rota": True,
                "children": [{"name": "sd%s1" % chr(97 + i), "path": "/dev/sd%s1" % chr(97 + i), "type": "part", "fstype": "ext4", "mountpoints": [mp]}],
            }
            for i, mp in enumerate(all_paths)
        ]

        def run(cmd, args):
            if cmd == "lsblk":
                return json.dumps({"blockdevices": devs})
            return ""

        kw = dict(run=run, user=self.kw["user"], files={})
        by_mount = {d["mounts"][0]: d["role"] for d in json.loads(self.handle("disks", [], **kw))}
        for mp in sys_paths:
            self.assertEqual(by_mount[mp], "system", mp)
        for mp in data_paths:
            self.assertEqual(by_mount[mp], "data", mp)

        for i in (0, 3, 4, 5, 6):
            dev = devs[i]["path"]
            for verb, extra in (("umount", []), ("format", ["blank"]), ("sleep", ["20"])):
                with self.assertRaisesRegex(HelperError, "holds the system"):
                    self.handle(verb, [dev, *extra], **kw)
            with self.assertRaisesRegex(HelperError, "holds the system"):
                self.handle("pool-create", ["tank", "single", dev], **kw)

        for i in range(len(sys_paths), len(all_paths)):
            dev = devs[i]["path"]
            with self.assertRaisesRegex(HelperError, "is in use"):
                self.handle("format", [dev, "blank"], **kw)

    def test_format_checks_mkfs_before_wipefs(self):
        import helper as h
        from helper import HelperError

        orig = h.shutil.which
        seen = []

        def which(cmd, path=None):
            seen.append((cmd, path))
            if cmd in ("mkfs.exfat", "mkfs.ext4"):
                return None
            return orig(cmd, path=path)

        h.shutil.which = which
        try:
            for kind, prog, pattern in (
                ("exfat", "mkfs.exfat", r"exFAT tools aren't installed on this computer \(exfatprogs\)"),
                ("ext4", "mkfs.ext4", r"mkfs\.ext4 isn't installed on this computer"),
            ):
                fake = Fake()

                def run(cmd, args, prog=prog, fake=fake):
                    if cmd == prog:
                        raise FileNotFoundError(prog)
                    return fake.run(cmd, args)

                kw = dict(run=run, user=self.kw["user"], files=fake.files)
                with self.assertRaisesRegex(HelperError, pattern):
                    self.handle("format", ["/dev/sdb", kind], **kw)
                with self.assertRaisesRegex(HelperError, prog.replace(".", r"\.")):
                    self.handle("format", ["/dev/sdb", kind], **kw)
                self.assertFalse(any(c[0] == "wipefs" and "-a" in c for c in fake.log))
                self.assertTrue(any(c == prog and p and "/usr/bin" in p for c, p in seen))
        finally:
            h.shutil.which = orig

    def test_mount_second_drive_with_same_label_gets_a_free_name(self):
        lsblk = {
            "blockdevices": [
                {"name": "sda", "path": "/dev/sda", "type": "disk", "size": 1000, "children": [
                    {"name": "sda1", "path": "/dev/sda1", "type": "part", "fstype": "vfat", "label": "USB", "mountpoints": ["/run/media/me/USB"]}
                ]},
                {"name": "sdb", "path": "/dev/sdb", "type": "disk", "size": 1000, "children": [
                    {"name": "sdb1", "path": "/dev/sdb1", "type": "part", "fstype": "vfat", "label": "USB", "mountpoints": [None]}
                ]},
            ]
        }
        fake = Fake(lsblk)
        user = {"name": "me", "uid": 1000, "gid": 1000, "home": "/home/me"}
        kw = dict(run=fake.run, user=user, files=fake.files)
        self.assertEqual(self.handle("mount", ["/dev/sdb"], **kw), "ok")
        self.assertIn(["mount", "-o", "nosuid,nodev,uid=1000,gid=1000", "/dev/sdb1", "/run/media/me/USB-2"], fake.log)
        self.assertFalse(any(c[0] == "mount" and c[-1] == "/run/media/me/USB" for c in fake.log))

    def test_umount_deepest_mountpoint_first(self):
        from helper import HelperError

        lsblk = {
            "blockdevices": [
                {"name": "sdb", "path": "/dev/sdb", "type": "disk", "size": 1000, "children": [
                    {"name": "sdb1", "path": "/dev/sdb1", "type": "part", "fstype": "btrfs", "mountpoints": ["/media/me/data", "/media/me/data/photos"]}
                ]}
            ]
        }
        mounted = {"/media/me/data", "/media/me/data/photos"}
        log = []

        def run(cmd, args):
            log.append([cmd, *args])
            if cmd == "lsblk":
                return json.dumps(lsblk)
            if cmd == "zpool":
                raise HelperError("zpool: not found")
            if cmd == "umount":
                target = args[-1]
                if any(m != target and m.startswith(target + "/") for m in mounted):
                    raise HelperError("umount: %s: target is busy." % target)
                mounted.discard(target)
                return ""
            return ""

        kw = dict(run=run, user={"name": "me", "uid": 1000, "gid": 1000, "home": "/home/me"}, files={})
        self.assertEqual(self.handle("umount", ["/dev/sdb"], **kw), "ok")
        self.assertEqual([c[-1] for c in log if c[0] == "umount"], ["/media/me/data/photos", "/media/me/data"])

    def test_zfs_status_counts_unit_suffixes(self):
        status = """  pool: p
 state: ONLINE
  scan: scrub repaired 1.50M in 01:00:00 with 3 errors on Sun Nov  8 00:24:04 2026
config:

	NAME        STATE     READ WRITE CKSUM
	p           ONLINE       0     0 1.50M
	  /dev/sda  ONLINE      12K    0 1.50M

errors: 3 data errors, use '-v' for a list
"""

        def run(cmd, args):
            if cmd == "zpool" and args[:1] == ["list"]:
                return "p\t1000\t100\t900\tONLINE\n"
            if cmd == "zpool" and args[:1] == ["status"]:
                return status
            if cmd == "zfs":
                return "/home/chris/Pools/p\n"
            return ""

        pools = json.loads(self.handle("zfs-pools", [], run=run, user=self.kw["user"], files={}))
        self.assertEqual(pools[0]["devices"][0]["path"], "/dev/sda")
        self.assertEqual(pools[0]["devices"][0]["errors"], 12000 + 1500000)

    def test_sleep_rewrites_old_hdparm_paths(self):
        from helper import UDEV_SLEEP, hdparm_path

        old = "\n".join([
            "# Drive sleep, set by Omarchy Server",
            'ACTION=="add", SUBSYSTEM=="block", ENV{DEVTYPE}=="disk", ENV{ID_SERIAL_SHORT}=="WD-A", RUN+="/usr/bin/hdparm -S 241 /dev/%k"',
            'ACTION=="add", SUBSYSTEM=="block", ENV{DEVTYPE}=="disk", ENV{ID_SERIAL_SHORT}=="WD-B", RUN+="/usr/sbin/hdparm -S 240 /dev/%k"',
            "",
        ])
        files = {"/etc/fstab": "UUID=1111 / btrfs defaults 0 0\n", UDEV_SLEEP: old}
        fake = Fake()
        kw = dict(run=fake.run, user=self.kw["user"], files=files)
        self.assertEqual(self.handle("sleep", ["/dev/sdb", "20"], **kw), "ok")
        text = files[UDEV_SLEEP]
        resolved = hdparm_path()
        self.assertIn(resolved, text)
        rest = text.replace(resolved, "RESOLVED")
        for stale in ("/usr/bin/hdparm", "/usr/sbin/hdparm", "/sbin/hdparm"):
            self.assertNotIn(stale, rest)
        self.assertIn('ENV{ID_SERIAL_SHORT}=="WD-A"', text)
        self.assertIn('ENV{ID_SERIAL_SHORT}=="WD-B"', text)

    def test_zfs_pools_unavailable_pool_has_null_sizes(self):
        def run(cmd, args):
            if cmd == "zpool" and args[:1] == ["version"]:
                return "zfs-2.2.2\n"
            if cmd == "zpool" and args[:1] == ["list"]:
                return "tank\t4000787030016\t1000000\t3999787030016\tONLINE\nusbpool\t-\t-\t-\tUNAVAIL\n"
            if cmd == "zpool" and args[:1] == ["status"]:
                return "  pool: x\n state: ONLINE\nconfig:\n\n\tNAME STATE READ WRITE CKSUM\n\tx ONLINE 0 0 0\n\nerrors: No known data errors\n"
            if cmd == "zfs" and args[:1] == ["list"]:
                if args[-1] == "usbpool":
                    return "-\t-\n"
                return "100\t200\n"
            if cmd == "zfs":
                return "/tank\n"
            return ""

        pools = {p["name"]: p for p in json.loads(self.handle("zfs-pools", [], run=run, user=self.kw["user"], files={}))}
        self.assertEqual(pools["tank"]["health"], "ONLINE")
        self.assertEqual(pools["tank"]["size"], 300)
        self.assertIsNone(pools["usbpool"]["size"])
        self.assertIsNone(pools["usbpool"]["used"])
        self.assertIsNone(pools["usbpool"]["free"])
        self.assertEqual(pools["usbpool"]["health"], "UNAVAIL")

    def test_smartctl_timeout_is_short_and_a_stuck_drive_stays_unknown(self):
        import subprocess

        import helper

        seen = []

        def fake_run(argv, **kw):
            seen.append((argv[0], kw.get("timeout")))

            class R:
                returncode = 0
                stdout = "{}"
                stderr = ""

            return R()

        orig = helper.subprocess.run
        helper.subprocess.run = fake_run
        try:
            helper.default_run("smartctl", ["-n", "standby", "-j", "-a", "/dev/sda"])
            helper.default_run("lsblk", ["-J"])
        finally:
            helper.subprocess.run = orig
        self.assertEqual(seen[0][0], "smartctl")
        self.assertGreaterEqual(seen[0][1], 10)
        self.assertLessEqual(seen[0][1], 20)
        self.assertEqual(seen[1], ("lsblk", 600))

        lsblk = {"blockdevices": [
            {"name": "sda", "path": "/dev/sda", "type": "disk", "size": 1000, "rota": True, "serial": "A", "children": []},
            {"name": "sdb", "path": "/dev/sdb", "type": "disk", "size": 1000, "rota": True, "serial": "B", "children": []},
        ]}

        def run(cmd, args):
            if cmd == "lsblk":
                return json.dumps(lsblk)
            if cmd == "zpool":
                raise Exception("no zpool")
            if cmd == "smartctl" and args[-1] == "/dev/sda":
                raise subprocess.TimeoutExpired(cmd, 15)
            if cmd == "smartctl":
                return json.dumps({"smart_status": {"passed": True}, "temperature": {"current": 30}})
            return ""

        disks = {d["name"]: d for d in json.loads(self.handle("disks", [], run=run, user=self.kw["user"], files={}))}
        self.assertIsNone(disks["sda"]["health"])
        self.assertEqual(disks["sdb"]["health"]["temperature"], 30)

    def test_format_allows_foreign_zfs_member_with_the_same_pool_name(self):
        from helper import HelperError

        real = "1111111111111111111"
        foreign = "2222222222222222222"
        lsblk = {"blockdevices": [
            {"name": "sda", "path": "/dev/sda", "type": "disk", "size": 1000, "children": [
                {"name": "sda1", "path": "/dev/sda1", "type": "part", "fstype": "zfs_member", "label": "tank", "uuid": real, "mountpoints": [None]}
            ]},
            {"name": "sdb", "path": "/dev/sdb", "type": "disk", "size": 1000, "children": [
                {"name": "sdb1", "path": "/dev/sdb1", "type": "part", "fstype": "zfs_member", "label": "tank", "uuid": foreign, "mountpoints": [None]}
            ]},
        ]}
        log = []

        def run(cmd, args):
            log.append([cmd, *args])
            if cmd == "lsblk":
                return json.dumps(lsblk)
            if cmd == "zpool" and args[:1] == ["list"]:
                return "tank\n"
            if cmd == "zpool" and args[:1] == ["get"]:
                return real + "\n"
            if cmd == "wipefs":
                return json.dumps({"signatures": []})
            return ""

        kw = dict(run=run, user=self.kw["user"], files={})
        with self.assertRaisesRegex(HelperError, r"/dev/sda is in a pool"):
            self.handle("format", ["/dev/sda", "blank"], **kw)
        self.assertFalse(any(c[0] == "wipefs" and "-a" in c and c[-1] == "/dev/sda" for c in log))
        log.clear()
        self.assertEqual(self.handle("format", ["/dev/sdb", "blank"], **kw), "ok")
        self.assertIn(["wipefs", "-a", "/dev/sdb"], log)

class OldLsblk(unittest.TestCase):
    def test_falls_back_to_mountpoint(self):
        from helper import HelperError, handle

        old = copy.deepcopy(LSBLK)
        for d in old["blockdevices"]:
            for c in d.get("children") or []:
                mp = c.pop("mountpoints", None)
                c["mountpoint"] = (mp or [None])[0]
        fake = Fake(old)

        def run(cmd, args):
            if cmd == "lsblk" and any("MOUNTPOINTS" in a for a in args):
                fake.log.append([cmd, *args])
                raise HelperError("lsblk: unknown column: MOUNTPOINTS")
            return fake.run(cmd, args)

        with self.assertRaisesRegex(Exception, "holds the system"):
            handle("format", ["/dev/nvme0n1", "blank"], run=run, user={"name": "chris", "uid": 1000, "home": "/home/chris"}, files=fake.files)
        self.assertTrue(any("MOUNTPOINT," in " ".join(x) or x[-1].endswith("MOUNTPOINT,RM,HOTPLUG") for x in fake.log))

class HelperFailures(unittest.TestCase):
    def test_missing_command_and_timeout_name_the_tool(self):
        import subprocess

        import helper
        from helper import HelperError, default_run

        with self.assertRaises(HelperError) as missing:
            default_run("mkfs.exfat-is-not-installed", ["/dev/null"])
        self.assertEqual(str(missing.exception), "mkfs.exfat-is-not-installed is not installed")

        real_run = subprocess.run

        def short(argv, **kw):
            kw["timeout"] = 0.05
            return real_run(argv, **kw)

        helper.subprocess.run = short
        try:
            with self.assertRaises(HelperError) as late:
                default_run("sleep", ["5"])
        finally:
            helper.subprocess.run = real_run
        self.assertEqual(str(late.exception), "sleep took too long")

    def test_pool_forget_and_zfs_export_keep_fstab_newline(self):
        import helper
        from helper import HelperError, handle

        fstab = "UUID=aaaa / ext4 defaults 0 1\nUUID=bbbb-0000-0000-0000-000000000000 /home/u/Pools/data btrfs defaults 0 0 # omarchy-connector pool data\n"
        files = {"/etc/fstab": fstab}
        user = {"name": "u", "uid": 1000, "gid": 1000, "home": "/home/u"}

        def run(cmd, args):
            if cmd == "umount":
                raise HelperError("umount: not mounted")
            return ""

        self.assertEqual(handle("pool-forget", ["data"], run=run, user=user, realpath=lambda p: p, files=files), "ok")
        self.assertEqual(files["/etc/fstab"], "UUID=aaaa / ext4 defaults 0 1\n")

        files["/etc/fstab"] = "UUID=aaaa / ext4 defaults 0 1\n/tank /home/u/Pools/tank none bind 0 0 # omarchy-connector zfs tank\n"

        def zrun(cmd, args):
            if cmd == "zpool" and args[:1] == ["list"]:
                return "tank\n"
            if cmd == "umount":
                raise HelperError("umount: not mounted")
            return ""

        self.assertEqual(handle("zfs-export", ["tank"], run=zrun, user=user, files=files), "ok")
        self.assertEqual(files["/etc/fstab"], "UUID=aaaa / ext4 defaults 0 1\n")

        files["/etc/fstab"] = "UUID=bbbb-0000-0000-0000-000000000000 /home/u/Pools/data btrfs defaults 0 0 # omarchy-connector pool data\n"
        self.assertEqual(handle("pool-forget", ["data"], run=run, user=user, files=files), "ok")
        self.assertEqual(files["/etc/fstab"], "")

class Hdparm(unittest.TestCase):
    def test_path_exists_or_sbin(self):
        from helper import hdparm_path

        p = hdparm_path()
        self.assertTrue(p.startswith("/"))
        self.assertTrue(os.path.exists(p) or p == "/usr/sbin/hdparm")

class Grow(unittest.TestCase):
    def setUp(self):
        from helper import handle
        self.handle = handle
        self.user = {"name": "chris", "uid": 1000, "gid": 1000, "home": "/home/chris"}
        self.G = 1024 ** 3

    def stat(self, blocks):
        return lambda _path: type("St", (), {"f_blocks": blocks, "f_frsize": 1, "f_bsize": 1})()

    def layout(self, crypt=True, last="vda2", fstype="btrfs", lvm=False):
        G = self.G
        disk = {"name": "vda", "path": "/dev/vda", "size": 200 * G, "type": "disk"}
        part = {"name": "vda2", "path": "/dev/vda2", "size": 99 * G, "type": "part"}
        if lvm:
            chain = {"name": "root", "path": "/dev/mapper/root", "size": 98 * G, "type": "lvm", "children": [dict(part, children=[disk])]}
            src = "/dev/mapper/root[/@home]"
        elif crypt:
            chain = {"name": "root", "path": "/dev/mapper/root", "size": 98 * G, "type": "crypt", "children": [dict(part, children=[disk])]}
            src = "/dev/mapper/root[/@home]"
        else:
            chain = dict(part, children=[disk])
            src = "/dev/vda2[/@home]"
        vda2_start = 2099200 if last == "vda2" else 1000
        tree = {"name": "vda", "path": "/dev/vda", "size": 200 * G, "type": "disk", "children": [
            {"name": "vda1", "path": "/dev/vda1", "size": G, "type": "part", "start": 2048},
            {"name": "vda2", "path": "/dev/vda2", "size": 99 * G, "type": "part", "start": vda2_start},
        ]}
        return src, fstype, chain, tree

    def fake(self, crypt=True, last="vda2", fstype="btrfs", lvm=False, accept=None):
        src, fs, chain, tree = self.layout(crypt, last, fstype, lvm)
        log = []

        def run(cmd, args, stdin=None):
            log.append([cmd, *list(args)] + (["<stdin:%s>" % stdin] if stdin is not None else []))
            if cmd == "findmnt":
                return "%s %s /home\n" % (src, fs)
            if cmd == "lsblk":
                return json.dumps({"blockdevices": [chain if "-s" in args else tree]})
            if cmd == "sfdisk" and args[:1] == ["--dump"]:
                return "label: gpt\n"
            if cmd == "cryptsetup":
                if accept is not None and stdin != accept:
                    raise Exception("cryptsetup: No key available with this passphrase.")
                return ""
            return ""

        return log, run

    def test_grow_status_reports_unused_space_and_steps(self):
        _log, run = self.fake()
        drive = json.loads(self.handle("grow-status", [], run=run, user=self.user, statvfs=self.stat(99 * self.G)))
        self.assertEqual(drive["name"], "/dev/vda")
        self.assertEqual(drive["size"], 200 * self.G)
        self.assertEqual(drive["notInUse"], 100 * self.G)
        self.assertEqual(drive["steps"], ["partition", "encryption", "filesystem"])
        self.assertEqual(drive["encrypted"], "root")
        self.assertEqual(drive["partitionNumber"], 2)
        self.assertNotIn("partition-not-last", drive["steps"])

    def test_grow_status_counts_a_filesystem_that_lags_its_partition(self):
        G = self.G
        chain = {"name": "vda1", "path": "/dev/vda1", "size": 100 * G, "type": "part", "children": [
            {"name": "vda", "path": "/dev/vda", "size": 100 * G, "type": "disk"}
        ]}
        tree = {"name": "vda", "path": "/dev/vda", "size": 100 * G, "type": "disk", "children": [
            {"name": "vda1", "path": "/dev/vda1", "size": 100 * G, "type": "part", "start": 2048}
        ]}

        def run(cmd, args, stdin=None):
            if cmd == "findmnt":
                return "/dev/vda1 ext4 /home\n"
            if cmd == "lsblk":
                return json.dumps({"blockdevices": [chain if "-s" in args else tree]})
            return ""

        drive = json.loads(self.handle("grow-status", [], run=run, user=self.user, statvfs=self.stat(50 * G)))
        self.assertEqual(drive["notInUse"], 50 * G)
        self.assertEqual(drive["steps"], ["filesystem"])
        self.assertIsNone(drive["encrypted"])

    def test_grow_status_missing_drive_is_null(self):
        def run(cmd, args, stdin=None):
            if cmd == "findmnt":
                return "overlay overlay /\n"
            raise AssertionError(cmd)

        self.assertEqual(self.handle("grow-status", [], run=run, user=self.user, statvfs=self.stat(1)), "null")

    def test_grow_system_last_partition_then_encryption_then_filesystem(self):
        from helper import HelperError
        log, run = self.fake(accept="disk pass")
        with self.assertRaisesRegex(HelperError, "NEEDS_PASSWORD"):
            self.handle("grow-system", [], run=run, user=self.user, stdin="")
        self.assertNotIn("secret", str(log))
        log, run = self.fake(accept="disk pass")
        grown = json.loads(self.handle("grow-system", [], run=run, user=self.user, stdin="disk pass\n"))
        self.assertEqual(grown["grown"], ["partition", "encryption", "filesystem"])
        cmds = [" ".join(c) for c in log]
        self.assertIn("sfdisk --relocate gpt-bak-std /dev/vda", cmds)
        self.assertIn("sfdisk --no-reread --force -N 2 /dev/vda <stdin:, +\n>", cmds)
        self.assertIn("partx -u -n 2 /dev/vda", cmds)
        self.assertIn("cryptsetup resize root --key-file - <stdin:disk pass>", cmds)
        self.assertIn("btrfs filesystem resize max /home", cmds)
        self.assertLess(cmds.index("partx -u -n 2 /dev/vda"), cmds.index("btrfs filesystem resize max /home"))

    def test_wrong_password_is_not_echoed(self):
        from helper import HelperError
        log, run = self.fake(accept="disk pass")
        with self.assertRaisesRegex(HelperError, "didn’t unlock") as err:
            self.handle("grow-system", [], run=run, user=self.user, stdin="secret-pass\n")
        self.assertNotIn("secret-pass", str(err.exception))
        self.assertTrue(any(c[:3] == ["cryptsetup", "resize", "root"] for c in log))

    def test_not_last_partition_is_refused(self):
        log, run = self.fake(last="vda1")
        drive = json.loads(self.handle("grow-status", [], run=run, user=self.user, statvfs=self.stat(99 * self.G)))
        self.assertIn("partition-not-last", drive["steps"])
        log, run = self.fake(last="vda1", accept="disk pass")
        from helper import HelperError
        with self.assertRaisesRegex(HelperError, "isn’t the last partition"):
            self.handle("grow-system", [], run=run, user=self.user, stdin="disk pass\n")
        self.assertFalse(any(c[0] == "sfdisk" and c[1] != "--dump" for c in log))
        self.assertFalse(any(c[0] == "partx" for c in log))

    def test_unencrypted_skips_cryptsetup(self):
        log, run = self.fake(crypt=False)
        grown = json.loads(self.handle("grow-system", [], run=run, user=self.user, stdin=""))
        self.assertEqual(grown["grown"], ["partition", "filesystem"])
        self.assertFalse(any(c[0] == "cryptsetup" for c in log))

    def test_lvm_is_refused(self):
        from helper import HelperError
        log, run = self.fake(lvm=True)
        drive = json.loads(self.handle("grow-status", [], run=run, user=self.user, statvfs=self.stat(98 * self.G)))
        self.assertGreater(drive["notInUse"], 0)
        log.clear()
        with self.assertRaisesRegex(HelperError, "LVM or RAID"):
            self.handle("grow-system", [], run=run, user=self.user, stdin="")
        self.assertFalse(any(c[0] in ("sfdisk", "partx", "cryptsetup", "btrfs") for c in log))

    def test_default_run_passes_stdin_only_when_given(self):
        import helper
        seen = []

        def fake_run(argv, **kw):
            seen.append(kw.get("input", "absent"))

            class R:
                returncode = 0
                stdout = ""
                stderr = ""

            return R()

        orig = helper.subprocess.run
        helper.subprocess.run = fake_run
        try:
            helper.default_run("lsblk", ["-J"])
            helper.default_run("sfdisk", ["--no-reread"], ", +\n")
        finally:
            helper.subprocess.run = orig
        self.assertEqual(seen, ["absent", ", +\n"])

class LanVerbs(unittest.TestCase):
    def setUp(self):
        from helper import handle
        self.handle = handle
        self.user = {"name": "chris", "uid": 1000, "home": "/home/chris"}

    def world(self, *, iface="enp5s0", wireless=False, missing=None, access="incusbr-1000", self_ns="net:[1]", unreadable_ns=False):
        log = []
        owned = []
        missing = set(missing or [])

        def run(cmd, args):
            log.append([cmd, *list(args)])
            if cmd == "ip" and list(args)[:4] == ["-o", "route", "show", "default"]:
                return "default via 192.168.1.1 dev %s proto dhcp src 192.168.1.20 metric 100\n" % iface
            if cmd == "ip" and "-j" in args and "link" in args:
                name = args[-1]
                if name in missing and name != iface:
                    raise Exception('Device "%s" does not exist.' % name)
                ifindex = 2 if name == iface else 12
                return json.dumps([{"ifindex": ifindex, "ifname": name, "link_type": "ether", "address": "00:11:22:33:44:66"}])
            if cmd == "ip" and list(args)[:2] == ["link", "add"]:
                if "name" in args:
                    missing.discard(args[args.index("name") + 1])
                return ""
            if cmd == "ip" and list(args)[:2] == ["-d", "link"]:
                name = args[-1]
                if wireless:
                    return "%s: <BROADCAST,MULTICAST,UP> mtu 1500\n    wifi\n" % name
                return "%s: <BROADCAST,MULTICAST,UP> mtu 1500\n    link/ether 00:11:22:33:44:55\n" % name
            if cmd == "iw":
                if wireless:
                    return "Interface %s\n\ttype managed\n" % iface
                raise Exception("not a wireless device")
            if cmd == "ip" and list(args)[:2] == ["link", "delete"]:
                name = args[-1]
                if name in missing:
                    raise Exception('Cannot find device "%s"' % name)
                return ""
            if cmd == "ip" and list(args)[:2] == ["link", "show"]:
                name = args[-1]
                if name in missing:
                    raise Exception('Device "%s" does not exist.' % name)
                return "%s\n" % name
            if cmd == "incus" and list(args)[:2] == ["network", "show"]:
                name = args[2]
                if name in missing:
                    raise Exception("Network not found")
                return "name: %s\n" % name
            if cmd == "incus" and list(args)[:2] == ["project", "get"] and args[-1] == "restricted.networks.access":
                return "%s\n" % access
            if cmd == "incus" and list(args)[:2] == ["project", "get"] and args[-1] == "restricted":
                return "true\n"
            if cmd == "runuser" and "inspect" in args:
                ident = str(args[-1] if args else "")
                if ident == "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
                    return "8 omarchy-web /home/chris/.local/share/omarchy-server/omarchyd/apps/installed/web\n"
                if ident == "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc":
                    return "11 other-stack /home/other/app\n"
                if ident == "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd":
                    return "12 omarchy-web /var/lib/omarchy-server/omarchyd/apps/installed/web\n"
                if ident == "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee":
                    return "13 omarchy-web /var/lib/other/apps/installed/web\n"
                raise Exception("No such container")
            return ""

        def chown(path, uid, gid):
            owned.append([path, uid, gid])

        def owner_stat(path):
            if path == "/var/lib/omarchy-server/omarchyd/apps/installed/web":
                return type("Stat", (), {"st_uid": 1000})()
            if path == "/var/lib/other/apps/installed/web":
                return type("Stat", (), {"st_uid": 1001})()
            raise OSError("ENOENT")

        dhcp = {"device": "", "sent": [], "scheduled": []}
        spawned = []

        def dhcp_reply(xid, kind):
            packet = bytearray(300)
            packet[0] = 2
            packet[1] = 1
            packet[2] = 6
            packet[4:8] = xid.to_bytes(4, "big")
            packet[16:20] = bytes([192, 168, 1, 40])
            packet[236:240] = b"\x63\x82\x53\x63"
            opts = bytes([53, 1, kind, 1, 4, 255, 255, 255, 0, 3, 4, 192, 168, 1, 1, 51, 4, 0, 0, 0, 120, 54, 4, 192, 168, 1, 1, 255])
            return bytes(packet[:240] + opts)

        class FakeSock:
            def __init__(self, iface):
                dhcp["device"] = iface
                self.iface = iface
                self.handler = None

            def bind_to_device(self, name):
                dhcp["device"] = name

            def send(self, packet):
                dhcp["sent"].append(packet)
                xid = int.from_bytes(packet[4:8], "big")
                if self.handler:
                    self.handler(dhcp_reply(xid, 2 if len(dhcp["sent"]) == 1 else 5))

            def recv(self):
                raise AssertionError("DHCP reply should arrive through the fake handler")

            def close(self):
                pass

        def open_socket(iface):
            return FakeSock(iface)

        def schedule(fn, ms):
            dhcp["scheduled"].append({"fn": fn, "ms": ms})
            return len(dhcp["scheduled"])

        pids = []
        killed = []
        next_pid = [9000]

        def spawn(argv):
            spawned.append(list(argv))
            next_pid[0] += 1
            pids.append(next_pid[0])
            # What it was run as, for /proc/PID/cmdline.
            files["/proc/%d/cmdline" % next_pid[0]] = "\0".join(str(a) for a in argv)
            return next_pid[0]

        def kill(pid):
            killed.append(pid)

        files = {"/sys/class/net/mc-web/address": "00:11:22:33:44:66\n"}
        # Network namespaces: net:[1] is this computer's own; each test pid has its own, but 4343 (the
        # owner's shell) is in this computer's. self_ns is where the helper itself runs.
        ns = {"self": self_ns}

        def readlink(path):
            if unreadable_ns:
                raise OSError("EACCES")
            if path == "/proc/1/ns/net":
                return "net:[1]"
            if path == "/proc/self/ns/net":
                return ns["self"]
            m = re.fullmatch(r"/proc/(\d+)/ns/net", path)
            if m:
                return "net:[1]" if m.group(1) == "4343" else "net:[%s00]" % m.group(1)
            raise OSError("ENOENT")

        return {"log": log, "owned": owned, "dhcp": dhcp, "spawned": spawned, "pids": pids, "killed": killed, "ns": ns, "kw": dict(run=run, user=self.user, chown=chown, files=files, open_socket=open_socket, schedule=schedule, spawn=spawn, kill=kill, stat=owner_stat, realpath=lambda path: path, readlink=readlink)}

    def test_lan_macvtap_add_gives_it_the_vms_mac_and_cleans_up_a_failure(self):
        w = self.world(missing={"mv-abcd1234"})
        self.handle("lan-macvtap-add", ["enp5s0", "mv-abcd1234", "chris", "52:54:00:12:34:56"], **w["kw"])
        self.assertIn(["ip", "link", "add", "link", "enp5s0", "name", "mv-abcd1234", "address", "52:54:00:12:34:56", "type", "macvtap", "mode", "bridge"], w["log"])
        there = self.world()
        self.handle("lan-macvtap-add", ["enp5s0", "mv-abcd1234", "chris", "52:54:00:12:34:56"], **there["kw"])
        self.assertIn(["ip", "link", "set", "dev", "mv-abcd1234", "address", "52:54:00:12:34:56"], there["log"])
        for bad in ("01:00:5e:00:00:01", "52:54:00:12:34", "52:54:00:12:34:5g"):
            with self.assertRaisesRegex(Exception, "Unknown address"):
                self.handle("lan-macvtap-add", ["enp5s0", "mv-abcd1234", "chris", bad], **self.world(missing={"mv-abcd1234"})["kw"])
        broken = self.world(missing={"mv-abcd1234"})

        def no_chown(*_a, **_k):
            raise OSError("EPERM")

        broken["kw"]["chown"] = no_chown
        with self.assertRaises(Exception):
            self.handle("lan-macvtap-add", ["enp5s0", "mv-abcd1234", "chris"], **broken["kw"])
        self.assertTrue(any(row[:3] == ["ip", "link", "delete"] or row[:3] == ["ip", "link", "del"] for row in broken["log"] if "mv-abcd1234" in row), "the macvtap it made is removed")

    def test_lan_macvtap_add_creates_a_bridge_macvtap_and_gives_the_tap_to_the_user(self):
        w = self.world(missing={"mv-abcd1234"})
        printed = self.handle("lan-macvtap-add", ["enp5s0", "mv-abcd1234", "chris"], **w["kw"])
        self.assertEqual(printed, "mv-abcd1234")
        self.assertIn(["ip", "link", "add", "link", "enp5s0", "name", "mv-abcd1234", "type", "macvtap", "mode", "bridge"], w["log"])
        self.assertEqual(w["owned"], [["/dev/tap12", 1000, 1000]])

    def test_lan_macvtap_del_deletes_the_same_macvtap_name(self):
        w = self.world()
        self.assertEqual(self.handle("lan-macvtap-del", ["mv-abcd1234"], **w["kw"]), "ok")
        self.assertTrue(any(row[0] == "ip" and "delete" in row and "mv-abcd1234" in row for row in w["log"]))

    def test_lan_verbs_reject_unknown_device_names(self):
        w = self.world()
        with self.assertRaisesRegex(Exception, "Unknown name"):
            self.handle("lan-macvtap-add", ["enp5s0", "eth0", "chris"], **w["kw"])
        with self.assertRaisesRegex(Exception, "Unknown name"):
            self.handle("lan-macvtap-del", ["eth0"], **w["kw"])
        with self.assertRaisesRegex(Exception, "Unknown name"):
            self.handle("lan-macvlan-add", ["enp5s0", "eth0"], **w["kw"])
        with self.assertRaisesRegex(Exception, "Unknown name"):
            self.handle("lan-macvlan-del", ["eth0"], **w["kw"])

    def test_lan_verbs_reject_device_names_longer_than_15_characters(self):
        w = self.world()
        with self.assertRaisesRegex(Exception, "Unknown name"):
            self.handle("lan-macvtap-add", ["enp5s0", "mv-abcd1234xxxxx", "chris"], **w["kw"])
        with self.assertRaisesRegex(Exception, "Unknown name"):
            self.handle("lan-macvlan-add", ["enp5s0", "mc-home-assistant"], **w["kw"])

    def test_lan_macvtap_add_rejects_the_wrong_user(self):
        w = self.world()
        with self.assertRaisesRegex(Exception, "Unknown user"):
            self.handle("lan-macvtap-add", ["enp5s0", "mv-abcd1234", "other"], **w["kw"])

    def test_lan_verbs_refuse_wifi(self):
        w = self.world(iface="wlan0", wireless=True)
        with self.assertRaisesRegex(Exception, "wired connection is needed"):
            self.handle("lan-macvtap-add", ["wlan0", "mv-abcd1234", "chris"], **w["kw"])
        with self.assertRaisesRegex(Exception, "wired connection is needed"):
            self.handle("lan-macvlan-add", ["wlan0", "mc-web"], **w["kw"])

    def test_the_lan_verbs_never_set_an_address_or_route_in_this_computers_own_network(self):
        for verb in ("lan-macvlan-dhcp", "lan-macvlan-renew"):
            w = self.world()
            with self.assertRaisesRegex(Exception, "only runs inside a guest"):
                self.handle(verb, ["mc-web"], **w["kw"])
            self.assertFalse(any(row[0] == "ip" and ("addr" in row or "route" in row) for row in w["log"]), verb)
        w = self.world()
        w["kw"]["files"] = {"/proc/4343/status": "Name:\tbash\nUid:\t1000\t1000\t1000\t1000\n"}
        with self.assertRaisesRegex(Exception, "shares this computer"):
            self.handle("lan-macvlan-attach", ["mc-web", "4343"], **w["kw"])
        self.assertFalse(any("netns" in row or row[0] == "nsenter" for row in w["log"]))
        blind = self.world(unreadable_ns=True, self_ns="net:[424200]")
        blind["kw"]["files"] = {"/proc/4242/status": "Name:\tapp\nUid:\t1000\t1000\t1000\t1000\n"}
        with self.assertRaisesRegex(Exception, "shares this computer"):
            self.handle("lan-macvlan-attach", ["mc-web", "4242"], **blind["kw"])
        with self.assertRaisesRegex(Exception, "only runs inside a guest"):
            self.handle("lan-macvlan-dhcp", ["mc-web"], **blind["kw"])

    def test_lan_macvlan_attach_moves_the_macvlan_into_the_container_and_asks_it_to_dhcp(self):
        w = self.world()
        w["kw"]["files"] = {
            "/proc/4242/status": "Name:\tapp\nUid:\t1000\t1000\t1000\t1000\n",
            "/proc/7/status": "Name:\tother\nUid:\t0\t0\t0\t0\n",
            "/proc/8/status": "Name:\trootapp\nUid:\t0\t0\t0\t0\n",
            "/proc/8/cgroup": "0::/system.slice/docker-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.scope\n",
            "/proc/9/status": "Name:\tdockerd\nUid:\t0\t0\t0\t0\n",
            "/proc/9/cgroup": "0::/system.slice/docker.service\n",
            "/proc/10/status": "Name:\totherroot\nUid:\t0\t0\t0\t0\n",
            "/proc/10/cgroup": "0::/system.slice/docker-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.scope\n",
        }
        self.assertEqual(self.handle("lan-macvlan-attach", ["mc-web", "4242"], **w["kw"]), "ok")
        self.assertIn(["ip", "link", "set", "mc-web", "netns", "4242"], w["log"])
        self.assertTrue(any(row[0] == "nsenter" and "4242" in row and "lan-macvlan-dhcp" in row and "mc-web" in row for row in w["log"]))
        self.assertEqual(self.handle("lan-macvlan-attach", ["mc-web", "8"], **w["kw"]), "ok")
        self.assertIn(["ip", "link", "set", "mc-web", "netns", "8"], w["log"])
        with self.assertRaisesRegex(Exception, "Unknown name|container"):
            self.handle("lan-macvlan-attach", ["mc-web", "7"], **w["kw"])
        with self.assertRaisesRegex(Exception, "Unknown name"):
            self.handle("lan-macvlan-attach", ["eth0", "4242"], **w["kw"])

    def test_lan_macvlan_attach_refuses_a_runtime_daemon(self):
        w = self.world()
        w["kw"]["files"] = {
            "/proc/9/status": "Name:\tdockerd\nUid:\t0\t0\t0\t0\n",
            "/proc/9/cgroup": "0::/system.slice/docker.service\n",
        }
        with self.assertRaisesRegex(Exception, "Unknown container"):
            self.handle("lan-macvlan-attach", ["mc-web", "9"], **w["kw"])
        self.assertNotIn(["ip", "link", "set", "mc-web", "netns", "9"], w["log"])

    def test_lan_macvlan_attach_refuses_another_users_root_container(self):
        w = self.world()
        w["kw"]["files"] = {
            "/proc/10/status": "Name:\totherroot\nUid:\t0\t0\t0\t0\n",
            "/proc/10/cgroup": "0::/system.slice/docker-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.scope\n",
        }
        with self.assertRaisesRegex(Exception, "Unknown container"):
            self.handle("lan-macvlan-attach", ["mc-web", "10"], **w["kw"])
        self.assertNotIn(["ip", "link", "set", "mc-web", "netns", "10"], w["log"])

    def test_lan_macvlan_attach_refuses_a_shared_engine_container_this_user_does_not_own(self):
        w = self.world()
        w["kw"]["files"] = {
            "/proc/11/status": "Name:\tshared\nUid:\t0\t0\t0\t0\n",
            "/proc/11/cgroup": "0::/system.slice/docker-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.scope\n",
        }
        with self.assertRaisesRegex(Exception, "Unknown container"):
            self.handle("lan-macvlan-attach", ["mc-web", "11"], **w["kw"])
        self.assertNotIn(["ip", "link", "set", "mc-web", "netns", "11"], w["log"])

    def test_lan_macvlan_attach_accepts_a_rootful_app_stored_outside_home(self):
        w = self.world()
        w["kw"]["files"] = {
            "/proc/12/status": "Name:\touthome\nUid:\t0\t0\t0\t0\n",
            "/proc/12/cgroup": "0::/system.slice/docker-dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.scope\n",
        }
        self.assertEqual(self.handle("lan-macvlan-attach", ["mc-web", "12"], **w["kw"]), "ok")
        self.assertIn(["ip", "link", "set", "mc-web", "netns", "12"], w["log"])

    def test_lan_macvlan_attach_refuses_an_outside_home_app_directory_this_user_does_not_own(self):
        w = self.world()
        w["kw"]["files"] = {
            "/proc/13/status": "Name:\tforeign\nUid:\t0\t0\t0\t0\n",
            "/proc/13/cgroup": "0::/system.slice/docker-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.scope\n",
        }
        with self.assertRaisesRegex(Exception, "Unknown container"):
            self.handle("lan-macvlan-attach", ["mc-web", "13"], **w["kw"])
        self.assertNotIn(["ip", "link", "set", "mc-web", "netns", "13"], w["log"])

    def test_lan_macvlan_add_is_idempotent_when_the_host_already_has_the_device(self):
        w = self.world(missing=["mc-web"])
        self.assertEqual(self.handle("lan-macvlan-add", ["enp5s0", "mc-web"], **w["kw"]), "ok")
        self.assertEqual(sum(1 for row in w["log"] if row[0] == "ip" and "add" in row and "mc-web" in row), 1)
        w["log"].clear()
        self.assertEqual(self.handle("lan-macvlan-add", ["enp5s0", "mc-web"], **w["kw"]), "ok")
        self.assertFalse(any(row[0] == "ip" and "add" in row and "mc-web" in row for row in w["log"]))

    def test_lan_macvlan_dhcp_binds_to_the_macvlan_takes_a_lease_and_renews_it(self):
        w = self.world(self_ns="net:[424200]")
        self.assertEqual(self.handle("lan-macvlan-dhcp", ["mc-web"], **w["kw"]), "192.168.1.40")
        self.assertEqual(w["dhcp"]["device"], "mc-web")
        self.assertGreaterEqual(len(w["dhcp"]["sent"]), 2)
        self.assertTrue(any(row[0] == "ip" and "addr" in row and "192.168.1.40/24" in row and "mc-web" in row for row in w["log"]))
        self.assertTrue(any(row["ms"] == 60000 for row in w["dhcp"]["scheduled"]) or any("lan-macvlan-renew" in row and "mc-web" in row for row in w["spawned"]))

    def test_lan_macvlan_add_creates_a_macvlan_on_the_ethernet_lan_nic(self):
        w = self.world(missing=["mc-web"])
        self.assertEqual(self.handle("lan-macvlan-add", ["enp5s0", "mc-web"], **w["kw"]), "ok")
        self.assertTrue(any(row[0] == "ip" and "add" in row and "mc-web" in row and "macvlan" in row for row in w["log"]))

    def test_dhcp_renew_is_stopped_on_a_second_lease_and_when_the_macvlan_is_deleted(self):
        w = self.world(self_ns="net:[424200]")
        self.assertEqual(self.handle("lan-macvlan-dhcp", ["mc-web"], **w["kw"]), "192.168.1.40")
        self.assertTrue(any("lan-macvlan-renew" in row and "mc-web" in row for row in w["spawned"]))
        first = w["pids"][0]
        self.assertEqual(self.handle("lan-macvlan-dhcp", ["mc-web"], **w["kw"]), "192.168.1.40")
        self.assertIn(first, w["killed"])
        second = w["pids"][-1]
        self.assertNotEqual(second, first)
        self.assertEqual(self.handle("lan-macvlan-del", ["mc-web"], **w["kw"]), "ok")
        self.assertIn(second, w["killed"])

    def test_lan_delete_returns_ok_when_the_device_is_missing(self):
        w = self.world(missing=["mc-web", "mv-abcd1234"])
        self.assertEqual(self.handle("lan-macvlan-del", ["mc-web"], **w["kw"]), "ok")
        self.assertEqual(self.handle("lan-macvtap-del", ["mv-abcd1234"], **w["kw"]), "ok")

    def test_lan_incus_macvlan_add_creates_a_managed_network_and_allows_it_on_the_user_project(self):
        w = self.world(missing=["mc-web"])
        self.assertEqual(self.handle("lan-incus-macvlan-add", ["enp5s0", "mc-web"], **w["kw"]), "ok")
        self.assertIn(["incus", "network", "create", "mc-web", "--type=macvlan", "parent=enp5s0"], w["log"])
        self.assertFalse(any(row[0] == "ip" and "macvlan" in row for row in w["log"]))
        access = next(row for row in w["log"] if row[:3] == ["incus", "project", "set"] and str(row[4]).startswith("restricted.networks.access="))
        self.assertIn("incusbr-1000", access[4])
        self.assertIn("mc-web", access[4])
        self.assertFalse(any("restricted.devices.nic" in str(part) for row in w["log"] for part in row))

    def test_lan_incus_macvlan_del_removes_the_managed_network_and_the_project_allowance(self):
        w = self.world(access="incusbr-1000,mc-web")
        self.assertEqual(self.handle("lan-incus-macvlan-del", ["mc-web"], **w["kw"]), "ok")
        self.assertTrue(any(row[:4] == ["incus", "network", "delete", "mc-web"] for row in w["log"]))
        access = next(row for row in w["log"] if row[:3] == ["incus", "project", "set"] and str(row[4]).startswith("restricted.networks.access="))
        self.assertIn("incusbr-1000", access[4])
        self.assertNotIn("mc-web", access[4])

if __name__ == "__main__":
    unittest.main()
