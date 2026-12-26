#!/usr/bin/env python3
"""Root helper for the Omarchy Server connector's Storage ability.

Installed at /usr/local/libexec/omarchy-connector/helper.py. A sudoers rule lets the person who
installed the connector run it (and nothing else) without a password. Every argument is treated as
hostile. Verbs:

  ping                  is the helper installed and allowed?
  cpu-energy            processor package energy counters (microjoules). No arguments.
  incus-allow-backups   let this account export containers (a move or a backup)
  lan-macvtap-add IFACE NAME USER [MAC]  a bridge macvtap on the Ethernet LAN NIC, with the VM's MAC
  lan-macvtap-del NAME              remove that macvtap if it exists
  lan-macvlan-add IFACE NAME        create a bridge macvlan on the Ethernet LAN NIC
  lan-macvlan-del NAME              remove that macvlan if it exists
  lan-macvlan-attach NAME PID       move that macvlan into the container and DHCP
  lan-macvlan-dhcp NAME             DHCP that macvlan inside the current netns
  lan-incus-macvlan-add IFACE NAME  create a managed Incus macvlan the user project can use
  lan-incus-macvlan-del NAME        remove that managed network and its project allowance
  smart DEV      drive health (smartctl JSON)
  pmem-info      Optane persistent memory modules and namespaces (ndctl JSON)
  umount DEV     unmount every mountpoint on a non-system, non-pool whole disk
  mount DEV      mount each filesystem on a non-system, non-pool extra disk at /run/media/$USER
  format DEV FS  wipe a non-system, non-pool, unmounted whole disk (FS is blank, ext4 or exfat)
  sleep DEV MIN  spin-down time for a hard drive (0 = never)
  pool-*         Btrfs pools at ~/Pools/NAME (create, add, import, forget, scrub, status)
  zfs-available  is ZFS installed?
  grow-status    space on the system drive the filesystem does not use yet
  grow-system    grow that drive's last partition, its encryption and the filesystem
"""
import json
import os
import pwd
import random
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import time

DEV = re.compile(r"^/dev/(sd[a-z]{1,2}|vd[a-z]{1,2}|nvme\d{1,2}n\d{1,2}|mmcblk\d{1,2}|hd[a-z]|pmem\d{1,2})\Z")
BY_ID = re.compile(r"^/dev/disk/by-id/[A-Za-z0-9._:+-]+\Z")
NAME = re.compile(r"^[a-z][a-z0-9-]{0,31}\Z")
ZFS_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}\Z")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
SYSTEM_MOUNTS = frozenset(["/", "/home", "[SWAP]"])
SYSTEM_MOUNT_PREFIXES = ("/boot", "/efi", "/var", "/usr", "/opt", "/srv", "/nix")
SKIP_FS = frozenset(["crypto_LUKS", "swap", "LVM2_member", "linux_raid_member", "zfs_member"])
FAT_FS = frozenset(["vfat", "exfat", "ntfs", "msdos", "fuseblk"])

def clean_mount(m):
    if isinstance(m, str) and len(m) > 1:
        return m.rstrip("/") or "/"
    return m

def is_system_mount(m, home=None):
    p = clean_mount(m)
    if not p:
        return False
    if p in SYSTEM_MOUNTS:
        return True
    owner_home = clean_mount(home)
    if owner_home and p == owner_home:
        return True
    return any(p == pre or p.startswith(pre + "/") for pre in SYSTEM_MOUNT_PREFIXES)

def safe_mount_name(s):
    n = re.sub(r"[^A-Za-z0-9._-]+", "_", str(s or "")).strip("._-")
    if not n or n in (".", ".."):
        return ""
    return n[:64]

PROTECTED = ["/", "/boot", "/efi", "/etc", "/usr", "/var", "/home", "/root", "/opt", "/srv", "/bin", "/sbin", "/lib", "/lib64", "/dev", "/proc", "/sys", "/run", "/tmp"]
FSTAB_MARK = "# omarchy-connector pool"
ZFS_MARK = "# omarchy-connector zfs"
POOL_OPTIONS = "defaults,noatime,nosuid,nodev,compress=zstd:3,nofail,x-systemd.device-timeout=10s"
UDEV_SLEEP = "/etc/udev/rules.d/69-omarchy-connector-sleep.rules"
SMART_CACHE = "/run/omarchy-connector/smart-cache.json"
SMART_CACHE_TTL = 600
SLEEP_MINUTES = {0: 0, 10: 120, 20: 240, 30: 241, 60: 242, 120: 244, 240: 248}
HELPER_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin"
_ZFS_MULT = {"": 1, "K": 10**3, "M": 10**6, "G": 10**9, "T": 10**12, "P": 10**15}

def zfs_counter(raw):
    m = re.fullmatch(r"(\d+(?:\.\d+)?)([KMGTP])?", raw or "", re.I)
    if not m:
        return 0
    unit = (m.group(2) or "").upper()
    return int(round(float(m.group(1)) * _ZFS_MULT[unit]))

def count_or_none(value):
    return int(value) if isinstance(value, str) and value.isdigit() else None

class HelperError(Exception):
    pass

def hdparm_path():
    for p in ("/usr/sbin/hdparm", "/usr/bin/hdparm", "/sbin/hdparm"):
        if os.path.exists(p):
            return os.path.realpath(p)
    return shutil.which("hdparm", path=HELPER_PATH) or "/usr/sbin/hdparm"

def fail(message):
    raise HelperError(message)

def default_run(cmd, args, stdin=None):
    env = dict(os.environ)
    env["PATH"] = HELPER_PATH
    env["LC_ALL"] = "C"
    timeout = 15 if cmd == "smartctl" else 600
    kw = dict(capture_output=True, text=True, timeout=timeout, env=env)
    if stdin is not None:
        kw["input"] = stdin
    try:
        r = subprocess.run([cmd, *args], **kw)
    except FileNotFoundError:
        raise HelperError("%s is not installed" % cmd)
    except subprocess.TimeoutExpired:
        raise HelperError("%s took too long" % cmd)
    if r.returncode and not (cmd == "smartctl" and r.stdout):
        msg = (r.stderr or r.stdout or ("%s failed" % cmd)).strip().split("\n")[-1][:300]
        raise HelperError("%s: %s" % (cmd, msg) if msg else "%s failed" % cmd)
    return r.stdout

def parse_smart(j):
    if not isinstance(j, dict):
        return False, None
    power_mode = str(j.get("power_mode") or "")
    messages = (j.get("smartctl") or {}).get("messages") or []
    standby = bool(re.match(r"^(standby|sleep)$", power_mode, re.I)) or any(
        re.search(r"\b(standby|sleep)\b", str((m or {}).get("string") or ""), re.I) for m in messages
    )
    attrs = {a.get("id"): (a.get("raw") or {}).get("value") for a in ((j.get("ata_smart_attributes") or {}).get("table") or [])}
    nvme_log = j.get("nvme_smart_health_information_log")
    has_data = any(
        x is not None for x in (j.get("smart_status"), j.get("temperature"), j.get("power_on_time"), nvme_log)
    ) or bool(attrs)
    if (standby and not has_data) or (not has_data and (j.get("smartctl") or {}).get("exit_status") == 2):
        return True, None
    if not has_data:
        return False, None
    nvme = nvme_log or {}
    return False, {
        "passed": (j.get("smart_status") or {}).get("passed"),
        "temperature": (j.get("temperature") or {}).get("current") if j.get("temperature") else nvme.get("temperature"),
        "powerOnHours": (j.get("power_on_time") or {}).get("hours") if j.get("power_on_time") else nvme.get("power_on_hours"),
        "lifetimeUsed": nvme.get("percentage_used"),
        "reallocated": attrs.get(5),
        "pending": attrs.get(197),
    }

MB = 1024 * 1024

def _num(value):
    if isinstance(value, bool) or value is None or value == "":
        return 0
    try:
        return int(value)
    except (TypeError, ValueError):
        try:
            return int(float(value))
        except (TypeError, ValueError):
            return 0

def _fs_size(path, statvfs):
    try:
        st = statvfs(path)
    except OSError:
        return 0
    fr = getattr(st, "f_frsize", 0) or getattr(st, "f_bsize", 0) or 0
    blocks = getattr(st, "f_blocks", 0) or 0
    try:
        return int(blocks) * int(fr)
    except (TypeError, ValueError):
        return 0

def _unused_drive_bytes(disk_size, part_sizes, fs_partition_size, fs_size):
    parts = [n for n in part_sizes if n > 0]
    part_lag = max(0, disk_size - sum(parts)) if parts else 0
    raw_fs = (fs_partition_size - fs_size) if fs_partition_size and fs_size else 0
    fs_threshold = max(1024 * MB, (fs_partition_size or 0) * 0.06)
    fs_lag = raw_fs if raw_fs > fs_threshold else 0
    return (part_lag if part_lag > 256 * MB else 0) + fs_lag

