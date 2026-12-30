#!/usr/bin/env python3
"""Per-user Incus helper for swarm computers. Runs as the connector user. LAN identity asks the root helper."""
import base64
import hashlib
import http.client
import io
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile
from urllib.parse import quote

VERBS = frozenset((
    "status",
    "list",
    "launch",
    "start",
    "pause",
    "stop",
    "restart",
    "force-stop",
    "delete",
    "write-config",
    "read-config",
    "ensure-nixos-image",
    "guest-exec",
    "first-setup",
    "config",
    "add-port",
    "remove-port",
    "snapshot",
    "list-dir",
    "file-tool",
    "file-stage",
    "file-chunk",
    "file-drop",
    "push-file",
    "backups",
    "backup",
    "backup-stat",
    "backup-chunk",
    "backup-put",
    "migrate-probe",
    "restore-backup",
    "rename-backup",
    "delete-backup",
    "allow-backups",
    "copy",
    "publish",
    "delete-template",
    "templates",
    "add-disk",
    "boot-protect",
))
ARITY = {
    "status": (0, 0),
    "list": (0, 0),
    "launch": (0, 0),
    "start": (1, 1),
    "pause": (1, 1),
    "stop": (1, 1),
    "restart": (1, 1),
    "force-stop": (1, 1),
    "delete": (1, 1),
    "write-config": (0, 0),
    "read-config": (1, 1),
    "ensure-nixos-image": (0, 0),
    "guest-exec": (0, 0),
    "first-setup": (0, 0),
    "config": (0, 0),
    "add-port": (0, 0),
    "remove-port": (0, 0),
    "snapshot": (0, 0),
    "list-dir": (0, 0),
    "file-tool": (0, 0),
    "file-stage": (0, 0),
    "file-chunk": (0, 0),
    "file-drop": (0, 0),
    "push-file": (0, 0),
    "backups": (0, 0),
    "backup": (0, 0),
    "backup-stat": (0, 0),
    "backup-chunk": (0, 0),
    "backup-put": (0, 0),
    "migrate-probe": (0, 0),
    "restore-backup": (0, 0),
    "rename-backup": (0, 0),
    "delete-backup": (0, 0),
    "allow-backups": (0, 0),
    "copy": (0, 0),
    "publish": (0, 0),
    "delete-template": (0, 0),
    "templates": (0, 0),
    "add-disk": (0, 0),
    "boot-protect": (0, 0),
}
JSON_VERBS = frozenset((
    "launch",
    "write-config",
    "ensure-nixos-image",
    "guest-exec",
    "first-setup",
    "config",
    "add-port",
    "remove-port",
    "snapshot",
    "list-dir",
    "file-tool",
    "file-stage",
    "file-chunk",
    "file-drop",
    "push-file",
    "backups",
    "backup",
    "backup-stat",
    "backup-chunk",
    "backup-put",
    "restore-backup",
    "rename-backup",
    "delete-backup",
    "copy",
    "publish",
    "delete-template",
    "templates",
    "add-disk",
))
GUEST_EXEC_PATHS = frozenset((
    "sh",
    "bash",
    "loginctl",
    "runuser",
    "systemctl",
    "/bin/sh",
    "/bin/bash",
    "/run/current-system/sw/bin/bash",
))
NIXOS_GUEST_MOUNT = "/modc/nixos-config"
NIXOS_CONFIG_MAX = 512 * 1024
MODC_NIXOS_ALIAS = "modc/nixos"
MODC_NIXOS_INCUS_URL = (
    "https://github.com/MyOwnDataCenter/app-store/releases/download/nixos-v24.11.0/"
    "modc-nixos-24.11-amd64.incus.tar.xz"
)
MODC_NIXOS_INCUS_SHA256 = "14bfa0cf8e93d4519afd25cef81ba8632fe55fb05e7f46ff3f40509b48d98b4a"
NAME = re.compile(r"^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$")
SNAPSHOT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$")
ALIAS = re.compile(r"^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$")
TEMPLATE = re.compile(r"^modc/[a-z]([a-z0-9-]{0,61}[a-z0-9])?$")
PORT_DEVICE = re.compile(r"^port-(tcp|udp)-(\d{1,5})$")
BACKUP_FILE = re.compile(r"^([a-z]([a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$")
SSH_KEY = re.compile(
    r"^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^\r\n]*)?$"
)
TAG = re.compile(r"^[a-z0-9][a-z0-9-]{0,23}$")
FILE_LIMIT = 100 * 1024 * 1024
CONFIG_KEYS = frozenset((
    "limits.cpu",
    "limits.cpu.allowance",
    "limits.cpu.priority",
    "limits.memory",
    "limits.memory.swap",
    "boot.autostart",
    "boot.autostart.priority",
    "boot.autostart.delay",
    "security.protection.delete",
    "user.modc.notes",
    "user.modc.tags",
))
LAUNCH_CONFIG_KEYS = frozenset((
    "limits.cpu",
    "limits.cpu.allowance",
    "limits.memory",
    "limits.memory.swap",
    "boot.autostart",
    "security.nesting",
    "user.modc.nixos",
))
KEY_SCRIPT = "umask 077 && mkdir -p /root/.ssh && cat >> /root/.ssh/authorized_keys"
SETUP = "machines-add-lxc"
CHECKSUM_MESSAGE = "The image didn’t match its checksum"
LAN_HELPER = "/usr/local/libexec/omarchy-connector/helper.py"
WIRED_NEEDED = "A wired connection is needed."
LAN_NAME_TAKEN = "A guest cannot use this server’s name."
IFNAME = re.compile(r"^[a-z0-9-]{1,15}$")

class HelperError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.message = message
        self.code = code

def default_run(cmd, args, input=None, timeout=120, binary=False):
    env = dict(os.environ)
    env["LC_ALL"] = "C"
    try:
        kw = {"capture_output": True, "text": not binary, "timeout": timeout, "env": env}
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
        err = r.stderr or r.stdout or ("%s failed" % cmd)
        if isinstance(err, bytes):
            err = err.decode("utf-8", "replace")
        err = (err or "%s failed" % cmd).strip().split("\n")[-1]
        raise HelperError((err or "%s failed" % cmd)[:300], code=r.returncode)
    if binary:
        return r.stdout or b""
    return r.stdout or ""

def incus_path():
    return shutil.which("incus") or "incus"

def status_report(run=None):
    run = run or default_run
    incus = incus_path()
    try:
        out = run(incus, ["query", "/1.0"], timeout=10)
        info = json.loads(out) if out.strip() else {}
        env = info.get("environment") or {}
        link = current_lan_link(run)
        return json.dumps(
            {
                "available": True,
                "version": env.get("server_version"),
                "project": env.get("project"),
                "hostname": socket.gethostname(),
                "wiredLan": link.get("ok") is True,
            }
        )
    except HelperError as e:
        text = e.message or ""
        if "not installed" in text:
            reason = "Incus isn’t installed on this computer yet."
        elif re.search(r"permission denied", text, re.I):
            reason = "This account can’t reach Incus yet. Run the setup below again."
        elif re.search(r"no such file|connection refused|unix\.socket", text, re.I):
            reason = "Incus is installed but its per-user service isn’t running."
        else:
            reason = text or "Incus isn’t ready on this computer."
        return json.dumps({"available": False, "reason": reason, "setupCommand": SETUP})
    except (json.JSONDecodeError, TypeError, ValueError):
        return json.dumps({"available": True, "version": None, "project": None})

def list_containers(run=None):
    run = run or default_run
    incus = incus_path()
    out = run(incus, ["list", "--format", "json"], timeout=20)
    try:
        rows = json.loads(out)
    except (json.JSONDecodeError, TypeError):
        raise HelperError("Incus gave a list this helper couldn’t read")
    if not isinstance(rows, list):
        rows = []
    return json.dumps([c for c in rows if isinstance(c, dict) and c.get("type") == "container"])

def valid_name(name):
    if not isinstance(name, str) or not NAME.match(name):
        raise HelperError("That container name isn’t valid")

def sanitize_hostname(name):
    text = re.sub(r"[^a-z0-9-]+", "-", str(name or "").lower())
    text = re.sub(r"^-+|-+$", "", text)[:63]
    return re.sub(r"-+$", "", text)

def hostname_taken(guest_host, server_host):
    published = sanitize_hostname(guest_host)
    server = str(server_host or "")
    if not published or not server:
        return False
    short = server.split(".")[0]
    return published == sanitize_hostname(server) or published == sanitize_hostname(short)

def macvlan_name(guest_id):
    name = "mc-%s" % guest_id
    if IFNAME.fullmatch(name):
        return name
    return "mc-%s" % hashlib.sha256(str(guest_id).encode("utf-8")).hexdigest()[:12]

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

