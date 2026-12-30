#!/usr/bin/env python3
"""Session libvirt helper. Runs as the connector user: no sudo, no shell."""
import base64
import hashlib
import json
import os
import pwd
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

VERBS = frozenset([
    "status", "fetch", "disk-create", "seed", "define", "start", "shutdown",
    "reboot", "destroy", "suspend", "resume", "undefine", "drop-domain", "state", "vnc-path",
    "inspect", "stats", "ga-ping", "ga-exec", "ga-status",
    "write-nixos-config", "read-nixos-config",
    "disk-add", "disk-resize", "disk-delete", "blank-file", "change-media",
    "managedsave", "managedsave-remove",
    "snap-create", "snap-apply", "snap-delete", "snap-list",
    "backup", "backup-list", "backup-read", "backup-delete", "backup-import",
    "backup-files", "backup-chunk", "backup-put", "backup-retag", "migrate-probe",
    "guest-copy", "monitor", "usb-list", "attach-device", "detach-device", "dumpxml",
])
ARITY = {
    "status": (0, 0),
    "fetch": (2, 2),
    "disk-create": (2, 3),
    "seed": (2, 2),
    "define": (1, 1),
    "start": (1, 1),
    "shutdown": (1, 1),
    "reboot": (1, 1),
    "destroy": (1, 1),
    "suspend": (1, 1),
    "resume": (1, 1),
    "undefine": (1, 1),
    "drop-domain": (1, 1),
    "state": (0, 0),
    "vnc-path": (1, 1),
    "inspect": (1, 1),
    "stats": (0, 0),
    "ga-ping": (1, 1),
    "ga-exec": (1, 1),
    "ga-status": (2, 2),
    "write-nixos-config": (1, 1),
    "read-nixos-config": (1, 1),
    "disk-add": (3, 3),
    "disk-resize": (3, 4),
    "disk-delete": (2, 2),
    "blank-file": (2, 2),
    "change-media": (3, 3),
    "managedsave": (1, 1),
    "managedsave-remove": (1, 1),
    "snap-create": (2, 2),
    "snap-apply": (2, 2),
    "snap-delete": (2, 2),
    "snap-list": (2, 2),
    "backup": (2, 2),
    "backup-list": (0, 0),
    "backup-read": (1, 1),
    "backup-delete": (1, 1),
    "backup-import": (1, 1),
    "backup-files": (1, 1),
    "backup-chunk": (1, 1),
    "backup-put": (1, 1),
    "backup-retag": (2, 2),
    "migrate-probe": (0, 0),
    "guest-copy": (0, 0),
    "monitor": (1, 1),
    "usb-list": (0, 0),
    "attach-device": (1, 1),
    "detach-device": (1, 1),
    "dumpxml": (1, 1),
}
IMAGE_ID = re.compile(r"^[a-z0-9][a-z0-9.-]{1,63}$")
GUEST_ID = re.compile(r"^[a-f0-9]{8}$")
DOMAIN_NAME = re.compile(r"^omarchy-[0-9a-f]{8}$")
FILE_NAME = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
SEED_NAME = re.compile(r"^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,63}$")
DISK_ID = re.compile(r"^[a-z][a-z0-9]{0,15}$")
MAC = re.compile(r"^([0-9a-f]{2}:){5}[0-9a-f]{2}$")
GA_PATH = re.compile(r"^(?:/(?:[A-Za-z0-9._+-]+/)*[A-Za-z0-9._+-]+|[A-Za-z][A-Za-z0-9._+-]*)$")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
LIBVIRT = "qemu:///session"
LAN_HELPER = "/usr/local/libexec/omarchy-connector/helper.py"
WIRED_NEEDED = "A wired connection is needed."
ROOT_MESSAGE = "Run this as the person who installed the connector, not root"
CHECKSUM_MESSAGE = "The image didn’t match its checksum"
ARCH_MESSAGE = "That operating system isn’t available on this computer"
IDE_MESSAGE = "IDE is only available on the i440fx (pc) machine type"
NOT_RUNNING = "isn’t running"
CACHES = ("default", "none", "writeback", "writethrough", "directsync", "unsafe")
CPU_TYPES = ("host", "host-model", "max", "qemu64")
NICS = ("virtio", "e1000e", "e1000", "rtl8139")
VIDEOS = ("vga", "virtio", "bochs", "qxl", "cirrus", "none")
BUSES = ("virtio", "sata", "scsi", "ide")
DEFINE_FIELDS = {
    "id", "name", "memoryMb", "sockets", "cores", "cpuType", "mac", "firmware",
    "arch", "machineType", "nic", "video", "kvm", "tablet", "acpi", "agent",
    "bootMenu", "notes", "linkDown", "boot", "disks", "portForwards", "filesystems",
    "usbDevices", "monitors", "lanIdentity", "osId", "familyId", "nixos",
}
USB_FIELDS = {"vendorId", "productId", "serial"}
HEX4 = re.compile(r"^[0-9a-f]{4}$")
SNAP_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")
BACKUP_ID = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,150}$")
TARGET_NAME = re.compile(r"^(?:vd|sd|hd)[a-z]$")
MONITOR_COMMANDS = frozenset([
    "info", "help", "?", "system_reset", "system_powerdown", "system_wakeup",
    "sendkey", "stop", "cont", "c", "nmi", "mouse_move", "mouse_button",
    "balloon", "set_link",
])
DISK_FIELDS = {"id", "device", "bus", "format", "role", "cache", "discard", "file"}
FORWARD_FIELDS = {"protocol", "hostPort", "guestPort"}
FS_FIELDS = {"source", "target", "readonly"}
GA_EXEC_FIELDS = {"path", "args", "input", "capture"}
NIXOS_FS_SOURCE = "nixos-config"
NIXOS_FS_TARGET = "modc-nixos-config"
NIXOS_CONFIG_MAX = 512 * 1024

class HelperError(Exception):
    def __init__(self, message):
        super().__init__(message)
        self.message = message

def default_data_dir():
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    return os.path.join(base, "omarchy-connector")

def default_run(cmd, args, input=None):
    env = dict(os.environ)
    env["LC_ALL"] = "C"
    timeout = 30
    if cmd == "qemu-img" and args and args[0] in ("convert", "create"):
        timeout = 6 * 60 * 60 if args[0] == "convert" and "-c" in args else 30 * 60
    elif cmd == "qemu-img" and args and args[0] in ("snapshot", "resize"):
        timeout = 10 * 60
    elif cmd == "xorriso":
        timeout = 120
    try:
        kw = {"capture_output": True, "text": True, "timeout": timeout, "env": env}
        if input is None:
            kw["stdin"] = subprocess.DEVNULL
        else:
            kw["input"] = input
        r = subprocess.run([cmd, *args], **kw)
    except FileNotFoundError:
        raise HelperError("%s is not installed" % cmd)
    except subprocess.TimeoutExpired:
        raise HelperError("%s took too long" % cmd)
    if r.returncode:
        msg = (r.stderr or r.stdout or ("%s failed" % cmd)).strip().split("\n")[-1][:300]
        raise HelperError("%s: %s" % (cmd, msg) if msg else "%s failed" % cmd)
    return r.stdout

def probe(run, cmd, args):
    try:
        out = run(cmd, args)
    except Exception:
        return None
    return out if isinstance(out, str) else None

def version_of(text):
    if not text:
        return None
    found = re.search(r"(\d+\.\d+(?:\.\d+)*)", text)
    return found.group(1) if found else None

def memory_mb(text):
    for line in (text or "").splitlines():
        if not line.startswith("MemTotal:"):
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            return int(parts[1]) // 1024
    return 0

def free_gb(path):
    try:
        st = os.statvfs(path)
    except OSError:
        return 0
    return int(round((st.f_bavail * (st.f_frsize or st.f_bsize)) / 1024 ** 3))

def read_meminfo():
    try:
        with open("/proc/meminfo", encoding="utf-8") as fh:
            return fh.read()
    except OSError:
        return ""

def host_arch(uname):
    machine = uname if isinstance(uname, str) else os.uname().machine
    return "arm64" if machine in ("aarch64", "arm64") else "amd64"

VIDEO_DEVICES = {
    "vga": "VGA",
    "bochs": "bochs-display",
    "virtio": "virtio-vga",
    "qxl": "qxl-vga",
    "cirrus": "cirrus-vga",
}
MULTI_HEAD = ("virtio", "qxl")

def video_models(run, arch):
    if arch == "arm64":
        return ["virtio", "none"]
    text = probe(run, "qemu-system-x86_64", ["-device", "help"]) or ""
    extra = []
    if '"bochs-display"' in text:
        extra.append("bochs")
    if '"virtio-vga"' in text:
        extra.append("virtio")
    if '"qxl-vga"' in text:
        extra.append("qxl")
    if '"cirrus-vga"' in text:
        extra.append("cirrus")
    return ["vga", *extra, "none"]

def multi_head_models(run, arch, models):
    if arch == "arm64":
        return ["virtio"] if "virtio" in models else []
    found = []
    for model in models:
        device = VIDEO_DEVICES.get(model)
        if not device:
            continue
        text = probe(run, "qemu-system-x86_64", ["-device", "%s,help" % device])
        if text is None:
            return None
        if "max_outputs=" in text:
            found.append(model)
    return found

def status_report(run, data_dir, kvm_path, uname, meminfo):
    if data_dir is None:
        data_dir = default_data_dir()
    if kvm_path is None:
        kvm_path = "/dev/kvm"
    if meminfo is None:
        meminfo = read_meminfo()
    virsh_ver = probe(run, "virsh", ["--version"])
    qemu = probe(run, "qemu-img", ["--version"])
    arch = host_arch(uname)
    models = video_models(run, arch)
    heads = multi_head_models(run, arch, models)
    body = {
        "libvirt": virsh_ver is not None and qemu is not None,
        "kvm": os.access(kvm_path, os.R_OK | os.W_OK),
        "arch": arch,
        "threads": os.cpu_count() or 1,
        "memoryMb": memory_mb(meminfo),
        "freeGb": free_gb(data_dir),
        "passt": bool(shutil.which("passt")),
        "xorriso": bool(shutil.which("xorriso")),
        "videoModels": models,
        **({"multiHeadModels": heads} if heads is not None else {}),
        "qemu": version_of(qemu),
        "libvirtVersion": version_of(virsh_ver),
        "hostname": socket.gethostname(),
        "wiredLan": current_lan_link(run).get("ok") is True,
        # The root helper that makes macvtaps: installed only with storage or containers allowed.
        "lanHelper": os.access(LAN_HELPER, os.X_OK),
    }
    return json.dumps(body)

def catalog_url_ok(url):
    if not isinstance(url, str) or len(url) < 8 or len(url) > 500:
        return False
    if not url.startswith("https://") or "@" in url:
        return False
    return not any(ch.isspace() for ch in url)

def find_checksum(text, file, algorithm):
    length = 128 if algorithm == "sha512" else 64
    for raw in text.split("\n"):
        line = raw.strip()
        m = re.match(r"^([0-9a-fA-F]+)\s+\*?(.+)$", line)
        if m and os.path.basename(m.group(2).strip()) == file and len(m.group(1)) == length:
            return m.group(1).lower()
        m = re.match(r"^SHA\d+\s*\((.+)\)\s*=\s*([0-9a-fA-F]+)$", line)
        if m and os.path.basename(m.group(1)) == file and len(m.group(2)) == length:
            return m.group(2).lower()
    return None

def xml_escape(s):
    return (
        str(s)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("'", "&apos;")
        .replace('"', "&quot;")
    )

def xml_chars(s):
    for ch in str(s):
        c = ord(ch)
        if c in (0x9, 0xA, 0xD):
            continue
        if 0x20 <= c <= 0xD7FF or 0xE000 <= c <= 0xFFFD or 0x10000 <= c <= 0x10FFFF:
            continue
        return False
    return True

def emit_progress(n):
    sys.stderr.write("PROGRESS %d\n" % n)
    sys.stderr.flush()

def ensure_dir(path, mode=0o700):
    os.makedirs(path, mode=mode, exist_ok=True)
    try:
        os.chmod(path, mode)
    except OSError:
        pass
    return os.path.realpath(path)

def inside(path, root):
    path = os.path.realpath(path)
    root = os.path.realpath(root)
    return path == root or path.startswith(root + os.sep)