def _system_layout(run, user, with_target):
    cols = "SOURCE,FSTYPE,TARGET" if with_target else "SOURCE,FSTYPE"
    fields = run("findmnt", ["-n", "-o", cols, "-T", user["home"]]).strip().split()
    if len(fields) < (3 if with_target else 2):
        fail("The system drive couldn’t be found")
    source, fstype = fields[0], fields[1]
    target = fields[2] if with_target else None
    dev = re.sub(r"\[.*\]$", "", source)
    if not dev.startswith("/dev/"):
        fail("The system drive couldn’t be found")
    parsed = json.loads(run("lsblk", ["-J", "-b", "-s", "-o", "NAME,PATH,SIZE,TYPE", dev]) or "{}")
    node = (parsed.get("blockdevices") or [None])[0]
    layers = []
    while isinstance(node, dict):
        layers.append(node)
        kids = node.get("children") or []
        node = kids[0] if kids else None
    part = next((n for n in layers if n.get("type") == "part"), None)
    crypt = next((n for n in layers if n.get("type") == "crypt"), None)
    disk = next((n for n in layers if n.get("type") == "disk"), None)
    if not disk:
        fail("The system drive couldn’t be found")
    tree = json.loads(run("lsblk", ["-J", "-b", "-o", "NAME,PATH,SIZE,TYPE,START", disk.get("path")]) or "{}")
    root = (tree.get("blockdevices") or [None])[0] or {}
    parts = [c for c in (root.get("children") or []) if c.get("type") == "part"]
    last = None
    best = -1
    for c in parts:
        start = _num(c.get("start"))
        if start > best:
            best = start
            last = c
    return {
        "dev": dev,
        "fstype": fstype,
        "target": target,
        "layers": layers,
        "part": part,
        "crypt": crypt,
        "disk": disk,
        "parts": parts,
        "last": last,
    }

def _drive_report(info, user, statvfs):
    disk, part, crypt, parts, last = info["disk"], info["part"], info["crypt"], info["parts"], info["last"]
    fs_device = info["layers"][0] if info["layers"] else {}
    fs_size = _fs_size(user["home"], statvfs)
    part_lag = (_num(disk.get("size")) - sum(_num(c.get("size")) for c in parts)) if parts else 0
    steps = []
    if part and part_lag > 256 * MB:
        steps.append("partition" if last and last.get("name") == part.get("name") else "partition-not-last")
    if crypt and part and _num(part.get("size")) - _num(crypt.get("size")) > 256 * MB:
        steps.append("encryption")
    fs_dev_size = _num(fs_device.get("size"))
    if fs_size and fs_dev_size - fs_size > max(1024 * MB, fs_dev_size * 0.06):
        steps.append("filesystem")
    if crypt and part and part_lag > 256 * MB and "encryption" not in steps:
        steps.append("encryption")
    if part and part_lag > 256 * MB and "filesystem" not in steps:
        steps.append("filesystem")
    seen = []
    for step in steps:
        if step not in seen:
            seen.append(step)
    part_number = None
    if part:
        number = re.search(r"(\d+)$", str(part.get("name") or ""))
        if number:
            part_number = int(number.group(1))
    return {
        "name": disk.get("path"),
        "size": _num(disk.get("size")),
        "notInUse": _unused_drive_bytes(_num(disk.get("size")), [_num(c.get("size")) for c in parts], _num(part.get("size")) if part else 0, fs_size),
        "steps": seen,
        "partition": part.get("path") if part else None,
        "partitionNumber": part_number,
        "encrypted": crypt.get("name") if crypt else None,
        "filesystem": info["fstype"],
    }

def _grow_system(run, user, stdin):
    info = _system_layout(run, user, True)
    layers = info["layers"]
    if any(n.get("type") == "lvm" or re.match(r"^raid", str(n.get("type") or "")) for n in layers):
        fail("The system is on LVM or RAID. Grow it with lvextend / mdadm instead.")
    part, disk, crypt, parts, last = info["part"], info["disk"], info["crypt"], info["parts"], info["last"]
    if not part or not disk:
        fail("The system isn’t on a partition of a drive, so there’s nothing to grow")
    if layers.index(part) != len(layers) - 2:
        fail("This layout isn’t supported for growing")
    if not last or last.get("path") != part.get("path"):
        fail("%s isn’t the last partition on %s, so it can’t grow into the new space. Use a partition tool (GParted) from a live USB." % (part.get("path"), disk.get("path")))
    number = re.search(r"(\d+)$", str(part.get("name") or ""))
    if not number:
        fail("The partition number couldn’t be read")
    number = number.group(1)
    free = _num(disk.get("size")) - sum(_num(c.get("size")) for c in parts)
    passphrase = stdin or ""
    if passphrase.endswith("\n"):
        passphrase = passphrase[:-1]
    done = []
    if free > 16 * MB:
        dump = run("sfdisk", ["--dump", disk.get("path")])
        table = re.search(r"^label:\s*(\w+)", dump or "", re.M)
        if table and table.group(1) == "gpt":
            run("sfdisk", ["--relocate", "gpt-bak-std", disk.get("path")])
        run("sfdisk", ["--no-reread", "--force", "-N", number, disk.get("path")], ", +\n")
        run("partx", ["-u", "-n", number, disk.get("path")])
        done.append("partition")
    if crypt:
        try:
            if passphrase:
                run("cryptsetup", ["resize", crypt.get("name"), "--key-file", "-"], passphrase)
            else:
                run("cryptsetup", ["resize", crypt.get("name")])
        except Exception as e:
            if re.search(r"passphrase|key|No key available", str(e), re.I):
                if passphrase:
                    fail("That disk password didn’t unlock the drive")
                fail("NEEDS_PASSWORD: The drive is encrypted. Enter its disk password (the one you type when the computer starts).")
            raise
        done.append("encryption")
    fstype, target, dev = info["fstype"], info["target"], info["dev"]
    if fstype == "btrfs":
        run("btrfs", ["filesystem", "resize", "max", target])
    elif fstype in ("ext4", "ext3"):
        run("resize2fs", [dev])
    elif fstype == "xfs":
        run("xfs_growfs", [target])
    else:
        fail("Growing a %s filesystem isn’t supported" % fstype)
    done.append("filesystem")
    return {"grown": done, "disk": disk.get("path"), "partition": part.get("path")}

ZONE_DIR = re.compile(r"^[a-z][a-z0-9:_-]{0,63}\Z")
ZONE_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9-]{0,31}\Z")
HWMON_DIR = re.compile(r"^hwmon\d{1,4}\Z")
ENERGY_N = re.compile(r"^energy(\d{1,2})_(input|label)\Z")
PACKAGE_PART = re.compile(r"(?:core|dram|uncore|psys|gpu|ccd|dimm)(?:-?\d+)?|(?:ecore|eccd|edram)\d*")
PACKAGE_ZONE = re.compile(r"package(?:-?\d+)?|e?socket\d*|(?:cpu|processor)(?:-?\d+)?")

def is_package_zone(name):
    """True when this label is a whole processor package, on any vendor."""
    n = str(name or "").strip().lower()
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", n):
        return False
    if re.fullmatch(PACKAGE_PART, n):
        return False
    return re.fullmatch(PACKAGE_ZONE, n) is not None

def _read_text(path):
    with open(path, encoding="utf-8") as f:
        return f.read()

def _microjoules(text):
    t = str(text).strip()
    if not re.fullmatch(r"\d{1,15}", t):
        raise ValueError(t)
    return int(t)

def _powercap_zones(list_dir, read_file, root):
    try:
        names = list_dir(root)
    except OSError:
        return []
    zones = []
    seen = set()
    for entry in names:
        if not isinstance(entry, str) or not ZONE_DIR.match(entry):
            continue
        base = root + "/" + entry
        try:
            label = read_file(base + "/name").strip()
            energy = _microjoules(read_file(base + "/energy_uj"))
        except (OSError, ValueError, TypeError):
            continue
        limit = None
        try:
            limit = _microjoules(read_file(base + "/max_energy_range_uj"))
        except (OSError, ValueError, TypeError):
            limit = None
        if not ZONE_NAME.match(label) or label in seen:
            continue
        if limit is not None and limit <= 0:
            limit = None
        seen.add(label)
        zones.append({"name": label, "energy": energy, "max": limit})
    return zones

def _hwmon_zones(list_dir, read_file, root):
    try:
        names = list_dir(root)
    except OSError:
        return []
    zones = []
    seen = set()
    for entry in names:
        if not isinstance(entry, str) or not HWMON_DIR.match(entry):
            continue
        base = root + "/" + entry
        try:
            files = list_dir(base)
        except OSError:
            continue
        labels = {}
        inputs = {}
        for name in files:
            if not isinstance(name, str):
                continue
            match = ENERGY_N.match(name)
            if not match:
                continue
            try:
                text = read_file(base + "/" + name)
            except (OSError, TypeError):
                continue
            if match.group(2) == "label":
                labels[match.group(1)] = str(text).strip()
            else:
                try:
                    inputs[match.group(1)] = _microjoules(text)
                except (ValueError, TypeError):
                    continue
        for index, energy in inputs.items():
            label = labels.get(index)
            if not label or not ZONE_NAME.match(label) or label in seen:
                continue
            seen.add(label)
            zones.append({"name": label, "energy": energy, "max": None})
    return zones

def cpu_energy_zones(list_dir, read_file, root="/sys/class/powercap", hwmon_root="/sys/class/hwmon"):
    """Package-category counters. Directory names are not tied to one brand. No walk, no caller path."""
    powercap = _powercap_zones(list_dir, read_file, root)
    if any(is_package_zone(zone["name"]) for zone in powercap):
        return powercap
    return powercap + _hwmon_zones(list_dir, read_file, hwmon_root)