def assert_lan_identity(run, guest_name):
    if hostname_taken(guest_name, socket.gethostname()):
        raise HelperError(LAN_NAME_TAKEN)
    link = current_lan_link(run)
    if not link.get("ok"):
        raise HelperError(link.get("reason") or WIRED_NEEDED)
    return link

def ensure_macvlan(run, dev):
    link = current_lan_link(run)
    if not link.get("ok"):
        raise HelperError(link.get("reason") or WIRED_NEEDED)
    lan_helper(run, "lan-incus-macvlan-add", [link["iface"], dev])
    return dev

def drop_macvlan(run, dev):
    if not dev:
        return
    try:
        lan_helper(run, "lan-incus-macvlan-del", [dev])
    except Exception:
        pass

def container_record(run, name):
    try:
        rows = json.loads(run(incus_path(), ["list", name, "--format", "json"], timeout=20) or "[]")
    except Exception:
        try:
            rows = json.loads(run(incus_path(), ["list", "--format", "json"], timeout=20) or "[]")
        except Exception:
            return {}
    if not isinstance(rows, list):
        return {}
    for row in rows:
        if isinstance(row, dict) and row.get("name") == name:
            return row
    return rows[0] if len(rows) == 1 and isinstance(rows[0], dict) else {}

def lan_meta(row):
    cfg = row.get("config") if isinstance(row, dict) and isinstance(row.get("config"), dict) else {}
    os_id = str(cfg.get("image.os") or "")
    return {
        "lanIdentity": str(cfg.get("user.modc.lanIdentity") or "").lower() == "true",
        "lanMacvlan": str(cfg.get("user.modc.lanMacvlan") or ""),
        "osId": os_id,
        "nixos": str(cfg.get("user.modc.nixos") or "").lower() == "true" or "nixos" in os_id.lower(),
    }

def alpine_guest(os_id=""):
    return "alpine" in str(os_id or "").lower()

def linux_mdns_off_commands():
    return [
        ["systemctl", "disable", "--now", "avahi-daemon.service", "avahi-daemon.socket"],
        ["systemctl", "mask", "avahi-daemon.service", "avahi-daemon.socket"],
        ["mkdir", "-p", "/etc/systemd/resolved.conf.d"],
        ["sh", "-c", 'printf "[Resolve]\\nMulticastDNS=no\\n" > /etc/systemd/resolved.conf.d/no-mdns.conf'],
        ["systemctl", "restart", "systemd-resolved.service"],
    ]

def alpine_mdns_off_commands():
    return [
        ["rc-service", "avahi-daemon", "stop"],
        ["rc-update", "del", "avahi-daemon"],
    ]

def nixos_guest_exec(argv):
    if not argv or argv[0] == "/bin/sh":
        return argv
    quoted = " ".join("'" + str(part).replace("'", "'\\''") + "'" for part in argv)
    return ["/bin/sh", "-lc", 'export PATH="/run/current-system/sw/bin:$PATH"; ' + quoted]

def mdns_argv(os_id, nixos):
    rows = alpine_mdns_off_commands() if alpine_guest(os_id) else linux_mdns_off_commands()
    if not alpine_guest(os_id) and nixos:
        return [nixos_guest_exec(row) for row in rows]
    return rows

def protect_container_mdns(run, name, os_id, nixos):
    incus = incus_path()
    for argv in mdns_argv(os_id, nixos):
        for i in range(8):
            try:
                run(incus, ["exec", name, "--", *argv], timeout=30)
                break
            except Exception:
                if i + 1 < 8:
                    time.sleep(0.25)

def attach_lan_nic(run, name, network):
    incus = incus_path()
    try:
        run(incus, ["config", "device", "override", name, "eth0", "network=%s" % network], timeout=60)
        return
    except Exception:
        pass
    try:
        run(incus, ["config", "device", "set", name, "eth0", "network=%s" % network], timeout=60)
        return
    except Exception:
        pass
    try:
        run(incus, ["config", "device", "add", name, "eth0", "nic", "network=%s" % network], timeout=60)
    except Exception as error:
        raise HelperError("Couldn’t attach the LAN network") from error

def persist_lan(run, name, dev):
    run(incus_path(), ["config", "set", name, "user.modc.lanIdentity=true", "user.modc.lanMacvlan=%s" % dev], timeout=60)

def after_container_start(run, name):
    meta = lan_meta(container_record(run, name))
    if meta["lanIdentity"]:
        dev = meta["lanMacvlan"] or macvlan_name(name)
        ensure_macvlan(run, dev)
        attach_lan_nic(run, name, dev)
        if meta["lanMacvlan"] != dev:
            persist_lan(run, name, dev)
        return
    protect_container_mdns(run, name, meta["osId"], meta["nixos"])

def boot_protect(run=None):
    run = run or default_run
    try:
        rows = json.loads(list_containers(run=run) or "[]")
    except (TypeError, ValueError, HelperError):
        rows = []
    if not isinstance(rows, list):
        rows = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        if str(row.get("status") or "").lower() != "running":
            continue
        name = row.get("name")
        if not name:
            continue
        try:
            after_container_start(run, name)
        except Exception:
            pass
    return json.dumps({"ok": True})

def adopt_lan_identity(run, name):
    meta = lan_meta(container_record(run, name))
    if not meta["lanIdentity"]:
        return
    assert_lan_identity(run, name)
    dev = macvlan_name(name)
    ensure_macvlan(run, dev)
    attach_lan_nic(run, name, dev)
    persist_lan(run, name, dev)

def configs_home():
    base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(base, "omarchy-connector", "nixos-configs")

def inside(path, root):
    path = os.path.realpath(path)
    root = os.path.realpath(root)
    return path == root or path.startswith(root + os.sep)

def require_inside(path, root):
    real = os.path.realpath(path)
    if not inside(real, root):
        raise HelperError("That path isn’t allowed")
    return real

def config_root(name):
    valid_name(name)
    home = configs_home()
    os.makedirs(home, mode=0o700, exist_ok=True)
    root = os.path.join(home, name)
    os.makedirs(root, mode=0o700, exist_ok=True)
    return require_inside(root, home)

def write_nixos_config(run=None, body=None):
    run = run or default_run
    if not isinstance(body, dict):
        raise HelperError("Unknown action")
    if set(body) - {"name", "configuration", "cacheConf"}:
        raise HelperError("Unexpected field")
    name = body.get("name")
    valid_name(name)
    root = config_root(name)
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
        cfg_path = require_inside(os.path.join(root, "configuration.nix"), root)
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

def read_nixos_config(name=None):
    valid_name(name)
    home = configs_home()
    cfg_path = os.path.join(home, name, "configuration.nix")
    cache = ""
    cache_path = os.path.join(home, name, "nix-cache.conf")
    if os.path.isfile(cache_path):
        require_inside(cache_path, home)
        with open(cache_path, encoding="utf-8") as fh:
            cache = fh.read()
    if not os.path.isfile(cfg_path):
        return json.dumps({"config": "", "present": False, "cacheConf": cache})
    require_inside(cfg_path, home)
    with open(cfg_path, encoding="utf-8") as fh:
        return json.dumps({"config": fh.read(), "present": True, "cacheConf": cache})

def alias_present(run, alias):
    incus = incus_path()
    out = run(incus, ["image", "list", alias, "--format", "json"], timeout=30)
    try:
        rows = json.loads(out)
    except (json.JSONDecodeError, TypeError):
        return False
    return isinstance(rows, list) and len(rows) > 0

def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()

def ensure_nixos_image(run=None, body=None):
    """Download the MODC Incus bundle if needed and alias it as modc/nixos."""
    run = run or default_run
    if isinstance(body, dict) and set(body) - {"url", "sha256"}:
        raise HelperError("Unexpected field")
    if isinstance(body, dict) and body.get("url") not in (None, "", MODC_NIXOS_INCUS_URL):
        raise HelperError("That image address isn’t allowed")
    if alias_present(run, MODC_NIXOS_ALIAS):
        return json.dumps({"ok": True, "alias": MODC_NIXOS_ALIAS, "imported": False})
    import tempfile
    import urllib.request
    work = tempfile.mkdtemp(prefix="modc-nixos-image-")
    try:
        bundle = os.path.join(work, "bundle.incus.tar.xz")
        with urllib.request.urlopen(MODC_NIXOS_INCUS_URL, timeout=600) as resp, open(bundle, "wb") as fh:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                fh.write(chunk)
        if file_sha256(bundle) != MODC_NIXOS_INCUS_SHA256:
            raise HelperError(CHECKSUM_MESSAGE)
        run("tar", ["-xJf", bundle, "-C", work], timeout=120)
        work_real = os.path.realpath(work)
        squash = None
        meta = None
        for name in os.listdir(work):
            if name in (".", "..") or "/" in name or "\\" in name or name.startswith(".."):
                raise HelperError("The MODC NixOS image bundle isn’t valid")
            path = os.path.join(work, name)
            if not inside(path, work_real):
                raise HelperError("The MODC NixOS image bundle isn’t valid")
            if os.path.islink(path):
                raise HelperError("The MODC NixOS image bundle isn’t valid")
            if name.endswith(".squashfs"):
                squash = path
            elif name.endswith(".tar.xz") and "metadata" in name:
                meta = path
            elif name.endswith(".tar.xz") and name != "bundle.incus.tar.xz":
                meta = meta or path
        if not squash or not meta:
            raise HelperError("The MODC NixOS image bundle didn’t contain a squashfs and metadata")
        run(
            incus_path(),
            ["image", "import", squash, meta, "--alias", MODC_NIXOS_ALIAS],
            timeout=10 * 60,
        )
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return json.dumps({"ok": True, "alias": MODC_NIXOS_ALIAS, "imported": True})