def require_inside(path, root):
    real = os.path.realpath(path)
    if not inside(real, root):
        raise HelperError("That path isn’t allowed")
    return real

def images_root(data_dir):
    return os.path.join(os.path.realpath(data_dir), "vm-images")

def guest_root(data_dir, guest_id):
    return os.path.join(os.path.realpath(data_dir), "vms", guest_id)

def nixos_configs_root(data_dir):
    return os.path.join(os.path.realpath(data_dir), "nixos-configs")

def nixos_config_root(data_dir, guest_id):
    root = ensure_dir(nixos_configs_root(data_dir))
    path = os.path.join(root, guest_id)
    ensure_dir(path)
    return require_inside(path, root)

def domain(guest_id):
    return "omarchy-%s" % guest_id

def virsh(run, *args):
    out = run("virsh", ["-c", LIBVIRT, *args])
    return out if isinstance(out, str) else ""

def parse_image_id(value):
    if not isinstance(value, str):
        raise HelperError("Unknown action")
    if IMAGE_ID.fullmatch(value) is None:
        raise HelperError("Not an image: %s" % value[:200])
    return value

def parse_guest_id(value):
    if not isinstance(value, str):
        raise HelperError("Unknown action")
    if GUEST_ID.fullmatch(value) is None:
        raise HelperError("Not a virtual machine: %s" % value[:200])
    return value

def parse_size_gb(value):
    if type(value) is int:
        n = value
    elif isinstance(value, str) and re.fullmatch(r"[0-9]+", value):
        n = int(value)
    else:
        raise HelperError("Disk size must be between 1 and 4096 GB")
    if n < 1 or n > 4096:
        raise HelperError("Disk size must be between 1 and 4096 GB")
    return n

def is_int(value):
    return type(value) is int

def read_object(stdin):
    if isinstance(stdin, bytes):
        stdin = stdin.decode("utf-8")
    if not isinstance(stdin, str) or not stdin.strip():
        raise HelperError("Expected a JSON object")
    try:
        data = json.loads(stdin)
    except json.JSONDecodeError:
        raise HelperError("Expected a JSON object")
    if not isinstance(data, dict):
        raise HelperError("Expected a JSON object")
    return data

def fetch_bytes(url, fetch):
    if fetch is not None:
        data = fetch(url)
        if isinstance(data, str):
            data = data.encode("utf-8")
        if not isinstance(data, (bytes, bytearray)):
            raise HelperError("Couldn’t download that file")
        return bytes(data)
    try:
        with urllib.request.urlopen(url, timeout=120) as resp:
            return resp.read()
    except Exception:
        raise HelperError("Couldn’t download that file")

def write_image(url, part, algorithm, fetch):
    hasher = hashlib.new(algorithm)
    if fetch is not None:
        data = fetch_bytes(url, fetch)
        hasher.update(data)
        fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        emit_progress(100)
        return hasher.hexdigest()
    try:
        resp = urllib.request.urlopen(url, timeout=120)
    except Exception:
        raise HelperError("Couldn’t download that file")
    try:
        total = 0
        try:
            total = int(resp.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            total = 0
        got = 0
        last = -1
        fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as fh:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                fh.write(chunk)
                hasher.update(chunk)
                got += len(chunk)
                if total:
                    pct = min(99, int(got * 100 / total))
                    if pct != last:
                        last = pct
                        emit_progress(pct)
        emit_progress(100)
        return hasher.hexdigest()
    except HelperError:
        raise
    except Exception:
        raise HelperError("Couldn’t download that file")
    finally:
        try:
            resp.close()
        except Exception:
            pass

def expected_checksum(img, fetch):
    sha = img.get("sha256")
    if isinstance(sha, str) and re.fullmatch(r"[0-9a-fA-F]{64}", sha):
        return "sha256", sha.lower()
    sums = img.get("checksums")
    if not isinstance(sums, dict):
        raise HelperError("That image has no checksum")
    algorithm = sums.get("algorithm")
    if algorithm not in ("sha256", "sha512"):
        raise HelperError("That image has no checksum")
    sum_url = sums.get("url")
    if not catalog_url_ok(sum_url):
        raise HelperError("The catalog address must be https")
    text = fetch_bytes(sum_url, fetch).decode("utf-8", "replace")
    name = os.path.basename(urllib.parse.urlparse(img.get("url") or "").path)
    found = find_checksum(text, name, algorithm)
    if not found:
        raise HelperError("That image’s checksum list doesn’t include this image")
    return algorithm, found

def do_fetch(args, fetch, data_dir, uname):
    image_id = parse_image_id(args[0])
    catalog_url = args[1]
    if not catalog_url_ok(catalog_url):
        raise HelperError("The catalog address must be https")
    raw = fetch_bytes(catalog_url, fetch)
    try:
        catalog = json.loads(raw)
    except json.JSONDecodeError:
        raise HelperError("The catalog isn’t valid")
    if not isinstance(catalog, dict) or catalog.get("version") != 1 or not isinstance(catalog.get("images"), list):
        raise HelperError("The catalog isn’t valid")
    img = None
    for key in ("encryptedImages", "images"):
        items = catalog.get(key)
        if not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, dict) and item.get("id") == image_id:
                img = item
                break
        if img is not None:
            break
    if img is None or img.get("arch") != host_arch(uname):
        raise HelperError(ARCH_MESSAGE)
    img_url = img.get("url")
    if not catalog_url_ok(img_url):
        raise HelperError("The catalog address must be https")
    algorithm, expected = expected_checksum(img, fetch)
    root = ensure_dir(images_root(data_dir))
    final = os.path.join(root, image_id)
    part = final + ".part"
    require_inside(final, root)
    require_inside(part, root)
    try:
        digest = write_image(img_url, part, algorithm, fetch)
        if digest != expected:
            raise HelperError(CHECKSUM_MESSAGE)
        os.replace(part, final)
        try:
            os.chmod(final, 0o600)
        except OSError:
            pass
    except Exception:
        try:
            os.remove(part)
        except OSError:
            pass
        raise
    return os.path.realpath(final)

def finish_part(part, final):
    if not os.path.isfile(part):
        fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
    os.replace(part, final)

def do_disk_create(args, run, data_dir):
    guest_id = parse_guest_id(args[0])
    size = parse_size_gb(args[1])
    guest = ensure_dir(guest_root(data_dir, guest_id))
    final = os.path.join(guest, "disk.qcow2")
    part = final + ".part"
    require_inside(final, guest)
    require_inside(part, guest)
    try:
        if os.path.exists(part):
            os.remove(part)
        if len(args) == 3:
            image_id = parse_image_id(args[2])
            image = os.path.join(images_root(data_dir), image_id)
            image = require_inside(image, images_root(data_dir))
            if not os.path.isfile(image):
                raise HelperError("That image isn’t downloaded")
            run("qemu-img", ["convert", "-O", "qcow2", image, part])
            run("qemu-img", ["resize", part, "%dG" % size])
        else:
            run("qemu-img", ["create", "-f", "qcow2", part, "%dG" % size])
        finish_part(part, final)
    except Exception:
        try:
            os.remove(part)
        except OSError:
            pass
        raise
    return "ok"

def do_seed(args, stdin, run, data_dir):
    guest_id = parse_guest_id(args[0])
    name = args[1]
    if name not in ("seed", "answer"):
        raise HelperError("Unknown action")
    body = read_object(stdin)
    extra = set(body) - {"label", "files"}
    if extra:
        raise HelperError("Unexpected field")
    label = body.get("label")
    files = body.get("files")
    if label not in ("cidata", "OMARCHY_ANSWER") or not isinstance(files, dict):
        raise HelperError("Invalid seed")
    if name == "seed" and label != "cidata":
        raise HelperError("Invalid seed")
    if name == "answer" and label != "OMARCHY_ANSWER":
        raise HelperError("Invalid seed")
    if len(files) > 8:
        raise HelperError("Invalid seed")
    total = 0
    names = []
    for fname, text in files.items():
        if not isinstance(fname, str) or SEED_NAME.fullmatch(fname) is None or fname in (".", ".."):
            raise HelperError("Invalid seed")
        if not isinstance(text, str):
            raise HelperError("Invalid seed")
        size = len(text.encode("utf-8"))
        if size > 256 * 1024:
            raise HelperError("That seed is too large")
        total += size
        names.append(fname)
    if total > 1024 * 1024:
        raise HelperError("That seed is too large")
    guest = ensure_dir(guest_root(data_dir, guest_id))
    output = os.path.join(guest, "%s.iso" % name)
    require_inside(output, guest)
    work = tempfile.mkdtemp(prefix="%s." % name, dir=guest)
    require_inside(work, guest)
    here = os.getcwd()
    try:
        for fname, text in files.items():
            path = os.path.join(work, fname)
            require_inside(path, work)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(text)
        os.chdir(work)
        run("xorriso", ["-as", "mkisofs", "-quiet", "-output", output, "-volid", label, "-joliet", "-rock", *names])
    finally:
        try:
            os.chdir(here)
        except OSError:
            pass
        shutil.rmtree(work, ignore_errors=True)
    return "ok"

def require_bool(spec, key):
    value = spec.get(key)
    if type(value) is not bool:
        raise HelperError("Invalid %s" % key)
    return value

def require_int(spec, key, lo, hi):
    value = spec.get(key)
    if not is_int(value) or value < lo or value > hi:
        raise HelperError("Invalid %s" % key)
    return value

def resolve_disk_file(data_dir, guest_id, disk):
    role = disk.get("role")
    guest = guest_root(data_dir, guest_id)
    if role == "seed":
        return require_inside(os.path.join(guest, "seed.iso"), guest)
    if role == "answer":
        return require_inside(os.path.join(guest, "answer.iso"), guest)
    name = disk.get("file")
    if isinstance(name, str) and name.startswith("image:"):
        image_id = parse_image_id(name[6:])
        root = images_root(data_dir)
        return require_inside(os.path.join(root, image_id), root)
    if not isinstance(name, str) or FILE_NAME.fullmatch(name) is None or name in (".", ".."):
        raise HelperError("Invalid disk file")
    if os.path.basename(name) != name:
        raise HelperError("Invalid disk file")
    return require_inside(os.path.join(guest, name), guest)

def validate_disk(disk):
    if not isinstance(disk, dict):
        raise HelperError("Invalid disk")
    if set(disk) - DISK_FIELDS:
        raise HelperError("Unexpected field")
    disk_id = disk.get("id")
    if not isinstance(disk_id, str) or DISK_ID.fullmatch(disk_id) is None:
        raise HelperError("Invalid disk")
    if disk.get("device") not in ("disk", "cdrom"):
        raise HelperError("Invalid disk")
    if disk.get("bus") not in BUSES:
        raise HelperError("Invalid disk")
    if disk.get("format") not in ("qcow2", "raw"):
        raise HelperError("Invalid disk")
    if "role" in disk and disk["role"] not in (None, "seed", "answer"):
        raise HelperError("Invalid disk")
    if "cache" in disk and disk["cache"] not in CACHES:
        raise HelperError("Invalid disk")
    if "discard" in disk and type(disk["discard"]) is not bool:
        raise HelperError("Invalid disk")
    if "file" in disk and not isinstance(disk.get("file"), str):
        raise HelperError("Invalid disk")
    return disk

def validate_forward(fwd):
    if not isinstance(fwd, dict):
        raise HelperError("Invalid port forward")
    if set(fwd) - FORWARD_FIELDS:
        raise HelperError("Unexpected field")
    if fwd.get("protocol") not in ("tcp", "udp"):
        raise HelperError("Invalid port forward")
    if not is_int(fwd.get("hostPort")) or not (40000 <= fwd["hostPort"] <= 49999):
        raise HelperError("Invalid port forward")
    if not is_int(fwd.get("guestPort")) or not (1 <= fwd["guestPort"] <= 65535):
        raise HelperError("Invalid port forward")
    return fwd

def validate_filesystem(fs):
    if not isinstance(fs, dict):
        raise HelperError("Invalid filesystem")
    if set(fs) - FS_FIELDS:
        raise HelperError("Unexpected field")
    if fs.get("source") != NIXOS_FS_SOURCE:
        raise HelperError("Invalid filesystem")
    if fs.get("target") != NIXOS_FS_TARGET:
        raise HelperError("Invalid filesystem")
    if "readonly" in fs and type(fs["readonly"]) is not bool:
        raise HelperError("Invalid filesystem")
    return fs