def handle(verb, args, run=None, user=None, realpath=None, fstab_text=None, files=None, chown=None, now=None, stdin=None, statvfs=None, open_socket=None, schedule=None, spawn=None, kill=None, stat=None, readlink=None):
    run = run or default_run
    realpath = realpath or os.path.realpath
    stat = stat or os.stat
    now = now or time.time
    if not user or not user.get("name") or not isinstance(user.get("uid"), int) or user.get("uid") == 0 or not str(user.get("home") or "").startswith("/"):
        fail("Run this through sudo as the person who installed the connector")
    if not re.match(r"^[a-z_][a-z0-9_-]{0,31}$", user["name"]):
        fail("Run this through sudo as the person who installed the connector")
    uid = user["uid"]
    gid = user.get("gid", uid)
    pools_dir = os.path.join(user["home"], "Pools")

    def mount_of(name):
        return os.path.join(pools_dir, name)

    def read_text(path):
        if files is not None:
            if path not in files:
                raise OSError("ENOENT")
            return files[path]
        if fstab_text is not None and path == "/etc/fstab":
            return str(fstab_text)
        with open(path, encoding="utf-8") as f:
            return f.read()

    def write_text(path, text):
        if files is not None:
            files[path] = text
            return
        tmp = path + ".omarchy-connector.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)

    def block_devices():
        cols = "NAME,PATH,TYPE,SIZE,ROTA,TRAN,MODEL,SERIAL,FSTYPE,LABEL,UUID,%s,RM,HOTPLUG"
        try:
            j = json.loads(run("lsblk", ["-J", "-b", "-o", cols % "MOUNTPOINTS"]))
        except HelperError as e:
            if "MOUNTPOINTS" not in str(e):
                raise
            j = json.loads(run("lsblk", ["-J", "-b", "-o", cols % "MOUNTPOINT"]))

            def plural(d):
                if "mountpoints" not in d:
                    d["mountpoints"] = [d.get("mountpoint")] if d.get("mountpoint") else []
                for c in d.get("children") or []:
                    plural(c)

            for d in j.get("blockdevices") or []:
                plural(d)
        return j.get("blockdevices") or []

    def flat(d):
        out = [d]
        for c in d.get("children") or []:
            out.extend(flat(c))
        return out

    def mounts(d):
        return [m for x in flat(d) for m in (x.get("mountpoints") or []) if m]

    def disk(path):
        if not DEV.match(path or ""):
            fail("Not a drive: %s" % path)
        for d in block_devices():
            if d.get("path") == path and d.get("type") == "disk":
                return d
        fail("No drive at %s" % path)

    def resolve_disk(path):
        p = "" if path is None else str(path)
        if BY_ID.match(p) and not re.search(r"-part\d+$", p):
            try:
                p = realpath(p)
            except OSError:
                fail("No drive at %s" % path)
        return disk(p)

    def fstab():
        try:
            return read_text("/etc/fstab").splitlines()
        except OSError:
            return []

    def mkdir_p(path):
        if files is not None:
            return
        os.makedirs(path, exist_ok=True)

    def chown_path(path):
        if chown is not None:
            chown(path, uid, gid)
            return
        if files is not None:
            return
        os.chown(path, uid, gid)

    def blank_disk(path):
        d = disk(path)
        if any(is_system_mount(m, user["home"]) for m in mounts(d)):
            fail("%s holds the system" % path)
        if mounts(d):
            fail("%s is in use" % path)
        if (d.get("children") or []) or d.get("fstype"):
            fail("%s isn’t blank. Format this drive first (choose blank)." % path)
        try:
            sig = (run("wipefs", ["--no-act", "--json", path]) or "").strip()
        except Exception:
            sig = ""
        if sig and (json.loads(sig).get("signatures") or []):
            fail("%s isn’t blank. Format this drive first (choose blank)." % path)
        return d

    def add_fstab(name, uuid):
        lines = [l for l in fstab() if not l.endswith("%s %s" % (FSTAB_MARK, name))]
        while lines and lines[-1] == "":
            lines.pop()
        lines.append("UUID=%s %s btrfs %s 0 0 %s %s" % (uuid, mount_of(name), POOL_OPTIONS, FSTAB_MARK, name))
        lines.append("")
        write_text("/etc/fstab", "\n".join(lines))

    def pool_mount(name):
        if not NAME.match(name or ""):
            fail("Pool names use a-z, 0-9 and -")
        if not any(l.endswith("%s %s" % (FSTAB_MARK, name)) for l in fstab()):
            fail("No pool called %s" % name)
        return mount_of(name)

    def mount_pool(name, uuid):
        mkdir_p(mount_of(name))
        mkdir_p(pools_dir)
        chown_path(pools_dir)
        add_fstab(name, uuid)
        try:
            try:
                run("systemctl", ["daemon-reload"])
            except Exception:
                pass
            run("mount", [mount_of(name)])
        except Exception:
            try:
                kept = [l for l in fstab() if not l.endswith("%s %s" % (FSTAB_MARK, name))]
                write_text("/etc/fstab", ("\n".join(kept) + "\n") if kept else "")
            except Exception:
                pass
            try:
                run("systemctl", ["daemon-reload"])
            except Exception:
                pass
            raise
        chown_path(mount_of(name))

    def pool_member(d):
        if any("/Pools/" in m for m in mounts(d)):
            return True
        uuids = {x.get("uuid") for x in flat(d) if x.get("uuid")}
        if any(FSTAB_MARK in l and any(u in l for u in uuids) for l in fstab()):
            return True
        guids, names_without_guid = zfs_pool_ids()
        return any(
            x.get("fstype") == "zfs_member" and ((x.get("uuid") or "") in guids or (x.get("label") or "") in names_without_guid)
            for x in flat(d)
        )

    def fstab_pools():
        out = []
        for l in fstab():
            if FSTAB_MARK not in l:
                continue
            uuid_m = re.match(r"^UUID=(\S+)", l.strip())
            parts = l.split()
            name = l[l.index(FSTAB_MARK) + len(FSTAB_MARK) :].strip()
            if uuid_m and len(parts) >= 2 and NAME.match(name):
                out.append({"uuid": uuid_m.group(1), "mountpoint": parts[1], "name": name})
        return out

    def sleep_map():
        rev = {v: k for k, v in SLEEP_MINUTES.items()}
        out = {}
        try:
            text = read_text(UDEV_SLEEP)
        except OSError:
            return out
        for line in text.splitlines():
            sm = re.search(r'ENV\{ID_SERIAL_SHORT\}=="([^"]+)"', line)
            hm = re.search(r"hdparm -S (\d+)", line)
            if sm and hm:
                minutes = rev.get(int(hm.group(1)))
                if minutes is not None:
                    out[sm.group(1)] = minutes
        return out

    def pool_status_data(name):
        mnt = pool_mount(name)
        df = run("btrfs", ["filesystem", "df", "-b", mnt])
        pm = re.search(r"^Data,\s*(\w+)", df, re.M)
        profile = pm.group(1).lower() if pm else "unknown"
        stats = run("btrfs", ["device", "stats", mnt])
        devices = {}
        for m in re.finditer(r"^\[(/dev/[^\]]+)\]\.(\w+)\s+(\d+)", stats, re.M):
            devices.setdefault(m.group(1), {})[m.group(2)] = int(m.group(3))
        try:
            scrub = run("btrfs", ["scrub", "status", mnt])
        except Exception:
            scrub = ""
        sm = re.search(r"Status:\s*(\w+)", scrub)
        if sm:
            scrub_state = sm.group(1)
        elif "no stats available" in scrub:
            scrub_state = "never"
        else:
            scrub_state = "unknown"
        em = re.search(r"Error summary:\s*(.*)", scrub)
        scrub_errors = em.group(1).strip() if em else ""
        if scrub_errors == "no errors found":
            scrub_errors = ""
        started_m = re.search(r"Scrub started:\s*(.*)", scrub)
        started = started_m.group(1).strip() if started_m else None
        return {"profile": profile, "devices": devices, "scrub": {"state": scrub_state, "errors": scrub_errors, "started": started}}

    def zfs_available():
        try:
            run("zpool", ["version"])
            return True
        except Exception:
            return False

    def zfs_pool_names():
        try:
            return [l.strip() for l in run("zpool", ["list", "-H", "-o", "name"]).split("\n") if l.strip()]
        except Exception:
            return []

    def zfs_pool_ids():
        found = {}
        names_without_guid = set()
        for name in zfs_pool_names():
            try:
                guid = run("zpool", ["get", "-H", "-o", "value", "guid", name]).strip()
            except Exception:
                names_without_guid.add(name)
                continue
            if guid and guid != "-":
                found[guid] = name
            else:
                names_without_guid.add(name)
        return found, names_without_guid

    def by_id(dev):
        directory = "/dev/disk/by-id"
        try:
            names = os.listdir(directory)
            target = realpath(dev)
        except OSError:
            return dev
        matches = []
        for n in names:
            if re.search(r"-part\d+$", n):
                continue
            try:
                if realpath(os.path.join(directory, n)) == target:
                    matches.append(n)
            except OSError:
                continue
        best = next((n for n in matches if re.match(r"^(nvme|ata|scsi|usb)-", n)), None)
        if not best:
            best = next((n for n in matches if not n.startswith("wwn-")), None)
        if not best and matches:
            best = matches[0]
        return os.path.join(directory, best) if best else dev

    def parse_status(text):
        state_m = re.search(r"^\s*state:\s*(\S+)", text, re.M)
        scan_m = re.search(r"^\s*scan:\s*(.+(?:\n\t.+)*)", text, re.M)
        errors_m = re.search(r"^errors:\s*(.+)$", text, re.M)
        cfg = ""
        parts = re.split(r"^\s*config:\s*$", text, flags=re.M)
        if len(parts) > 1:
            cfg = re.split(r"^errors:", parts[1], flags=re.M)[0]
        layout = set()
        devices = []
        section = "data"
        for line in cfg.split("\n"):
            sec = re.match(r"^\s+(logs|cache|spares|special|dedup)\s*\Z", line)
            if sec:
                section = sec.group(1)
                continue
            if section != "data":
                continue
            m = re.match(r"^\s+(\S+)\s+(ONLINE|DEGRADED|FAULTED|OFFLINE|UNAVAIL|REMOVED)\s+(\d+\S*)\s+(\d+\S*)\s+(\d+\S*)", line)
            if not m:
                continue
            if re.match(r"^(mirror|raidz[123]?|draid)", m.group(1)):
                layout.add(re.sub(r"-\d+$", "", m.group(1)))
            elif m.group(1).startswith("/"):
                devices.append({
                    "path": m.group(1),
                    "state": m.group(2),
                    "errors": sum(zfs_counter(x) for x in (m.group(3), m.group(4), m.group(5))),
                })
        return {
            "state": state_m.group(1) if state_m else "UNKNOWN",
            "scan": re.sub(r"\s+", " ", scan_m.group(1)).strip() if scan_m else "",
            "errors": errors_m.group(1).strip() if errors_m else "",
            "layout": "+".join(sorted(layout)) if layout else "stripe",
            "devices": devices,
        }

    def zfs_pool_mount(name):
        if not ZFS_NAME.match(name or ""):
            fail("Bad pool name")
        if name not in zfs_pool_names():
            fail("No ZFS pool called %s" % name)
        return name

    def ensure_zfs_services():
        for unit in ("zfs-import-cache.service", "zfs-mount.service", "zfs-import.target", "zfs.target"):
            try:
                run("systemctl", ["enable", unit])
            except Exception:
                pass

    def zfs_pools_data():
        out = []
        tab = fstab()
        try:
            listing = run("zpool", ["list", "-H", "-p", "-o", "name,size,alloc,free,health"])
        except Exception:
            listing = ""
        for line in listing.split("\n"):
            parts = line.split("\t")
            if len(parts) < 5 or not parts[0]:
                continue
            name, size, alloc, free, health = parts[:5]
            try:
                st = parse_status(run("zpool", ["status", "-P", name]))
            except Exception:
                st = parse_status("")
            try:
                mountpoint = run("zfs", ["get", "-H", "-o", "value", "mountpoint", name]).strip()
            except Exception:
                mountpoint = ""
            try:
                space_lines = run("zfs", ["list", "-H", "-p", "-o", "used,avail", name]).strip().splitlines()
                sp = space_lines[0].split("\t") if space_lines else []
            except Exception:
                sp = []
            if len(sp) >= 2 and sp[0].isdigit() and sp[1].isdigit():
                used_bytes = int(sp[0])
                free_bytes = int(sp[1])
                size_bytes = used_bytes + free_bytes
            else:
                size_bytes = count_or_none(size)
                used_bytes = count_or_none(alloc)
                free_bytes = count_or_none(free)
            bind = next((l for l in tab if l.endswith("%s %s" % (ZFS_MARK, name))), None)
            if bind:
                folder = bind.split()[1]
            elif mountpoint.startswith(pools_dir + "/"):
                folder = mountpoint
            else:
                folder = None
            out.append({"name": name, "size": size_bytes, "used": used_bytes, "free": free_bytes, "health": health, "mountpoint": mountpoint, "folder": folder, **st})
        return out

    def zfs_importable_data():
        try:
            text = run("zpool", ["import"])
        except Exception as e:
            if re.search(r"no pools available", str(e), re.I):
                text = ""
            else:
                raise
        pools = []
        for block in re.split(r"^\s*pool:\s*", text, flags=re.M)[1:]:
            name = block.split("\n")[0].strip()
            id_m = re.search(r"^\s*id:\s*(\d+)", block, re.M)
            state_m = re.search(r"^\s*state:\s*(\S+)", block, re.M)
            status_m = re.search(r"^\s*status:\s*(.+(?:\n\s{2,}.+)*)", block, re.M)
            pools.append({
                "name": name,
                "id": id_m.group(1) if id_m else None,
                "state": state_m.group(1) if state_m else "UNKNOWN",
                "otherSystem": bool(re.search(r"another system|was last accessed by|-f flag", block, re.I)),
                "note": re.sub(r"\s+", " ", status_m.group(1)).strip() if status_m else "",
            })
        return pools

    LAN_IFNAME = re.compile(r"^[a-z0-9-]{1,15}\Z")
    MACVTAP_NAME = re.compile(r"^mv-[a-z0-9-]{1,12}\Z")
    MACVLAN_NAME = re.compile(r"^mc-[a-z0-9-]{1,12}\Z")

    # The computer's own network namespace (init's). LAN addresses and routes are only ever set in a guest's.
    def netns_of(path):
        try:
            return str((readlink or os.readlink)(path))
        except OSError:
            return ""

    def require_guest_netns():
        mine = netns_of("/proc/self/ns/net")
        host = netns_of("/proc/1/ns/net")
        if not mine or not host or mine == host:
            fail("That only runs inside a guest’s network")

    def require_lan_name(name, pattern):
        n = str(name or "")
        if len(n) > 15 or LAN_IFNAME.fullmatch(n) is None or pattern.fullmatch(n) is None:
            fail("Unknown name")
        return n

    def current_ethernet_lan_iface():
        try:
            route = str(run("ip", ["-o", "route", "show", "default"]) or "")
        except Exception:
            fail("A wired connection is needed.")
        match = re.search(r"^default\b.*\bdev\s+(\S+)", route, re.M)
        iface = match.group(1) if match else ""
        if not iface:
            fail("A wired connection is needed.")
        try:
            links = json.loads(run("ip", ["-j", "link", "show", "dev", iface]) or "[]")
        except Exception:
            fail("Unknown name")
        link = None
        if isinstance(links, list):
            link = next((row for row in links if isinstance(row, dict) and row.get("ifname") == iface), links[0] if links else None)
        if not link:
            fail("Unknown name")
        kind = 1 if str(link.get("link_type") or "") == "ether" else int(link.get("type") or 0)
        wireless = False
        try:
            wireless = bool(re.search(r"\bwifi\b", str(run("ip", ["-d", "link", "show", "dev", iface]) or ""), re.I))
        except Exception:
            wireless = False
        if not wireless:
            try:
                os.listdir("/sys/class/net/%s/wireless" % iface)
                wireless = True
            except OSError:
                wireless = False
        if not wireless:
            try:
                info = str(run("iw", ["dev", iface, "info"]) or "")
                wireless = bool(re.search(r"^\s*Interface\s+\S+", info, re.M) or re.search(r"\btype\s+(managed|AP|IBSS|mesh point)\b", info))
            except Exception:
                wireless = False
        if wireless or kind != 1:
            fail("A wired connection is needed.")
        return iface

    def require_ethernet_lan_iface(iface):
        current = current_ethernet_lan_iface()
        if iface != current:
            fail("Unknown name")
        return current

    def split_network_access(text):
        return [part for part in re.split(r"[,\s]+", str(text or "").strip()) if part]

    def project_network_access(project):
        try:
            return str(run("incus", ["project", "get", project, "restricted.networks.access"]) or "").strip()
        except Exception:
            return None

    def allow_managed_network(name):
        for project in ("user-%s" % uid, "default"):
            access = project_network_access(project)
            if access is None:
                continue
            names = split_network_access(access)
            if not names or name in names:
                continue
            run("incus", ["project", "set", project, "restricted.networks.access=%s" % ",".join(names + [name])])

    def deny_managed_network(name):
        for project in ("user-%s" % uid, "default"):
            access = project_network_access(project)
            if access is None:
                continue
            names = split_network_access(access)
            if name not in names:
                continue
            next_names = [part for part in names if part != name]
            if not next_names:
                continue
            run("incus", ["project", "set", project, "restricted.networks.access=%s" % ",".join(next_names)])

    def incus_network_exists(name):
        try:
            run("incus", ["network", "show", name])
            return True
        except Exception:
            return False

    def delete_lan_device(name):
        try:
            run("ip", ["link", "delete", name])
        except Exception as error:
            if re.search(r"Cannot find device|does not exist|No such device", str(error), re.I):
                return "ok"
            raise
        return "ok"

    def mac_bytes(text):
        parts = str(text or "").strip().lower().split(":")
        if len(parts) != 6 or any(re.fullmatch(r"[0-9a-f]{2}", part) is None for part in parts):
            fail("Couldn’t read the LAN address")
        return bytes(int(part, 16) for part in parts)

    def dhcp_packet(xid, mac, kind, requested="", server=""):
        packet = bytearray(240)
        packet[0] = 1
        packet[1] = 1
        packet[2] = 6
        packet[4:8] = struct.pack("!I", xid & 0xFFFFFFFF)
        packet[10:12] = struct.pack("!H", 0x8000)
        packet[28:34] = mac
        packet[236:240] = b"\x63\x82\x53\x63"
        opts = bytearray([53, 1, kind])
        if requested:
            opts.extend([50, 4, *[int(part) for part in requested.split(".")]])
        if server:
            opts.extend([54, 4, *[int(part) for part in server.split(".")]])
        opts.extend([55, 3, 1, 3, 6, 255])
        return bytes(packet + opts)

    def parse_dhcp(msg, xid):
        if not isinstance(msg, (bytes, bytearray)) or len(msg) < 240:
            return None
        if struct.unpack("!I", msg[4:8])[0] != (xid & 0xFFFFFFFF) or msg[236:240] != b"\x63\x82\x53\x63":
            return None
        address = "%d.%d.%d.%d" % (msg[16], msg[17], msg[18], msg[19])
        kind = 0
        prefix = 24
        router = ""
        server = ""
        lease = 0
        renew = 0
        i = 240
        while i < len(msg):
            opt = msg[i]
            i += 1
            if opt == 255:
                break
            if opt == 0:
                continue
            if i >= len(msg):
                break
            length = msg[i]
            i += 1
            chunk = msg[i:i + length]
            i += length
            if opt == 53 and length >= 1:
                kind = chunk[0]
            if opt == 1 and length >= 4:
                mask = (chunk[0] << 24) + (chunk[1] << 16) + (chunk[2] << 8) + chunk[3]
                prefix = bin(mask).count("1")
            if opt == 3 and length >= 4:
                router = "%d.%d.%d.%d" % (chunk[0], chunk[1], chunk[2], chunk[3])
            if opt == 54 and length >= 4:
                server = "%d.%d.%d.%d" % (chunk[0], chunk[1], chunk[2], chunk[3])
            if opt == 51 and length >= 4:
                lease = struct.unpack("!I", chunk[:4])[0]
            if opt == 58 and length >= 4:
                renew = struct.unpack("!I", chunk[:4])[0]
        if not kind or address == "0.0.0.0":
            return None
        return {"type": kind, "address": address, "prefix": prefix, "router": router, "server": server, "lease": lease, "renew": renew}

    def dhcp_lease(iface):
        try:
            mac_text = read_text("/sys/class/net/%s/address" % iface)
        except OSError:
            links = json.loads(run("ip", ["-j", "link", "show", "dev", iface]) or "[]")
            mac_text = links[0].get("address") if isinstance(links, list) and links and isinstance(links[0], dict) else ""
        mac = mac_bytes(mac_text)
        xid = random.randint(1, 0xFFFFFFFF)
        if open_socket:
            sock = open_socket(iface)
            replies = []
            sock.bind_to_device(iface)
            sock.send = getattr(sock, "send", None) or (lambda packet: None)
            original_send = sock.send

            def capture(packet):
                original_send(packet)

            sock.handler = lambda msg: replies.append(msg)
            sock.send(dhcp_packet(xid, mac, 1))
            offered = None
            deadline = time.time() + 8
            while time.time() < deadline:
                if not replies:
                    time.sleep(0.01)
                    continue
                parsed = parse_dhcp(replies.pop(0), xid)
                if not parsed:
                    continue
                if parsed["type"] == 2:
                    offered = parsed
                    sock.send(dhcp_packet(xid, mac, 3, parsed["address"], parsed["server"]))
                    continue
                if parsed["type"] == 5:
                    sock.close()
                    return parsed
            sock.close()
            fail("The LAN address did not arrive")
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_BINDTODEVICE", 25), iface.encode() + b"\0")
            sock.bind(("0.0.0.0", 68))
            sock.settimeout(8)
            sock.sendto(dhcp_packet(xid, mac, 1), ("255.255.255.255", 67))
            offered = None
            deadline = time.time() + 8
            while time.time() < deadline:
                msg, _addr = sock.recvfrom(2048)
                parsed = parse_dhcp(msg, xid)
                if not parsed:
                    continue
                if parsed["type"] == 2:
                    offered = parsed
                    sock.sendto(dhcp_packet(xid, mac, 3, parsed["address"], parsed["server"]), ("255.255.255.255", 67))
                    continue
                if parsed["type"] == 5:
                    return parsed
            if offered:
                fail("The LAN address did not arrive")
            fail("The LAN address did not arrive")
        except socket.timeout:
            fail("The LAN address did not arrive")
        finally:
            sock.close()

    def lease_wait_s(lease):
        return max(30, int(lease.get("renew") or (lease.get("lease") or 120) // 2 or 60))

    def renew_pid_path(dev):
        return "/run/omarchy-lan-%s.pid" % dev

    def stop_dhcp_renew(dev):
        path = renew_pid_path(dev)
        try:
            text = str(read_text(path) or "").strip()
        except OSError:
            return
        if re.fullmatch(r"[1-9][0-9]{0,9}", text) and int(text) > 1 and renewer_is(int(text), dev):
            try:
                if kill:
                    kill(int(text))
                else:
                    os.kill(int(text), signal.SIGTERM)
            except OSError:
                pass
        try:
            if files is not None:
                files.pop(path, None)
            else:
                os.unlink(path)
        except OSError:
            pass

    def renewer_is(pid, dev):
        """Only the renewer for this device: a pid can be reused once it has ended."""
        try:
            argv = str(read_text("/proc/%d/cmdline" % pid) or "").split("\0")
        except OSError:
            return False
        return "lan-macvlan-renew" in argv and dev in argv

    def keep_dhcp_lease(dev):
        stop_dhcp_renew(dev)
        argv = [sys.executable, os.path.realpath(__file__), "lan-macvlan-renew", dev]
        pid = None
        if spawn:
            got = spawn(argv)
            if isinstance(got, int):
                pid = got
            elif got is not None:
                pid = getattr(got, "pid", None)
        else:
            try:
                proc = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
                pid = proc.pid
            except OSError:
                pass
        if isinstance(pid, int) and pid > 1:
            write_text(renew_pid_path(dev), "%s\n" % pid)

    def macvtap_index(name):
        try:
            links = json.loads(run("ip", ["-j", "link", "show", "dev", name]) or "[]")
        except Exception:
            fail("Couldn’t give the tap to the user")
        ifindex = links[0].get("ifindex") if isinstance(links, list) and links and isinstance(links[0], dict) else None
        if not isinstance(ifindex, int) or ifindex < 1:
            fail("Couldn’t give the tap to the user")
        return ifindex

    if verb == "lan-macvtap-add":
        # MAC is the VM's own: a macvtap delivers by destination MAC, so it must be the guest's for replies
        # to reach it. A device that already exists gets it too. One this made is removed if a step fails.
        if len(args) not in (3, 4):
            fail("Unknown action: lan-macvtap-add")
        tap = require_lan_name(args[1], MACVTAP_NAME)
        if args[2] != user["name"]:
            fail("Unknown user")
        address = None
        if len(args) == 4:
            address = str(args[3] or "").lower()
            if re.fullmatch(r"[0-9a-f]{2}(:[0-9a-f]{2}){5}", address) is None or int(address[:2], 16) & 1:
                fail("Unknown address")
        require_ethernet_lan_iface(args[0])
        try:
            run("ip", ["link", "show", "dev", tap])
            exists = True
        except Exception:
            exists = False
        made = False
        try:
            if not exists:
                run("ip", ["link", "add", "link", args[0], "name", tap] + (["address", address] if address else []) + ["type", "macvtap", "mode", "bridge"])
                made = True
            elif address:
                run("ip", ["link", "set", "dev", tap, "address", address])
            run("ip", ["link", "set", tap, "up"])
            tap_dev = "/dev/tap%s" % macvtap_index(tap)
            chown_path(tap_dev)
            if chown is None and files is None:
                os.chmod(tap_dev, 0o660)
        except BaseException:
            if made:
                try:
                    delete_lan_device(tap)
                except BaseException:
                    pass
            raise
        return tap
    if verb == "lan-macvtap-del":
        if len(args) != 1:
            fail("Unknown action: lan-macvtap-del")
        return delete_lan_device(require_lan_name(args[0], MACVTAP_NAME))
    if verb == "lan-macvlan-add":
        if len(args) != 2:
            fail("Unknown action: lan-macvlan-add")
        dev = require_lan_name(args[1], MACVLAN_NAME)
        require_ethernet_lan_iface(args[0])
        try:
            run("ip", ["link", "show", "dev", dev])
            return "ok"
        except Exception:
            pass
        run("ip", ["link", "add", "link", args[0], "name", dev, "type", "macvlan", "mode", "bridge"])
        run("ip", ["link", "set", dev, "up"])
        return "ok"
    if verb == "lan-macvlan-del":
        if len(args) != 1:
            fail("Unknown action: lan-macvlan-del")
        dev = require_lan_name(args[0], MACVLAN_NAME)
        stop_dhcp_renew(dev)
        return delete_lan_device(dev)
    if verb == "lan-macvlan-attach":
        if len(args) != 2:
            fail("Unknown action: lan-macvlan-attach")
        dev = require_lan_name(args[0], MACVLAN_NAME)
        pid = str(args[1] or "")
        if re.fullmatch(r"[1-9][0-9]{0,9}", pid) is None:
            fail("Unknown name")
        try:
            status = read_text("/proc/%s/status" % pid)
        except OSError:
            fail("Unknown container")
        uid_match = re.search(r"^Uid:\s+(\d+)", status, re.M)
        proc_uid = int(uid_match.group(1)) if uid_match else None
        if proc_uid != uid:
            cgroup = ""
            try:
                cgroup = read_text("/proc/%s/cgroup" % pid)
            except OSError:
                cgroup = ""
            id_match = re.search(r"(?:^|[/:])(?:docker|libpod|cri-containerd|crio)[-/]([0-9a-f]{12,64})(?:\.scope|/|$)", cgroup, re.I)
            slice_match = re.search(r"(?:^|/)user-(\d+)\.slice(?:/|$)", cgroup)
            if proc_uid != 0 or id_match is None or (slice_match and int(slice_match.group(1)) != uid):
                fail("Unknown container")
            owned = False
            home = str(user.get("home") or "").rstrip("/")

            def under_home(path):
                return bool(home and (path == home or path.startswith(home + "/")))

            def safe_abs(path):
                return path.startswith("/") and "\0" not in path and ".." not in path.split("/")

            def compose_dir_owned(workdir):
                if not safe_abs(workdir):
                    return False
                if under_home(workdir):
                    return True
                try:
                    real = str(realpath(workdir))
                    if not safe_abs(real):
                        return False
                    if under_home(real):
                        return True
                    return int(stat(real).st_uid) == uid
                except Exception:
                    return False

            for engine in ("podman", "docker"):
                try:
                    line = str(run("runuser", ["-u", user["name"], "--", "env", "HOME=%s" % user["home"], "XDG_RUNTIME_DIR=/run/user/%s" % uid, engine, "inspect", "--format", '{{.State.Pid}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}', id_match.group(1)]) or "").strip()
                except Exception:
                    line = ""
                parts = line.split(" ")
                seen = parts[0] if parts else ""
                project = parts[1] if len(parts) > 1 else ""
                workdir = " ".join(parts[2:]) if len(parts) > 2 else ""
                if seen == pid and re.fullmatch(r"omarchy-[A-Za-z0-9][A-Za-z0-9_.-]{0,64}", project) and compose_dir_owned(workdir):
                    owned = True
                    break
            if not owned:
                fail("Unknown container")
        # A process in this computer's own network (the owner's shell, say) is never a guest to move a LAN device into.
        theirs = netns_of("/proc/%s/ns/net" % pid)
        host = netns_of("/proc/1/ns/net")
        if not theirs or not host or theirs == host:
            fail("That process shares this computer’s network")
        on_host = True
        try:
            run("ip", ["link", "show", "dev", dev])
        except Exception:
            on_host = False
        if on_host:
            try:
                run("ip", ["link", "set", dev, "netns", pid])
            except Exception as error:
                try:
                    run("nsenter", ["-t", pid, "-n", "ip", "link", "show", "dev", dev])
                except Exception:
                    fail(str(error))
        else:
            try:
                run("nsenter", ["-t", pid, "-n", "ip", "link", "show", "dev", dev])
            except Exception:
                iface = current_ethernet_lan_iface()
                require_ethernet_lan_iface(iface)
                run("ip", ["link", "add", "link", iface, "name", dev, "type", "macvlan", "mode", "bridge"])
                run("ip", ["link", "set", dev, "up"])
                run("ip", ["link", "set", dev, "netns", pid])
        run("nsenter", ["-t", pid, "-n", sys.executable, os.path.realpath(__file__), "lan-macvlan-dhcp", dev])
        return "ok"
    if verb == "lan-macvlan-dhcp" or verb == "lan-macvlan-renew":
        if len(args) != 1:
            fail("Unknown action: %s" % verb)
        dev = require_lan_name(args[0], MACVLAN_NAME)
        require_guest_netns()
        run("ip", ["link", "set", dev, "up"])
        lease = dhcp_lease(dev)
        run("ip", ["addr", "replace", "%s/%s" % (lease["address"], lease["prefix"]), "dev", dev])
        if lease.get("router"):
            run("ip", ["route", "replace", "default", "via", lease["router"], "dev", dev])
        if verb == "lan-macvlan-renew":
            while True:
                time.sleep(lease_wait_s(lease))
                run("ip", ["link", "set", dev, "up"])
                lease = dhcp_lease(dev)
                run("ip", ["addr", "replace", "%s/%s" % (lease["address"], lease["prefix"]), "dev", dev])
                if lease.get("router"):
                    run("ip", ["route", "replace", "default", "via", lease["router"], "dev", dev])
        else:
            keep_dhcp_lease(dev)
        return lease["address"]
    if verb == "lan-incus-macvlan-add":
        if len(args) != 2:
            fail("Unknown action: lan-incus-macvlan-add")
        dev = require_lan_name(args[1], MACVLAN_NAME)
        require_ethernet_lan_iface(args[0])
        if not incus_network_exists(dev):
            run("incus", ["network", "create", dev, "--type=macvlan", "parent=%s" % args[0]])
        allow_managed_network(dev)
        return "ok"
    if verb == "lan-incus-macvlan-del":
        if len(args) != 1:
            fail("Unknown action: lan-incus-macvlan-del")
        dev = require_lan_name(args[0], MACVLAN_NAME)
        deny_managed_network(dev)
        try:
            run("incus", ["network", "delete", dev])
        except Exception as error:
            if not re.search(r"not found|does not exist|Network not found", str(error), re.I):
                raise
        return "ok"
    if verb == "ping":
        return "ok"
    if verb == "cpu-energy":
        if args:
            fail("cpu-energy takes no arguments")
        if files is not None:
            def list_dir(path):
                prefix = path.rstrip("/") + "/"
                kids = set()
                for stored in files:
                    if stored.startswith(prefix):
                        kids.add(stored[len(prefix):].split("/")[0])
                return sorted(kids)

            def read_file(path):
                if path not in files:
                    raise OSError(path)
                return files[path]

            return json.dumps({"zones": cpu_energy_zones(list_dir, read_file)})
        return json.dumps({"zones": cpu_energy_zones(os.listdir, _read_text)})
    if verb == "incus-allow-backups":
        run("incus", ["project", "set", "user-%s" % uid, "restricted.backups=allow"])
        run("incus", ["project", "set", "user-%s" % uid, "restricted.snapshots=allow"])
        run("incus", ["project", "set", "user-%s" % uid, "restricted.devices.proxy=allow"])
        return "ok"
    if verb == "smart":
        d = resolve_disk(args[0] if args else "")
        if d["name"].startswith("pmem"):
            try:
                return run("smartctl", ["-d", "intellipm", "-j", "-a", d["path"]])
            except HelperError:
                return "{}"
        return run("smartctl", ["-n", "standby", "-j", "-a", d["path"]])
    if verb == "pmem-info":
        try:
            return run("ndctl", ["list", "-DRNH"])
        except HelperError:
            return "{}"
    if verb == "umount":
        d = resolve_disk(args[0] if args else "")
        if any(is_system_mount(m, user["home"]) for m in mounts(d)):
            fail("%s holds the system" % d["path"])
        if pool_member(d):
            fail("%s is in a pool" % d["path"])
        for m in sorted(mounts(d), key=len, reverse=True):
            run("umount", [m])
        return "ok"
    if verb == "mount":
        d = resolve_disk(args[0] if args else "")
        if any(is_system_mount(m, user["home"]) for m in mounts(d)):
            fail("%s holds the system" % d["path"])
        if pool_member(d):
            fail("%s is in a pool" % d["path"])
        if mounts(d):
            fail("%s is already mounted" % d["path"])
        nodes = [x for x in flat(d) if x is not d] if d.get("children") else [d]
        targets = [x for x in nodes if x.get("fstype") and x["fstype"] not in SKIP_FS]
        if not targets:
            fail("Nothing to mount")
        media = "/run/media/%s" % user["name"]
        prefix = media + "/"
        used = set()
        for dev in block_devices():
            for m in mounts(dev):
                if not m.startswith(prefix):
                    continue
                name = m[len(prefix):].split("/")[0]
                if name:
                    used.add(name)
        for t in targets:
            name = safe_mount_name(t.get("label")) or safe_mount_name(t.get("uuid")) or safe_mount_name(t.get("name")) or "disk"
            base = name
            n = 2
            while name in used:
                name = "%s-%s" % (base, n)
                n += 1
            used.add(name)
            parent = os.path.join("/run/media", user["name"])
            dest = os.path.join(parent, name)
            mkdir_p(dest)
            try:
                chown_path(parent)
            except OSError:
                pass
            chown_path(dest)
            flags = ["nosuid", "nodev"]
            if t.get("fstype") in FAT_FS:
                flags.extend(["uid=%s" % uid, "gid=%s" % gid])
            elif d["name"].startswith("pmem") and t.get("fstype") in ("ext4", "xfs"):
                flags.append("dax")
            run("mount", ["-o", ",".join(flags), t["path"], dest])
            if t.get("fstype") not in FAT_FS:
                chown_path(dest)
        return "ok"
    if verb == "format":
        fs_kind = args[1] if len(args) > 1 else ""
        if fs_kind not in ("blank", "ext4", "exfat"):
            fail("Choose blank, ext4 or exfat")
        d = resolve_disk(args[0] if args else "")
        if any(is_system_mount(m, user["home"]) for m in mounts(d)):
            fail("%s holds the system" % d["path"])
        if pool_member(d):
            fail("%s is in a pool" % d["path"])
        if mounts(d):
            fail("%s is in use. Unmount it first." % d["path"])
        if any(x is not d and x.get("type") != "part" for x in flat(d)):
            fail("%s is in use by encryption, LVM or RAID. Stop that first." % d["path"])
        if fs_kind in ("ext4", "exfat"):
            prog = "mkfs.ext4" if fs_kind == "ext4" else "mkfs.exfat"
            if not shutil.which(prog, path=HELPER_PATH):
                if fs_kind == "exfat":
                    fail("exFAT tools aren't installed on this computer (exfatprogs): mkfs.exfat")
                fail("mkfs.ext4 isn't installed on this computer")
        run("wipefs", ["-a", d["path"]])
        if fs_kind == "ext4":
            run("mkfs.ext4", ["-F", d["path"]])
        if fs_kind == "exfat":
            run("mkfs.exfat", [d["path"]])
        return "ok"
    if verb == "disks":
        skip = re.compile(r"^(zram|loop|sr|ram)|^mmcblk\d+boot|rpmb$")

        def disk_id(path):
            try:
                names = os.listdir("/dev/disk/by-id")
            except OSError:
                return path
            for name in names:
                if re.search(r"-part\d+$", name):
                    continue
                full = "/dev/disk/by-id/" + name
                try:
                    if realpath(full) == path:
                        return full
                except OSError:
                    continue
            return path

        use_cache = files is not None or fstab_text is None
        smart_cache = {}
        if use_cache:
            try:
                loaded = json.loads(read_text(SMART_CACHE))
                if isinstance(loaded, dict):
                    smart_cache = loaded
            except (OSError, ValueError, TypeError):
                pass
        ts = now()
        cache_dirty = False

        def health(path, serial):
            nonlocal cache_dirty
            cache_key = "%s|%s" % (path, serial or "")
            hit = smart_cache.get(cache_key)
            if isinstance(hit, dict) and isinstance(hit.get("at"), (int, float)) and ts - hit["at"] < SMART_CACHE_TTL:
                return hit.get("value")
            prev = hit.get("value") if isinstance(hit, dict) else None
            val = None
            try:
                smart_args = ["-d", "intellipm", "-j", "-a"] if path.startswith("/dev/pmem") else ["-n", "standby", "-j", "-a"]
                standby, parsed = parse_smart(json.loads(run("smartctl", smart_args + [path])))
                val = prev if standby else parsed
            except Exception as e:
                if re.search(r"\b(standby|sleep)\b", str(e), re.I) and prev is not None:
                    val = prev
            smart_cache[cache_key] = {"at": ts, "value": val}
            cache_dirty = True
            return val

        def pool_name(d):
            for m in mounts(d):
                if "/Pools/" in m:
                    return m.rsplit("/Pools/", 1)[-1].split("/")[0] or None
            uuids = {x.get("uuid") for x in flat(d) if x.get("uuid")}
            for l in fstab():
                if FSTAB_MARK in l and any(u in l for u in uuids):
                    return (l[l.index(FSTAB_MARK) + len(FSTAB_MARK) :].strip() or None)
            zmember = next((x for x in flat(d) if x.get("fstype") == "zfs_member"), None)
            if zmember and (zmember.get("uuid") or "") in zfs_guids:
                return zfs_guids[zmember["uuid"]]
            if zmember and (zmember.get("label") or "") in names_without_guid:
                return zmember.get("label")
            return None

        zfs_guids, names_without_guid = zfs_pool_ids()
        sleeps = sleep_map()
        out = []
        for d in block_devices():
            name = d.get("name") or ""
            if d.get("type") != "disk" or skip.search(name) or not int(d.get("size") or 0):
                continue
            allp = flat(d)
            mnt = [m for x in allp for m in (x.get("mountpoints") or []) if m]
            btrfs = next((x for x in allp if x.get("fstype") == "btrfs"), None)
            zmember = next((x for x in allp if x.get("fstype") == "zfs_member"), None)
            pool = pool_name(d)
            system = any(is_system_mount(m, user["home"]) for m in mnt)
            blank = not d.get("fstype") and not (d.get("children") or []) and not mnt
            nvme = d.get("tran") == "nvme" or name.startswith("nvme")
            rota = d.get("rota") in (True, 1, "1")
            role = "system" if system else "pool" if pool else "blank" if blank else "data"
            path = d.get("path")
            out.append({
                "path": path,
                "id": disk_id(path),
                "name": name,
                "model": (d.get("model") or "").strip() or None,
                "serial": d.get("serial"),
                "size": int(d.get("size") or 0),
                "kind": "pmem" if name.startswith("pmem") else "nvme" if nvme else "hdd" if rota else "ssd",
                "transport": d.get("tran"),
                "removable": d.get("rm") in (True, 1, "1") or d.get("hotplug") in (True, 1, "1"),
                "role": role,
                "pool": pool if role == "pool" else None,
                "mounted": len(mnt) > 0,
                "mounts": mnt,
                "btrfs": {"uuid": btrfs.get("uuid"), "label": btrfs.get("label"), "mounted": any(btrfs.get("mountpoints") or [])} if btrfs and role != "pool" else None,
                "zfs": {"pool": zmember.get("label")} if zmember and role != "pool" else None,
                "sleepMinutes": sleeps.get(d.get("serial")) if d.get("serial") else None,
                "health": health(path, d.get("serial")),
            })
        if cache_dirty and use_cache:
            smart_cache = {
                k: v for k, v in smart_cache.items()
                if isinstance(v, dict) and isinstance(v.get("at"), (int, float)) and ts - v["at"] < 3600
            }
            try:
                if files is None:
                    os.makedirs(os.path.dirname(SMART_CACHE), mode=0o700, exist_ok=True)
                write_text(SMART_CACHE, json.dumps(smart_cache))
            except OSError:
                pass
        return json.dumps(out)
    if verb == "pool-create":
        name = args[0] if args else ""
        profile = args[1] if len(args) > 1 else ""
        devs = list(args[2:])
        if not NAME.match(name or ""):
            fail("Pool names use a-z, 0-9 and -, starting with a letter")
        if profile not in ("single", "raid1", "raid10"):
            fail("Choose single, raid1 or raid10")
        if not devs or len(devs) > 16 or len(set(devs)) != len(devs):
            fail("Choose the drives for the pool")
        if profile == "raid1" and len(devs) < 2:
            fail("Mirroring needs at least 2 drives")
        if profile == "raid10" and len(devs) < 4:
            fail("RAID 10 needs at least 4 drives")
        if any(l.endswith("%s %s" % (FSTAB_MARK, name)) for l in fstab()):
            fail("There’s already a pool called %s" % name)
        for d in devs:
            blank_disk(d)
        meta = "dup" if len(devs) == 1 else ("raid10" if profile == "raid10" else "raid1")
        run("mkfs.btrfs", ["-L", "omarchy-%s" % name, "-d", profile, "-m", meta, *devs])
        try:
            run("udevadm", ["settle"])
        except Exception:
            pass
        uuid = (run("blkid", ["-s", "UUID", "-o", "value", devs[0]]) or "").strip()
        if not UUID.match(uuid):
            fail("The new pool has no UUID")
        mount_pool(name, uuid)
        return json.dumps({"name": name, "uuid": uuid, "mountpoint": mount_of(name)})
    if verb == "pool-add":
        name = args[0] if args else ""
        dev = args[1] if len(args) > 1 else ""
        mnt = pool_mount(name)
        blank_disk(dev)
        run("btrfs", ["device", "add", dev, mnt])
        run("btrfs", ["balance", "start", "--bg", "--full-balance", mnt])
        return "ok"
    if verb == "pool-import":
        name = args[0] if args else ""
        uuid = args[1] if len(args) > 1 else ""
        if not NAME.match(name or ""):
            fail("Pool names use a-z, 0-9 and -, starting with a letter")
        if not UUID.match(uuid or ""):
            fail("Choose a filesystem to import")
        fs0 = [x for d in block_devices() for x in flat(d) if x.get("uuid") == uuid]
        if not fs0 or any(x.get("fstype") != "btrfs" for x in fs0):
            fail("Only Btrfs filesystems can be imported")
        if any(any(m for m in (x.get("mountpoints") or []) if m) for x in fs0):
            fail("That filesystem is already mounted")
        if any(l.endswith("%s %s" % (FSTAB_MARK, name)) or ("UUID=%s " % uuid) in l for l in fstab()):
            fail("That pool or filesystem is already set up")
        mount_pool(name, uuid)
        return "ok"
    if verb == "pool-forget":
        name = args[0] if args else ""
        mnt = pool_mount(name)
        try:
            run("umount", [mnt])
        except Exception as e:
            if "not mounted" not in str(e):
                fail("%s is in use. Stop apps and shares using it, then try again." % name)
        kept = [l for l in fstab() if not l.endswith("%s %s" % (FSTAB_MARK, name))]
        write_text("/etc/fstab", ("\n".join(kept) + "\n") if kept else "")
        try:
            run("systemctl", ["daemon-reload"])
        except Exception:
            pass
        return "ok"
    if verb == "pool-scrub":
        run("btrfs", ["scrub", "start", pool_mount(args[0] if args else "")])
        return "ok"
    if verb == "pool-status":
        return json.dumps(pool_status_data(args[0] if args else ""))
    if verb == "sleep":
        d = disk(args[0] if args else "")
        if any(is_system_mount(m, user["home"]) for m in mounts(d)):
            fail("%s holds the system" % d["path"])
        try:
            m = int(args[1]) if len(args) > 1 else -1
        except (TypeError, ValueError):
            m = -1
        if m not in SLEEP_MINUTES:
            fail("Choose 0, 10, 20, 30, 60, 120 or 240 minutes")
        if d.get("rota") not in (True, 1, "1"):
            fail("Only spinning hard drives sleep")
        serial = d.get("serial") or ""
        if not re.match(r"^[\w.-]{1,64}\Z", serial):
            fail("This drive doesn’t report a serial number, so its setting can’t be kept")
        run("hdparm", ["-S", str(SLEEP_MINUTES[m]), d["path"]])
        try:
            text = read_text(UDEV_SLEEP)
        except OSError:
            text = ""
        needle = 'ENV{ID_SERIAL_SHORT}=="%s"' % serial
        lines = [l for l in text.split("\n") if l and not l.startswith("#") and needle not in l]
        hd = hdparm_path()
        lines = [re.sub(r'RUN\+="\S*hdparm ', lambda _match: 'RUN+="%s ' % hd, l) for l in lines]
        if m:
            lines.append('ACTION=="add", SUBSYSTEM=="block", ENV{DEVTYPE}=="disk", %s, RUN+="%s -S %s /dev/%%k"' % (needle, hdparm_path(), SLEEP_MINUTES[m]))
        write_text(UDEV_SLEEP, "%s\n" % "\n".join(lines) if lines else "")
        return "ok"
    if verb == "zfs-available":
        return "yes" if zfs_available() else "no"
    if verb == "zfs-pools":
        return json.dumps(zfs_pools_data())
    if verb == "zfs-importable":
        return json.dumps(zfs_importable_data())
    if verb == "zfs-create":
        name = args[0] if args else ""
        layout = args[1] if len(args) > 1 else ""
        devs = list(args[2:])
        if not NAME.match(name or ""):
            fail("Pool names use a-z, 0-9 and -, starting with a letter")
        min_n = {"stripe": 1, "mirror": 2, "raidz1": 3, "raidz2": 4}.get(layout)
        if not min_n:
            fail("Choose combined, mirror, raidz1 or raidz2")
        if not devs or len(devs) > 24 or len(set(devs)) != len(devs):
            fail("Choose the drives for the pool")
        if len(devs) < min_n:
            fail("That layout needs at least %s drives" % min_n)
        if name in zfs_pool_names():
            fail("There’s already a ZFS pool called %s" % name)
        if any(l.endswith("%s %s" % (FSTAB_MARK, name)) or l.endswith("%s %s" % (ZFS_MARK, name)) for l in fstab()):
            fail("There’s already a pool called %s" % name)
        for d in devs:
            blank_disk(d)
        ids = [by_id(d) for d in devs]
        mkdir_p(pools_dir)
        chown_path(pools_dir)
        vdev = ids if layout == "stripe" else [layout, *ids]
        run("zpool", ["create", "-o", "ashift=12", "-O", "compression=lz4", "-O", "atime=off", "-O", "xattr=sa", "-O", "acltype=posixacl", "-O", "setuid=off", "-O", "devices=off", "-O", "mountpoint=%s" % mount_of(name), name, *vdev])
        run("zpool", ["set", "cachefile=/etc/zfs/zpool.cache", name])
        ensure_zfs_services()
        chown_path(mount_of(name))
        return json.dumps({"name": name, "mountpoint": mount_of(name)})
    if verb == "zfs-import":
        name = args[0] if args else ""
        force = args[1] if len(args) > 1 else None
        if not ZFS_NAME.match(name or ""):
            fail("Bad pool name")
        if force not in (None, "force"):
            fail("Bad option")
        if name in zfs_pool_names():
            fail("%s is already imported" % name)
        run("zpool", ["import", "-N", *(["-f"] if force else []), name])
        try:
            listing = run("zfs", ["list", "-H", "-o", "name,mountpoint,canmount", "-r", name])
        except Exception:
            listing = ""
        datasets = [l.split("\t") for l in listing.split("\n") if l]
        bad = None
        for row in datasets:
            if len(row) < 3:
                continue
            n, mp, can = row[0], row[1], row[2]
            if can != "off" and mp.startswith("/") and any(mp == p or (p != "/" and mp.startswith(p + "/") and not mp.startswith(pools_dir + "/")) for p in PROTECTED):
                bad = (n, mp)
                break
        if bad:
            try:
                run("zpool", ["export", name])
            except Exception:
                pass
            fail("%s would be mounted at %s, a system folder, so the pool wasn’t imported. Change its mountpoint on the system it came from, or import it by hand." % bad)
        run("zfs", ["set", "setuid=off", name])
        run("zfs", ["set", "devices=off", name])
        run("zfs", ["mount", "-a"])
        run("zpool", ["set", "cachefile=/etc/zfs/zpool.cache", name])
        ensure_zfs_services()
        top = next((row[1] for row in datasets if row and row[0] == name), None)
        pretty = re.sub(r"^[^a-z]+", "p", re.sub(r"[^a-z0-9-]", "-", name.lower()))
        if top and top.startswith("/") and top != mount_of(pretty):
            mkdir_p(mount_of(pretty))
            chown_path(pools_dir)
            lines = [l for l in fstab() if not l.endswith("%s %s" % (ZFS_MARK, name))]
            while lines and lines[-1] == "":
                lines.pop()
            lines.append("%s %s none rbind,nosuid,nodev,nofail,x-systemd.requires=zfs-mount.service 0 0 %s %s" % (top, mount_of(pretty), ZFS_MARK, name))
            lines.append("")
            write_text("/etc/fstab", "\n".join(lines))
            try:
                run("systemctl", ["daemon-reload"])
            except Exception:
                pass
            run("mount", [mount_of(pretty)])
        return "ok"
    if verb == "zfs-scrub":
        run("zpool", ["scrub", zfs_pool_mount(args[0] if args else "")])
        return "ok"
    if verb == "zfs-export":
        name = args[0] if args else ""
        zfs_pool_mount(name)
        bind = next((l for l in fstab() if l.endswith("%s %s" % (ZFS_MARK, name))), None)
        bind_parts = bind.split() if bind else []
        bind_target = bind_parts[1] if len(bind_parts) >= 2 else None
        try:
            run("zpool", ["export", name])
        except Exception:
            fail("%s is in use. Stop apps and shares using it, then try again." % name)
        if bind_target:
            try:
                run("umount", ["-R", bind_target])
            except Exception as e:
                if "not mounted" not in str(e).lower():
                    fail("%s is in use. Stop apps and shares using it, then try again." % name)
        if bind:
            kept = [l for l in fstab() if l != bind]
            write_text("/etc/fstab", ("\n".join(kept) + "\n") if kept else "")
            try:
                run("systemctl", ["daemon-reload"])
            except Exception:
                pass
        return "ok"
    if verb == "pools":
        devs = [d for d in block_devices() if d.get("type") == "disk"]
        btrfs_out = []
        for p in fstab_pools():
            members = [d.get("path") for d in devs if any(x.get("uuid") == p["uuid"] for x in flat(d))]
            mounted = any(p["mountpoint"] in (x.get("mountpoints") or []) for d in devs for x in flat(d))
            size = free = None
            if mounted and files is None:
                try:
                    s = os.statvfs(p["mountpoint"])
                    size = s.f_blocks * s.f_frsize
                    free = s.f_bavail * s.f_frsize
                except OSError:
                    pass
            detail = None
            if mounted:
                try:
                    detail = pool_status_data(p["name"])
                except Exception:
                    detail = None
            errors = 0
            if detail:
                errors = sum(sum(v.values()) for v in (detail.get("devices") or {}).values())
            btrfs_out.append({
                "kind": "btrfs",
                "name": p["name"],
                "uuid": p["uuid"],
                "mountpoint": p["mountpoint"],
                "folder": "/Home/Pools/%s" % p["name"],
                "mounted": mounted,
                "devices": members,
                "size": size,
                "free": free,
                "profile": (detail or {}).get("profile"),
                "errors": errors,
                "scrub": (detail or {}).get("scrub"),
            })
        zfs_out = []
        if zfs_available():
            def virtual_of(real):
                home = user["home"]
                if real and real.startswith(home + "/"):
                    return "/Home" + real[len(home):]
                return None
            for z in zfs_pools_data():
                scan = z.get("scan") or ""
                z_errors = sum(d.get("errors") or 0 for d in (z.get("devices") or []))
                if z.get("errors") and z.get("errors") != "No known data errors":
                    z_errors += 1
                if re.search(r"in progress", scan):
                    scrub_state = "running"
                elif scan:
                    scrub_state = "finished"
                else:
                    scrub_state = "never"
                if re.search(r" 0B repaired.* 0 errors| with 0 errors", scan) or not scan:
                    scrub_errors = ""
                elif re.search(r"errors", scan):
                    scrub_errors = scan
                else:
                    scrub_errors = ""
                zfs_out.append({
                    "kind": "zfs",
                    "name": z["name"],
                    "uuid": "zfs:%s" % z["name"],
                    "mountpoint": z.get("mountpoint"),
                    "folder": virtual_of(z.get("folder")),
                    "mounted": True,
                    "devices": [d["path"] for d in (z.get("devices") or [])],
                    "size": z.get("size"),
                    "free": z.get("free"),
                    "profile": z.get("layout"),
                    "health": z.get("health"),
                    "errors": z_errors,
                    "scrub": {"state": scrub_state, "errors": scrub_errors, "started": None, "summary": scan},
                })
        return json.dumps(btrfs_out + zfs_out)
    if verb == "importable":
        known = {p["uuid"] for p in fstab_pools()}
        by_uuid = {}
        for d in block_devices():
            for x in flat(d):
                if x.get("fstype") == "btrfs" and x.get("uuid") and x["uuid"] not in known and not any(m for m in (x.get("mountpoints") or []) if m):
                    e = by_uuid.get(x["uuid"]) or {"uuid": x["uuid"], "label": x.get("label"), "devices": []}
                    e["devices"].append(x.get("path"))
                    by_uuid[x["uuid"]] = e
        out = [{"kind": "btrfs", **b} for b in by_uuid.values()]
        if zfs_available():
            for z in zfs_importable_data():
                out.append({"kind": "zfs", "uuid": "zfs:%s" % z["name"], "label": z["name"], "devices": [], "state": z.get("state"), "otherSystem": z.get("otherSystem"), "note": z.get("note")})
        return json.dumps(out)
    if verb == "grow-status":
        try:
            info = _system_layout(run, user, False)
        except Exception:
            return "null"
        return json.dumps(_drive_report(info, user, statvfs or os.statvfs))
    if verb == "grow-system":
        return json.dumps(_grow_system(run, user, stdin))
    fail("Unknown action: %s" % verb)

def main():
    verb = sys.argv[1] if len(sys.argv) > 1 else ""
    args = sys.argv[2:]
    stdin = sys.stdin.read() if verb == "grow-system" else None
    try:
        if os.geteuid() != 0:
            fail("Run this through sudo as the person who installed the connector")
        name = os.environ.get("SUDO_USER") or ""
        try:
            uid = int(os.environ.get("SUDO_UID") or "0")
        except ValueError:
            uid = 0
        if not name or not uid:
            fail("Run this through sudo as the person who installed the connector")
        try:
            pw = pwd.getpwnam(name)
        except KeyError:
            fail("Unknown user")
        if pw.pw_uid != uid:
            fail("Unknown user")
        sys.stdout.write("%s\n" % handle(verb, args, user={"name": name, "uid": uid, "gid": pw.pw_gid, "home": pw.pw_dir}, stdin=stdin))
    except HelperError as e:
        sys.stderr.write("%s\n" % e)
        sys.exit(2)
    except Exception:
        sys.stderr.write("The helper failed\n")
        sys.exit(1)

if __name__ == "__main__":
    main()