def valid_launch_source(source):
    """Same image forms create() passes through: images:<alias> or a modc/ template."""
    if not isinstance(source, str) or not source or len(source) > 200 or "\0" in source or "\n" in source or "\r" in source:
        raise HelperError("Pick a system from the library")
    if source.startswith("images:"):
        if ALIAS.fullmatch(source[7:]):
            return source
        raise HelperError("Pick a system from the library")
    if TEMPLATE.fullmatch(source):
        return source
    raise HelperError("Pick a system from the library")

def valid_launch_config(cfg):
    if not isinstance(cfg, str) or not cfg or len(cfg) > 200 or "\0" in cfg or "\n" in cfg or "\r" in cfg:
        raise HelperError("Unknown action")
    key, sep, value = cfg.partition("=")
    if sep != "=" or key not in LAUNCH_CONFIG_KEYS or not value:
        raise HelperError("That setting isn’t allowed")
    return cfg

def launch_containers(run=None, body=None):
    run = run or default_run
    incus = incus_path()
    if not isinstance(body, dict):
        raise HelperError("Unknown action")
    name = body.get("name")
    source = body.get("source")
    configs = body.get("configs") or []
    disk = body.get("diskGiB", 8)
    valid_name(name)
    source = valid_launch_source(source)
    if not isinstance(configs, list):
        raise HelperError("Unknown action")
    try:
        disk_gib = int(disk)
    except (TypeError, ValueError):
        raise HelperError("Use 1 to 4096 GB of disk")
    if disk_gib < 1 or disk_gib > 4096:
        raise HelperError("Use 1 to 4096 GB of disk")
    lan_identity = body.get("lanIdentity") is True
    lan_dev = ""
    if lan_identity:
        assert_lan_identity(run, name)
        lan_dev = macvlan_name(name)
        ensure_macvlan(run, lan_dev)
    args = ["launch", source, name]
    for cfg in configs:
        args.extend(["--config", valid_launch_config(cfg)])
    if lan_identity:
        args.extend(["--config", "user.modc.lanIdentity=true", "--config", "user.modc.lanMacvlan=%s" % lan_dev])
    args.extend(["--device", "root,size=%dGiB" % disk_gib])
    if lan_identity:
        args.extend(["--device", "eth0,network=%s" % lan_dev])
    try:
        run(incus, args, timeout=20 * 60)
    except Exception:
        if lan_identity:
            drop_macvlan(run, lan_dev)
        raise
    if body.get("nixosShare"):
        _attach_nixos_share(run, name)
    if lan_identity:
        persist_lan(run, name, lan_dev)
    else:
        after_container_start(run, name)
    return json.dumps({"name": name})

def power_verb(run, verb, name):
    valid_name(name)
    incus = incus_path()
    if verb == "force-stop":
        run(incus, ["stop", name, "--force"], timeout=120)
        return json.dumps({"ok": True})
    timeout = 90 if verb == "restart" else 120
    extra = ["--timeout", "60"] if verb in ("stop", "restart") else []
    run(incus, [verb, name, *extra], timeout=timeout)
    if verb in ("start", "restart"):
        after_container_start(run, name)
    return json.dumps({"ok": True})

def guest_exec(run=None, body=None):
    """incus exec of one allowlisted program. The caller names the program; this is not a shell."""
    run = run or default_run
    if not isinstance(body, dict) or set(body) - {"name", "path", "args", "input"}:
        raise HelperError("Unknown action")
    name = body.get("name")
    valid_name(name)
    path = body.get("path")
    if path not in GUEST_EXEC_PATHS:
        raise HelperError("Unknown action")
    args = body.get("args") or []
    if not isinstance(args, list) or len(args) > 32:
        raise HelperError("Unknown action")
    clean = []
    for arg in args:
        if not isinstance(arg, str) or "\0" in arg or len(arg) > 200_000:
            raise HelperError("Unknown action")
        clean.append(arg)
    raw = body.get("input", None)
    if raw is not None and (not isinstance(raw, str) or "\0" in raw or len(raw) > 1_000_000):
        raise HelperError("Unknown action")
    run(incus_path(), ["exec", name, "--", path, *clean], input=raw, timeout=600)
    return json.dumps({"ok": True})

def delete_container(run=None, name=None):
    run = run or default_run
    valid_name(name)
    meta = lan_meta(container_record(run, name))
    run(incus_path(), ["delete", name, "--force"], timeout=120)
    if meta.get("lanIdentity"):
        drop_macvlan(run, meta.get("lanMacvlan") or macvlan_name(name))
    home = configs_home()
    config = os.path.join(home, name)
    if os.path.isdir(config):
        real_config = os.path.realpath(config)
        config_root = os.path.realpath(home)
        if os.path.basename(real_config) == name and inside(real_config, config_root) and real_config != config_root:
            shutil.rmtree(real_config)
    return json.dumps({"ok": True})

def require_fields(body, allowed):
    if body is None:
        body = {}
    if not isinstance(body, dict) or set(body) - allowed or "command" in body:
        raise HelperError("Unknown action")
    return body

def exec_retry(run, incus, args, stdin, attempts=8):
    last = None
    for i in range(attempts):
        try:
            return run(incus, args, input=stdin, timeout=10)
        except HelperError as e:
            last = e
            if i + 1 == attempts:
                break
            time.sleep(1.5)
    raise HelperError(last.message if last else "Couldn’t set up the container")

def check_password(password):
    if not isinstance(password, str) or len(password) < 8 or len(password) > 128 or re.search(r"[\r\n:]", password):
        raise HelperError("Use 8 to 128 characters for the root password, without line breaks or colons")

def check_ssh_key(key):
    if not isinstance(key, str) or not SSH_KEY.match(key.strip()):
        raise HelperError("That doesn’t look like an SSH public key (it starts with ssh-ed25519, ssh-rsa or ecdsa-…)")
    return key.strip()

def first_setup(run=None, body=None):
    """Root password and SSH key. Both go to incus exec on stdin, never on the command line."""
    run = run or default_run
    body = require_fields(body, {"name", "password", "sshKey"})
    name = body.get("name")
    valid_name(name)
    password = body.get("password")
    key = body.get("sshKey")
    if password is not None:
        check_password(password)
    if key is not None:
        key = check_ssh_key(key)
    incus = incus_path()
    if password:
        try:
            exec_retry(run, incus, ["exec", name, "--", "chpasswd"], "root:%s\n" % password)
        except HelperError as e:
            raise HelperError("Couldn’t set the root password: %s" % e.message)
    if key:
        try:
            exec_retry(run, incus, ["exec", name, "--", "sh", "-c", KEY_SCRIPT], key + "\n")
        except HelperError as e:
            raise HelperError("Couldn’t add the SSH key: %s" % e.message)
    return json.dumps({"ok": True})

def host_cpus():
    return os.cpu_count() or 1