def validate_usb_device(device):
    if not isinstance(device, dict) or set(device) - USB_FIELDS:
        raise HelperError("Invalid usb device")
    vendor = device.get("vendorId")
    product = device.get("productId")
    if not isinstance(vendor, str) or HEX4.fullmatch(vendor) is None:
        raise HelperError("Invalid usb device")
    if not isinstance(product, str) or HEX4.fullmatch(product) is None:
        raise HelperError("Invalid usb device")
    if "serial" in device and device["serial"] is not None:
        serial = device["serial"]
        if not isinstance(serial, str) or len(serial) > 128 or "\0" in serial:
            raise HelperError("Invalid usb device")
    return device

def validate_spec(spec, guest_id, arch):
    if set(spec) - DEFINE_FIELDS:
        raise HelperError("Unexpected field")
    if spec.get("id") != guest_id:
        raise HelperError("Invalid id")
    name = spec.get("name")
    if not isinstance(name, str) or not (1 <= len(name) <= 64) or not xml_chars(name):
        raise HelperError("Invalid name")
    require_int(spec, "memoryMb", 256, 1048576)
    require_int(spec, "sockets", 1, 16)
    require_int(spec, "cores", 1, 256)
    if spec.get("cpuType") not in CPU_TYPES:
        raise HelperError("Invalid cpuType")
    mac = spec.get("mac")
    if not isinstance(mac, str) or MAC.fullmatch(mac) is None or int(mac.split(":")[0], 16) & 1:
        raise HelperError("Invalid mac")
    if spec.get("firmware") not in ("bios", "efi"):
        raise HelperError("Invalid firmware")
    if spec.get("arch") not in ("amd64", "arm64") or spec["arch"] != arch:
        raise HelperError(ARCH_MESSAGE)
    if spec.get("machineType") not in ("q35", "pc"):
        raise HelperError("Invalid machineType")
    if spec.get("nic") not in NICS:
        raise HelperError("Invalid nic")
    if spec.get("video") not in VIDEOS:
        raise HelperError("Invalid video")
    if "monitors" in spec:
        monitors = spec["monitors"]
        if type(monitors) is not int or monitors < 1 or monitors > 4:
            raise HelperError("Invalid monitors")
    for key in ("kvm", "tablet", "acpi", "agent", "bootMenu"):
        require_bool(spec, key)
    if "linkDown" in spec:
        require_bool(spec, "linkDown")
    notes = spec.get("notes", "")
    if not isinstance(notes, str) or len(notes) > 8000 or not xml_chars(notes):
        raise HelperError("Invalid notes")
    boot = spec.get("boot")
    if not isinstance(boot, list) or not boot or not all(isinstance(b, str) for b in boot) or len(boot) != len(set(boot)):
        raise HelperError("Invalid boot")
    disks = spec.get("disks")
    if not isinstance(disks, list) or not (1 <= len(disks) <= 8):
        raise HelperError("Invalid disks")
    seen = set()
    for disk in disks:
        validate_disk(disk)
        if disk["id"] in seen:
            raise HelperError("Invalid disks")
        seen.add(disk["id"])
    for item in boot:
        if not isinstance(item, str) or (item != "net" and item not in seen):
            raise HelperError("Invalid boot")
    forwards = spec.get("portForwards", [])
    if not isinstance(forwards, list) or len(forwards) > 32:
        raise HelperError("Invalid port forwards")
    for fwd in forwards:
        validate_forward(fwd)
    filesystems = spec.get("filesystems", [])
    if not isinstance(filesystems, list) or len(filesystems) > 4:
        raise HelperError("Invalid filesystems")
    for fs in filesystems:
        validate_filesystem(fs)
    usb = spec.get("usbDevices", [])
    if not isinstance(usb, list) or len(usb) > 16:
        raise HelperError("Invalid usb device")
    for dev in usb:
        validate_usb_device(dev)
    if spec.get("arch") != "arm64" and spec.get("machineType") == "q35":
        for disk in disks:
            if disk.get("bus") == "ide":
                raise HelperError(IDE_MESSAGE)
    if "lanIdentity" in spec and type(spec.get("lanIdentity")) is not bool:
        raise HelperError("Invalid lanIdentity")
    if "osId" in spec and (not isinstance(spec.get("osId"), str) or len(spec.get("osId")) > 200 or "\0" in spec.get("osId")):
        raise HelperError("Invalid osId")
    if "familyId" in spec and (not isinstance(spec.get("familyId"), str) or len(spec.get("familyId")) > 64 or "\0" in spec.get("familyId")):
        raise HelperError("Invalid familyId")
    if "nixos" in spec and type(spec.get("nixos")) is not bool:
        raise HelperError("Invalid nixos")
    return spec

def disk_targets(disks, bus_of):
    sd = vd = hd = 0
    out = {}
    for disk in disks:
        bus = bus_of(disk)
        if bus == "virtio":
            out[disk["id"]] = "vd" + chr(97 + vd)
            vd += 1
        elif bus == "ide":
            out[disk["id"]] = "hd" + chr(97 + hd)
            hd += 1
        else:
            out[disk["id"]] = "sd" + chr(97 + sd)
            sd += 1
    return out

def hostdev_serial_ok(serial):
    if not isinstance(serial, str) or not serial:
        return False
    if re.search(r"[<>&'\"]", serial):
        return False
    return re.fullmatch(r"[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?", serial) is not None

def hostdev_xml(device):
    serial = device.get("serial") or ""
    ser = "<serial>%s</serial>" % xml_escape(serial) if hostdev_serial_ok(serial) else ""
    return (
        "<hostdev mode='subsystem' type='usb' managed='yes'>"
        "<source startupPolicy='optional'>"
        "<vendor id='0x%s'/><product id='0x%s'/>%s"
        "</source></hostdev>" % (device["vendorId"], device["productId"], ser)
    )

def sanitize_hostname(name, guest_id=""):
    text = re.sub(r"[^a-z0-9-]+", "-", str(name or "").lower())
    text = re.sub(r"^-+|-+$", "", text)[:63]
    text = re.sub(r"-+$", "", text)
    return text or (("machine-%s" % guest_id) if guest_id else "")

def hostname_taken(guest_host, server_host):
    published = sanitize_hostname(guest_host)
    server = str(server_host or "")
    if not published or not server:
        return False
    short = server.split(".")[0]
    return published == sanitize_hostname(server) or published == sanitize_hostname(short)

def current_lan_link(run):
    try:
        route = str(run("ip", ["-o", "route", "show", "default"]) or "")
    except Exception:
        return {"ok": False, "reason": WIRED_NEEDED}
    match = re.search(r"^default\b.*\bdev\s+(\S+)", route, re.M)
    iface = match.group(1) if match else ""
    if not iface:
        return {"ok": False, "reason": WIRED_NEEDED}
    try:
        links = json.loads(run("ip", ["-j", "link", "show", "dev", iface]) or "[]")
    except Exception:
        return {"ok": False, "reason": WIRED_NEEDED}
    link = None
    if isinstance(links, list):
        link = next((row for row in links if isinstance(row, dict) and row.get("ifname") == iface), links[0] if links else None)
    link_type = str((link or {}).get("link_type") or "")
    kind = 1 if link_type == "ether" else int((link or {}).get("type") or 0)
    wireless = False
    try:
        wireless = bool(re.search(r"\bwifi\b", str(run("ip", ["-d", "link", "show", "dev", iface]) or ""), re.I))
    except Exception:
        wireless = False
    if not wireless:
        try:
            run("ls", ["/sys/class/net/%s/wireless" % iface])
            wireless = True
        except Exception:
            wireless = False
    if not wireless:
        try:
            info = str(run("iw", ["dev", iface, "info"]) or "")
            wireless = bool(re.search(r"^\s*Interface\s+\S+", info, re.M) or re.search(r"\btype\s+(managed|AP|IBSS|mesh point)\b", info))
        except Exception:
            wireless = False
    if wireless or kind != 1 or not iface:
        return {"ok": False, "reason": WIRED_NEEDED}
    return {"ok": True, "iface": iface}

def macvtap_name(guest_id):
    return "mv-%s" % guest_id

def lan_helper_user():
    try:
        return pwd.getpwuid(os.geteuid()).pw_name
    except KeyError:
        return os.environ.get("USER") or ""

def _no_new_privs():
    """True when this process cannot raise privileges. sudo then refuses to run as root."""
    try:
        with open("/proc/self/status", "r", encoding="utf-8", errors="replace") as status:
            for line in status:
                if line.startswith("NoNewPrivs:"):
                    return line.split(":", 1)[1].strip() == "1"
    except OSError:
        return False
    return False

def helper_exec_argv(cmd, args, no_new_privs=None, systemd_run=None):
    """How a root helper starts. The connector keeps NoNewPrivileges, so sudo runs in a sibling user unit."""
    argv = [cmd, *list(args or [])]
    if no_new_privs is None:
        no_new_privs = _no_new_privs()
    if systemd_run is None:
        systemd_run = shutil.which("systemd-run") or ""
    if no_new_privs and systemd_run:
        return [systemd_run, "--user", "--quiet", "--wait", "--collect", "--pipe", "-p", "KillMode=process", "--", *argv]
    return argv

def lan_helper(run, verb, args):
    argv = helper_exec_argv("sudo", ["-n", LAN_HELPER, verb, *args])
    return run(argv[0], argv[1:])

def ensure_macvtap(run, spec):
    guest_id = spec["id"]
    published = sanitize_hostname(spec.get("name"), guest_id)
    if hostname_taken(published, socket.gethostname()):
        raise HelperError("A guest cannot use this server’s name.")
    tap = macvtap_name(guest_id)
    mac = str(spec.get("mac") or "").lower()
    try:
        shown = str(run("ip", ["link", "show", "dev", tap]) or "")
        # Reused only while it still carries the VM's MAC; otherwise the helper sets it.
        have = re.search(r"link/ether\s+([0-9a-f:]{17})", shown, re.I)
        if not mac or (have and have.group(1).lower() == mac):
            spec["lanTap"] = tap
            return tap
    except Exception:
        pass
    link = current_lan_link(run)
    if not link.get("ok"):
        raise HelperError(link.get("reason") or WIRED_NEEDED)
    spec["lanIface"] = link["iface"]
    # With the VM's own MAC: a macvtap delivers by destination MAC.
    lan_helper(run, "lan-macvtap-add", [link["iface"], tap, lan_helper_user()] + ([mac] if mac else []))
    spec["lanTap"] = tap
    return tap

def drop_macvtap(run, guest_id):
    try:
        lan_helper(run, "lan-macvtap-del", [macvtap_name(guest_id)])
    except Exception:
        pass

def vm_nic_xml(spec, forwards, boot):
    down = "<link state='down'/>" if spec.get("linkDown") else ""
    if spec.get("lanIdentity") is True:
        tap = spec.get("lanTap") or macvtap_name(spec["id"])
        return (
            "<interface type='ethernet'><target dev='%s' managed='no'/><mac address='%s'/><model type='%s'/>%s%s</interface>"
            % (tap, spec["mac"], spec["nic"], down, boot)
        )
    return (
        "<interface type='user'><backend type='passt'/><mac address='%s'/><model type='%s'/>%s%s%s</interface>"
        % (spec["mac"], spec["nic"], down, forwards, boot)
    )