def host_memory_mib():
    try:
        with open("/proc/meminfo", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    return max(1, int(line.split()[1]) // 1024)
    except (OSError, ValueError, IndexError):
        return 1024 * 1024
    return 1024 * 1024

def check_config_value(key, value):
    if not isinstance(value, str) or "\0" in value:
        raise HelperError("That setting isn’t allowed")
    cap = 2000 if key == "user.modc.notes" else 400 if key == "user.modc.tags" else 64
    if len(value) > cap:
        if key == "user.modc.notes":
            raise HelperError("Keep notes under 2000 characters")
        raise HelperError("That setting is too long")
    if key != "user.modc.notes" and ("\n" in value or "\r" in value):
        raise HelperError("That setting isn’t allowed")
    if key == "limits.cpu":
        cores = host_cpus()
        if not re.fullmatch(r"\d+", value) or not (1 <= int(value) <= cores):
            raise HelperError("Use 1 to %d CPUs" % cores)
    elif key == "limits.cpu.allowance":
        match = re.fullmatch(r"(\d{1,3})%", value)
        if not match or not (5 <= int(match.group(1)) <= 100):
            raise HelperError("Use a CPU share of 5 to 100%")
    elif key == "limits.cpu.priority":
        if not re.fullmatch(r"\d+", value) or not (0 <= int(value) <= 10):
            raise HelperError("Use a CPU priority of 0 to 10")
    elif key == "limits.memory":
        match = re.fullmatch(r"(\d+)MiB", value)
        cap_mib = host_memory_mib()
        if not match or not (128 <= int(match.group(1)) <= cap_mib):
            raise HelperError("That’s more memory than this computer has")
    elif key in ("limits.memory.swap", "boot.autostart", "security.protection.delete"):
        if value not in ("true", "false"):
            raise HelperError("Unknown action")
    elif key == "boot.autostart.priority":
        if not re.fullmatch(r"\d+", value) or not (0 <= int(value) <= 100):
            raise HelperError("Use a start order of 0 to 100")
    elif key == "boot.autostart.delay":
        if not re.fullmatch(r"\d+", value) or not (0 <= int(value) <= 600):
            raise HelperError("Use a delay of 0 to 600 seconds")
    elif key == "user.modc.tags":
        tags = [t for t in value.split(",") if t != ""]
        if len(tags) > 12 or any(not TAG.fullmatch(t) for t in tags):
            raise HelperError("Tags are short words: lowercase letters, numbers and dashes, up to 12 of them")

def current_root_gib(run, incus, name):
    out = run(incus, ["list", name, "--format", "json"], timeout=20)
    try:
        rows = json.loads(out or "[]")
    except (json.JSONDecodeError, TypeError):
        return None
    if isinstance(rows, dict):
        rows = [rows]
    if not isinstance(rows, list) or not rows:
        return None
    row = next((c for c in rows if isinstance(c, dict) and c.get("name") == name), rows[0] if isinstance(rows[0], dict) else {})
    root = ((row.get("expanded_devices") or {}).get("root") or (row.get("devices") or {}).get("root") or {})
    match = re.fullmatch(r"(\d+)GiB", str(root.get("size") or ""))
    return int(match.group(1)) if match else None

def set_disk(run, incus, name, disk):
    try:
        want = int(disk)
    except (TypeError, ValueError):
        raise HelperError("Use 1 to 4096 GB of disk")
    if isinstance(disk, bool) or want < 1 or want > 4096:
        raise HelperError("Use 1 to 4096 GB of disk")
    have = current_root_gib(run, incus, name)
    if have is not None and want < have:
        raise HelperError("A container’s disk can grow but not shrink")
    if have is not None and want == have:
        return
    size = "size=%dGiB" % want
    try:
        run(incus, ["config", "device", "set", name, "root", size], timeout=60)
    except HelperError:
        run(incus, ["config", "device", "override", name, "root", size], timeout=60)

def apply_config(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"name", "set", "unset", "diskGiB"})
    name = body.get("name")
    valid_name(name)
    sets = body.get("set") or {}
    unsets = body.get("unset") or []
    if not isinstance(sets, dict) or not isinstance(unsets, list):
        raise HelperError("Unknown action")
    pairs = []
    for key, value in sets.items():
        if key not in CONFIG_KEYS:
            raise HelperError("That setting isn’t allowed")
        check_config_value(key, value)
        pairs.append("%s=%s" % (key, value))
    for key in unsets:
        if not isinstance(key, str) or key not in CONFIG_KEYS:
            raise HelperError("That setting isn’t allowed")
    incus = incus_path()
    if pairs:
        run(incus, ["config", "set", name, *pairs], timeout=60)
    for key in unsets:
        run(incus, ["config", "unset", name, key], timeout=30)
    if "diskGiB" in body and body.get("diskGiB") is not None:
        set_disk(run, incus, name, body.get("diskGiB"))
    return json.dumps({"ok": True})

def port_number(value, what):
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > 65535:
        raise HelperError("%s must be 1 to 65535" % what)
    return value

def port_body(body, with_container):
    allowed = {"name", "protocol", "hostPort"}
    if with_container:
        allowed.add("containerPort")
    body = require_fields(body, allowed)
    name = body.get("name")
    valid_name(name)
    protocol = body.get("protocol")
    if protocol not in ("tcp", "udp"):
        raise HelperError("Unknown action")
    host_port = port_number(body.get("hostPort"), "The computer’s port")
    if host_port < 1024:
        raise HelperError("Use a server port of 1024 or higher; lower ones belong to the server’s own services.")
    container_port = port_number(body.get("containerPort"), "The container’s port") if with_container else None
    return name, protocol, host_port, container_port

def taken_port(run, incus, protocol, host_port):
    out = run(incus, ["list", "--format", "json"], timeout=20)
    try:
        rows = json.loads(out or "[]")
    except (json.JSONDecodeError, TypeError):
        return None
    if not isinstance(rows, list):
        return None
    device = "port-%s-%d" % (protocol, host_port)
    for row in rows:
        if not isinstance(row, dict):
            continue
        dev = (row.get("devices") or {}).get(device)
        if isinstance(dev, dict) and dev.get("type") == "proxy":
            return str(row.get("name") or "a container")
    return None

def add_port(run=None, body=None):
    run = run or default_run
    name, protocol, host_port, container_port = port_body(body, True)
    incus = incus_path()
    taken = taken_port(run, incus, protocol, host_port)
    if taken:
        raise HelperError("%s already uses port %d" % (taken, host_port))
    allow_backups(run)
    run(
        incus,
        [
            "config",
            "device",
            "add",
            name,
            "port-%s-%d" % (protocol, host_port),
            "proxy",
            "listen=%s:0.0.0.0:%d" % (protocol, host_port),
            "connect=%s:127.0.0.1:%d" % (protocol, container_port),
        ],
        timeout=60,
    )
    return json.dumps({"ok": True})

def remove_port(run=None, body=None):
    run = run or default_run
    name, protocol, host_port, _container = port_body(body, False)
    run(incus_path(), ["config", "device", "remove", name, "port-%s-%d" % (protocol, host_port)], timeout=60)
    return json.dumps({"ok": True})

def snapshot_action(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"name", "snapshot", "action"})
    action = body.get("action")
    if action not in ("create", "restore", "delete"):
        raise HelperError("Unknown action")
    name = body.get("name")
    snap = body.get("snapshot")
    valid_name(name)
    if not isinstance(snap, str) or not SNAPSHOT.fullmatch(snap):
        raise HelperError("Use letters, numbers, dots, dashes and underscores for the snapshot name")
    allow_backups(run)
    run(incus_path(), ["snapshot", action, name, snap], timeout=300)
    return json.dumps({"ok": True})

def inside_guest_path(value):
    if not isinstance(value, str) or not value.startswith("/") or "\0" in value or ".." in value.split("/"):
        raise HelperError("Use a full path inside the container, like /root")
    return value.rstrip("/") or "/"

def incus_socket():
    chosen = os.environ.get("INCUS_SOCKET")
    if chosen and os.path.exists(chosen):
        return chosen
    user_socket = os.path.join(os.environ.get("INCUS_DIR") or "/var/lib/incus", "unix.socket.user")
    if os.path.exists(user_socket):
        return user_socket
    home = os.path.expanduser("~")
    directory = os.environ.get("INCUS_DIR") or os.environ.get("LXD_DIR") or ""
    for candidate in (
        os.path.join(directory, "unix.socket") if directory else "",
        os.path.join(home, ".config", "incus", "unix.socket"),
        "/var/lib/incus/unix.socket",
        "/run/incus/unix.socket",
    ):
        if candidate and os.path.exists(candidate):
            return candidate
    return None

class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path):
        super().__init__("localhost")
        self.socket_path = socket_path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(30)
        self.sock.connect(self.socket_path)

def incus_file_type(name, path):
    """Headers only. A file’s bytes are not read just to learn that it is a file."""
    sock = incus_socket()
    if not sock:
        raise HelperError("Incus isn’t available")
    conn = UnixHTTPConnection(sock)
    try:
        target = "/1.0/instances/%s/files?path=%s&project=user-%s" % (quote(name, safe=""), quote(path, safe=""), os.getuid())
        conn.request("GET", target)
        resp = conn.getresponse()
        status = resp.status
        kind = (resp.getheader("X-Incus-Type") or resp.getheader("X-Lxd-Type") or "").lower()
        try:
            length = int(resp.getheader("Content-Length") or "0")
        except ValueError:
            length = 0
        resp.close()
    finally:
        conn.close()
    if status >= 400:
        return None
    if kind in ("socket", "fifo", "device", "char", "block"):
        return (kind, length)
    if kind == "directory":
        return ("folder", None)
    if kind == "symlink":
        return ("link", length)
    return ("file", length)