def domain_xml(spec, guest_dir, kvm_usable, uuid, files):
    arm = spec["arch"] == "arm64"
    use_kvm = kvm_usable and spec["kvm"]
    boot = spec["boot"]

    def bus_of(disk):
        if arm and disk["bus"] in ("sata", "ide"):
            return "scsi"
        return disk["bus"]

    def order(disk_id):
        if disk_id in boot:
            return "<boot order='%d'/>" % (boot.index(disk_id) + 1)
        return ""

    names = disk_targets(spec["disks"], bus_of)
    forwards = "".join(
        "<portForward proto='%s'><range start='%d' to='%d'/></portForward>"
        % (fwd["protocol"], fwd["hostPort"], fwd["guestPort"])
        for fwd in spec.get("portForwards") or []
    )
    disk_xml = []
    for disk in spec["disks"]:
        cdrom = disk["device"] == "cdrom"
        cache = disk.get("cache")
        cache_attr = " cache='%s'" % cache if cache and cache != "default" else ""
        discard_attr = " discard='unmap'" if not cdrom and disk.get("discard") is not False else ""
        path = files.get(disk["id"])
        if path:
            optional = "startupPolicy='optional' " if cdrom else ""
            source = "<source %sfile='%s'/>" % (optional, xml_escape(path))
        else:
            source = ""
        disk_xml.append(
            "<disk type='file' device='%s'><driver name='qemu' type='%s'%s%s/>%s"
            "<target dev='%s' bus='%s'/>%s%s</disk>"
            % (
                disk["device"],
                disk["format"],
                cache_attr,
                discard_attr,
                source,
                names[disk["id"]],
                bus_of(disk),
                order(disk["id"]),
                "<readonly/>" if cdrom else "",
            )
        )
    disks = "\n    ".join(disk_xml)
    scsi = "\n    <controller type='scsi' model='virtio-scsi'/>" if any(bus_of(d) == "scsi" for d in spec["disks"]) else ""
    machine = "virt" if arm else ("pc" if spec["machineType"] == "pc" else "q35")
    cpu_arch = "aarch64" if arm else "x86_64"
    bootmenu = "<bootmenu enable='yes' timeout='3000'/>" if spec["bootMenu"] else ""
    if spec["firmware"] == "efi" or arm:
        os_el = (
            "<os firmware='efi'><type arch='%s' machine='%s'>hvm</type>"
            "<firmware><feature enabled='no' name='secure-boot'/></firmware>%s</os>"
            % (cpu_arch, machine, bootmenu)
        )
    else:
        os_el = "<os><type arch='%s' machine='%s'>hvm</type>%s</os>" % (cpu_arch, machine, bootmenu)
    sockets = spec["sockets"]
    topology = "<topology sockets='%d' dies='1' cores='%d' threads='1'/>" % (sockets, spec["cores"])
    cpu_type = spec["cpuType"]
    if use_kvm and cpu_type == "host":
        cpu = "<cpu mode='host-passthrough'>%s</cpu>" % topology
    elif use_kvm and cpu_type == "host-model":
        cpu = "<cpu mode='host-model'>%s</cpu>" % topology
    elif cpu_type == "max":
        cpu = "<cpu mode='maximum'>%s</cpu>" % topology
    elif cpu_type == "qemu64":
        cpu = "<cpu mode='custom' match='exact'><model fallback='allow'>qemu64</model>%s</cpu>" % topology
    else:
        cpu = "<cpu>%s</cpu>" % topology
    video = "virtio" if arm and spec["video"] != "none" else spec["video"]
    monitors = spec.get("monitors", 1)
    if type(monitors) is not int or monitors < 1 or monitors > 4:
        monitors = 1
    if monitors > 1 and video not in MULTI_HEAD:
        monitors = 1
    heads = " heads='%d'" % monitors if monitors > 1 else ""
    extra_displays = ""
    multi_output = ""
    if monitors > 1:
        if video == "virtio":
            wrapper = xml_escape(os.path.join(os.path.dirname(os.path.abspath(__file__)), "virtio-multi-output"))
            multi_output = "<emulator>%s</emulator>\n    " % wrapper
        lines = ["  <qemu:commandline xmlns:qemu='http://libvirt.org/schemas/domain/qemu/1.0'>"]
        for monitor in range(2, monitors + 1):
            sock = xml_escape(os.path.join(guest_dir, "vnc-%d.sock" % (monitor - 1)))
            lines.append("    <qemu:arg value='-display'/>")
            lines.append("    <qemu:arg value='vnc=unix:%s,display=video0,head=%d'/>" % (sock, monitor - 1))
        lines.append("  </qemu:commandline>")
        extra_displays = "\n" + "\n".join(lines)
    nic = vm_nic_xml(spec, forwards, order("net"))
    notes = spec.get("notes") or ""
    description = "\n  <description>%s</description>" % xml_escape(notes) if notes else ""
    uuid_el = "\n  <uuid>%s</uuid>" % uuid if uuid else ""
    usb_controller = ""
    if arm and (spec["tablet"] is not False or spec.get("usbDevices")):
        usb_controller = "\n    <controller type='usb' model='qemu-xhci'/>"
    tablet = "" if spec["tablet"] is False else "\n    <input type='tablet' bus='usb'/>"
    tablet = usb_controller + tablet
    agent = (
        "\n    <channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>"
        if spec["agent"]
        else ""
    )
    fs_xml = []
    for fs in spec.get("filesystems") or []:
        source = fs.get("_resolved_source") or ""
        if not source:
            continue
        readonly = "" if fs.get("readonly") is False else "<readonly/>"
        fs_xml.append(
            "<filesystem type='mount' accessmode='passthrough'>"
            "<driver type='path' wrpolicy='immediate'/>"
            "<source dir='%s'/>"
            "<target dir='%s'/>"
            "%s"
            "</filesystem>"
            % (xml_escape(source), xml_escape(fs["target"]), readonly)
        )
    pieces = [hostdev_xml(dev) for dev in spec.get("usbDevices") or []]
    pieces.extend(fs_xml)
    filesystems = ("\n    " + "\n    ".join(pieces)) if pieces else ""
    vnc = xml_escape(os.path.join(guest_dir, "vnc.sock"))
    features = "%s%s" % ("" if spec["acpi"] is False else "<acpi/>", "" if arm else "<apic/>")
    return (
        "<domain type='%s'>\n"
        "  <name>%s</name>%s\n"
        "  <title>%s</title>%s\n"
        "  <memory unit='MiB'>%d</memory>\n"
        "  <vcpu>%d</vcpu>\n"
        "  %s\n"
        "  <features>%s</features>\n"
        "  %s\n"
        "  <on_reboot>restart</on_reboot>\n"
        "  <devices>\n"
        "    %s%s%s\n"
        "    %s\n"
        "    <serial type='pty'/><console type='pty'/>\n"
        "    <graphics type='vnc' socket='%s'/>\n"
        "    <video><model type='%s'%s/></video>%s%s\n"
        "    <rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>%s\n"
        "  </devices>%s\n"
        "</domain>\n"
        % (
            "kvm" if use_kvm else "qemu",
            domain(spec["id"]),
            uuid_el,
            xml_escape(spec["name"]),
            description,
            spec["memoryMb"],
            sockets * spec["cores"],
            os_el,
            features,
            cpu,
            multi_output,
            disks,
            scsi,
            nic,
            vnc,
            video,
            heads,
            tablet,
            agent,
            filesystems,
            extra_displays,
        )
    )

def defined_uuid(run, guest_id):
    try:
        text = virsh(run, "domuuid", domain(guest_id)).strip()
    except HelperError:
        return ""
    except Exception:
        return ""
    return text.lower() if UUID.fullmatch(text) else ""

def ensure_multi_output():
    here = os.path.dirname(os.path.abspath(__file__))
    dest = os.path.join(here, "virtio-multi-output")
    source = dest if os.path.isfile(dest) else os.path.join(here, "..", "omarchyd", "virtio-multi-output")
    if not os.path.isfile(source):
        raise HelperError("The extra monitor helper is missing")
    if os.path.abspath(source) != os.path.abspath(dest):
        with open(source, "rb") as src, open(dest, "wb") as out:
            out.write(src.read())
    os.chmod(dest, 0o700)
    return dest