def list_dir(run=None, body=None):
    """List through Incus’s file API. Do not replace this with an incus exec shell loop."""
    run = run or default_run
    body = require_fields(body, {"name", "path"})
    name = body.get("name")
    valid_name(name)
    path = inside_guest_path(body.get("path"))
    raw = run(
        incus_path(),
        ["query", "/1.0/instances/%s/files?path=%s&project=user-%s" % (quote(name, safe=""), quote(path, safe=""), os.getuid())],
        timeout=30,
    )
    try:
        names = json.loads(raw or "null")
    except (json.JSONDecodeError, TypeError):
        raise HelperError("%s isn’t a folder in %s" % (path, name))
    if not isinstance(names, list):
        raise HelperError("%s isn’t a folder in %s" % (path, name))
    entries = []
    for child in names:
        if not isinstance(child, str) or not child or "/" in child or child in (".", ".."):
            continue
        child_path = "/" + child if path == "/" else "%s/%s" % (path, child)
        typed = incus_file_type(name, child_path)
        if not typed:
            continue
        kind, size = typed
        entries.append({"name": child, "type": kind, "size": size})
    entries.sort(key=lambda e: (e["type"] != "folder", e["name"]))
    return json.dumps({"path": path, "entries": entries})

FILE_TOOLS = {
    "mv": ("/bin/mv", "--"),
    "cp": ("/bin/cp", "-a", "--"),
    "mkdir": ("/bin/mkdir", "-p", "--"),
    "rm": ("/bin/rm", "-r", "--"),
}

def file_tool(run=None, body=None):
    """Rename, copy, mkdir, or remove inside a container. Arguments stay out of a shell."""
    run = run or default_run
    body = require_fields(body, {"name", "tool", "paths"})
    name = body.get("name")
    valid_name(name)
    tool = body.get("tool")
    if tool not in FILE_TOOLS:
        raise HelperError("Unknown action")
    paths = body.get("paths")
    if not isinstance(paths, list) or not paths or len(paths) > 8:
        raise HelperError("Unknown action")
    clean = []
    for guest in paths:
        clean.append(inside_guest_path(guest))
    if tool == "rm" and "/" in clean:
        raise HelperError("Choose a file")
    run(incus_path(), ["exec", name, "--", *FILE_TOOLS[tool], *clean], timeout=120)
    return json.dumps({"ok": True})

SKIP_KINDS = frozenset(("socket", "fifo", "device", "char", "block"))
STAGE_TOKEN = re.compile(r"^[0-9a-f]{16}$")

def stage_root():
    root = os.path.join(connector_home(), "file-stage")
    os.makedirs(root, mode=0o700, exist_ok=True)
    return root

def stage_file(token):
    if not isinstance(token, str) or not STAGE_TOKEN.fullmatch(token):
        raise HelperError("No such file")
    root = stage_root()
    dest = os.path.join(root, token)
    if not inside(dest, root):
        raise HelperError("No such file")
    return dest

def guest_rows(run, name, path):
    raw = run(
        incus_path(),
        ["query", "/1.0/instances/%s/files?path=%s&project=user-%s" % (quote(name, safe=""), quote(path, safe=""), os.getuid())],
        timeout=30,
    )
    try:
        names = json.loads(raw or "null")
    except (json.JSONDecodeError, TypeError):
        raise HelperError("%s isn’t a folder in %s" % (path, name))
    if not isinstance(names, list):
        raise HelperError("%s isn’t a folder in %s" % (path, name))
    rows = []
    for child in names:
        if not isinstance(child, str) or not child or "/" in child or child in (".", ".."):
            continue
        child_path = "/" + child if path == "/" else "%s/%s" % (path, child)
        typed = incus_file_type(name, child_path)
        if not typed:
            continue
        kind, size = typed
        rows.append((child, child_path, kind, size))
    return rows

def write_guest_zip(run, name, path, dest):
    """Zip a guest folder onto disk. Sockets, fifos and device files are left out."""
    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        def walk(guest, prefix):
            rows = guest_rows(run, name, guest)
            if not rows and prefix:
                zf.writestr(prefix + "/", "")
            for child, child_path, kind, _size in rows:
                if kind in SKIP_KINDS:
                    continue
                arc = "%s/%s" % (prefix, child) if prefix else child
                if kind == "folder":
                    walk(child_path, arc)
                    continue
                fd, tmp = tempfile.mkstemp(dir=os.path.dirname(dest))
                os.close(fd)
                try:
                    run(incus_path(), ["file", "pull", "%s%s" % (name, child_path), tmp], timeout=29 * 60)
                    zf.write(tmp, arc)
                finally:
                    if os.path.exists(tmp):
                        os.remove(tmp)
        walk(path, "")

def file_stage(run=None, body=None):
    """Pull a guest file or folder onto this computer so it can be streamed in chunks."""
    run = run or default_run
    body = require_fields(body, {"name", "path"})
    name = body.get("name")
    valid_name(name)
    path = inside_guest_path(body.get("path"))
    typed = incus_file_type(name, path)
    if not typed:
        raise HelperError("%s isn’t in %s" % (path, name))
    kind, _size = typed
    if kind in SKIP_KINDS:
        raise HelperError("That file can’t be copied")
    token = secrets.token_hex(8)
    dest = stage_file(token)
    try:
        if kind == "folder":
            write_guest_zip(run, name, path, dest)
        else:
            run(incus_path(), ["file", "pull", "%s%s" % (name, path), dest], timeout=29 * 60)
    except Exception:
        if os.path.exists(dest):
            os.remove(dest)
        raise
    return json.dumps({"token": token, "size": os.path.getsize(dest), "name": os.path.basename(path) or name, "dir": kind == "folder"})

def file_chunk(run=None, body=None):
    body = require_fields(body, {"token", "offset", "length"})
    offset = body.get("offset")
    length = body.get("length")
    if type(offset) is not int or offset < 0 or type(length) is not int or length < 1 or length > CHUNK_MAX:
        raise HelperError("No such file")
    src = stage_file(body.get("token"))
    if not os.path.isfile(src):
        raise HelperError("No such file")
    size = os.path.getsize(src)
    with open(src, "rb") as fh:
        fh.seek(offset)
        raw = fh.read(length)
    return json.dumps({"data": base64.b64encode(raw).decode("ascii"), "bytes": len(raw), "eof": offset + len(raw) >= size})

def file_drop(run=None, body=None):
    body = require_fields(body, {"token"})
    src = stage_file(body.get("token"))
    if os.path.isfile(src):
        os.remove(src)
    return json.dumps({"ok": True})

def push_file(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"name", "path", "data"})
    name = body.get("name")
    valid_name(name)
    path = inside_guest_path(body.get("path"))
    raw = body.get("data")
    if not isinstance(raw, str):
        raise HelperError("Unknown action")
    try:
        data = base64.b64decode(raw, validate=True)
    except (ValueError, TypeError):
        raise HelperError("Unknown action")
    if len(data) > FILE_LIMIT:
        raise HelperError("Files larger than 100 MB can’t be uploaded this way")
    run(
        incus_path(),
        ["file", "push", "-", "%s%s" % (name, path), "--uid", "0", "--gid", "0", "--mode", "0644"],
        input=data,
        timeout=120,
        binary=True,
    )
    return json.dumps({"path": path})

def connector_home():
    base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(base, "omarchy-connector")

def backups_home():
    root = os.path.join(connector_home(), "container-backups")
    os.makedirs(root, mode=0o700, exist_ok=True)
    return root

def backup_iso(stamp):
    match = re.fullmatch(r"(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z", stamp)
    if not match:
        return stamp
    return "%s-%s-%sT%s:%s:%sZ" % match.groups()

def backup_file_path(file, sidecar=False):
    name = file
    if sidecar and isinstance(file, str) and file.endswith(".sha256"):
        name = file[:-7]
    if not isinstance(name, str) or not BACKUP_FILE.fullmatch(name) or os.path.basename(file) != file:
        raise HelperError("No such backup")
    root = backups_home()
    dest = os.path.join(root, file)
    if not inside(dest, root):
        raise HelperError("No such backup")
    return dest

def write_backup_hash(path):
    digest = file_sha256(path)
    side = path + ".sha256"
    fd = os.open(side, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(digest + "\n")

def rename_backup(run=None, body=None):
    body = require_fields(body, {"file", "as"})
    src = backup_file_path(body.get("file"))
    dest_name = body.get("as")
    if not isinstance(dest_name, str) or not BACKUP_FILE.fullmatch(dest_name) or os.path.basename(dest_name) != dest_name:
        raise HelperError("No such backup")
    root = backups_home()
    dest = os.path.join(root, dest_name)
    if not inside(dest, root):
        raise HelperError("No such backup")
    if not os.path.isfile(src):
        raise HelperError("No such backup")
    if os.path.exists(dest):
        raise HelperError("That backup already exists")
    os.replace(src, dest)
    side = src + ".sha256"
    if os.path.isfile(side):
        os.replace(side, dest + ".sha256")
    return json.dumps({"file": dest_name})

def list_backups(run=None, body=None):
    body = require_fields(body, {"name"})
    only = body.get("name")
    if only is not None:
        valid_name(only)
    rows = []
    root = backups_home()
    for file in os.listdir(root):
        match = BACKUP_FILE.fullmatch(file)
        if not match or (only and match.group(1) != only):
            continue
        st = os.stat(os.path.join(root, file))
        rows.append({"file": file, "name": match.group(1), "createdAt": backup_iso(match.group(3)), "size": st.st_size, "mtimeMs": st.st_mtime_ns // 1_000_000})
    rows.sort(key=lambda r: r["createdAt"], reverse=True)
    return json.dumps(rows)

HELPER = "/usr/local/libexec/omarchy-connector/helper.py"
BACKUP_SETUP = "This computer has to allow container moves. Set it up from the server, then move again."

def _passwordless_failed(error):
    text = str(error)
    return any(
        part in text
        for part in (
            "Unknown action",
            "No such file",
            "not installed",
            "password is required",
            "not allowed",
            "a terminal is required",
            "no tty",
            "sudo:",
        )
    )

def _project_allows_backups(run):
    """True when this account's Incus project already lets a container be exported."""
    incus = incus_path()
    keys = ("restricted.backups", "restricted.snapshots", "restricted.devices.proxy")
    for project in ("default", "user-%s" % os.getuid()):
        allowed = True
        for key in keys:
            try:
                out = run(incus, ["project", "get", project, key], timeout=20)
            except HelperError:
                allowed = False
                break
            if str(out).strip() != "allow":
                allowed = False
                break
        if allowed:
            return True
    return False

def allow_backups(run=None):
    """Let this computer export a container. The user's own Incus certificate cannot change that
    project setting. The connector's passwordless root helper can, and so can root's incus.
    When neither can run without a password, the server sets it up through the connector."""
    run = run or default_run
    if _project_allows_backups(run):
        return json.dumps({"ok": True})
    helper_attempt = ("sudo", ["-n", HELPER, "incus-allow-backups"])
    fallback_keys = (
        "restricted.backups=allow",
        "restricted.snapshots=allow",
        "restricted.devices.proxy=allow",
    )
    try:
        argv = helper_exec_argv(*helper_attempt)
        run(argv[0], argv[1:], timeout=30)
        if _project_allows_backups(run):
            return json.dumps({"ok": True})
        raise HelperError(BACKUP_SETUP)
    except HelperError as error:
        if not _passwordless_failed(error):
            raise
    try:
        for key in fallback_keys:
            argv = helper_exec_argv(
                "sudo",
                ["-n", "incus", "project", "set", "user-%s" % os.getuid(), key],
            )
            run(argv[0], argv[1:], timeout=30)
        if _project_allows_backups(run):
            return json.dumps({"ok": True})
        raise HelperError(BACKUP_SETUP)
    except HelperError as error:
        if not _passwordless_failed(error):
            raise
    if _project_allows_backups(run):
        return json.dumps({"ok": True})
    raise HelperError(BACKUP_SETUP)

def _backup_refused(error):
    if "doesn't allow for backup creation" in str(error):
        raise HelperError(BACKUP_SETUP)
    raise error

def create_backup(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"name", "file"})
    name = body.get("name")
    valid_name(name)
    file = body.get("file")
    if not isinstance(file, str) or not file.startswith(name + "--"):
        raise HelperError("No such backup")
    dest = backup_file_path(file)
    try:
        run(incus_path(), ["export", name, dest, "--instance-only"], timeout=29 * 60)
        write_backup_hash(dest)
    except Exception as error:
        if os.path.isfile(dest):
            os.remove(dest)
        if os.path.isfile(dest + ".sha256"):
            os.remove(dest + ".sha256")
        if isinstance(error, HelperError):
            _backup_refused(error)
        raise
    return json.dumps({"file": file})

_VOLATILE_KEPT = frozenset((
    "volatile.apply_template",
    "volatile.base_image",
    "volatile.last_state.power",
))

def _volatile_kept(key):
    if key in _VOLATILE_KEPT:
        return True
    return key.startswith("volatile.") and (key.endswith(".hwaddr") or key.endswith(".apply_quota"))

def _share_path(path):
    if not isinstance(path, str) or len(path) > 400 or not path.startswith("/") or "\n" in path or "\r" in path or "\0" in path:
        return None
    return path

def scrub_backup_yaml(text, share_path=None):
    """Drop volatile keys a restricted project cannot set. The NixOS config disk names the
    computer the container came from. When share_path is this computer's own folder, point the
    disk there. Otherwise drop it and the caller mounts a local copy after import."""
    share_path = _share_path(share_path)
    lines = text.splitlines(keepends=True)
    out = []
    skip_at = None
    share_at = None
    had_share = False
    for line in lines:
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.lstrip(" ")
        if skip_at is not None:
            if line.strip() and indent > skip_at:
                continue
            skip_at = None
        if share_at is not None:
            if line.strip() and indent <= share_at:
                share_at = None
            elif stripped.startswith("source:"):
                newline = "\n" if line.endswith("\n") else ""
                out.append("%ssource: %s%s" % (" " * indent, json.dumps(share_path), newline))
                continue
        if stripped.startswith("modc-nixos-config:") and stripped.split(":", 1)[1].strip() == "":
            had_share = True
            if share_path:
                share_at = indent
                out.append(line)
            else:
                skip_at = indent
            continue
        if stripped.startswith("volatile."):
            key = stripped.split(":", 1)[0].strip()
            if not _volatile_kept(key):
                skip_at = indent
                continue
        out.append(line)
    return "".join(out), had_share

def scrub_instance_backup(path, share_path=None):
    """Rewrite an Incus backup so a restricted project can import it. Not a tarball: leave it.
    Returns True when the backup carried the NixOS config disk."""
    if not path or not os.path.isfile(path):
        return False
    try:
        src = tarfile.open(path, "r:gz")
    except (tarfile.TarError, OSError):
        return False
    fd, tmp = tempfile.mkstemp(prefix=".scrub-", dir=os.path.dirname(path) or ".")
    os.close(fd)
    members = ("backup/index.yaml", "backup/container/backup.yaml")
    had_share = False
    try:
        with src, tarfile.open(tmp, "w:gz") as dst:
            for member in src:
                extracted = src.extractfile(member) if member.isfile() else None
                if member.name in members and extracted is not None:
                    scrubbed, share = scrub_backup_yaml(extracted.read().decode("utf-8", "replace"), share_path)
                    had_share = had_share or share
                    raw = scrubbed.encode("utf-8")
                    member.size = len(raw)
                    dst.addfile(member, io.BytesIO(raw))
                elif extracted is not None:
                    dst.addfile(member, extracted)
                else:
                    dst.addfile(member)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    return had_share

def _attach_nixos_share(run, name):
    share_dir = config_root(name)
    os.makedirs(share_dir, mode=0o700, exist_ok=True)
    run(
        incus_path(),
        [
            "config",
            "device",
            "add",
            name,
            "modc-nixos-config",
            "disk",
            "source=" + share_dir,
            "path=" + NIXOS_GUEST_MOUNT,
            "readonly=true",
        ],
        timeout=120,
    )

_CONFIG_KEPT = re.compile(r"^(?:boot\.autostart|security\.nesting|(?:limits|user|image)\.[A-Za-z0-9_.-]+)$")
_DISK_SIZE = re.compile(r"^[1-9][0-9]{0,6}(?:GiB|MiB|TiB|GB|MB|TB)$")
_ARCH = {"x86_64": "x86_64", "amd64": "x86_64", "aarch64": "aarch64", "arm64": "aarch64"}
_ROOTFS_PREFIX = "backup/container/rootfs/"

def _yaml_scalar(raw):
    value = raw.strip()
    if not value or value in ("|", ">", "|-", ">-", "|+", ">+"):
        return None
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        value = value[1:-1]
    if not value or "\n" in value or "\r" in value or len(value) > 200:
        return None
    return value

def _first_block(text, key):
    """Lines inside the first `key:` map. `config` does not match `expanded_config`."""
    lines = text.splitlines()
    indent = None
    start = None
    for i, line in enumerate(lines):
        stripped = line.lstrip(" ")
        name = stripped.split(":", 1)[0] if ":" in stripped else ""
        if name == key and stripped.split(":", 1)[1].strip() == "":
            indent = len(line) - len(stripped)
            start = i + 1
            break
    if start is None:
        return []
    block = []
    for line in lines[start:]:
        if line.strip():
            this = len(line) - len(line.lstrip(" "))
            if this <= indent:
                break
        block.append(line)
    return block

def _direct_lines(block):
    indents = [len(line) - len(line.lstrip(" ")) for line in block if line.strip()]
    if not indents:
        return []
    base = min(indents)
    return [line.lstrip(" ") for line in block if line.strip() and len(line) - len(line.lstrip(" ")) == base]

def _plan_from_yaml(text):
    arch = _ARCH.get("x86_64")
    for line in text.splitlines():
        stripped = line.lstrip(" ")
        if stripped.startswith("architecture:"):
            found = _ARCH.get(_yaml_scalar(stripped.split(":", 1)[1]) or "")
            if found:
                arch = found
            break
    configs = []
    for line in _direct_lines(_first_block(text, "config")):
        if ":" not in line:
            continue
        key, raw = line.split(":", 1)
        key = key.strip()
        if not _CONFIG_KEPT.fullmatch(key) or key.startswith("volatile."):
            continue
        value = _yaml_scalar(raw)
        if value is None:
            continue
        configs.append("%s=%s" % (key, value))
    disk = None
    devices = _first_block(text, "devices")
    direct = _direct_lines(devices)
    root_at = None
    for i, line in enumerate(devices):
        stripped = line.lstrip(" ")
        if stripped in direct and stripped.startswith("root:") and stripped.split(":", 1)[1].strip() == "":
            root_at = len(line) - len(stripped)
            rest = devices[i + 1:]
            break
    if root_at is not None:
        for line in rest:
            if not line.strip():
                continue
            indent = len(line) - len(line.lstrip(" "))
            if indent <= root_at:
                break
            stripped = line.lstrip(" ")
            if stripped.startswith("size:"):
                size = _yaml_scalar(stripped.split(":", 1)[1])
                if size and _DISK_SIZE.fullmatch(size):
                    disk = size
                break
    return configs, disk, arch

def _remap_rootfs(name):
    if name.startswith("./"):
        name = name[2:]
    if not name.startswith(_ROOTFS_PREFIX):
        return None
    rel = name[len(_ROOTFS_PREFIX):]
    if not rel or any(part == ".." for part in rel.split("/")):
        return None
    return "rootfs/" + rel

def _gzip_file(path):
    try:
        with open(path, "rb") as fh:
            return fh.read(2) == b"\x1f\x8b"
    except OSError:
        return False

def plan_instance_import(path):
    """Turn an Incus backup into an image tarball plus the config init must set.

    The image file sits next to the backup. The caller deletes it after import.
    """
    if not path or not os.path.isfile(path):
        raise HelperError("No such backup")
    try:
        src = tarfile.open(path, "r:gz")
    except (tarfile.TarError, OSError):
        raise HelperError("No such backup")
    yaml_text = None
    try:
        for name in ("backup/container/backup.yaml", "backup/index.yaml"):
            try:
                member = src.getmember(name)
            except KeyError:
                continue
            extracted = src.extractfile(member)
            if extracted is None:
                continue
            yaml_text = extracted.read().decode("utf-8", "replace")
            break
    finally:
        src.close()
    if not yaml_text:
        raise HelperError("No such backup")
    configs, disk, arch = _plan_from_yaml(yaml_text)
    alias = "modc-move-" + secrets.token_hex(4)
    fd, image = tempfile.mkstemp(prefix=".modc-image-", suffix=".tar.gz", dir=os.path.dirname(path) or ".")
    os.close(fd)
    meta = (
        "architecture: %s\ncreation_date: %d\nproperties:\n  description: Moved container\ntemplates: {}\n"
        % (arch, int(time.time()))
    ).encode("utf-8")
    try:
        with tarfile.open(path, "r:gz") as src, tarfile.open(image, "w:gz") as dst:
            info = tarfile.TarInfo("metadata.yaml")
            info.size = len(meta)
            info.mode = 0o644
            info.mtime = int(time.time())
            dst.addfile(info, io.BytesIO(meta))
            for member in src:
                new_name = _remap_rootfs(member.name)
                if not new_name:
                    continue
                if member.islnk():
                    linked = _remap_rootfs(member.linkname or "")
                    if not linked:
                        continue
                    member.linkname = linked
                data = src.extractfile(member) if member.isfile() else None
                headers = dict(member.pax_headers or {})
                headers.pop("path", None)
                if member.islnk():
                    headers.pop("linkpath", None)
                member.pax_headers = headers
                member.name = new_name
                if data is not None:
                    dst.addfile(member, data)
                else:
                    dst.addfile(member)
        os.chmod(image, 0o600)
    except Exception as error:
        try:
            os.remove(image)
        except OSError:
            pass
        raise HelperError("That backup can’t be opened") from error
    return {"image": image, "alias": alias, "configs": configs, "disk": disk}

def _open_planned_instance(run, plan, as_name):
    alias = plan["alias"]
    image = plan.get("image")
    try:
        run(incus_path(), ["image", "import", image, "--alias", alias], timeout=29 * 60)
        try:
            args = ["init", alias, as_name]
            for cfg in plan.get("configs") or []:
                if isinstance(cfg, str) and cfg and "\n" not in cfg and not cfg.startswith("volatile."):
                    args.extend(["--config", cfg])
            disk = plan.get("disk")
            if isinstance(disk, str) and disk:
                args.extend(["--device", "root,size=" + disk])
            run(incus_path(), args, timeout=29 * 60)
        finally:
            try:
                run(incus_path(), ["image", "delete", alias], timeout=120)
            except HelperError:
                pass
    finally:
        if image and os.path.isfile(image):
            try:
                os.remove(image)
            except OSError:
                pass

def restore_backup(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"file", "as", "nixosShare"})
    file = body.get("file")
    match = BACKUP_FILE.fullmatch(file) if isinstance(file, str) else None
    if not match:
        raise HelperError("No such backup")
    as_name = body.get("as") or match.group(1)
    valid_name(as_name)
    if body.get("nixosShare") not in (None, False, True):
        raise HelperError("Unknown action")
    src = backup_file_path(file)
    if not os.path.isfile(src):
        raise HelperError("No such backup")
    side = src + ".sha256"
    if os.path.isfile(side):
        with open(side, encoding="utf-8") as fh:
            want = fh.read().strip().lower()
        if want and file_sha256(src) != want:
            raise HelperError("That backup’s hash does not match")
    had_share = False
    opened = src
    tmp = None
    try:
        if _gzip_file(src):
            fd, tmp = tempfile.mkstemp(prefix=".restore-", suffix=".tar.gz", dir=os.path.dirname(src) or ".")
            os.close(fd)
            shutil.copy2(src, tmp)
            opened = tmp
            had_share = scrub_instance_backup(opened)
            _open_planned_instance(run, plan_instance_import(opened), as_name)
        else:
            run(incus_path(), ["import", src, as_name], timeout=29 * 60)
    finally:
        if tmp and os.path.isfile(tmp):
            os.remove(tmp)
    if body.get("nixosShare") is True or had_share:
        _attach_nixos_share(run, as_name)
    try:
        adopt_lan_identity(run, as_name)
    except Exception:
        try:
            run(incus_path(), ["delete", as_name, "--force"], timeout=120)
        except Exception:
            pass
        drop_macvlan(run, macvlan_name(as_name))
        raise
    return json.dumps({"name": as_name})

CHUNK_MAX = 256 * 1024

def backup_stat(run=None, body=None):
    body = require_fields(body, {"file"})
    src = backup_file_path(body.get("file"), sidecar=True)
    if not os.path.isfile(src):
        raise HelperError("No such backup")
    st = os.stat(src)
    return json.dumps({"file": body.get("file"), "size": st.st_size, "mtimeMs": st.st_mtime_ns // 1_000_000})

def backup_chunk(run=None, body=None):
    body = require_fields(body, {"file", "offset", "length"})
    offset = body.get("offset")
    length = body.get("length")
    if type(offset) is not int or offset < 0 or type(length) is not int or length < 1 or length > CHUNK_MAX:
        raise HelperError("No such backup")
    src = backup_file_path(body.get("file"), sidecar=True)
    if not os.path.isfile(src):
        raise HelperError("No such backup")
    size = os.path.getsize(src)
    with open(src, "rb") as fh:
        fh.seek(offset)
        raw = fh.read(length)
    return json.dumps({"data": base64.b64encode(raw).decode("ascii"), "bytes": len(raw), "eof": offset + len(raw) >= size})

def backup_put(run=None, body=None):
    body = require_fields(body, {"file", "offset", "data"})
    offset = body.get("offset")
    if type(offset) is not int or offset < 0:
        raise HelperError("No such backup")
    raw_b64 = body.get("data")
    if not isinstance(raw_b64, str):
        raise HelperError("No such backup")
    try:
        raw = base64.b64decode(raw_b64, validate=True) if raw_b64 else b""
    except (ValueError, TypeError):
        raise HelperError("No such backup")
    if len(raw) > CHUNK_MAX:
        raise HelperError("No such backup")
    dest = backup_file_path(body.get("file"), sidecar=True)
    flags = os.O_WRONLY | os.O_CREAT
    fd = os.open(dest, flags, 0o600)
    try:
        os.lseek(fd, offset, os.SEEK_SET)
        os.write(fd, raw)
    finally:
        os.close(fd)
    return json.dumps({"ok": True})

def migrate_probe():
    return json.dumps({"ok": True})

def delete_backup(run=None, body=None):
    body = require_fields(body, {"file"})
    src = backup_file_path(body.get("file"))
    if os.path.isfile(src):
        os.remove(src)
    if os.path.isfile(src + ".sha256"):
        os.remove(src + ".sha256")
    return json.dumps({"ok": True})

def copy_instance(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"name", "as"})
    src = body.get("name")
    dst = body.get("as")
    valid_name(src)
    valid_name(dst)
    if src == dst:
        raise HelperError("There’s already a container named %s" % dst)
    run(incus_path(), ["copy", src, dst, "--instance-only"], timeout=29 * 60)
    try:
        adopt_lan_identity(run, dst)
    except Exception:
        try:
            run(incus_path(), ["delete", dst, "--force"], timeout=120)
        except Exception:
            pass
        drop_macvlan(run, macvlan_name(dst))
        raise
    return json.dumps({"name": dst})

def list_templates(run=None, body=None):
    run = run or default_run
    body = require_fields(body, set())
    out = run(incus_path(), ["image", "list", "--format", "json"], timeout=20)
    try:
        images = json.loads(out or "[]")
    except (json.JSONDecodeError, TypeError):
        return json.dumps([])
    if not isinstance(images, list):
        images = []
    rows = []
    for img in images:
        if not isinstance(img, dict):
            continue
        if img.get("type") and img.get("type") != "container":
            continue
        alias = next((a.get("name") for a in (img.get("aliases") or []) if isinstance(a, dict) and isinstance(a.get("name"), str) and TEMPLATE.fullmatch(a.get("name"))), None)
        if not alias:
            continue
        props = img.get("properties") or {}
        rows.append(
            {
                "alias": alias,
                "name": alias[5:],
                "os": str(props.get("os") or "").lower(),
                "release": str(props.get("release") or ""),
                "size": int(img.get("size") or 0),
                "createdAt": img.get("created_at"),
                "from": str(props.get("user.modc.from") or props.get("description") or ""),
            }
        )
    rows.sort(key=lambda r: r["name"])
    return json.dumps(rows)

def publish_template(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"name", "template"})
    name = body.get("name")
    template = body.get("template")
    valid_name(name)
    valid_name(template)
    allow_backups(run)
    incus = incus_path()
    snap = "modc-template-%d" % int(time.time() * 1000)
    run(incus, ["snapshot", "create", name, snap], timeout=300)
    try:
        run(
            incus,
            ["publish", "%s/%s" % (name, snap), "--alias", "modc/%s" % template, "user.modc.from=%s" % name],
            timeout=29 * 60,
        )
    finally:
        try:
            run(incus, ["snapshot", "delete", name, snap], timeout=120)
        except HelperError:
            pass
    return json.dumps({"ok": True, "alias": "modc/%s" % template})

_DISK_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_REFUSED_MOUNT = ("/etc", "/proc", "/sys", "/boot", "/root", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/var", "/run", "/dev")

def refused_host_mount(path):
    if not isinstance(path, str) or not path.startswith("/") or any(ch in path for ch in "\x00\n\r"):
        return True
    normal = os.path.normpath(path)
    if not normal.startswith("/") or normal == "/":
        return True
    for root in _REFUSED_MOUNT:
        if normal == root or normal.startswith(root + os.sep):
            return True
    return False

def add_disk(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"name", "device", "source", "path"})
    valid_name(body.get("name"))
    device = body.get("device")
    if not isinstance(device, str) or not _DISK_NAME.fullmatch(device) or device in ("root", "modc-nixos-config"):
        raise HelperError("Unknown action")
    source = body.get("source")
    if refused_host_mount(source):
        raise HelperError("That folder isn’t one a container can use.")
    guest = body.get("path")
    if not isinstance(guest, str) or not guest.startswith("/") or any(ch in guest for ch in "\x00\n\r,"):
        raise HelperError("Unknown action")
    guest = os.path.normpath(guest)
    if guest == "/" or not guest.startswith("/"):
        raise HelperError("Unknown action")
    run(
        incus_path(),
        ["config", "device", "add", body.get("name"), device, "disk", "source=" + os.path.normpath(source), "path=" + guest],
        timeout=120,
    )
    return json.dumps({"ok": True})

def delete_template(run=None, body=None):
    run = run or default_run
    body = require_fields(body, {"template"})
    template = body.get("template")
    valid_name(template)
    run(incus_path(), ["image", "delete", "modc/%s" % template], timeout=120)
    return json.dumps({"ok": True})

def main():
    if len(sys.argv) < 2 or sys.argv[1] not in VERBS:
        sys.stderr.write("Unknown action\n")
        return 2
    verb = sys.argv[1]
    lo, hi = ARITY[verb]
    pos = sys.argv[2 : 2 + hi]
    if len(pos) < lo:
        sys.stderr.write("Unknown action\n")
        return 2
    body = None
    if verb in JSON_VERBS:
        raw = sys.stdin.read()
        try:
            body = json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError:
            sys.stderr.write("Unknown action\n")
            return 2
    try:
        if verb == "status":
            sys.stdout.write(status_report())
        elif verb == "list":
            sys.stdout.write(list_containers())
        elif verb == "ensure-nixos-image":
            sys.stdout.write(ensure_nixos_image(body=body))
        elif verb == "launch":
            sys.stdout.write(launch_containers(body=body))
        elif verb == "write-config":
            sys.stdout.write(write_nixos_config(body=body))
        elif verb == "read-config":
            sys.stdout.write(read_nixos_config(name=pos[0]))
        elif verb == "guest-exec":
            sys.stdout.write(guest_exec(body=body))
        elif verb == "delete":
            sys.stdout.write(delete_container(name=pos[0]))
        elif verb == "first-setup":
            sys.stdout.write(first_setup(body=body))
        elif verb == "config":
            sys.stdout.write(apply_config(body=body))
        elif verb == "add-port":
            sys.stdout.write(add_port(body=body))
        elif verb == "remove-port":
            sys.stdout.write(remove_port(body=body))
        elif verb == "snapshot":
            sys.stdout.write(snapshot_action(body=body))
        elif verb == "list-dir":
            sys.stdout.write(list_dir(body=body))
        elif verb == "file-tool":
            sys.stdout.write(file_tool(body=body))
        elif verb == "file-stage":
            sys.stdout.write(file_stage(body=body))
        elif verb == "file-chunk":
            sys.stdout.write(file_chunk(body=body))
        elif verb == "file-drop":
            sys.stdout.write(file_drop(body=body))
        elif verb == "push-file":
            sys.stdout.write(push_file(body=body))
        elif verb == "backups":
            sys.stdout.write(list_backups(body=body))
        elif verb == "backup":
            sys.stdout.write(create_backup(body=body))
        elif verb == "backup-stat":
            sys.stdout.write(backup_stat(body=body))
        elif verb == "backup-chunk":
            sys.stdout.write(backup_chunk(body=body))
        elif verb == "backup-put":
            sys.stdout.write(backup_put(body=body))
        elif verb == "migrate-probe":
            sys.stdout.write(migrate_probe())
        elif verb == "restore-backup":
            sys.stdout.write(restore_backup(body=body))
        elif verb == "rename-backup":
            sys.stdout.write(rename_backup(body=body))
        elif verb == "allow-backups":
            sys.stdout.write(allow_backups())
        elif verb == "delete-backup":
            sys.stdout.write(delete_backup(body=body))
        elif verb == "copy":
            sys.stdout.write(copy_instance(body=body))
        elif verb == "publish":
            sys.stdout.write(publish_template(body=body))
        elif verb == "delete-template":
            sys.stdout.write(delete_template(body=body))
        elif verb == "templates":
            sys.stdout.write(list_templates(body=body))
        elif verb == "add-disk":
            sys.stdout.write(add_disk(body=body))
        elif verb == "boot-protect":
            sys.stdout.write(boot_protect())
        else:
            sys.stdout.write(power_verb(default_run, verb, pos[0]))
    except HelperError as e:
        sys.stderr.write(e.message + "\n")
        return 1
    return 0

if __name__ == "__main__":
    raise SystemExit(main())