def do_define(args, stdin, run, data_dir, kvm_path, uname):
    guest_id = parse_guest_id(args[0])
    spec = validate_spec(read_object(stdin), guest_id, host_arch(uname))
    video = "virtio" if host_arch(uname) == "arm64" and spec.get("video") != "none" else spec.get("video")
    if spec.get("monitors", 1) > 1 and video == "virtio":
        ensure_multi_output()
    guest = ensure_dir(guest_root(data_dir, guest_id))
    files = {}
    for disk in spec["disks"]:
        name = disk.get("file")
        if disk["device"] == "cdrom" and name == "":
            files[disk["id"]] = ""
            continue
        path = resolve_disk_file(data_dir, guest_id, disk)
        if isinstance(name, str) and name.startswith("image:") and not os.path.isfile(path):
            raise HelperError("That image isn’t downloaded")
        if disk["device"] == "disk" and not os.path.isfile(path):
            raise HelperError("That disk isn’t on this computer")
        blank = (
            disk["device"] == "cdrom"
            and disk.get("role") not in ("seed", "answer")
            and isinstance(name, str)
            and not name.startswith("image:")
            and os.path.isfile(path)
            and os.path.getsize(path) == 0
        )
        files[disk["id"]] = "" if blank else path
    for fs in spec.get("filesystems") or []:
        fs["_resolved_source"] = nixos_config_root(data_dir, guest_id)
    kvm_usable = os.access(kvm_path, os.R_OK | os.W_OK)
    uuid = defined_uuid(run, guest_id)
    if spec.get("lanIdentity") is True:
        spec = dict(spec)
        spec["lanTap"] = ensure_macvtap(run, spec)
    xml = domain_xml(spec, guest, kvm_usable, uuid, files)
    xml_path = os.path.join(guest, "domain.xml")
    require_inside(xml_path, guest)
    fd = os.open(xml_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(xml)
    try:
        os.chmod(xml_path, 0o600)
    except OSError:
        pass
    virsh(run, "define", xml_path)
    write_guest_lan(data_dir, guest_id, spec)
    return "ok"

def do_write_nixos_config(args, stdin, data_dir):
    guest_id = parse_guest_id(args[0])
    body = read_object(stdin) if stdin and str(stdin).strip() else {}
    if set(body) - {"configuration", "cacheConf"}:
        raise HelperError("Unexpected field")
    root = nixos_config_root(data_dir, guest_id)
    configuration = body.get("configuration")
    if configuration is not None:
        if not isinstance(configuration, str):
            raise HelperError("Unknown action")
        if "\0" in configuration:
            raise HelperError("The configuration can’t contain null bytes")
        if len(configuration) > NIXOS_CONFIG_MAX:
            raise HelperError("That configuration is too large (512 KB max)")
        if configuration and not configuration.endswith("\n"):
            configuration += "\n"
        cfg_path = os.path.join(root, "configuration.nix")
        require_inside(cfg_path, root)
        fd = os.open(cfg_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(configuration)
    cache_conf = body.get("cacheConf")
    cache_path = os.path.join(root, "nix-cache.conf")
    if cache_conf is not None:
        if not isinstance(cache_conf, str):
            raise HelperError("Unknown action")
        if cache_conf.strip():
            text = cache_conf if cache_conf.endswith("\n") else cache_conf + "\n"
            require_inside(cache_path, root)
            fd = os.open(cache_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(text)
        elif os.path.isfile(cache_path):
            os.remove(cache_path)
    return json.dumps({"ok": True, "path": root})

def do_read_nixos_config(args, data_dir):
    guest_id = parse_guest_id(args[0])
    root = nixos_configs_root(data_dir)
    cfg_path = os.path.join(root, guest_id, "configuration.nix")
    if not os.path.isfile(cfg_path):
        return json.dumps({"config": "", "present": False})
    require_inside(cfg_path, root)
    with open(cfg_path, encoding="utf-8") as fh:
        return json.dumps({"config": fh.read(), "present": True})

def list_states(run):
    text = virsh(run, "list", "--all")
    out = {}
    for line in text.split("\n")[2:]:
        m = re.match(r"^\s*(\S+)\s+(\S+)\s+(.+?)\s*$", line)
        if m and DOMAIN_NAME.fullmatch(m.group(2)):
            out[m.group(2)] = m.group(3)
    return out

def do_state(run):
    return json.dumps(list_states(run))

def already_active(message):
    return re.search(r"already (?:running|active)", message or "", re.I) is not None

def missing_domain(message):
    return re.search(r"failed to get domain|domain not found|no domain with matching", message or "", re.I) is not None

MDNS_AGENT_WAIT_S = 90.0
MDNS_AGENT_POLL_S = 0.2
MDNS_EXEC_WAIT_S = 30.0

def linux_mdns_off_commands():
    return [
        {"path": "systemctl", "args": ["disable", "--now", "avahi-daemon.service", "avahi-daemon.socket"]},
        {"path": "systemctl", "args": ["mask", "avahi-daemon.service", "avahi-daemon.socket"]},
        {"path": "mkdir", "args": ["-p", "/etc/systemd/resolved.conf.d"]},
        {"path": "sh", "args": ["-c", "printf \"[Resolve]\\nMulticastDNS=no\\n\" > /etc/systemd/resolved.conf.d/no-mdns.conf"]},
        {"path": "systemctl", "args": ["restart", "systemd-resolved.service"]},
    ]

def alpine_mdns_off_commands():
    return [
        {"path": "rc-service", "args": ["avahi-daemon", "stop"]},
        {"path": "rc-update", "args": ["del", "avahi-daemon"]},
    ]

def windows_mdns_off_commands():
    return [
        {"path": "reg.exe", "args": ["add", "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Dnscache\\Parameters", "/v", "EnableMDNS", "/t", "REG_DWORD", "/d", "0", "/f"]},
        {"path": "reg.exe", "args": ["add", "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\DNSClient", "/v", "EnableMulticast", "/t", "REG_DWORD", "/d", "0", "/f"]},
        {"path": "powershell.exe", "args": ["-NoProfile", "-NonInteractive", "-Command", "Restart-Service -Name Dnscache -Force"]},
    ]

def guest_lan_path(data_dir, guest_id):
    return os.path.join(guest_root(data_dir, guest_id), "guest-lan.json")

def write_guest_lan(data_dir, guest_id, spec):
    guest = ensure_dir(guest_root(data_dir, guest_id))
    path = os.path.join(guest, "guest-lan.json")
    refuse_symlink(path)
    body = {
        "lanIdentity": spec.get("lanIdentity") is True,
        "osId": spec.get("osId") if isinstance(spec.get("osId"), str) else "",
        "familyId": spec.get("familyId") if isinstance(spec.get("familyId"), str) else "",
        "nixos": spec.get("nixos") is True,
        "lanTap": spec.get("lanTap") if isinstance(spec.get("lanTap"), str) else "",
        "lanIface": spec.get("lanIface") if isinstance(spec.get("lanIface"), str) else "",
        "name": spec.get("name") if isinstance(spec.get("name"), str) else "",
        "mac": spec.get("mac") if isinstance(spec.get("mac"), str) else "",
    }
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(body, fh)

def read_guest_lan(data_dir, guest_id):
    path = guest_lan_path(data_dir, guest_id)
    try:
        refuse_symlink(path)
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}

def alpine_guest(os_id="", family_id=""):
    return "alpine" in str(os_id or "").lower() or str(family_id or "").lower() == "alpine"

def windows_guest(os_id="", osinfo_id=""):
    text = "%s %s" % (os_id or "", osinfo_id or "")
    return re.search(r"win", text, re.I) is not None or str(osinfo_id or "").lower() == "mswindows"

def nixos_guest(os_id="", nixos=False, osinfo_id=""):
    return nixos is True or re.search(r"nixos", "%s %s" % (os_id or "", osinfo_id or ""), re.I) is not None

def nixos_guest_exec(cmd):
    path = cmd.get("path")
    args = cmd.get("args") or []
    if path == "/bin/sh":
        return cmd
    parts = [path] + list(args)
    quoted = " ".join("'" + str(part).replace("'", "'\\''") + "'" for part in parts)
    return {"path": "/bin/sh", "args": ["-lc", "export PATH=\"/run/current-system/sw/bin:$PATH\"; " + quoted]}

def ga_osinfo(guest_id, run):
    try:
        out = virsh(run, "qemu-agent-command", domain(guest_id), ga_json({"execute": "guest-get-osinfo"}))
        reply = json.loads(out) if out else {}
        ret = reply.get("return") if isinstance(reply, dict) else None
        return ret if isinstance(ret, dict) else {}
    except Exception:
        return {}

def wait_guest_agent(guest_id, run, wait_s):
    deadline = time.time() + max(0.0, wait_s)
    while True:
        try:
            do_ga_ping([guest_id], run)
            return True
        except Exception:
            if time.time() >= deadline:
                return False
            time.sleep(MDNS_AGENT_POLL_S)

def run_guest_command(guest_id, cmd, run):
    try:
        started = json.loads(do_ga_exec([guest_id], json.dumps({"path": cmd["path"], "args": cmd.get("args") or []}), run))
        pid = started.get("pid") if isinstance(started, dict) else 0
        if not isinstance(pid, int) or pid < 1:
            return
        deadline = time.time() + MDNS_EXEC_WAIT_S
        while time.time() < deadline:
            status = json.loads(do_ga_status([guest_id, str(pid)], run))
            if isinstance(status, dict) and status.get("exited") is True:
                return
            time.sleep(MDNS_AGENT_POLL_S)
    except Exception:
        return

def mdns_commands_for(meta, osinfo):
    os_id = meta.get("osId") if isinstance(meta.get("osId"), str) else ""
    family_id = meta.get("familyId") if isinstance(meta.get("familyId"), str) else ""
    osinfo_id = osinfo.get("id") if isinstance(osinfo.get("id"), str) else ""
    osinfo_name = osinfo.get("name") if isinstance(osinfo.get("name"), str) else ""
    if windows_guest(os_id, osinfo_id) or windows_guest("", osinfo_name):
        return windows_mdns_off_commands(), False
    if alpine_guest(os_id, family_id) or alpine_guest(osinfo_id, ""):
        return alpine_mdns_off_commands(), False
    commands = linux_mdns_off_commands()
    wrap = nixos_guest(os_id, meta.get("nixos") is True, osinfo_id)
    if wrap:
        commands = [nixos_guest_exec(cmd) for cmd in commands]
    return commands, wrap

def apply_guest_mdns_protection(guest_id, run, data_dir, wait_s):
    meta = read_guest_lan(data_dir, guest_id)
    if meta.get("lanIdentity") is True:
        return
    if not wait_guest_agent(guest_id, run, wait_s):
        return
    commands, _nixos = mdns_commands_for(meta, ga_osinfo(guest_id, run))
    for cmd in commands:
        run_guest_command(guest_id, cmd, run)

def spawn_guest_mdns_protection(guest_id, data_dir):
    env = dict(os.environ)
    if data_dir:
        env["OMARCHY_VM_DATA"] = data_dir
    try:
        subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--mdns-protect", guest_id],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
            env=env,
        )
    except Exception:
        pass

def schedule_guest_mdns_protection(guest_id, run, data_dir, inline):
    if inline:
        apply_guest_mdns_protection(guest_id, run, data_dir, 0.4)
        return
    spawn_guest_mdns_protection(guest_id, data_dir)

def do_start(args, run, data_dir, inline=False):
    guest_id = parse_guest_id(args[0])
    meta = read_guest_lan(data_dir, guest_id)
    if meta.get("lanIdentity") is True:
        ensure_macvtap(run, {"id": guest_id, "name": meta.get("name") or "", "mac": meta.get("mac") or "", "lanIdentity": True, "lanIface": meta.get("lanIface") or ""})
    try:
        virsh(run, "start", domain(guest_id))
    except HelperError as err:
        if not already_active(err.message):
            raise
    schedule_guest_mdns_protection(guest_id, run, data_dir, inline)
    return "ok"

def do_power(verb, args, run, data_dir=None, inline=False):
    guest_id = parse_guest_id(args[0])
    if verb == "destroy":
        try:
            virsh(run, "destroy", domain(guest_id))
        except HelperError as err:
            if not missing_domain(err.message):
                raise
        return "ok"
    virsh(run, verb, domain(guest_id))
    if verb == "reboot" and data_dir is not None:
        schedule_guest_mdns_protection(guest_id, run, data_dir, inline)
    return "ok"

SCREEN_ID = re.compile(r"^([a-f0-9]{8})(?:\.([2-4]))?$")

def parse_screen(value):
    if not isinstance(value, str):
        raise HelperError("Unknown action")
    hit = SCREEN_ID.fullmatch(value)
    if hit is None:
        raise HelperError("Not a virtual machine: %s" % value[:200])
    return hit.group(1), int(hit.group(2) or "1")

def screen_sock_name(monitor):
    return "vnc.sock" if monitor <= 1 else "vnc-%d.sock" % (monitor - 1)

def do_vnc_path(args, data_dir):
    guest_id, monitor = parse_screen(args[0])
    guest = guest_root(data_dir, guest_id)
    name = screen_sock_name(monitor)
    path = os.path.join(guest, name)
    try:
        st = os.stat(path)
    except OSError:
        raise HelperError(NOT_RUNNING)
    if not stat.S_ISSOCK(st.st_mode):
        raise HelperError(NOT_RUNNING)
    real = os.path.realpath(path)
    expected = os.path.join(os.path.realpath(guest), name)
    if real != expected:
        raise HelperError(NOT_RUNNING)
    return real

def qemu_img_info(run, path):
    try:
        out = run("qemu-img", ["info", "--output=json", "-U", path])
    except Exception:
        return {}
    try:
        info = json.loads(out or "")
        virtual = info.get("virtual-size")
        actual = info.get("actual-size") or 0
        body = {}
        if isinstance(virtual, (int, float)):
            body["virtualGb"] = round(virtual / 1024 ** 3 * 10) / 10
        if isinstance(actual, (int, float)):
            body["usedGb"] = round(actual / 1024 ** 3 * 10) / 10
        return body
    except (json.JSONDecodeError, TypeError, ValueError):
        return {}

def do_inspect(args, run, data_dir):
    guest_id = parse_guest_id(args[0])
    states = list_states(run)
    state = states.get(domain(guest_id))
    disks = []
    guest = guest_root(data_dir, guest_id)
    if os.path.isdir(guest):
        for name in sorted(os.listdir(guest)):
            path = os.path.join(guest, name)
            if not os.path.isfile(path):
                continue
            if not (name.endswith(".qcow2") or name == "disk.qcow2"):
                continue
            require_inside(path, guest)
            info = qemu_img_info(run, path)
            disks.append({"file": name, "virtualGb": info.get("virtualGb"), "usedGb": info.get("usedGb")})
    guest_ips = []
    if state == "running":
        try:
            text = virsh(run, "domifaddr", domain(guest_id), "--source", "agent")
        except Exception:
            text = ""
        for match in re.finditer(r"ipv4\s+([\d.]+)/", text or ""):
            ip = match.group(1)
            if not ip.startswith("127."):
                guest_ips.append(ip)
    return json.dumps({"state": state, "disks": disks, "guestIps": guest_ips})

def do_stats(run):
    text = virsh(run, "domstats", "--list-running", "--cpu-total", "--balloon", "--interface", "--block")
    kept = []
    for block in re.split(r"\n(?=Domain: )", text or ""):
        m = re.search(r"Domain: '([^']+)'", block)
        if m and DOMAIN_NAME.fullmatch(m.group(1)):
            kept.append(block)
    return "\n".join(kept)

def drop_domain(guest_id, run):
    name = domain(guest_id)
    live = None
    text = virsh(run, "list", "--all")
    for line in text.split("\n")[2:]:
        m = re.match(r"^\s*(\S+)\s+(\S+)\s+(.+?)\s*$", line)
        if m and m.group(2) == name:
            live = m.group(3)
            break
    if live and live != "shut off":
        virsh(run, "destroy", name)
    if live:
        last = None
        for extra in (["--nvram", "--managed-save"], ["--nvram"], []):
            try:
                virsh(run, "undefine", name, *extra)
                last = None
                break
            except HelperError as err:
                last = err
        if last is not None:
            raise last
    text = virsh(run, "list", "--all")
    for line in text.split("\n")[2:]:
        m = re.match(r"^\s*(\S+)\s+(\S+)\s+(.+?)\s*$", line)
        if m and m.group(2) == name:
            raise HelperError("The guest is still defined")

def do_drop_domain(args, run):
    drop_domain(parse_guest_id(args[0]), run)
    return "ok"

def do_undefine(args, run, data_dir):
    guest_id = parse_guest_id(args[0])
    drop_domain(guest_id, run)
    meta = read_guest_lan(data_dir, guest_id)
    if meta.get("lanIdentity") is True:
        drop_macvtap(run, guest_id)
    path = guest_root(data_dir, guest_id)
    if os.path.exists(path):
        real = os.path.realpath(path)
        root = os.path.realpath(os.path.join(os.path.realpath(data_dir), "vms"))
        if os.path.basename(real) != guest_id or not inside(real, root) or real == root:
            raise HelperError("That path isn’t allowed")
        shutil.rmtree(real)
    config = os.path.join(nixos_configs_root(data_dir), guest_id)
    if os.path.isdir(config):
        real_config = os.path.realpath(config)
        config_root = os.path.realpath(nixos_configs_root(data_dir))
        if os.path.basename(real_config) == guest_id and inside(real_config, config_root) and real_config != config_root:
            shutil.rmtree(real_config)
    return "ok"

def ga_json(payload):
    return json.dumps(payload, separators=(",", ":"))

def do_ga_ping(args, run):
    guest_id = parse_guest_id(args[0])
    return virsh(run, "qemu-agent-command", domain(guest_id), ga_json({"execute": "guest-ping"}))

def do_ga_exec(args, stdin, run):
    guest_id = parse_guest_id(args[0])
    body = read_object(stdin)
    if set(body) - GA_EXEC_FIELDS:
        raise HelperError("Unexpected field")
    path = body.get("path")
    if not isinstance(path, str) or len(path) > 200 or GA_PATH.fullmatch(path) is None:
        raise HelperError("Invalid path")
    ga = {"path": path}
    if "args" in body:
        argv = body.get("args")
        if not isinstance(argv, list) or len(argv) > 32:
            raise HelperError("Invalid args")
        for item in argv:
            if not isinstance(item, str) or len(item) > 4096 or "\0" in item:
                raise HelperError("Invalid args")
        ga["arg"] = argv
    if body.get("capture", True) is not False:
        if "capture" in body and type(body["capture"]) is not bool:
            raise HelperError("Invalid capture")
        ga["capture-output"] = True
    elif type(body.get("capture")) is not bool:
        raise HelperError("Invalid capture")
    if "input" in body:
        secret = body.get("input")
        if not isinstance(secret, str) or len(secret) > 65536:
            raise HelperError("Invalid input")
        ga["input-data"] = base64.b64encode(secret.encode("utf-8")).decode("ascii")
    blob = ga_json({"execute": "guest-exec", "arguments": ga})
    out = virsh(run, "qemu-agent-command", domain(guest_id), blob)
    pid = 0
    try:
        reply = json.loads(out) if out else {}
        ret = reply.get("return") if isinstance(reply, dict) else None
        if isinstance(ret, dict) and is_int(ret.get("pid")):
            pid = ret["pid"]
    except json.JSONDecodeError:
        pass
    return json.dumps({"pid": pid})

def b64_text(value):
    if not value:
        return ""
    try:
        return base64.b64decode(value).decode("utf-8", "replace")
    except Exception:
        return ""

def do_ga_status(args, run):
    guest_id = parse_guest_id(args[0])
    raw_pid = args[1]
    if not isinstance(raw_pid, str) or not re.fullmatch(r"[0-9]+", raw_pid):
        raise HelperError("Unknown action")
    pid = int(raw_pid)
    if pid < 1 or pid > 2147483647:
        raise HelperError("Invalid pid")
    out = virsh(run, "qemu-agent-command", domain(guest_id), ga_json({"execute": "guest-exec-status", "arguments": {"pid": pid}}))
    exited = False
    exitcode = None
    stdout = ""
    stderr = ""
    try:
        reply = json.loads(out) if out else {}
        ret = reply.get("return") if isinstance(reply, dict) else None
        if isinstance(ret, dict):
            exited = bool(ret.get("exited"))
            code = ret.get("exitcode")
            exitcode = code if is_int(code) else None
            stdout = b64_text(ret.get("out-data"))
            stderr = b64_text(ret.get("err-data"))
    except json.JSONDecodeError:
        pass
    return json.dumps({"exited": exited, "exitcode": exitcode, "out": stdout, "err": stderr})

def parse_file_name(value):
    if not isinstance(value, str) or FILE_NAME.fullmatch(value) is None or value in (".", ".."):
        raise HelperError("Invalid disk file")
    if os.path.basename(value) != value:
        raise HelperError("Invalid disk file")
    return value

def parse_qcow_name(value):
    name = parse_file_name(value)
    if not name.endswith(".qcow2"):
        raise HelperError("Invalid disk file")
    return name

def parse_iso_name(value):
    name = parse_file_name(value)
    if not name.endswith(".iso"):
        raise HelperError("Invalid disk file")
    return name

def parse_target(value):
    if not isinstance(value, str) or TARGET_NAME.fullmatch(value) is None:
        raise HelperError("Invalid disk")
    return value

def parse_snap_name(value):
    if not isinstance(value, str) or SNAP_NAME.fullmatch(value) is None:
        raise HelperError("Invalid snapshot")
    return value

def parse_backup_id(value):
    if not isinstance(value, str) or BACKUP_ID.fullmatch(value) is None or value in (".", ".."):
        raise HelperError("Bad backup")
    return value

def refuse_symlink(path):
    if os.path.islink(path):
        raise HelperError("That path isn’t allowed")

def guest_qcow(data_dir, guest_id, name):
    guest_id = parse_guest_id(guest_id)
    name = parse_qcow_name(name)
    guest = guest_root(data_dir, guest_id)
    path = os.path.join(guest, name)
    refuse_symlink(path)
    if not os.path.isdir(guest):
        raise HelperError("That disk isn’t on this computer")
    path = require_inside(path, guest)
    if not os.path.isfile(path):
        raise HelperError("That disk isn’t on this computer")
    return guest, path

def do_disk_add(args, run, data_dir):
    guest_id = parse_guest_id(args[0])
    name = parse_qcow_name(args[1])
    size = parse_size_gb(args[2])
    guest = ensure_dir(guest_root(data_dir, guest_id))
    final = os.path.join(guest, name)
    refuse_symlink(final)
    final = require_inside(final, guest)
    if os.path.exists(final):
        raise HelperError("That disk is already on this computer")
    part = final + ".part"
    refuse_symlink(part)
    require_inside(part, guest)
    try:
        if os.path.lexists(part):
            os.remove(part)
        run("qemu-img", ["create", "-f", "qcow2", part, "%dG" % size])
        finish_part(part, final)
    except Exception:
        try:
            if os.path.isfile(part) and not os.path.islink(part):
                os.remove(part)
        except OSError:
            pass
        raise
    return "ok"

def do_disk_resize(args, run, data_dir):
    guest_id = parse_guest_id(args[0])
    _guest, path = guest_qcow(data_dir, guest_id, args[1])
    size = parse_size_gb(args[2])
    if len(args) == 4:
        target = parse_target(args[3])
        virsh(run, "blockresize", domain(guest_id), target, "%dG" % size)
    else:
        run("qemu-img", ["resize", path, "%dG" % size])
    return "ok"

def do_disk_delete(args, data_dir):
    guest_id = parse_guest_id(args[0])
    name = args[1]
    if name == "seed.iso":
        guest = guest_root(data_dir, guest_id)
        path = os.path.join(guest, "seed.iso")
        refuse_symlink(path)
        path = require_inside(path, guest)
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        return "ok"
    _guest, path = guest_qcow(data_dir, guest_id, name)
    os.remove(path)
    return "ok"

def do_blank_file(args, data_dir):
    guest_id = parse_guest_id(args[0])
    name = parse_iso_name(args[1])
    guest = ensure_dir(guest_root(data_dir, guest_id))
    path = os.path.join(guest, name)
    refuse_symlink(path)
    path = require_inside(path, guest)
    if os.path.isfile(path):
        return "ok"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    return "ok"

def do_change_media(args, run, data_dir):
    guest_id = parse_guest_id(args[0])
    target = parse_target(args[1])
    source = args[2]
    if source == "eject":
        virsh(run, "change-media", domain(guest_id), target, "--eject", "--live")
        return "ok"
    if isinstance(source, str) and source.startswith("image:"):
        image_id = parse_image_id(source[6:])
        path = require_inside(os.path.join(images_root(data_dir), image_id), images_root(data_dir))
        if not os.path.isfile(path):
            raise HelperError("That image isn’t downloaded")
    else:
        name = parse_iso_name(source)
        guest = guest_root(data_dir, guest_id)
        path = os.path.join(guest, name)
        refuse_symlink(path)
        if not os.path.isdir(guest):
            raise HelperError("That disk isn’t on this computer")
        path = require_inside(path, guest)
        if not os.path.isfile(path):
            raise HelperError("That disk isn’t on this computer")
    virsh(run, "change-media", domain(guest_id), target, path, "--update", "--live")
    return "ok"

def do_managedsave(args, run):
    guest_id = parse_guest_id(args[0])
    virsh(run, "managedsave", domain(guest_id))
    return "ok"

def do_managedsave_remove(args, run):
    guest_id = parse_guest_id(args[0])
    try:
        virsh(run, "managedsave-remove", domain(guest_id))
    except HelperError as err:
        if re.search(r"managed save", err.message, re.I) is None:
            raise
    return "ok"

def require_shut_off(run, guest_id):
    word = list_states(run).get(domain(guest_id))
    if word not in (None, "shut off"):
        raise HelperError("Shut down the machine first")

def snap_paths(stdin, data_dir, guest_id):
    if isinstance(stdin, str) and len(stdin) > 1_000_000:
        raise HelperError("That request is too large")
    body = read_object(stdin)
    if set(body) - {"files"}:
        raise HelperError("Unexpected field")
    files = body.get("files")
    if not isinstance(files, list) or not files or len(files) > 16:
        raise HelperError("Invalid disk file")
    paths = []
    for name in files:
        _guest, path = guest_qcow(data_dir, guest_id, name)
        paths.append(path)
    return paths

def do_snap_create(args, stdin, run, data_dir):
    guest_id = parse_guest_id(args[0])
    name = parse_snap_name(args[1])
    require_shut_off(run, guest_id)
    paths = snap_paths(stdin, data_dir, guest_id)
    done = []
    try:
        for path in paths:
            run("qemu-img", ["snapshot", "-c", name, path])
            done.append(path)
    except Exception:
        for path in done:
            try:
                run("qemu-img", ["snapshot", "-d", name, path])
            except Exception:
                pass
        raise
    return "ok"

def do_snap_apply(args, stdin, run, data_dir):
    guest_id = parse_guest_id(args[0])
    name = parse_snap_name(args[1])
    require_shut_off(run, guest_id)
    for path in snap_paths(stdin, data_dir, guest_id):
        run("qemu-img", ["snapshot", "-a", name, path])
    return "ok"

def do_snap_delete(args, stdin, run, data_dir):
    guest_id = parse_guest_id(args[0])
    name = parse_snap_name(args[1])
    require_shut_off(run, guest_id)
    for path in snap_paths(stdin, data_dir, guest_id):
        try:
            run("qemu-img", ["snapshot", "-d", name, path])
        except Exception as err:
            text = getattr(err, "message", None) or str(err)
            if re.search(r"snapshot\b.*\bnot found", text, re.I) is None:
                raise
    return "ok"

def do_snap_list(args, run, data_dir):
    guest_id = parse_guest_id(args[0])
    _guest, path = guest_qcow(data_dir, guest_id, args[1])
    out = run("qemu-img", ["snapshot", "-l", path])
    return out if isinstance(out, str) else ""

def backups_root(data_dir):
    return os.path.join(os.path.realpath(data_dir), "vms", "backups")

def backup_folder(data_dir, backup_id):
    backup_id = parse_backup_id(backup_id)
    root = backups_root(data_dir)
    path = os.path.join(root, backup_id)
    return root, path, backup_id

META_FIELDS = {"format", "sourceId", "createdAt", "notes", "live", "machine", "disks"}

def do_backup(args, stdin, run, data_dir):
    if isinstance(stdin, str) and len(stdin) > 1_000_000:
        raise HelperError("That backup is too large")
    guest_id = parse_guest_id(args[0])
    backup_id = parse_backup_id(args[1])
    body = read_object(stdin)
    if set(body) - {"live", "paused", "disks", "meta"}:
        raise HelperError("Unexpected field")
    live = body.get("live")
    # paused: the server paused this VM for a move, so its disks are settled and may be read under a
    # shared lock. Otherwise qemu-img's lock keeps a copy from reading a disk a running VM writes to.
    paused = body.get("paused", False)
    if type(live) is not bool or type(paused) is not bool:
        raise HelperError("Invalid backup")
    disks = body.get("disks")
    meta = body.get("meta")
    if not isinstance(disks, list) or not disks or len(disks) > 16 or not isinstance(meta, dict):
        raise HelperError("Invalid backup")
    if set(meta) - META_FIELDS:
        raise HelperError("Unexpected field")
    sources = []
    for disk in disks:
        if not isinstance(disk, dict) or set(disk) - {"id", "file", "target"}:
            raise HelperError("Invalid disk")
        disk_id = disk.get("id")
        if not isinstance(disk_id, str) or DISK_ID.fullmatch(disk_id) is None:
            raise HelperError("Invalid disk")
        _guest, path = guest_qcow(data_dir, guest_id, disk.get("file"))
        target_name = parse_target(disk.get("target"))
        sources.append((disk_id, path, target_name))
    root = ensure_dir(backups_root(data_dir))
    target = os.path.join(root, backup_id)
    if os.path.lexists(target):
        raise HelperError("That backup already exists")
    target = require_inside(target, root)
    os.makedirs(target, mode=0o700)
    try:
        if live:
            live_backup(run, guest_id, target, sources)
        else:
            for disk_id, path, _target_name in sources:
                dest = os.path.join(target, "%s.qcow2" % disk_id)
                part = dest + ".part"
                require_inside(dest, target)
                require_inside(part, target)
                run("qemu-img", ["convert", "-c", *(["-U"] if paused else []), "-O", "qcow2", path, part])
                finish_part(part, dest)
        hashes = {}
        for disk_id, _path, _target_name in sources:
            disk_name = "%s.qcow2" % disk_id
            disk_path = os.path.join(target, disk_name)
            digest = hashlib.sha256()
            with open(disk_path, "rb") as fh:
                while True:
                    chunk = fh.read(1024 * 1024)
                    if not chunk:
                        break
                    digest.update(chunk)
            hashes[disk_name] = digest.hexdigest()
        meta = dict(meta)
        meta["hashes"] = hashes
        meta_path = os.path.join(target, "machine.json")
        require_inside(meta_path, target)
        fd = os.open(meta_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(meta, fh)
    except Exception:
        shutil.rmtree(target, ignore_errors=True)
        raise
    return "ok"

def live_backup(run, guest_id, target, sources):
    tmp = os.path.join(target, ".live")
    os.makedirs(tmp, mode=0o700)
    parts = []
    for disk_id, _path, target_name in sources:
        live_file = os.path.join(tmp, "%s.qcow2" % disk_id)
        parts.append(
            "<disk name='%s' backup='yes' type='file'><target file='%s'/><driver type='qcow2'/></disk>"
            % (target_name, xml_escape(live_file))
        )
    xml_path = os.path.join(tmp, "backup.xml")
    fd = os.open(xml_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write("<domainbackup mode='push'><disks>%s</disks></domainbackup>" % "".join(parts))
    name = domain(guest_id)
    virsh(run, "backup-begin", name, "--backupxml", xml_path)
    end = time.time() + 6 * 60 * 60
    while True:
        info = virsh(run, "domjobinfo", name)
        if not re.search(r"Job type:\s+(Unbounded|Bounded)", info or ""):
            break
        if time.time() > end:
            try:
                virsh(run, "domjobabort", name)
            except HelperError:
                pass
            raise HelperError("The backup took too long and was stopped")
        time.sleep(1)
    done = virsh(run, "domjobinfo", name, "--completed")
    if not re.search(r"Job type:\s+Completed", done or ""):
        try:
            virsh(run, "domjobabort", name)
        except HelperError:
            pass
        raise HelperError("QEMU couldn’t finish the backup")
    for disk_id, _path, _target_name in sources:
        live_file = os.path.join(tmp, "%s.qcow2" % disk_id)
        dest = os.path.join(target, "%s.qcow2" % disk_id)
        part = dest + ".part"
        run("qemu-img", ["convert", "-c", "-O", "qcow2", live_file, part])
        finish_part(part, dest)
    shutil.rmtree(tmp, ignore_errors=True)

def iter_backups(data_dir):
    root = backups_root(data_dir)
    try:
        names = os.listdir(root)
    except OSError:
        return
    for name in names:
        if BACKUP_ID.fullmatch(name) is None:
            continue
        folder = os.path.join(root, name)
        if os.path.islink(folder) or not os.path.isdir(folder):
            continue
        real = os.path.realpath(folder)
        if os.path.basename(real) != name or not inside(real, root):
            continue
        yield name, real

def read_backup_meta(folder):
    try:
        with open(os.path.join(folder, "machine.json"), encoding="utf-8") as fh:
            meta = json.load(fh)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(meta, dict) or not isinstance(meta.get("machine"), dict):
        return None
    return meta

def do_backup_list(data_dir):
    out = []
    for name, folder in iter_backups(data_dir):
        meta = read_backup_meta(folder)
        if meta is None:
            continue
        size = 0
        try:
            names = os.listdir(folder)
        except OSError:
            names = []
        for fn in names:
            fp = os.path.join(folder, fn)
            if os.path.isfile(fp) and not os.path.islink(fp):
                try:
                    size += os.path.getsize(fp)
                except OSError:
                    pass
        machine = meta["machine"]
        out.append({
            "id": name,
            "name": machine.get("name"),
            "vmid": machine.get("vmid"),
            "sourceId": meta.get("sourceId"),
            "createdAt": meta.get("createdAt"),
            "notes": meta.get("notes") or "",
            "live": bool(meta.get("live")),
            "sizeBytes": size,
        })
    out.sort(key=lambda row: row.get("createdAt") or 0, reverse=True)
    return json.dumps(out)

def do_backup_read(args, data_dir):
    root, path, backup_id = backup_folder(data_dir, args[0])
    if os.path.islink(path) or not os.path.isdir(path):
        raise HelperError("That backup doesn’t exist")
    real = require_inside(path, root)
    if os.path.basename(real) != backup_id:
        raise HelperError("That path isn’t allowed")
    meta_path = os.path.join(real, "machine.json")
    if not os.path.isfile(meta_path):
        raise HelperError("That backup doesn’t exist")
    with open(meta_path, encoding="utf-8") as fh:
        return fh.read()

def do_backup_retag(args, data_dir):
    root, path, backup_id = backup_folder(data_dir, args[0])
    source_id = parse_guest_id(args[1])
    if os.path.islink(path) or not os.path.isdir(path):
        raise HelperError("That backup doesn’t exist")
    real = require_inside(path, root)
    if os.path.basename(real) != backup_id:
        raise HelperError("That path isn’t allowed")
    meta_path = os.path.join(real, "machine.json")
    if not os.path.isfile(meta_path) or os.path.islink(meta_path):
        raise HelperError("That backup doesn’t exist")
    with open(meta_path, encoding="utf-8") as fh:
        meta = json.load(fh)
    if not isinstance(meta, dict):
        raise HelperError("That backup doesn’t exist")
    meta["sourceId"] = source_id
    tmp = meta_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(meta, fh)
        fh.write("\n")
    os.replace(tmp, meta_path)
    return "ok"

def do_backup_delete(args, data_dir):
    root, path, backup_id = backup_folder(data_dir, args[0])
    refuse_symlink(path)
    if not os.path.isdir(path):
        raise HelperError("That backup doesn’t exist")
    real = require_inside(path, root)
    if os.path.basename(real) != backup_id or real == os.path.realpath(root):
        raise HelperError("That path isn’t allowed")
    shutil.rmtree(real)
    return "ok"

BACKUP_PART = re.compile(r"^(?:[a-z][a-z0-9]{0,15}\.qcow2|machine\.json|seed\.iso)$")
CHUNK_MAX = 256 * 1024

def backup_part(folder, name):
    if not isinstance(name, str) or BACKUP_PART.fullmatch(name) is None:
        raise HelperError("That file isn’t part of a backup")
    path = os.path.join(folder, name)
    refuse_symlink(path)
    return require_inside(path, folder)

def do_backup_files(args, data_dir):
    root, path, _backup_id = backup_folder(data_dir, args[0])
    refuse_symlink(path)
    if not os.path.isdir(path):
        raise HelperError("That backup doesn’t exist")
    real = require_inside(path, root)
    files = []
    for name in sorted(os.listdir(real)):
        if BACKUP_PART.fullmatch(name) is None:
            continue
        fp = os.path.join(real, name)
        if os.path.islink(fp) or not os.path.isfile(fp):
            continue
        st = os.stat(fp)
        files.append({"name": name, "size": st.st_size, "mtimeMs": st.st_mtime_ns // 1_000_000})
    return json.dumps({"files": files})

def do_backup_chunk(args, stdin, data_dir):
    if isinstance(stdin, str) and len(stdin) > 1_000_000:
        raise HelperError("That backup is too large")
    body = read_object(stdin)
    if set(body) - {"name", "offset", "length"}:
        raise HelperError("Unexpected field")
    offset = body.get("offset")
    length = body.get("length")
    if type(offset) is not int or offset < 0 or type(length) is not int or length < 1 or length > CHUNK_MAX:
        raise HelperError("Invalid backup")
    root, folder, _backup_id = backup_folder(data_dir, args[0])
    refuse_symlink(folder)
    if not os.path.isdir(folder):
        raise HelperError("That backup doesn’t exist")
    folder = require_inside(folder, root)
    path = backup_part(folder, body.get("name"))
    if not os.path.isfile(path):
        raise HelperError("That file isn’t part of a backup")
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        fh.seek(offset)
        raw = fh.read(length)
    return json.dumps({
        "data": base64.b64encode(raw).decode("ascii"),
        "bytes": len(raw),
        "eof": offset + len(raw) >= size,
    })

def do_backup_put(args, stdin, data_dir):
    if isinstance(stdin, str) and len(stdin) > 1_000_000:
        raise HelperError("That backup is too large")
    body = read_object(stdin)
    if set(body) - {"name", "offset", "data"}:
        raise HelperError("Unexpected field")
    offset = body.get("offset")
    if type(offset) is not int or offset < 0:
        raise HelperError("Invalid backup")
    raw_b64 = body.get("data")
    if not isinstance(raw_b64, str):
        raise HelperError("Invalid backup")
    try:
        raw = base64.b64decode(raw_b64, validate=True) if raw_b64 else b""
    except (ValueError, TypeError):
        raise HelperError("Invalid backup")
    if len(raw) > CHUNK_MAX:
        raise HelperError("That backup is too large")
    root = ensure_dir(backups_root(data_dir))
    _root, folder, backup_id = backup_folder(data_dir, args[0])
    if os.path.lexists(folder) and not os.path.isdir(folder):
        raise HelperError("That backup isn’t valid")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    folder = require_inside(folder, root)
    if os.path.basename(folder) != backup_id:
        raise HelperError("That path isn’t allowed")
    path = backup_part(folder, body.get("name"))
    flags = os.O_WRONLY | os.O_CREAT
    fd = os.open(path, flags, 0o600)
    try:
        os.lseek(fd, offset, os.SEEK_SET)
        os.write(fd, raw)
    finally:
        os.close(fd)
    return "ok"

def do_backup_import(args, stdin, run, data_dir):
    dest_id = parse_guest_id(args[0])
    if isinstance(stdin, str) and len(stdin) > 1_000_000:
        raise HelperError("That backup is too large")
    body = read_object(stdin)
    if set(body) - {"backupId", "disks"}:
        raise HelperError("Unexpected field")
    backup_id = parse_backup_id(body.get("backupId"))
    disks = body.get("disks")
    if not isinstance(disks, list) or not disks or len(disks) > 16:
        raise HelperError("Invalid backup")
    root = backups_root(data_dir)
    src_dir = os.path.join(root, backup_id)
    refuse_symlink(src_dir)
    if not os.path.isdir(src_dir):
        raise HelperError("That backup doesn’t exist")
    src_dir = require_inside(src_dir, root)
    planned = []
    for disk_id in disks:
        if not isinstance(disk_id, str) or DISK_ID.fullmatch(disk_id) is None:
            raise HelperError("Invalid disk")
        src = os.path.join(src_dir, "%s.qcow2" % disk_id)
        refuse_symlink(src)
        if not os.path.isfile(src):
            raise HelperError("That disk isn’t on this computer")
        src = require_inside(src, src_dir)
        dest_name = "disk.qcow2" if disk_id == "disk0" else "%s.qcow2" % disk_id
        parse_qcow_name(dest_name)
        planned.append((src, dest_name))
    dest = ensure_dir(guest_root(data_dir, dest_id))
    for src, dest_name in planned:
        final = require_inside(os.path.join(dest, dest_name), dest)
        part = final + ".part"
        require_inside(part, dest)
        if os.path.lexists(part) and not os.path.islink(part):
            os.remove(part)
        run("qemu-img", ["convert", "-O", "qcow2", src, part])
        finish_part(part, final)
    return "ok"

def do_guest_copy(stdin, run, data_dir):
    if isinstance(stdin, str) and len(stdin) > 1_000_000:
        raise HelperError("That request is too large")
    body = read_object(stdin)
    if set(body) - {"sourceId", "destId", "disks", "files"}:
        raise HelperError("Unexpected field")
    source_id = parse_guest_id(body.get("sourceId"))
    dest_id = parse_guest_id(body.get("destId"))
    if source_id == dest_id:
        raise HelperError("Invalid copy")
    disks = body.get("disks")
    files = body.get("files")
    if not isinstance(disks, list) or not disks or len(disks) > 16 or not isinstance(files, list) or len(files) > 8:
        raise HelperError("Invalid copy")
    disk_names = [parse_qcow_name(name) for name in disks]
    file_names = []
    for name in files:
        parsed = parse_file_name(name)
        if not (parsed.endswith(".iso") or parsed.endswith(".fd")):
            raise HelperError("Invalid disk file")
        file_names.append(parsed)
    source = guest_root(data_dir, source_id)
    sources = []
    for name in disk_names:
        path = os.path.join(source, name)
        refuse_symlink(path)
        if not os.path.isdir(source):
            raise HelperError("That disk isn’t on this computer")
        path = require_inside(path, source)
        if not os.path.isfile(path):
            raise HelperError("That disk isn’t on this computer")
        sources.append((name, path))
    optional = []
    for name in file_names:
        path = os.path.join(source, name)
        if os.path.islink(path) or not os.path.isfile(path):
            continue
        if os.path.isdir(source):
            path = require_inside(path, source)
        optional.append((name, path))
    dest = ensure_dir(guest_root(data_dir, dest_id))
    for name, src in sources:
        final = require_inside(os.path.join(dest, name), dest)
        part = final + ".part"
        require_inside(part, dest)
        if os.path.lexists(part) and not os.path.islink(part):
            os.remove(part)
        run("qemu-img", ["convert", "-O", "qcow2", src, part])
        finish_part(part, final)
    for name, src in optional:
        dst = require_inside(os.path.join(dest, name), dest)
        shutil.copyfile(src, dst)
        try:
            os.chmod(dst, 0o600)
        except OSError:
            pass
    return "ok"

def do_monitor(args, stdin, run):
    guest_id = parse_guest_id(args[0])
    if isinstance(stdin, str) and len(stdin) > 100_000:
        raise HelperError("Enter one monitor command")
    body = read_object(stdin)
    if set(body) - {"command"}:
        raise HelperError("Unexpected field")
    command = body.get("command")
    if not isinstance(command, str):
        raise HelperError("Enter one monitor command")
    command = command.strip()
    if not command or len(command) > 500 or "\n" in command or "\r" in command or "\0" in command:
        raise HelperError("Enter one monitor command")
    verb = command.split()[0].lower()
    if verb not in MONITOR_COMMANDS:
        raise HelperError("That monitor command isn’t available")
    out = virsh(run, "qemu-monitor-command", domain(guest_id), "--hmp", command)
    return out[:64000]

USB_SYS = re.compile(r"^[0-9]+-[0-9.]+$")

def read_sysfs_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""

def hex_field(text, width):
    t = (text or "").strip().lower()
    if not re.fullmatch(r"[0-9a-f]+", t or ""):
        return ""
    return t.zfill(width)[-width:]

def usb_excluded(root, name, devdir):
    if hex_field(read_sysfs_text(os.path.join(devdir, "bDeviceClass")), 2) in ("08", "09"):
        return True
    iface_dirs = []
    try:
        kids = os.listdir(devdir)
    except OSError:
        kids = []
    iface_dirs.extend(os.path.join(devdir, kid) for kid in kids if ":" in kid)
    try:
        parent = os.listdir(root)
    except OSError:
        parent = []
    iface_dirs.extend(os.path.join(root, item) for item in parent if item.startswith(name + ":"))
    for iface in iface_dirs:
        cls = hex_field(read_sysfs_text(os.path.join(iface, "bInterfaceClass")), 2)
        if cls in ("08", "09"):
            return True
        sub = hex_field(read_sysfs_text(os.path.join(iface, "bInterfaceSubClass")), 2)
        proto = hex_field(read_sysfs_text(os.path.join(iface, "bInterfaceProtocol")), 2)
        if cls == "03" and sub == "01" and proto in ("01", "02"):
            return True
    return False

def do_usb_list(sysfs):
    root = sysfs or "/sys/bus/usb/devices"
    devices = []
    try:
        names = sorted(os.listdir(root))
    except OSError:
        names = []
    for name in names:
        if USB_SYS.fullmatch(name) is None:
            continue
        devdir = os.path.join(root, name)
        if not os.path.isdir(devdir) or os.path.islink(devdir):
            continue
        if usb_excluded(root, name, devdir):
            continue
        vendor = hex_field(read_sysfs_text(os.path.join(devdir, "idVendor")), 4)
        product = hex_field(read_sysfs_text(os.path.join(devdir, "idProduct")), 4)
        if not vendor or not product:
            continue
        serial = read_sysfs_text(os.path.join(devdir, "serial")).strip()
        manufacturer = read_sysfs_text(os.path.join(devdir, "manufacturer")).strip()
        product_name = read_sysfs_text(os.path.join(devdir, "product")).strip()
        devices.append({
            "vendorId": vendor,
            "productId": product,
            "bus": read_sysfs_text(os.path.join(devdir, "busnum")).strip(),
            "device": read_sysfs_text(os.path.join(devdir, "devnum")).strip(),
            "serial": serial,
            "manufacturer": manufacturer,
            "product": product_name,
            "name": product_name or " ".join(part for part in (manufacturer, product_name) if part) or "%s:%s" % (vendor, product),
        })
    return json.dumps({"devices": devices})

def do_attach_device(args, stdin, run, data_dir, detach=False):
    guest_id = parse_guest_id(args[0])
    body = read_object(stdin)
    validate_usb_device(body)
    guest = ensure_dir(guest_root(data_dir, guest_id))
    path = require_inside(os.path.join(guest, "usb-hostdev.xml"), guest)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(hostdev_xml(body))
    virsh(run, "detach-device" if detach else "attach-device", domain(guest_id), path, "--live")
    return "ok"

def do_migrate_probe():
    return json.dumps({"ok": True})

def do_dumpxml(args, run):
    guest_id = parse_guest_id(args[0])
    return virsh(run, "dumpxml", domain(guest_id))

def handle(verb, args, stdin=None, run=None, fetch=None, data_dir=None, kvm_path=None, uid=None, uname=None, meminfo=None, sysfs=None):
    if uid is None:
        uid = os.geteuid()
    if uid == 0:
        raise HelperError(ROOT_MESSAGE)
    if args is None:
        args = []
    if verb not in VERBS:
        raise HelperError("Unknown action")
    lo, hi = ARITY[verb]
    if len(args) < lo or len(args) > hi:
        raise HelperError("Unknown action")
    inline = run is not None
    run = run or default_run
    if data_dir is None:
        data_dir = default_data_dir()
    if kvm_path is None:
        kvm_path = "/dev/kvm"
    if verb == "status":
        return status_report(run, data_dir, kvm_path, uname, meminfo)
    if verb == "fetch":
        return do_fetch(args, fetch, data_dir, uname)
    if verb == "disk-create":
        return do_disk_create(args, run, data_dir)
    if verb == "seed":
        return do_seed(args, stdin, run, data_dir)
    if verb == "define":
        return do_define(args, stdin, run, data_dir, kvm_path, uname)
    if verb == "start":
        return do_start(args, run, data_dir, inline)
    if verb in ("shutdown", "reboot", "destroy", "suspend", "resume"):
        return do_power(verb, args, run, data_dir, inline)
    if verb == "undefine":
        return do_undefine(args, run, data_dir)
    if verb == "drop-domain":
        return do_drop_domain(args, run)
    if verb == "state":
        return do_state(run)
    if verb == "vnc-path":
        return do_vnc_path(args, data_dir)
    if verb == "inspect":
        return do_inspect(args, run, data_dir)
    if verb == "stats":
        return do_stats(run)
    if verb == "ga-ping":
        return do_ga_ping(args, run)
    if verb == "ga-exec":
        return do_ga_exec(args, stdin, run)
    if verb == "ga-status":
        return do_ga_status(args, run)
    if verb == "write-nixos-config":
        return do_write_nixos_config(args, stdin, data_dir)
    if verb == "read-nixos-config":
        return do_read_nixos_config(args, data_dir)
    if verb == "disk-add":
        return do_disk_add(args, run, data_dir)
    if verb == "disk-resize":
        return do_disk_resize(args, run, data_dir)
    if verb == "disk-delete":
        return do_disk_delete(args, data_dir)
    if verb == "blank-file":
        return do_blank_file(args, data_dir)
    if verb == "change-media":
        return do_change_media(args, run, data_dir)
    if verb == "managedsave":
        return do_managedsave(args, run)
    if verb == "managedsave-remove":
        return do_managedsave_remove(args, run)
    if verb == "snap-create":
        return do_snap_create(args, stdin, run, data_dir)
    if verb == "snap-apply":
        return do_snap_apply(args, stdin, run, data_dir)
    if verb == "snap-delete":
        return do_snap_delete(args, stdin, run, data_dir)
    if verb == "snap-list":
        return do_snap_list(args, run, data_dir)
    if verb == "backup":
        return do_backup(args, stdin, run, data_dir)
    if verb == "backup-list":
        return do_backup_list(data_dir)
    if verb == "backup-read":
        return do_backup_read(args, data_dir)
    if verb == "backup-delete":
        return do_backup_delete(args, data_dir)
    if verb == "backup-import":
        return do_backup_import(args, stdin, run, data_dir)
    if verb == "backup-files":
        return do_backup_files(args, data_dir)
    if verb == "backup-chunk":
        return do_backup_chunk(args, stdin, data_dir)
    if verb == "backup-put":
        return do_backup_put(args, stdin, data_dir)
    if verb == "backup-retag":
        return do_backup_retag(args, data_dir)
    if verb == "guest-copy":
        return do_guest_copy(stdin, run, data_dir)
    if verb == "monitor":
        return do_monitor(args, stdin, run)
    if verb == "usb-list":
        return do_usb_list(sysfs)
    if verb == "attach-device":
        return do_attach_device(args, stdin, run, data_dir, detach=False)
    if verb == "detach-device":
        return do_attach_device(args, stdin, run, data_dir, detach=True)
    if verb == "dumpxml":
        return do_dumpxml(args, run)
    if verb == "migrate-probe":
        return do_migrate_probe()
    raise HelperError("Unknown action")

def main(argv=None):
    argv = list(sys.argv if argv is None else argv)
    verb = argv[1] if len(argv) > 1 else ""
    args = argv[2:]
    stdin = None
    if not sys.stdin.isatty():
        stdin = sys.stdin.read()
    try:
        if verb == "--mdns-protect":
            if os.geteuid() == 0:
                raise HelperError(ROOT_MESSAGE)
            guest_id = parse_guest_id(args[0] if args else "")
            data_dir = os.environ.get("OMARCHY_VM_DATA") or default_data_dir()
            apply_guest_mdns_protection(guest_id, default_run, data_dir, MDNS_AGENT_WAIT_S)
            return
        sys.stdout.write(handle(verb, args, stdin=stdin, uid=os.geteuid()))
        sys.stdout.write("\n")
    except HelperError as err:
        sys.stderr.write("%s\n" % err.message)
        sys.exit(1)

if __name__ == "__main__":
    main()
