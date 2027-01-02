#!/usr/bin/env python3
"""My Own Data Center connector: joins this computer to a My Own Data Center server.

It dials out to the server (wss://, trusting only that server's own certificate authority), so this
computer opens no ports. It runs as you (a systemd user service, or an Alpine OpenRC service), never as root.

What it does, each only if allowed when it was installed (see ABILITIES in its config, which the
server can't widen):
  watch     always: CPU, memory, disks, GPU, battery, temperature, uptime, updates waiting
  terminal  a shell, as you
  desktop   your screen (wayvnc on Hyprland/Sway, the desktop portal on other Wayland,
            x11vnc on X11, then ffmpeg copying that X11 screen on the CPU). On a Mac the connector
            copies the screen and types itself (macOS asks for Screen Recording and Accessibility);
            Apple's Screen Sharing, if it was set up for an older connector, is used otherwise.
            If one program stops, the next starts. A virtual machine stays on QEMU’s framebuffer,
            which needs no graphics card. Shared only through a private socket in your runtime
            folder. On Windows the connector copies the screen and types itself; TightVNC, if
            installed (set to accept connections from this PC only), is used instead
  manage    a short fixed list: Omarchy plugins (verified, pinned), Omarchy theme, restart
  storage   extra disks: list, mount, unmount, format, pools, sleep (helper)
  backup    back up the folders in your home folder that you choose on the server, on its schedule,
            encrypted (restic), to the server. It can only add backups there, never delete them.
            Restores go into a new ~/Restored folder, never over your files.
  files     read and write files in your home folder, for the clip book. Off unless you allow it
            when pairing. It does not follow a path out of your home folder, and it will not read
            or write this connector’s own configuration or data (its key and certificate).

Standard library only, so it runs on any distribution with Python 3.8+.
"""
import ast
import base64
import errno
import bz2
import ctypes
import getpass
import http.client
import http.server
import hashlib
import hmac
import json
import os
import platform
import re
import select
import shlex
import shutil
import signal
import tarfile
import socket
import ssl
import stat
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib

try:
    import fcntl
    import pty
    import pwd
    import termios
except ImportError:
    fcntl = pty = pwd = termios = None

VERSION = "1"
ABILITY_NAMES = ("terminal", "desktop", "manage", "storage", "backup", "services", "files", "vms", "containers")
FILE_CHUNK = 64 * 1024
FILE_WINDOW = 4
IS_WINDOWS = sys.platform == "win32"
IS_MAC = sys.platform == "darwin"
if IS_WINDOWS:
    CONFIG_DIR = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "omarchy-connector")
else:
    CONFIG_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "omarchy-connector")
CONFIG = os.path.join(CONFIG_DIR, "config.json")
CA_FILE = os.path.join(CONFIG_DIR, "server-ca.crt")
RUNTIME = CONFIG_DIR if IS_WINDOWS or IS_MAC else (os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}")
DATA_DIR = CONFIG_DIR if IS_WINDOWS else os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "omarchy-connector")

RESTIC_VERSION = "0.18.1"
RESTIC_SHA256 = {
    "amd64": "680838f19d67151adba227e1570cdd8af12c19cf1735783ed1ba928bc41f363d",
    "arm64": "87f53fddde38764095e9c058a3b31834052c37e5826d2acf34e18923c006bd45",
}
VNC_SOCK = os.path.join(RUNTIME, "omarchy-connector", "vnc.sock")

LOG_FILE = os.path.join(CONFIG_DIR, "connector.log") if IS_WINDOWS else None
LOG_FILE_MAX = 1024 * 1024
_log_lock = threading.Lock()

def log(*a):
    line = " ".join(str(x) for x in ("[connector]",) + a)
    if sys.stderr is not None:
        try:
            print(line, file=sys.stderr, flush=True)
        except (OSError, ValueError):
            pass
    if LOG_FILE:
        _log_to_file(line)

def _log_to_file(line, path=None):
    path = path or LOG_FILE
    try:
        with _log_lock:
            if os.path.exists(path) and os.path.getsize(path) > LOG_FILE_MAX:
                os.replace(path, path + ".1")
            with open(path, "a", encoding="utf-8") as f:
                f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + line + "\n")
    except OSError:
        pass

class Rejected(Exception):
    pass

def raise_for_handshake(status):
    if " 101 " not in status + " ":
        raise Rejected(status) if " 401" in status else ConnectionError(status)

def reconnect_action(exc):
    return "forget" if isinstance(exc, Rejected) else "retry"

def _dial_ip(value):
    """An IPv4 address the guest can open when the URL host does not hairpin. Anything else is ignored."""
    text = str(value or "").strip()
    parts = text.split(".")
    if len(parts) != 4:
        return ""
    try:
        nums = [int(part) for part in parts]
    except ValueError:
        return ""
    if any(part != str(num) or num > 255 for part, num in zip(parts, nums)):
        return ""
    return text

def _urlopen(req, ctx, timeout, dial=""):
    peer = _dial_ip(dial)
    if not peer:
        return urllib.request.urlopen(req, context=ctx, timeout=timeout)

    class _Conn(http.client.HTTPSConnection):
        def connect(self):
            raw = socket.create_connection((peer, self.port), self.timeout)
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)

    class _Handler(urllib.request.HTTPSHandler):
        def https_open(self, req):
            return self.do_open(_Conn, req, context=ctx)

    return urllib.request.build_opener(_Handler).open(req, timeout=timeout)

def _ssl_context(cafile=None):
    ctx = ssl.create_default_context(cafile=cafile or CA_FILE)
    ctx.check_hostname = False
    strict = getattr(ssl, "VERIFY_X509_STRICT", 0)
    if strict and isinstance(getattr(ctx, "verify_flags", None), int):
        ctx.verify_flags &= ~strict
    return ctx

def _keepalive(sock):
    """Probe a quiet connection every 10 s after 30 s, and drop it after three misses. A server that
    disappears without closing it (power cut, a router that forgot the connection) is then noticed
    in about a minute, not after the system's 15 minute retry limit."""
    try:
        if hasattr(sock, "ioctl") and hasattr(socket, "SIO_KEEPALIVE_VALS"):
            sock.ioctl(socket.SIO_KEEPALIVE_VALS, (1, 30000, 10000))
            return
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        idle = getattr(socket, "TCP_KEEPIDLE", None) or getattr(socket, "TCP_KEEPALIVE", None)
        user_timeout = getattr(socket, "TCP_USER_TIMEOUT", 18 if sys.platform.startswith("linux") else None)
        for option, value in ((idle, 30), (getattr(socket, "TCP_KEEPINTVL", None), 10), (getattr(socket, "TCP_KEEPCNT", None), 3), (user_timeout, 60000)):
            if option is not None:
                sock.setsockopt(socket.IPPROTO_TCP, option, value)
    except (OSError, ValueError):
        pass

READ_TIMEOUT = 90
SEND_TIMEOUT = 60

def _socket_again(exc):
    """Sending a file and reading the server's answers share this one socket. OpenSSL then
    says it is busy (EAGAIN). The connection is still there."""
    if isinstance(exc, socket.timeout):
        return False
    if isinstance(exc, (BlockingIOError, ssl.SSLWantReadError, ssl.SSLWantWriteError)):
        return True
    return getattr(exc, "errno", None) in (errno.EAGAIN, errno.EWOULDBLOCK)

class WS:
    def __init__(self, url, headers, cafile, dial=""):
        u = urllib.parse.urlsplit(url)
        if u.scheme != "wss":
            raise ValueError("The server address must start with https://")
        host, port = u.hostname, u.port or 443
        ctx = _ssl_context(cafile)
        raw = socket.create_connection((_dial_ip(dial) or host, port), timeout=20)
        _keepalive(raw)
        self.sock = ctx.wrap_socket(raw, server_hostname=host)
        key = base64.b64encode(os.urandom(16)).decode()
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        req = [f"GET {path} HTTP/1.1", f"Host: {u.netloc}", "Upgrade: websocket", "Connection: Upgrade", f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13"]
        req += [f"{k}: {v}" for k, v in headers.items()]
        self.sock.sendall(("\r\n".join(req) + "\r\n\r\n").encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("The server closed the connection")
            resp += chunk
        head, self.buf = resp.split(b"\r\n\r\n", 1)
        status = head.split(b"\r\n", 1)[0].decode(errors="replace")
        raise_for_handshake(status)
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        if accept.encode() not in head:
            raise ConnectionError("Bad handshake")
        self.sock.settimeout(SEND_TIMEOUT)
        self.read_timeout = READ_TIMEOUT
        self.lock = threading.Lock()

    def _send(self, opcode, data):
        n = len(data)
        head = bytes([0x80 | opcode])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(data)) if n < 4096 else _xor(data, mask)
        with self.lock:
            self._send_all(head + mask + body)

    def _send_all(self, buf):
        view = memoryview(buf)
        while len(view):
            sent = self._socket_call(lambda: self.sock.send(view))
            if not sent:
                raise ConnectionError("Connection closed")
            view = view[sent:]

    def _socket_call(self, fn):
        deadline = None
        while True:
            try:
                return fn()
            except OSError as e:
                if not _socket_again(e):
                    raise
                now = time.monotonic()
                if deadline is None:
                    deadline = now + READ_TIMEOUT
                if now >= deadline:
                    raise
                time.sleep(0.002)

    def send_text(self, s):
        self._send(0x1, s.encode())

    def send_binary(self, b):
        self._send(0x2, b)

    def _recv_some(self):
        deadline = time.monotonic() + self.read_timeout
        pending = getattr(self.sock, "pending", lambda: 0)
        while True:
            if not pending():
                left = deadline - time.monotonic()
                if left <= 0:
                    raise socket.timeout("timed out")
                ready, _, _ = select.select([self.sock], [], [], min(left, 1.0))
                if not ready:
                    continue
            with self.lock:
                self.sock.settimeout(1.0)
                try:
                    chunk = self.sock.recv(65536)
                except OSError as exc:
                    if isinstance(exc, socket.timeout) or _socket_again(exc):
                        continue
                    raise
                finally:
                    self.sock.settimeout(SEND_TIMEOUT)
            if not chunk:
                raise ConnectionError("Connection closed")
            return chunk

    def _read(self, n):
        while len(self.buf) < n:
            self.buf += self._recv_some()
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv(self):
        """Returns (opcode, payload) for text (1) and binary (2); handles ping and close."""
        message, first_op = b"", None
        while True:
            b1, b2 = self._read(2)
            fin, op, n = b1 & 0x80, b1 & 0x0F, b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            mask = self._read(4) if b2 & 0x80 else None
            data = self._read(n)
            if mask:
                data = _xor(data, mask)
            if op == 0x9:
                self._send(0xA, data)
                continue
            if op == 0xA:
                continue
            if op == 0x8:
                code = struct.unpack(">H", data[:2])[0] if len(data) >= 2 else None
                why = data[2:].decode("utf-8", "replace").strip() if len(data) > 2 else ""
                raise ConnectionError("Closed by the server" + (f" ({code})" if code else "") + (f": {why}" if why else ""))
            if op in (0x1, 0x2):
                first_op, message = op, data
            elif op == 0x0:
                message += data
            if fin:
                return first_op, message

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

def _xor(data, mask):
    n = len(data)
    m = (mask * (n // 4 + 1))[:n]
    return (int.from_bytes(data, "big") ^ int.from_bytes(m, "big")).to_bytes(n, "big") if n else b""

def read(path, default=""):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except (OSError, ValueError):
        return default

def os_release():
    if IS_WINDOWS:
        return {"PRETTY_NAME": f"Windows {platform.release()}".strip(), "NAME": "Windows", "ID": "windows"}
    if IS_MAC:
        return {"PRETTY_NAME": f"macOS {platform.mac_ver()[0]}".strip(), "NAME": "macOS", "ID": "macos"}
    out = {}
    for line in read("/etc/os-release").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k] = v.strip().strip('"')
    return out

def package_manager():
    if IS_WINDOWS:
        return "winget" if shutil.which("winget") else ""
    if IS_MAC:
        return "brew" if shutil.which("brew") else "softwareupdate"
    for name in ("apt", "dnf", "pacman", "zypper"):
        if shutil.which(name if name != "apt" else "apt-get"):
            return name
    return ""

def without_sudo(command, root=None):
    """Drop sudo when this process is already root. A container image often has no sudo binary."""
    if root is None:
        root = hasattr(os, "geteuid") and os.geteuid() == 0
    if not root or not isinstance(command, str) or not command:
        return command
    return " && ".join(part[5:].lstrip() if part.startswith("sudo ") else part for part in (piece.strip() for piece in command.split(" && ")))

def update_command(pkg, omarchy):
    if omarchy:
        return "omarchy update"
    command = {"apt": "sudo apt update && sudo apt upgrade", "dnf": "sudo dnf upgrade --refresh", "pacman": "sudo pacman -Syu", "zypper": "sudo zypper update", "winget": "winget upgrade --all", "brew": "softwareupdate -l && brew upgrade", "softwareupdate": "softwareupdate -l"}.get(pkg, "")
    return without_sudo(command)

def omarchy_facts():
    if not shutil.which("omarchy"):
        return {"omarchy": False}
    plugins = []
    pdir = os.path.expanduser("~/.config/omarchy/plugins")
    for name in sorted(os.listdir(pdir)) if os.path.isdir(pdir) else []:
        if name.startswith("."):
            continue
        try:
            with open(os.path.join(pdir, name, "manifest.json")) as f:
                manifest = json.load(f)
            plugins.append(str((manifest.get("id") if isinstance(manifest, dict) else None) or name))
        except (OSError, ValueError):
            plugins.append(name)
    themes = []
    if shutil.which("omarchy-theme-list"):
        try:
            themes = [t for t in subprocess.run(["omarchy-theme-list"], capture_output=True, text=True, timeout=10).stdout.splitlines() if t.strip()]
        except (OSError, subprocess.SubprocessError):
            pass
    theme = read(os.path.expanduser("~/.local/state/omarchy/current/theme.name")).strip()
    return {"omarchy": True, "plugins": plugins, "themes": themes, "theme": theme}

def _file_sha256(path):
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return ""

def lan_macs(list_dir=os.listdir, read_file=read, root="/sys/class/net"):
    """Non-virtual network adapter MAC addresses for Wake-on-LAN."""
    if IS_WINDOWS and list_dir is os.listdir and read_file is read:
        return _windows_macs()
    if IS_MAC and list_dir is os.listdir and read_file is read:
        return _mac_macs()
    try:
        names = sorted(list_dir(root))
    except OSError:
        return []
    skip_prefix = ("docker", "podman", "veth", "virbr", "br-", "cni", "tailscale", "wg", "tun", "tap")
    seen, out = set(), []
    for name in names:
        if name == "lo" or name.startswith(skip_prefix):
            continue
        mac = read_file(os.path.join(root, name, "address")).strip().lower()
        if not re.fullmatch(r"[0-9a-f]{2}(:[0-9a-f]{2}){5}", mac) or mac == "00:00:00:00:00:00":
            continue
        if mac not in seen:
            seen.add(mac)
            out.append(mac)
    return out[:8]

_VIRTUAL_NIC = re.compile(r"^(lo|docker|podman|veth|virbr|br-|cni|tailscale|wg|tun|tap|dummy|flannel|cali|kube|zt)")

def _mac(raw):
    hexm = re.sub(r"[^0-9a-fA-F]", "", raw or "").lower()
    if len(hexm) != 12 or hexm in ("000000000000", "ffffffffffff"):
        return ""
    return ":".join(hexm[i : i + 2] for i in range(0, 12, 2))

def _broadcast(ip, prefix):
    if prefix is None or prefix >= 31 or prefix < 0:
        return None
    parts = str(ip).split(".")
    if len(parts) != 4:
        return None
    try:
        n = (int(parts[0]) << 24) | (int(parts[1]) << 16) | (int(parts[2]) << 8) | int(parts[3])
    except ValueError:
        return None
    mask = (0xFFFFFFFF << (32 - prefix)) & 0xFFFFFFFF
    b = (n & mask) | (~mask & 0xFFFFFFFF)
    return ".".join(str((b >> s) & 255) for s in (24, 16, 8, 0))

def _physical(name, list_dir):
    if not name or _VIRTUAL_NIC.match(name):
        return False
    try:
        entries = set(list_dir(f"/sys/class/net/{name}"))
    except OSError:
        return False
    if "bridge" in entries:
        return False
    return "device" in entries or "wireless" in entries or "phy80211" in entries

def collect_nics(list_dir=None, read_file=None, ip_json=None):
    list_dir = list_dir or os.listdir
    read_file = read_file or read
    if ip_json is None:
        try:
            ip_json = subprocess.run(["ip", "-4", "-json", "addr"], capture_output=True, text=True, timeout=3).stdout or "[]"
        except (OSError, subprocess.SubprocessError):
            ip_json = "[]"
    addrs = {}
    try:
        parsed = json.loads(ip_json or "[]")
    except ValueError:
        parsed = []
    for iface in parsed:
        for a in iface.get("addr_info") or []:
            if a.get("family") == "inet" and a.get("local") is not None and a.get("prefixlen") is not None:
                addrs.setdefault(iface.get("ifname"), []).append((a["local"], int(a["prefixlen"])))
    out = []
    try:
        names = list_dir("/sys/class/net")
    except OSError:
        names = []
    for name in names:
        if not _physical(name, list_dir):
            continue
        mac = _mac(read_file(f"/sys/class/net/{name}/address"))
        if not mac:
            continue
        broadcasts = [b for ip, prefix in addrs.get(name, []) if (b := _broadcast(ip, prefix))]
        out.append({"name": name, "mac": mac, "broadcasts": broadcasts})
    return out

def magic_packet(mac):
    hexm = re.sub(r"[^0-9a-fA-F]", "", mac or "")
    if len(hexm) != 12:
        return None
    raw = bytes.fromhex(hexm)
    return b"\xff" * 6 + raw * 16

def send_wol(macs, nics, send):
    targets = []
    for n in nics or []:
        targets.extend(n.get("broadcasts") or [])
    if not targets:
        targets = ["255.255.255.255"]
    seen = []
    for dest in targets:
        if dest not in seen:
            seen.append(dest)
    sent = 0
    for mac in macs or []:
        packet = magic_packet(mac)
        if not packet:
            continue
        for dest in seen:
            send(packet, (dest, 9))
            sent += 1
    return sent

def _udp_send(packet, dest):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.sendto(packet, dest)
    finally:
        sock.close()

def wol_action(args, collect=None, send=None):
    macs = [m for m in (args.get("macs") or []) if _mac(m)]
    nics = (collect or collect_nics)()
    sent = send_wol(macs, nics, send or _udp_send)
    if not sent:
        raise RuntimeError("No wake packet sent")
    return {"sent": sent}

_WIN_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_win_cpu_last = None

def _windows_macs():
    try:
        out = subprocess.run(["getmac", "/fo", "csv", "/nh"], capture_output=True, text=True, timeout=5, creationflags=_WIN_NO_WINDOW).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    seen, macs = set(), []
    for line in out.splitlines():
        m = re.search(r"([0-9A-Fa-f]{2}(?:-[0-9A-Fa-f]{2}){5})", line)
        if not m:
            continue
        mac = m.group(1).replace("-", ":").lower()
        if mac != "00:00:00:00:00:00" and mac not in seen:
            seen.add(mac)
            macs.append(mac)
    return macs[:8]

def _windows_meminfo():
    class _MemStatus(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong),
            ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    try:
        st = _MemStatus()
        st.dwLength = ctypes.sizeof(_MemStatus)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
            total, ptotal = int(st.ullTotalPhys), int(st.ullTotalPageFile)
            return {"total": total, "used": max(0, total - int(st.ullAvailPhys))}, {"total": ptotal, "used": max(0, ptotal - int(st.ullAvailPageFile))}
    except Exception:  # noqa: BLE001 - not on Windows, or the call failed
        pass
    return {"total": 0, "used": 0}, {"total": 0, "used": 0}

def _windows_disks():
    rows = []
    for letter in "CDEFGHIJKLMNOPQRSTUVWXYZ":
        root = f"{letter}:\\"
        if not os.path.exists(root):
            continue
        try:
            u = shutil.disk_usage(root)
            if u.total > 0:
                rows.append({"mount": f"{letter}:", "total": int(u.total), "used": int(u.used)})
        except OSError:
            continue
    return rows[:12]

def _windows_uptime():
    try:
        ctypes.windll.kernel32.GetTickCount64.restype = ctypes.c_ulonglong
        return float(ctypes.windll.kernel32.GetTickCount64()) / 1000.0
    except Exception:  # noqa: BLE001
        return 0.0

def _windows_cpu_percent():
    global _win_cpu_last

    class _FileTime(ctypes.Structure):
        _fields_ = [("dwLowDateTime", ctypes.c_ulong), ("dwHighDateTime", ctypes.c_ulong)]

    try:
        idle_t, kern_t, user_t = _FileTime(), _FileTime(), _FileTime()
        if not ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle_t), ctypes.byref(kern_t), ctypes.byref(user_t)):
            return None

        def to_int(ft):
            return (ft.dwHighDateTime << 32) | ft.dwLowDateTime

        idle, total = to_int(idle_t), to_int(kern_t) + to_int(user_t)
        prev, _win_cpu_last = _win_cpu_last, (idle, total)
        if not prev or total <= prev[1]:
            return None
        return round(max(0.0, min(100.0, 100.0 * (1.0 - (idle - prev[0]) / (total - prev[1])))), 1)
    except Exception:  # noqa: BLE001
        return None

_mac_cpu_last = None

def _mac_out(cmd, timeout=5):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
        return ""

def _mac_sysctl(name):
    return _mac_out(["sysctl", "-n", name]).strip()

def _mac_macs(out=None):
    out = _mac_out(["ifconfig"]) if out is None else out
    seen, macs, name = set(), [], ""
    for line in out.splitlines():
        if line and not line[0].isspace():
            name = line.split(":", 1)[0]
            continue
        m = re.match(r"\s+ether ([0-9a-f]{2}(?::[0-9a-f]{2}){5})", line)
        if m and name.startswith("en") and m.group(1) not in seen and m.group(1) != "00:00:00:00:00:00":
            seen.add(m.group(1))
            macs.append(m.group(1))
    return macs[:8]

def _mac_meminfo(vm_stat=None, memsize=None, swap=None):
    try:
        total = int(memsize if memsize is not None else _mac_sysctl("hw.memsize") or 0)
        text = _mac_out(["vm_stat"]) if vm_stat is None else vm_stat
        page = int((re.search(r"page size of (\d+)", text) or [0, 4096])[1])
        pages = {k.strip().lower(): int(v.strip().rstrip(".")) for k, v in re.findall(r"^\"?([A-Za-z -]+)\"?:\s+(\d+)\.?$", text, re.M)}
        used_pages = pages.get("pages active", 0) + pages.get("pages wired down", 0) + pages.get("pages occupied by compressor", 0)
        mem = {"total": total, "used": min(total, used_pages * page) if total else 0}
        sw = _mac_sysctl("vm.swapusage") if swap is None else swap
        unit = {"K": 1024, "M": 1024**2, "G": 1024**3}

        def size(key):
            m = re.search(key + r" = ([\d.]+)([KMG])", sw)
            return int(float(m.group(1)) * unit[m.group(2)]) if m else 0

        return mem, {"total": size("total"), "used": size("used")}
    except (ValueError, TypeError):
        return {"total": 0, "used": 0}, {"total": 0, "used": 0}

def _mac_disks():
    rows, seen = [], set()
    roots = [("/", "/System/Volumes/Data" if os.path.isdir("/System/Volumes/Data") else "/")]
    try:
        roots += [(os.path.join("/Volumes", n), os.path.join("/Volumes", n)) for n in sorted(os.listdir("/Volumes"))]
    except OSError:
        pass
    for mount, path in roots:
        try:
            st = os.stat(path)
            u = shutil.disk_usage(path)
        except OSError:
            continue
        if st.st_dev in seen or u.total <= 0 or (mount != "/" and os.path.realpath(path) == "/"):
            continue
        seen.add(st.st_dev)
        rows.append({"mount": mount, "total": int(u.total), "used": int(u.used)})
    return rows[:12]

def _mac_uptime(boot=None):
    boot = _mac_sysctl("kern.boottime") if boot is None else boot
    m = re.search(r"sec = (\d+)", boot)
    return max(0.0, time.time() - int(m.group(1))) if m else 0.0

def _mac_cpu_ticks():
    """(user, system, idle, nice) ticks since boot, from host_statistics(HOST_CPU_LOAD_INFO)."""
    try:
        libc = ctypes.CDLL("/usr/lib/libSystem.dylib")
        libc.mach_host_self.restype = ctypes.c_uint
        ticks = (ctypes.c_uint * 4)()
        count = ctypes.c_uint(4)
        if libc.host_statistics(libc.mach_host_self(), 3, ctypes.byref(ticks), ctypes.byref(count)) != 0:
            return None
        return tuple(int(t) for t in ticks)
    except (OSError, AttributeError):
        return None

def _mac_cpu_percent(ticks=None):
    global _mac_cpu_last
    t = _mac_cpu_ticks() if ticks is None else ticks
    if not t:
        return None
    idle, total = t[2], sum(t)
    prev, _mac_cpu_last = _mac_cpu_last, (idle, total)
    if not prev or total <= prev[1]:
        return None
    return round(max(0.0, min(100.0, 100.0 * (1.0 - (idle - prev[0]) / (total - prev[1])))), 1)

def _mac_batteries(out=None):
    out = _mac_out(["pmset", "-g", "batt"]) if out is None else out
    rows = []
    for m in re.finditer(r"(\d+)%;\s*([a-zA-Z ]+?);\s*(?:(\d+):(\d+) remaining)?", out):
        state = m.group(2).strip().lower()
        status = {"charging": "charging", "discharging": "discharging", "charged": "full", "finishing charge": "charging", "ac attached": "not-charging"}.get(state, "unknown")
        secs = int(m.group(3)) * 3600 + int(m.group(4)) * 60 if m.group(3) else None
        rows.append({"id": f"battery{len(rows)}", "index": len(rows), "name": "Battery", "percent": min(100, int(m.group(1))), "status": status, "secondsRemaining": secs, "power": None, "energyNow": None, "energyFull": None})
    return rows[:2]

def starts_at():
    """How this connector is kept running: "boot" (started with the computer, and running while
    nobody is signed in or the screen is locked), "sign-in" (from sign-in, as the Windows task and the
    Mac LaunchAgent are), or "session" (a systemd user service without linger: it stops at sign-out
    and waits for the next sign-in). "" when it can't tell."""
    if IS_WINDOWS or IS_MAC:
        return "sign-in"
    if os.path.exists("/etc/init.d/omarchy-connector"):
        return "boot"
    try:
        if os.path.isdir("/run/systemd/system"):
            return "boot" if os.path.exists(os.path.join("/var/lib/systemd/linger", _user_name())) else "session"
    except (OSError, KeyError):
        pass
    return ""

def _user_name():
    if pwd is not None:
        return pwd.getpwuid(os.getuid()).pw_name
    try:
        return getpass.getuser()
    except (OSError, ImportError, KeyError):
        return os.environ.get("USERNAME", "")

def _listening_ports(read_file=read):
    """Non-loopback TCP listening ports from /proc/net/tcp{,6} (zero root, stdlib only)."""
    seen, out = set(), []
    for path, proto in (("/proc/net/tcp", "tcp"), ("/proc/net/tcp6", "tcp6")):
        raw = read_file(path)
        for line in (raw or "").splitlines()[1:]:
            parts = line.split()
            if len(parts) < 4 or parts[3] != "0A":
                continue
            local = parts[1]
            if ":" not in local:
                continue
            hex_ip, hex_port = local.split(":", 1)
            try:
                port = int(hex_port, 16)
            except ValueError:
                continue
            if port <= 0 or port > 65535:
                continue
            if proto == "tcp":
                if hex_ip.endswith("7F"):
                    continue
                addr = "0.0.0.0" if hex_ip == "00000000" else "lan"
            else:
                if hex_ip == "00000000000000000000000001000000" or hex_ip == "0000000000000000FFFF00000100007F":
                    continue
                addr = "::" if hex_ip == "0" * 32 else "lan"
            key = (port, proto, addr)
            if key not in seen:
                seen.add(key)
                out.append({"port": port, "proto": proto, "addr": addr})
    out.sort(key=lambda x: (x["port"], x["proto"]))
    return out[:50]

def _reboot_required(read_file=read, list_dir=os.listdir, exists=os.path.exists, kernel=None):
    """Detect whether a kernel/system update requires a reboot (Debian/Ubuntu/Arch/Omarchy)."""
    if exists("/var/run/reboot-required"):
        return True, "System updates require a restart"
    rel = kernel if kernel is not None else (os.uname().release if hasattr(os, "uname") else "")
    if rel and exists("/usr/lib/modules"):
        try:
            mods = list_dir("/usr/lib/modules")
        except OSError:
            mods = []
        if mods and rel not in mods:
            return True, f"Kernel updated (running {rel})"
    return False, ""

_failed_units_cache = {"at": 0.0, "count": 0}

def host_posture(read_file=read, list_dir=os.listdir, exists=os.path.exists, kernel=None):
    reboot_needed, reboot_reason = _reboot_required(read_file=read_file, list_dir=list_dir, exists=exists, kernel=kernel)
    failed = 0
    if shutil.which("systemctl") and read_file is read:
        now_m = time.monotonic()
        if now_m - _failed_units_cache["at"] >= 60.0 or _failed_units_cache["at"] == 0.0:
            try:
                r = subprocess.run(["systemctl", "--system", "list-units", "--type=service", "--state=failed", "--no-pager", "--no-legend", "--plain"], capture_output=True, text=True, timeout=2)
                _failed_units_cache["count"] = len(_parse_systemd_units(r.stdout, "system"))
            except (OSError, subprocess.SubprocessError):
                pass
            _failed_units_cache["at"] = now_m
        failed = _failed_units_cache["count"]
    return {
        "rebootRequired": reboot_needed,
        "rebootReason": reboot_reason,
        "securityUpdates": _updates.get("sec"),
        "listeningPorts": _listening_ports(read_file=read_file),
        "failedUnits": failed,
    }

_HOST_ADDR_SKIP = re.compile(r"^(?:lo|docker|podman|veth|virbr|br-|cni|incusbr|lxcbr|lxdbr)", re.I)

def host_addresses(ip_json=None):
    """IPv4 addresses on this computer, including Tailscale. Bridges and loopback are left out."""
    if ip_json is None:
        try:
            ip_json = subprocess.run(["ip", "-4", "-json", "addr"], capture_output=True, text=True, timeout=3).stdout or "[]"
        except (OSError, subprocess.SubprocessError):
            return []
    try:
        parsed = json.loads(ip_json or "[]")
    except ValueError:
        return []
    if not isinstance(parsed, list):
        return []
    out = []
    for iface in parsed:
        if not isinstance(iface, dict):
            continue
        name = str(iface.get("ifname") or "")
        if not name or _HOST_ADDR_SKIP.match(name):
            continue
        for item in iface.get("addr_info") or []:
            if not isinstance(item, dict) or item.get("family") != "inet":
                continue
            text = _dial_ip(item.get("local"))
            if not text or text == "0.0.0.0" or text.startswith("127."):
                continue
            if text not in out:
                out.append(text)
            if len(out) >= 16:
                return out
    return out

def cpu_flags():
    if IS_WINDOWS or IS_MAC:
        return []
    try:
        text = read("/proc/cpuinfo")
    except Exception:
        return []
    for line in text.splitlines():
        if line.lower().startswith("flags") or line.lower().startswith("features"):
            return [flag for flag in line.split(":", 1)[1].split() if flag]
    return []


def info(abilities=None, environment=None):
    rel = os_release()
    pkg = package_manager()
    om = omarchy_facts()
    env = environment if environment is not None else ("lxc" if in_lxc() else "")
    out = {
        "hostname": socket.gethostname(),
        "os": rel.get("PRETTY_NAME") or rel.get("NAME") or "Linux",
        "osId": rel.get("ID", ""),
        "kernel": os.uname().release if hasattr(os, "uname") else platform.release(),
        "arch": os.uname().machine if hasattr(os, "uname") else platform.machine(),
        "cpuFlags": cpu_flags(),
        "user": _user_name(),
        "version": VERSION,
        "agentSha": _file_sha256(__file__),
        "helperSha": _file_sha256(HELPER),
        "vmHelperSha": _file_sha256(VM_HELPER),
        "vmMultiSha": _file_sha256(VM_MULTI),
        "lxcHelperSha": _file_sha256(LXC_HELPER),
        "macs": lan_macs(),
        "nics": [n["mac"] for n in collect_nics()],
        "addresses": host_addresses(),
        "posture": host_posture(),
        "pkg": pkg,
        "updateCommand": update_command(pkg, om.get("omarchy")),
        "desktop": desktop_kind(),
        "startsAt": starts_at(),
        **om,
        "libvirt": _info_libvirt(abilities),
    }
    if env:
        out["environment"] = env
    return out

_cpu_last = None

def cpu_percent():
    global _cpu_last
    if IS_WINDOWS:
        return _windows_cpu_percent()
    if IS_MAC:
        return _mac_cpu_percent()
    parts = read("/proc/stat").split("\n", 1)[0].split()[1:]
    vals = [int(x) for x in parts] if parts else []
    if len(vals) < 4:
        return None
    idle, total = vals[3] + (vals[4] if len(vals) > 4 else 0), sum(vals[:8])
    last, _cpu_last = _cpu_last, (idle, total)
    if not last or total == last[1]:
        return None
    return round(max(0.0, min(100.0, 100 * (1 - (idle - last[0]) / (total - last[1])))), 1)

def meminfo():
    if IS_WINDOWS:
        return _windows_meminfo()
    if IS_MAC:
        return _mac_meminfo()
    m = {}
    for line in read("/proc/meminfo").splitlines():
        k, _, rest = line.partition(":")
        if rest.strip():
            m[k] = int(rest.split()[0]) * 1024
    total = m.get("MemTotal", 0)
    return {"total": total, "used": total - m.get("MemAvailable", m.get("MemFree", 0))}, {"total": m.get("SwapTotal", 0), "used": m.get("SwapTotal", 0) - m.get("SwapFree", 0)}

REAL_FS = {"ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs", "bcachefs", "vfat", "exfat", "ntfs", "ntfs3", "fuseblk", "nfs", "nfs4", "cifs"}
_STAT_TIMEOUT = 0.75
_stat_lock = threading.Lock()
_stat_busy = {}

def _begin_stat(mount):
    """Start one statvfs. None if this mount is already stuck in an earlier call."""
    with _stat_lock:
        state = _stat_busy.get(mount)
        if state is not None and state["thread"].is_alive():
            return None, None
        box = {}

        def work():
            try:
                box["st"] = os.statvfs(mount)
            except OSError:
                box["err"] = True
            finally:
                with _stat_lock:
                    cur = _stat_busy.get(mount)
                    if cur is not None and cur["thread"] is threading.current_thread():
                        _stat_busy.pop(mount, None)

        thread = threading.Thread(target=work, daemon=True)
        _stat_busy[mount] = {"thread": thread, "box": box}
        thread.start()
        return thread, box

def disks():
    if IS_WINDOWS:
        return _windows_disks()
    if IS_MAC:
        return _mac_disks()
    out, seen, mounts = [], set(), []
    for line in read("/proc/mounts").splitlines():
        p = line.split()
        if len(p) < 3:
            continue
        mount = p[1].replace("\\040", " ")
        # An overlay mounted on / with a writable layer is the system itself (overlayroot, live systems): that
        # layer is where files go. Without one (composefs on Fedora Atomic, CoreOS, bootc) / is a small
        # read-only image and the real disk is listed on its own (/sysroot). Other overlays (Docker, Podman,
        # snaps) stay out of the list.
        root_overlay = p[2] == "overlay" and mount == "/" and len(p) > 3 and "upperdir=" in p[3]
        if p[2] not in REAL_FS and not root_overlay:
            continue
        key = "overlay:/" if root_overlay else p[0].split("/")[0] if p[2] == "zfs" else p[0]
        if key in seen:
            continue
        if any(mount == p or mount.startswith(p + "/") for p in ("/boot", "/snap", "/var/lib/docker", "/var/lib/containers")):
            continue
        seen.add(key)
        mounts.append(mount)
    jobs = [(mount, *_begin_stat(mount)) for mount in mounts]
    deadline = time.monotonic() + _STAT_TIMEOUT
    for _mount, thread, _box in jobs:
        if thread is None:
            continue
        remaining = deadline - time.monotonic()
        if remaining > 0:
            thread.join(remaining)
    for mount, _thread, box in jobs:
        if not box or box.get("err"):
            continue
        st = box.get("st")
        if not st:
            continue
        total = st.f_blocks * st.f_frsize
        if total:
            out.append({"mount": mount, "total": total, "used": total - st.f_bfree * st.f_frsize})
    return out[:12]

def _num(s):
    t = str(s or "").strip()
    if not t or t.lower() in ("[n/a]", "n/a", "na"):
        return None
    try:
        n = float(t)
    except ValueError:
        return None
    return n

def batteries(list_dir=os.listdir, read_file=read, root="/sys/class/power_supply"):
    """System packs only. HID mouse/keyboard batteries (scope=Device) are skipped."""
    if IS_MAC and list_dir is os.listdir and read_file is read:
        return _mac_batteries()
    try:
        names = sorted(list_dir(root))
    except OSError:
        return []
    statuses = {"charging": "charging", "discharging": "discharging", "full": "full", "not charging": "not-charging"}
    out = []
    for name in names:
        d = os.path.join(root, name)
        if read_file(os.path.join(d, "type")).strip().lower() != "battery":
            continue
        if read_file(os.path.join(d, "present")).strip() == "0":
            continue
        if read_file(os.path.join(d, "scope")).strip().lower() == "device":
            continue
        status = statuses.get(read_file(os.path.join(d, "status")).strip().lower(), "unknown")
        model = read_file(os.path.join(d, "model_name")).strip() or read_file(os.path.join(d, "manufacturer")).strip() or name
        capacity = _num(read_file(os.path.join(d, "capacity")))
        energy_now = _num(read_file(os.path.join(d, "energy_now")))
        energy_full = _num(read_file(os.path.join(d, "energy_full")))
        power_now = _num(read_file(os.path.join(d, "power_now")))
        charge_now = _num(read_file(os.path.join(d, "charge_now")))
        charge_full = _num(read_file(os.path.join(d, "charge_full")))
        current_now = _num(read_file(os.path.join(d, "current_now")))
        voltage_now = _num(read_file(os.path.join(d, "voltage_now")))
        if energy_now is None and charge_now is not None and voltage_now is not None:
            energy_now = charge_now * voltage_now / 1e6
        if energy_full is None and charge_full is not None and voltage_now is not None:
            energy_full = charge_full * voltage_now / 1e6
        if power_now is None and current_now is not None and voltage_now is not None:
            power_now = current_now * voltage_now / 1e6
        percent = capacity
        if percent is None and energy_now is not None and energy_full and energy_full > 0:
            percent = 100 * energy_now / energy_full
        if percent is not None:
            percent = int(round(min(100, max(0, percent))))
        seconds = None
        if power_now and power_now > 0 and energy_now is not None:
            if status == "discharging":
                seconds = int(round(energy_now / power_now * 3600))
            elif status == "charging" and energy_full and energy_full > energy_now:
                seconds = int(round((energy_full - energy_now) / power_now * 3600))
        out.append(
            {
                "id": name,
                "index": len(out),
                "name": model,
                "percent": percent,
                "status": status,
                "secondsRemaining": seconds,
                "power": None if power_now is None else round(power_now / 1e6, 1),
                "energyNow": None if energy_now is None else int(round(energy_now)),
                "energyFull": None if energy_full is None else int(round(energy_full)),
            }
        )
    return out

def _nvidia_gpus(run):
    try:
        out = run("nvidia-smi", ["--query-gpu=index,name,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw", "--format=csv,noheader,nounits"])
    except (OSError, subprocess.SubprocessError):
        return []
    gpus = []
    for line in (out or "").splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 4:
            continue
        index = _num(parts[0])
        name = parts[1]
        if index is None or not name:
            continue
        used = _num(parts[3])
        mem_used = _num(parts[4]) if len(parts) > 4 else None
        mem_total = _num(parts[5]) if len(parts) > 5 else None
        temp = _num(parts[6]) if len(parts) > 6 else None
        power = _num(parts[7]) if len(parts) > 7 else None
        row = {"id": parts[2] or f"nvidia-{int(index)}", "index": int(index), "name": name, "used": None if used is None else int(round(used))}
        if mem_used is not None:
            row["vramUsed"] = int(round(mem_used * 1024 * 1024))
        if mem_total is not None:
            row["vramTotal"] = int(round(mem_total * 1024 * 1024))
        if temp is not None:
            row["temp"] = round(temp, 1)
        if power is not None:
            row["power"] = round(power, 1)
        gpus.append(row)
    return gpus

_VENDOR_NVIDIA = "0x10de"
_VENDOR_AMD = "0x1002"
_VENDOR_INTEL = "0x8086"

def _drm_fallback_name(vendor, card):
    if vendor == _VENDOR_INTEL:
        return "Intel Graphics"
    if vendor == _VENDOR_AMD:
        return "AMD Graphics"
    if vendor == _VENDOR_NVIDIA:
        return "NVIDIA Graphics"
    return card

_last_engine = {}
_last_rc6 = {}

def _engine_busy_percent(card, list_dir, read_file, now):
    engines_dir = f"/sys/class/drm/{card}/engine"
    try:
        names = list_dir(engines_dir)
    except OSError:
        return None
    busy = {}
    for n in names:
        v = _num(read_file(f"{engines_dir}/{n}/busy"))
        if v is not None:
            busy[n] = v
    if not busy:
        return None
    t = now()
    prev = _last_engine.get(card)
    _last_engine[card] = (t, busy)
    if not prev:
        return None
    dt = t - prev[0]
    if dt <= 0:
        return None
    dt_ns = dt * 1e9

    def pct(name):
        if name not in busy or name not in prev[1]:
            return None
        return (busy[name] - prev[1][name]) / dt_ns * 100

    render_compute = [p for p in (pct("rcs0"), pct("ccs0")) if p is not None]
    if render_compute:
        return min(100, max(0, max(render_compute)))
    ps = [p for p in (pct(n) for n in busy) if p is not None]
    return min(100, max(0, max(ps))) if ps else None

def _rc6_busy_percent(card, read_file, now):
    enable = _num(read_file(f"/sys/class/drm/{card}/gt/gt0/rc6_enable"))
    raw = read_file(f"/sys/class/drm/{card}/gt/gt0/rc6_residency_ms")
    if not str(raw or "").strip():
        enable = enable if enable is not None else _num(read_file(f"/sys/class/drm/{card}/device/power/rc6_enable"))
        raw = read_file(f"/sys/class/drm/{card}/device/power/rc6_residency_ms")
    if enable == 0:
        return None
    rc6 = _num(raw)
    if rc6 is None:
        return None
    t = now()
    prev = _last_rc6.get(card)
    _last_rc6[card] = (t, rc6)
    if not prev:
        return None
    dt_ms = (t - prev[0]) * 1000
    if dt_ms <= 0:
        return None
    idle = (rc6 - prev[1]) / dt_ms * 100
    return min(100, max(0, 100 - idle))

def _drm_gpus(list_dir, read_file, skip_vendors=None, now=time.monotonic):
    skip_vendors = skip_vendors or set()
    try:
        names = list_dir("/sys/class/drm")
    except OSError:
        return []
    cards = sorted(n for n in names if n.startswith("card") and n[4:].isdigit())
    gpus = []
    for card in cards:
        vendor = (read_file(f"/sys/class/drm/{card}/device/vendor") or "").strip().lower()
        if vendor in skip_vendors:
            continue
        if vendor == _VENDOR_INTEL:
            used = _engine_busy_percent(card, list_dir, read_file, now)
            if used is None:
                used = _rc6_busy_percent(card, read_file, now)
        else:
            used = _num(read_file(f"/sys/class/drm/{card}/device/gpu_busy_percent"))
        product = (read_file(f"/sys/class/drm/{card}/device/product_name") or "").strip()
        name = product or _drm_fallback_name(vendor, card)
        if used is None and vendor != _VENDOR_INTEL:
            continue
        row = {"id": f"drm-{card}", "index": int(card[4:]), "name": name, "used": None if used is None else int(round(used))}
        if vendor == _VENDOR_AMD:
            vused = _num(read_file(f"/sys/class/drm/{card}/device/mem_info_vram_used"))
            vtot = _num(read_file(f"/sys/class/drm/{card}/device/mem_info_vram_total"))
            if vused is not None:
                row["vramUsed"] = int(round(vused))
            if vtot is not None:
                row["vramTotal"] = int(round(vtot))
            try:
                hwmons = sorted(list_dir(f"/sys/class/drm/{card}/device/hwmon"))
            except OSError:
                hwmons = []
            for hm in hwmons:
                t_raw = _num(read_file(f"/sys/class/drm/{card}/device/hwmon/{hm}/temp1_input"))
                if t_raw is not None and "temp" not in row:
                    row["temp"] = round(t_raw / 1000.0, 1)
                p_raw = _num(read_file(f"/sys/class/drm/{card}/device/hwmon/{hm}/power1_average"))
                if p_raw is not None and "power" not in row:
                    row["power"] = round(p_raw / 1e6, 1)
        gpus.append(row)
    return gpus

_last_nvidia = None

def nvidia_asleep(list_dir=os.listdir, read_file=read, root="/sys/bus/pci/devices"):
    """True when every NVIDIA display device is runtime-suspended (nvidia-smi would wake it)."""
    try:
        names = list_dir(root)
    except OSError:
        return False
    found = False
    for d in names:
        if read_file(os.path.join(root, d, "vendor")).strip().lower() != "0x10de":
            continue
        if not read_file(os.path.join(root, d, "class")).strip().startswith("0x03"):
            continue
        found = True
        if read_file(os.path.join(root, d, "power", "runtime_status")).strip() != "suspended":
            return False
    return found

def _with_indexes(rows):
    for i, g in enumerate(rows):
        g["index"] = i
    return rows

def _container_kind_shares_kernel(kind):
    kind = str(kind or "").strip().lower()
    # systemd reports WSL as a container, including WSL2, which has its own kernel.
    return bool(kind) and kind not in ("none", "wsl")


def _container_markers():
    """Signals a normal user can read. A guest socket is not one of them: Incus and LXD put that socket in virtual machines too."""
    try:
        with open("/run/systemd/container", "r", encoding="utf-8", errors="replace") as f:
            if _container_kind_shares_kernel(f.read(64)):
                return True
    except OSError:
        pass
    for path in ("/proc/self/mountinfo", "/proc/1/mountinfo"):
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            continue
        for line in text.splitlines():
            parts = line.split()
            # Hosts mount lxcfs at /var/lib/lxcfs. A container has those overlays on /proc.
            if len(parts) >= 5 and parts[4].startswith("/proc/") and "fuse.lxcfs" in parts:
                return True
    try:
        got = subprocess.run(["systemd-detect-virt", "--container"], capture_output=True, text=True, timeout=2)
        if got.returncode == 0 and str(got.stdout or "").strip().lower() != "wsl":
            return True
    except (OSError, subprocess.SubprocessError):
        pass
    return False


def shares_host_kernel(environ=None, data_dir=None):
    """True in a system container. Incus and LXD also put their guest socket in virtual machines, which have their own sensors."""
    root = data_dir if data_dir is not None else DATA_DIR
    if os.path.isfile(os.path.join(root, "lxc")):
        return True
    if environ is not None:
        raw = environ if isinstance(environ, (bytes, bytearray)) else str(environ).encode("utf-8", "replace")
        return b"container=lxc" in raw.split(b"\0")
    if IS_WINDOWS or IS_MAC:
        return False
    try:
        with open("/proc/1/environ", "rb") as f:
            raw = f.read()
        if b"container=lxc" in raw.split(b"\0"):
            return True
    except OSError:
        pass
    return _container_markers()

def gpus(run=None, list_dir=os.listdir, read_file=read, now=time.monotonic):
    if shares_host_kernel():
        return []

    def _run(cmd, args):
        try:
            flags = {"creationflags": _WIN_NO_WINDOW} if IS_WINDOWS else {}
            return subprocess.run([cmd, *args], capture_output=True, text=True, timeout=8, **flags).stdout or ""
        except (OSError, subprocess.SubprocessError):
            return ""

    global _last_nvidia
    if _last_nvidia and nvidia_asleep(list_dir, read_file):
        idle = [dict(g, used=0) for g in _last_nvidia]
        return _with_indexes(idle + _drm_gpus(list_dir, read_file, skip_vendors={_VENDOR_NVIDIA}, now=now))
    nvidia = _nvidia_gpus(run or _run)
    _last_nvidia = nvidia or None
    skip = {_VENDOR_NVIDIA} if nvidia else set()
    return _with_indexes(nvidia + _drm_gpus(list_dir, read_file, skip_vendors=skip, now=now))

def temperature():
    if shares_host_kernel():
        return None
    best = None
    for base in ("/sys/class/hwmon", "/sys/class/thermal"):
        for d in os.listdir(base) if os.path.isdir(base) else []:
            path = os.path.join(base, d)
            for f in os.listdir(path) if os.path.isdir(path) else []:
                if re.fullmatch(r"temp\d*_input|temp", f):
                    try:
                        v = int(read(os.path.join(path, f)).strip()) / 1000
                    except ValueError:
                        continue
                    if 0 < v < 130:
                        best = v if best is None else max(best, v)
    return None if best is None else round(best, 1)

_updates = {"at": 0, "n": None, "sec": None, "busy": False}

def updates_waiting(pkg):
    """How many updates are waiting: checked in the background at most every 30 minutes (without
    root; some package managers take a minute or two), so reporting never waits for it."""
    if not _updates["busy"] and time.time() - _updates["at"] >= 1800:
        _updates["busy"], _updates["at"] = True, time.time()
        threading.Thread(target=_check_updates, args=(pkg,), daemon=True).start()
    return _updates["n"]

def _check_updates(pkg):
    cmd = {"apt": ["apt", "list", "--upgradable"], "dnf": ["dnf", "-q", "check-update"], "pacman": ["checkupdates"] if shutil.which("checkupdates") else ["pacman", "-Qu"], "zypper": ["zypper", "-q", "lu"]}.get(pkg)
    try:
        if cmd:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=300, env=dict(os.environ, LC_ALL="C", LANG="C"))
            rows = [l for l in r.stdout.splitlines() if l.strip() and not l.startswith(("Listing", "Last metadata", "S |", "--+", "Loading", "Repository", "Obsoleting"))]
            _updates["n"] = len(rows)
            if pkg == "apt":
                _updates["sec"] = sum(1 for l in rows if re.search(r"(^|[-/,])security(\s|,|$)", l, re.IGNORECASE))
            elif pkg == "dnf":
                sec_r = subprocess.run(["dnf", "-q", "check-update", "--security"], capture_output=True, text=True, timeout=120, env=dict(os.environ, LC_ALL="C", LANG="C"))
                _updates["sec"] = len([l for l in sec_r.stdout.splitlines() if l.strip() and not l.startswith(("Last metadata", "Obsoleting"))])
            else:
                _updates["sec"] = None
    except (OSError, subprocess.SubprocessError):
        _updates["n"] = None
        _updates["sec"] = None
    finally:
        _updates["busy"] = False

_net_last = None

def net_io(read_file=read, now=time.monotonic, max_gap=None):
    """Aggregate bytes/sec across non-virtual interfaces from /proc/net/dev."""
    global _net_last
    raw = read_file("/proc/net/dev")
    if not raw:
        return None
    skip_prefix = ("docker", "podman", "veth", "virbr", "br-", "cni")
    rx_total, tx_total, found = 0, 0, False
    for line in raw.splitlines()[2:]:
        if ":" not in line:
            continue
        iface, rest = line.split(":", 1)
        iface = iface.strip()
        if iface == "lo" or iface.startswith(skip_prefix):
            continue
        cols = rest.split()
        if len(cols) < 9:
            continue
        try:
            rx_total += int(cols[0])
            tx_total += int(cols[8])
            found = True
        except ValueError:
            continue
    if not found:
        return None
    t = now()
    prev, _net_last = _net_last, (t, rx_total, tx_total)
    if not prev or t <= prev[0]:
        return {"rx": 0, "tx": 0}
    dt = t - prev[0]
    if max_gap is not None and dt > max_gap:
        return None
    return {"rx": max(0, int(round((rx_total - prev[1]) / dt))), "tx": max(0, int(round((tx_total - prev[2]) / dt)))}

def is_package_zone(name):
    """True when this label is a whole processor package, on any vendor."""
    n = str(name or "").strip().lower()
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", n):
        return False
    if re.fullmatch(r"(?:core|dram|uncore|psys|gpu|ccd|dimm)(?:-?\d+)?|(?:ecore|eccd|edram)\d*", n):
        return False
    return re.fullmatch(r"package(?:-?\d+)?|e?socket\d*|(?:cpu|processor)(?:-?\d+)?", n) is not None

def package_watts(prev, curr, seconds):
    """Watts from package zones. Core and dram are inside the package and are not added. seconds is the gap between reads."""
    if not isinstance(prev, list) or not isinstance(curr, list) or not seconds or seconds <= 0:
        return None
    prior = {z.get("name"): z for z in prev if isinstance(z, dict) and is_package_zone(z.get("name"))}
    total = 0.0
    any_zone = False
    for zone in curr:
        if not isinstance(zone, dict):
            continue
        name = zone.get("name")
        if not is_package_zone(name) or name not in prior:
            continue
        try:
            energy = int(zone.get("energy"))
            before = int(prior[name].get("energy"))
            raw_limit = zone.get("max")
            limit = int(raw_limit) if raw_limit is not None else None
        except (TypeError, ValueError):
            continue
        if energy < 0 or before < 0:
            continue
        delta = energy - before
        if delta < 0:
            if limit is None or limit <= before:
                continue
            delta = limit - before + energy
        if delta < 0:
            continue
        watts = delta / 1e6 / seconds
        if watts < 0 or watts > 1000:
            continue
        total += watts
        any_zone = True
    if not any_zone:
        return None
    return round(total, 1)

_energy_prev = None

def forget_package_power():
    global _energy_prev
    _energy_prev = None

def _read_cpu_energy(run=None):
    if IS_WINDOWS or IS_MAC:
        return None
    if run is None:
        try:
            done = subprocess.run(["sudo", "-n", HELPER, "cpu-energy"], capture_output=True, text=True, timeout=3)
        except (OSError, subprocess.SubprocessError):
            return None
        if done.returncode:
            return None
        text = done.stdout
    else:
        text = run()
    try:
        data = json.loads(text)
    except (TypeError, json.JSONDecodeError):
        return None
    zones = data.get("zones") if isinstance(data, dict) else None
    return zones if isinstance(zones, list) else None

def cpu_package_reading(now=time.monotonic, run=None):
    """Watts since the previous read. The first read, and a helper that is not installed yet, are None."""
    global _energy_prev
    zones = _read_cpu_energy(run)
    t = now()
    prev = _energy_prev
    _energy_prev = None if zones is None else (t, zones)
    if zones is None or prev is None or t <= prev[0]:
        return None
    return package_watts(prev[1], zones, t - prev[0])

DEFAULT_INTERVALS = {
    "cpu": 1,
    "memory": 1,
    "gpu": 1,
    "net": 2,
    "temp": 5,
    "battery": 5,
    "disk": 30,
    "uptime": 60,
    "package": 5,
}
_TICK = 0.25
IDLE_S = 15

def clamp_intervals(raw):
    """Nothing faster than this connector's Normal column. Package watts stay at 5s."""
    if not isinstance(raw, dict):
        return dict(DEFAULT_INTERVALS)
    out = {}
    for key, floor in DEFAULT_INTERVALS.items():
        try:
            value = float(raw[key]) if key in raw else float(floor)
        except (TypeError, ValueError):
            value = float(floor)
        if value != value or value == float("inf") or value == float("-inf"):
            value = float(floor)
        if value < floor:
            value = float(floor)
        if value > 3600:
            value = 3600.0
        out[key] = value
    return out

def clamp_report(value):
    try:
        n = float(value)
    except (TypeError, ValueError):
        return 3.0
    if n != n or n <= 0 or n == float("inf"):
        return 3.0
    return min(3600.0, max(3.0, n))

def empty_snapshot():
    return {
        "cpu": None,
        "cores": os.cpu_count(),
        "load": [],
        "mem": {},
        "swap": {},
        "disks": [],
        "gpus": [],
        "batteries": [],
        "net": None,
        "temp": None,
        "uptime": 0,
        "updates": None,
        "packageWatts": None,
    }

def default_reads():
    return {
        "cpu": cpu_percent,
        "memory": meminfo,
        "gpu": gpus,
        "net": net_io,
        "temp": temperature,
        "battery": batteries,
        "disk": disks,
        "uptime": _windows_uptime if IS_WINDOWS else _mac_uptime if IS_MAC else (lambda: float(read("/proc/uptime", "0").split()[0] or 0)),
        "package": cpu_package_reading,
    }

class Sampler:
    def __init__(self, now=None, intervals=None, read=None, spawn=None):
        self._now = time.monotonic if now is None else now
        self._intervals = {**DEFAULT_INTERVALS, **(intervals or {})}
        self._read = read or default_reads()
        self._last = {}
        self._snap = empty_snapshot()
        self._stopped = False
        self._thread = None
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._tick_lock = threading.Lock()
        self._last_read = 0
        self._primed = False
        self._gpu_running = False
        self._net_max_gap = None
        self._net_gap_retry = False
        if spawn is not None:
            self._spawn = spawn

    def set_intervals(self, intervals):
        cleaned = clamp_intervals(intervals)
        self._intervals.update(cleaned)
        self._net_max_gap = float(cleaned["net"]) * 2

    def _call_read(self, key):
        fn = self._read[key]
        if key == "net" and fn is net_io and self._net_max_gap:
            return fn(max_gap=self._net_max_gap, now=self._now)
        return fn()

    def _due(self, key):
        last = self._last.get(key)
        if last is None:
            return True
        elapsed = self._now() - last
        return elapsed < 0 or elapsed >= self._intervals.get(key, DEFAULT_INTERVALS[key])

    def _take(self, key, apply, t):
        if not self._due(key) or key not in self._read:
            return
        self._last[key] = t
        try:
            value = self._call_read(key)
        except Exception:
            return
        if key == "net" and value is None and self._net_max_gap and not self._net_gap_retry:
            self._net_gap_retry = True
            self._last.pop("net", None)
            return
        if key == "net":
            self._net_gap_retry = False
        apply(value)

    def tick(self, wait_gpu=True):
        if self._stopped:
            return self._snap
        if not self._tick_lock.acquire(blocking=False):
            return self._snap
        try:
            return self._tick(wait_gpu)
        finally:
            self._tick_lock.release()

    def _tick(self, wait_gpu=True):
        t = self._now()
        take_disk = self._due("disk") and "disk" in self._read
        disk_rows = None
        if take_disk:
            self._last["disk"] = t
            try:
                disk_rows = self._read["disk"]()
            except Exception:
                disk_rows = None
        if take_disk and disk_rows is not None:
            self._snap["disks"] = disk_rows
        self._take("cpu", lambda v: self._snap.update(cpu=v, cores=os.cpu_count(), load=list(os.getloadavg()) if hasattr(os, "getloadavg") else []), t)
        def mem(v):
            if isinstance(v, tuple):
                self._snap["mem"], self._snap["swap"] = v
            else:
                self._snap["mem"] = v
        self._take("memory", mem, t)
        self._take("net", lambda v: self._snap.update(net=v), t)
        self._take("temp", lambda v: self._snap.update(temp=v), t)
        self._take("battery", lambda v: self._snap.update(batteries=v), t)
        self._take("uptime", lambda v: self._snap.update(uptime=v), t)
        self._take("package", lambda v: self._snap.update(packageWatts=v), t)
        if self._due("gpu") and "gpu" in self._read and not self._gpu_running:
            self._last["gpu"] = t
            self._gpu_running = True

            def run_gpu():
                try:
                    self._snap["gpus"] = self._read["gpu"]()
                except Exception:
                    pass
                finally:
                    self._gpu_running = False

            if wait_gpu:
                run_gpu()
            else:
                threading.Thread(target=run_gpu, daemon=True).start()
        return self._snap

    def _spawn(self, target):
        thread = threading.Thread(target=target, daemon=True)
        thread.start()
        return thread

    def _prime_cpu(self):
        if self._primed or "cpu" not in self._read:
            return
        self._primed = True
        try:
            self._read["cpu"]()
        except Exception:
            pass

    def _ensure(self):
        with self._lock:
            if self._stopped or self._thread is not None:
                return
            self._stop.clear()
            self._thread = self._spawn(self._loop)

    def _loop(self):
        while not self._stop.wait(_TICK):
            if not self.service():
                return

    def service(self):
        """One timer tick. False means nobody has read lately, so the timer stops."""
        if self._stopped:
            with self._lock:
                self._thread = None
            self._stop.set()
            return False
        elapsed = self._now() - self._last_read
        if elapsed < 0:
            self._last_read = self._now()
        elif elapsed >= IDLE_S:
            with self._lock:
                self._thread = None
            self._stop.set()
            return False
        self.tick(wait_gpu=False)
        return True

    def _note(self, refresh):
        self._last_read = self._now()
        if self._stopped:
            return
        was_idle = self._thread is None
        self._ensure()
        if was_idle and refresh and self._last.get("cpu") is not None:
            self._spawn(lambda: self.tick(wait_gpu=False))

    def active(self):
        return self._thread is not None and not self._stopped

    def peek(self):
        return self._snap

    def wake(self):
        """Sample once if the timer has stopped, then return the snapshot to send."""
        if self._stopped:
            return self._snap
        if self.active() or self._last.get("cpu") is None:
            return self.get()
        self.tick(wait_gpu=False)
        self._note(False)
        return self._snap

    def snapshot(self):
        self._note(True)
        return self._snap

    def get(self):
        if self._stopped:
            return self._snap
        cold = self._last.get("cpu") is None
        if cold:
            self._prime_cpu()
            self._last["cpu"] = self._now()
        self._note(True)
        return self._snap

    def start(self):
        self._stopped = False

    def stop(self):
        self._stopped = True
        self._stop.set()
        with self._lock:
            self._thread = None

def create_sampler(now=None, intervals=None, read=None, spawn=None):
    return Sampler(now=now, intervals=intervals, read=read, spawn=spawn)

_process_sampler = None

def metrics(pkg, sampler=None):
    global _process_sampler
    s = sampler
    if s is None:
        if _process_sampler is None:
            _process_sampler = create_sampler()
        s = _process_sampler
    snap = s.get()
    snap["updates"] = updates_waiting(pkg)
    return snap

def _live_hypr():
    """The running Hyprland: (signature, its Wayland socket or None). Folders left by an earlier
    session (a restart, a crash) are skipped: Hyprland's lock file names its process, which must be
    alive, and the Wayland socket it made."""
    d = os.path.join(RUNTIME, "hypr")
    try:
        sigs = sorted(os.listdir(d), key=lambda x: os.path.getmtime(os.path.join(d, x)), reverse=True)
    except OSError:
        return None, None
    fallback = None
    for sig in sigs:
        try:
            with open(os.path.join(d, sig, "hyprland.lock"), encoding="utf-8", errors="replace") as f:
                words = f.read().split()
        except OSError:
            fallback = fallback or sig
            continue
        pid = int(words[0]) if words and words[0].isdigit() else 0
        if pid and not os.path.exists(f"/proc/{pid}"):
            continue
        wl = next((w for w in words[1:] if re.fullmatch(r"wayland-\d+", w)), None)
        return sig, wl
    return fallback, None

def _hypr_signature():
    return _live_hypr()[0]

def _wayland_display():
    """The live session's Wayland socket: the one Hyprland says it made, else the newest one that
    still has its lock (an old wayland-0 left behind isn't picked just for sorting first)."""
    if not os.path.isdir(RUNTIME):
        return None
    _sig, wl = _live_hypr()
    if wl and os.path.exists(os.path.join(RUNTIME, wl)):
        return wl
    socks = [f for f in os.listdir(RUNTIME) if re.fullmatch(r"wayland-\d+", f)]
    locked = [f for f in socks if os.path.exists(os.path.join(RUNTIME, f + ".lock"))] or socks

    def newest(f):
        try:
            return os.path.getmtime(os.path.join(RUNTIME, f))
        except OSError:
            return 0

    return max(locked, key=newest) if locked else None

def _x_display():
    xs = sorted(f for f in os.listdir("/tmp/.X11-unix") if re.fullmatch(r"X\d+", f)) if os.path.isdir("/tmp/.X11-unix") else []
    for x in xs:
        try:
            if os.stat(os.path.join("/tmp/.X11-unix", x)).st_uid in (os.getuid(), 0):
                return ":" + x[1:]
        except OSError:
            pass
    return None

def _xauthority():
    for p in [os.environ.get("XAUTHORITY"), os.path.expanduser("~/.Xauthority"), os.path.join(RUNTIME, "gdm", "Xauthority")]:
        if p and os.path.exists(p):
            return p
    for f in os.listdir(RUNTIME) if os.path.isdir(RUNTIME) else []:
        if f.startswith("xauth_"):
            return os.path.join(RUNTIME, f)
    return None

def _sway_running():
    try:
        names = os.listdir(RUNTIME)
    except OSError:
        return False
    return any(name.startswith("sway-ipc.") for name in names)

def _installed_tools(which=None):
    find = which or shutil.which
    return [name for name in ("wayvnc", "x11vnc", "ffmpeg", "gst-launch-1.0") if find(name)]

def desktop_facts(env=None, which=None, wayland=None, x11=None, hypr=None, sway=None, platform_name=None):
    """What can be seen from this seat, without deciding yet."""
    env = os.environ if env is None else env
    if platform_name is None:
        platform_name = "windows" if IS_WINDOWS else "darwin" if IS_MAC else "linux"
    if platform_name == "linux":
        if wayland is None:
            wayland = _wayland_display()
        if hypr is None:
            hypr = _hypr_signature()
        if sway is None:
            sway = _sway_running()
        if x11 is None:
            x11 = _x_display()
    else:
        wayland = x11 = hypr = sway = None
    desktop = env.get("XDG_CURRENT_DESKTOP") or env.get("XDG_SESSION_DESKTOP") or ""
    if hypr:
        compositor = "hyprland"
    elif sway:
        compositor = "sway"
    else:
        label = desktop.upper()
        if "GNOME" in label:
            compositor = "gnome"
        elif "KDE" in label or "PLASMA" in label:
            compositor = "kde"
        elif wayland:
            compositor = "wayland"
        else:
            compositor = ""
    return {
        "platform": platform_name,
        "wayland": bool(wayland),
        "x11": bool(x11),
        "compositor": compositor,
        "tools": _installed_tools(which),
    }

def choose_desktop_captures(facts):
    """Ordered captures for one seat. The first with ok is started.

    role "guest" is a virtual machine console: always QEMU's framebuffer, never a
    desktop capture. Callers that already have that socket do not call vnc_start.
    Windows is not decided here. TightVNC stays the Windows screen.
    """
    facts = facts or {}
    if facts.get("role") == "guest":
        return [{"kind": "qemu", "ok": True, "why": "", "tool": ""}]
    tools = set(facts.get("tools") or [])
    platform_name = facts.get("platform") or "linux"
    compositor = facts.get("compositor") or ""
    wayland = bool(facts.get("wayland"))
    real_x11 = bool(facts.get("x11")) and not wayland
    plans = []

    def need(kind, tool, why):
        ready = tool in tools
        plans.append({"kind": kind, "ok": ready, "why": "" if ready else why, "tool": tool})

    if platform_name == "windows":
        return [{"kind": "none", "ok": False, "why": "Remote desktop on Windows needs TightVNC. Run the connector’s install command again and answer yes to remote desktop.", "tool": ""}]
    if platform_name == "darwin":
        need("macos", "ffmpeg", "Screen sharing (ffmpeg) isn’t installed on this computer.")
        return plans
    if wayland and compositor in ("hyprland", "sway"):
        need("wlroots", "wayvnc", "Screen sharing (wayvnc) isn’t installed on this computer.")
    if wayland:
        need("portal", "gst-launch-1.0", "Screen sharing for this desktop isn’t installed on this computer.")
    if real_x11:
        need("x11", "x11vnc", "Screen sharing (x11vnc) isn’t installed on this computer.")
        need("software", "ffmpeg", "Screen sharing (ffmpeg) isn’t installed on this computer.")
    if not plans:
        plans.append({"kind": "none", "ok": False, "why": "Nobody is signed in to a desktop on this computer.", "tool": ""})
    return plans

def next_capture_plan(plans, failed):
    """The next capture that can start and has not already failed during this viewing."""
    skip = set(failed or [])
    for plan in plans or []:
        kind = plan.get("kind")
        if not plan.get("ok") or kind in ("none", "qemu", "", None) or kind in skip:
            continue
        return plan
    return None

def desktop_report(plans):
    ready = [plan for plan in plans or [] if plan.get("ok") and plan.get("kind") not in ("none", "qemu")]
    if ready:
        return {"kind": ready[0]["kind"], "ok": True, "why": ""}
    first = (plans or [{"kind": "none", "why": "Nobody is signed in to a desktop on this computer."}])[0]
    return {"kind": first.get("kind") or "none", "ok": False, "why": first.get("why") or "Nobody is signed in to a desktop on this computer."}

def desktop_kind():
    if IS_WINDOWS:
        try:
            installed = tightvnc_settings() is not None
        except Exception:  # noqa: BLE001
            installed = False
        if installed:
            return {"kind": "tightvnc", "ok": True, "why": ""}
        if windows_screen_ready():
            return {"kind": "windows", "ok": True, "why": ""}
        return {"kind": "none", "ok": False, "why": "Nobody is signed in to a desktop on this computer."}
    if IS_MAC:
        return mac_desktop_kind()
    return desktop_report(choose_desktop_captures(desktop_facts()))

def capture_argv(plan, sock):
    kind = plan.get("kind")
    dire = os.path.dirname(sock)
    if kind == "wlroots":
        return ["wayvnc", "--max-fps=30", "-S", os.path.join(dire, "wayvncctl"), "--unix-socket", sock]
    if kind == "x11":
        cmd = ["x11vnc", "-display", _x_display() or os.environ.get("DISPLAY") or ":0", "-unixsock", sock, "-rfbport", "0", "-forever", "-shared", "-nopw", "-quiet", "-noxdamage"]
        auth = _xauthority()
        if auth:
            cmd[3:3] = ["-auth", auth]
        return cmd
    if kind in ("portal", "macos", "software"):
        tool = plan.get("tool") or ""
        expected = "gst-launch-1.0" if kind == "portal" else "ffmpeg"
        if tool != expected:
            raise RuntimeError(plan.get("why") or "Screen sharing isn’t installed on this computer.")
        return [sys.executable, os.path.realpath(__file__), "desktop-serve", sock, kind, tool]
    raise RuntimeError(plan.get("why") or "This desktop can’t be shared.")

def _capture_env(plan):
    env = dict(os.environ, XDG_RUNTIME_DIR=RUNTIME)
    kind = plan.get("kind")
    if kind in ("wlroots", "portal"):
        wl = _wayland_display()
        if wl:
            env["WAYLAND_DISPLAY"] = wl
        sig = _hypr_signature()
        if sig:
            env["HYPRLAND_INSTANCE_SIGNATURE"] = sig
    elif kind in ("x11", "software"):
        env["DISPLAY"] = _x_display() or env.get("DISPLAY") or ":0"
        auth = _xauthority()
        if auth:
            env["XAUTHORITY"] = auth
    return env

_vnc = {"proc": None, "users": 0, "stop_at": None, "failed": [], "failed_until": 0.0, "stopping": False, "kind": ""}
_vnc_lock = threading.Lock()
_CAPTURE_RETRY_S = 45

def _watch_capture(proc, kind):
    try:
        proc.wait()
    except Exception:
        return
    with _vnc_lock:
        current = _vnc.get("proc") is proc
        if current:
            _vnc["proc"] = None
        if _vnc.get("stopping"):
            _vnc["stopping"] = False
            return
        if not current:
            return
        failed = _vnc.setdefault("failed", [])
        if kind not in failed:
            failed.append(kind)
        _vnc["failed_until"] = time.monotonic() + _CAPTURE_RETRY_S

def _launch_capture(plan):
    """Start one capture. None when its socket is up, otherwise a short reason."""
    sock = VNC_SOCK
    os.makedirs(os.path.dirname(sock), mode=0o700, exist_ok=True)
    try:
        os.chmod(os.path.dirname(sock), 0o700)
    except OSError:
        pass
    if os.path.exists(sock):
        try:
            os.unlink(sock)
        except OSError:
            pass
    cmd = capture_argv(plan, sock)
    env = _capture_env(plan)
    errlog = os.path.join(os.path.dirname(sock), "screen-sharing.log")
    label = plan.get("tool") or cmd[0]
    with open(errlog, "wb") as err:
        proc = subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=err, start_new_session=True)
    _vnc["proc"] = proc
    _vnc["kind"] = plan.get("kind") or ""
    _vnc["stopping"] = False
    threading.Thread(target=_watch_capture, args=(proc, plan.get("kind")), daemon=True).start()
    for _ in range(50):
        if os.path.exists(sock):
            return None
        if proc.poll() is not None:
            if _vnc.get("proc") is proc:
                _vnc["proc"] = None
            said = _last_error_line(errlog)
            return f"The screen sharing program ({label}) stopped straight away" + (f": {said}" if said else ".")
        time.sleep(0.1)
    _vnc["stopping"] = True
    if _vnc.get("proc") is proc:
        _vnc["proc"] = None
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        pass
    return "The screen sharing program didn’t start."

def vnc_start():
    with _vnc_lock:
        proc = _vnc.get("proc")
        if proc and proc.poll() is None and os.path.exists(VNC_SOCK):
            _vnc["users"] += 1
            return
        if time.monotonic() >= _vnc.get("failed_until", 0):
            _vnc["failed"] = []
        if proc and proc.poll() is not None:
            kind = _vnc.get("kind") or ""
            _vnc["proc"] = None
            if kind:
                failed = _vnc.setdefault("failed", [])
                if kind not in failed:
                    failed.append(kind)
                _vnc["failed_until"] = time.monotonic() + _CAPTURE_RETRY_S
        plans = choose_desktop_captures(desktop_facts())
        plain = "The screen didn’t come up. The computer may be asleep, signed out of its desktop, or its screen sharing isn’t running."
        last = plain
        tried = False
        while True:
            plan = next_capture_plan(plans, _vnc.get("failed"))
            if plan is None:
                if tried:
                    _vnc["failed"] = []
                    _vnc["failed_until"] = 0
                    raise RuntimeError(last)
                why = next((p.get("why") for p in plans if p.get("why")), "")
                raise RuntimeError(why or plain)
            tried = True
            err = _launch_capture(plan)
            if err is None:
                _vnc["users"] = 1
                return
            failed = _vnc.setdefault("failed", [])
            if plan["kind"] not in failed:
                failed.append(plan["kind"])
            _vnc["failed_until"] = time.monotonic() + _CAPTURE_RETRY_S
            last = err
            log("desktop:", plan.get("kind"), "failed;", "trying the next" if next_capture_plan(plans, failed) else "nothing else can show this screen")

def _last_error_line(path):
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 4096))
            lines = [l.strip() for l in f.read().decode("utf-8", "replace").splitlines() if l.strip()]
    except OSError:
        return ""
    for line in reversed(lines):
        if "error" in line.lower() or "failed" in line.lower() or "another" in line.lower():
            return re.sub(r"^.*?(?:ERROR|Error|error):?\s*", "", line)[:160]
    return lines[-1][:160] if lines else ""

def vnc_release():
    with _vnc_lock:
        _vnc["users"] = max(0, _vnc["users"] - 1)
        proc = _vnc.get("proc")
        if _vnc["users"] != 0 or not proc:
            return
        if proc.poll() is not None:
            return
        _vnc["stopping"] = True
        _vnc["proc"] = None
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass

class Channel:
    def __init__(self, conn, ch):
        self.conn, self.ch, self.closed = conn, ch, False
        self.head = struct.pack(">I", ch)

    def out(self, data):
        try:
            self.conn.ws.send_binary(self.head + data)
        except OSError:
            self.close()

    def ended(self, reason="", code=1000):
        if not self.closed:
            self.close()
            self.conn.send({"op": "closed", "ch": self.ch, "reason": reason, "code": code})

class AppTunnel(Channel):
    """One page connection to an app on this computer. Bytes only, to 127.0.0.1."""

    def __init__(self, conn, ch, sock):
        super().__init__(conn, ch)
        self.sock = sock
        self.lock = threading.Lock()
        self._cv = threading.Condition(self.lock)
        self._out = bytearray()
        threading.Thread(target=self._write_loop, daemon=True).start()
        threading.Thread(target=self._read_loop, daemon=True).start()

    def write(self, data):
        if not data:
            return
        with self.lock:
            if self.closed:
                return
            if len(self._out) + len(data) > (1 << 20):
                overflow = True
            else:
                self._out.extend(data)
                overflow = False
                self._cv.notify()
        if overflow:
            self.ended("The page fell behind", 1011)

    def _write_loop(self):
        while True:
            with self.lock:
                while not self._out and not self.closed:
                    self._cv.wait()
                if not self._out:
                    return
                data = bytes(self._out)
                self._out.clear()
                sock = self.sock
            if sock is None:
                return
            try:
                sock.sendall(data)
            except OSError:
                self.ended("The page closed", 1000)
                return

    def _read_loop(self):
        try:
            while not self.closed:
                data = self.sock.recv(65536)
                if not data:
                    break
                self.out(data)
        except OSError:
            pass
        self.ended()

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            sock = self.sock
            self.sock = None
            self._cv.notify_all()
        if sock is None:
            return
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass

SHELL_IN_MAX = 1 << 20

LXC_CONSOLE_NAME = re.compile(r"^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$")

def lxc_console_argv(name, mode, incus="incus"):
    """incus console, or a root shell in that one container. The name is not passed to a shell."""
    if not isinstance(name, str) or not LXC_CONSOLE_NAME.match(name):
        raise RuntimeError("That container name isn’t valid")
    if mode == "console":
        return [incus, "console", name]
    if mode == "shell":
        return [incus, "exec", name, "--env", "TERM=xterm-256color", "--", "su", "-l"]
    raise RuntimeError("That console isn’t valid")

def lxc_channel_argv(msg, incus="incus"):
    """The container name and mode choose the command. A command field in the message is ignored."""
    if not isinstance(msg, dict):
        raise RuntimeError("That container isn’t valid")
    return lxc_console_argv(msg.get("name"), msg.get("mode") or "shell", incus=incus)

class Shell(Channel):
    def __init__(self, conn, ch, cols, rows, argv=None):
        super().__init__(conn, ch)
        me = pwd.getpwuid(os.getuid())
        shell = me.pw_shell if me.pw_shell and os.path.exists(me.pw_shell) else "/bin/bash"
        use_argv = isinstance(argv, (list, tuple)) and len(argv) > 0 and all(isinstance(part, str) and part for part in argv)
        pid, fd = pty.fork()
        if pid == 0:
            try:
                signal.signal(signal.SIGPIPE, signal.SIG_DFL)
                signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
                os.chdir(me.pw_dir)
                env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor", HOME=me.pw_dir, SHELL=shell, USER=me.pw_name, LANG=os.environ.get("LANG") or "C.UTF-8")
                if use_argv:
                    os.execvpe(argv[0], list(argv), env)
                else:
                    os.execvpe(shell, [shell, "-l"], env)
            except BaseException:  # noqa: BLE001
                pass
            os._exit(127)
        self.pid, self.fd = pid, fd
        flags = fcntl.fcntl(self.fd, fcntl.F_GETFL)
        fcntl.fcntl(self.fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        self._pending = bytearray()
        self._write_cv = threading.Condition()
        self.resize(cols, rows)
        threading.Thread(target=self.pump, daemon=True).start()
        threading.Thread(target=self._write_loop, daemon=True).start()

    def resize(self, cols, rows):
        try:
            cols = min(500, max(10, int(cols or 80)))
            rows = min(300, max(4, int(rows or 24)))
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        except (OSError, ValueError, TypeError):
            pass

    def pump(self):
        try:
            while not self.closed:
                try:
                    r, _, _ = select.select([self.fd], [], [], 1)
                    if r:
                        data = os.read(self.fd, 65536)
                        if not data:
                            break
                        self.out(data)
                except BlockingIOError:
                    continue
                except OSError:
                    break
            self.ended("Shell ended")
        finally:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.reap()

    def reap(self):
        for _ in range(30):
            try:
                if os.waitpid(self.pid, os.WNOHANG)[0]:
                    return
            except OSError:
                return
            time.sleep(0.1)
        try:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        except OSError:
            pass

    def write(self, data):
        if not data or self.closed:
            return
        overflow = False
        with self._write_cv:
            if not self.closed:
                if len(self._pending) + len(data) > SHELL_IN_MAX:
                    overflow = True
                else:
                    self._pending += data
                    self._write_cv.notify()
        if overflow:
            self.ended("The terminal stopped reading")

    def _write_loop(self):
        while not self.closed:
            with self._write_cv:
                if not self._pending and not self.closed:
                    self._write_cv.wait(0.2)
                if self.closed or not self._pending:
                    continue
                data = bytes(self._pending)
            try:
                n = os.write(self.fd, data)
            except BlockingIOError:
                try:
                    select.select([], [self.fd], [], 0.2)
                except (OSError, ValueError):
                    self.ended("Shell ended")
                    return
                continue
            except OSError:
                self.ended("Shell ended")
                return
            if n:
                with self._write_cv:
                    del self._pending[:n]

    def close(self):
        if self.closed:
            return
        self.closed = True
        cv = getattr(self, "_write_cv", None)
        if cv is not None:
            with cv:
                cv.notify_all()
        try:
            os.kill(self.pid, signal.SIGHUP)
        except OSError:
            pass

SHELL_SCROLLBACK_MAX = 256 * 1024
MAX_SHELL_SESSIONS = 10
SESSION_NAME = re.compile(r"^[A-Za-z0-9._-]{1,40}$")
TAB_NAME = re.compile(r"^[A-Za-z0-9-]{1,24}$")

def _trim_scrollback(buf, limit=SHELL_SCROLLBACK_MAX):
    """Keep at most `limit` bytes without cutting inside a UTF-8 sequence."""
    if len(buf) <= limit:
        return
    del buf[: len(buf) - limit]
    i = 0
    while i < len(buf) and (buf[i] & 0xC0) == 0x80:
        i += 1
    if i:
        del buf[:i]

TMUX_CONF = """set -g status off
set -g history-limit 50000
set -g default-terminal "screen-256color"
set -s escape-time 0
set -g mouse off
set -g set-clipboard on
set -g window-size latest
set -g aggressive-resize on
set -ga terminal-overrides ',xterm*:smcup@:rmcup@'
"""
TMUX_SOCKET = os.environ.get("OMARCHY_CONNECTOR_TMUX_SOCKET") or "omarchy"
_tmux_ready = None

def _tmux_base():
    return ["tmux", "-L", TMUX_SOCKET, "-f", os.path.join(CONFIG_DIR, "tmux.conf")]

def _tmux_run(args, timeout=10):
    try:
        return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False

def tmux_available():
    global _tmux_ready
    if _tmux_ready is None:
        if os.environ.get("OMARCHY_CONNECTOR_NO_TMUX") or not shutil.which("tmux"):
            _tmux_ready = False
        else:
            try:
                os.makedirs(CONFIG_DIR, exist_ok=True)
                with open(os.path.join(CONFIG_DIR, "tmux.conf"), "w", encoding="utf-8") as f:
                    f.write(TMUX_CONF)
            except OSError:
                pass
            _tmux_ready = True
    return _tmux_ready

def tmux_has(name):
    return tmux_available() and _tmux_run(_tmux_base() + ["has-session", "-t", f"={name}"])

def tmux_attach_argv(name, cols, rows):
    """The argv that attaches to tmux session `name`, starting it (outside the connector's service) if needed; None without tmux."""
    if not SESSION_NAME.match(name or "") or not tmux_available():
        return None
    if not tmux_has(name):
        create = _tmux_base() + ["new-session", "-d", "-s", name, "-x", str(cols), "-y", str(rows)]
        scoped = shutil.which("systemd-run") and _tmux_run(["systemd-run", "--user", "--scope", "--quiet", "--collect", "--"] + create, 20)
        if not scoped and not tmux_has(name) and not _tmux_run(create):
            return None
    return _tmux_base() + ["attach-session", "-t", f"={name}"]

def tmux_kill(name):
    if SESSION_NAME.match(name or "") and tmux_available():
        _tmux_run(_tmux_base() + ["kill-session", "-t", f"={name}"])

class ShellSession:
    """A persistent PTY session that survives browser disconnect and replays scrollback on reattach.
    With tmux installed the shell itself runs in a tmux session, so it also survives the connector
    restarting or updating; this PTY is then just attached to it."""

    def __init__(self, name, cols, rows, argv=None):
        self.name = name
        self.tmux = bool(argv)
        self.alive = True
        self.cols = min(500, max(10, int(cols or 80)))
        self.rows = min(300, max(4, int(rows or 24)))
        self.scrollback = bytearray()
        self._lock = threading.Lock()
        self.attached = None
        me = pwd.getpwuid(os.getuid())
        shell = me.pw_shell if me.pw_shell and os.path.exists(me.pw_shell) else "/bin/bash"
        pid, fd = pty.fork()
        if pid == 0:
            try:
                signal.signal(signal.SIGPIPE, signal.SIG_DFL)
                signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
                os.chdir(me.pw_dir)
                env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor", HOME=me.pw_dir, SHELL=shell, USER=me.pw_name, LANG=os.environ.get("LANG") or "C.UTF-8")
                if argv:
                    os.execvpe(argv[0], argv, env)
                os.execvpe(shell, [shell, "-l"], env)
            except BaseException:  # noqa: BLE001
                pass
            os._exit(127)
        self.pid, self.fd = pid, fd
        flags = fcntl.fcntl(self.fd, fcntl.F_GETFL)
        fcntl.fcntl(self.fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        self._pending = bytearray()
        self._write_cv = threading.Condition()
        self.resize(self.cols, self.rows)
        threading.Thread(target=self._pump, daemon=True).start()
        threading.Thread(target=self._write_loop, daemon=True).start()

    def resize(self, cols, rows):
        try:
            c = min(500, max(10, int(cols or 80)))
            r = min(300, max(4, int(rows or 24)))
            self.cols, self.rows = c, r
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        except (OSError, ValueError, TypeError):
            pass

    def attach(self, channel, cols, rows, resumed):
        with self._lock:
            prev = self.attached
            self.attached = channel
            replay = bytes(self.scrollback)
            cur_cols, cur_rows = self.cols, self.rows
        if prev is not None and prev is not channel:
            prev.closed = True
            prev.conn.send({"op": "closed", "ch": prev.ch, "reason": "Opened elsewhere", "code": 1000})
        channel.conn.send({"op": "attached", "ch": channel.ch, "session": self.name, "resumed": bool(resumed), "cols": cur_cols, "rows": cur_rows})
        if replay:
            channel.out(replay)
        self.resize(cols, rows)

    def detach(self, channel):
        with self._lock:
            if self.attached is channel:
                self.attached = None

    def write(self, data):
        if not data or not self.alive:
            return False
        overflow = False
        with self._write_cv:
            if self.alive:
                if len(self._pending) + len(data) > SHELL_IN_MAX:
                    overflow = True
                else:
                    self._pending += data
                    self._write_cv.notify()
        if overflow:
            self.kill("The terminal stopped reading", end_shell=False)
            return False
        return True

    def _pump(self):
        try:
            while self.alive:
                try:
                    r, _, _ = select.select([self.fd], [], [], 1)
                    if r:
                        data = os.read(self.fd, 65536)
                        if not data:
                            break
                        with self._lock:
                            self.scrollback += data
                            _trim_scrollback(self.scrollback)
                            target = self.attached
                        if target is not None and not target.closed:
                            target.out(data)
                except BlockingIOError:
                    continue
                except OSError:
                    break
            self._finish("Shell ended")
        finally:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self._reap()

    def _write_loop(self):
        while self.alive:
            with self._write_cv:
                if not self._pending and self.alive:
                    self._write_cv.wait(0.2)
                if not self.alive or not self._pending:
                    continue
                data = bytes(self._pending)
            try:
                n = os.write(self.fd, data)
            except BlockingIOError:
                try:
                    select.select([], [self.fd], [], 0.2)
                except (OSError, ValueError):
                    self._finish("Shell ended")
                    return
                continue
            except OSError:
                self._finish("Shell ended")
                return
            if n:
                with self._write_cv:
                    del self._pending[:n]

    def _finish(self, reason):
        with self._lock:
            if not self.alive:
                return
            self.alive = False
            target = self.attached
            self.attached = None
        with self._write_cv:
            self._write_cv.notify_all()
        with _shell_sessions_lock:
            if _shell_sessions.get(self.name) is self:
                _shell_sessions.pop(self.name, None)
        if target is not None and not target.closed:
            target.closed = True
            target.conn.send({"op": "closed", "ch": target.ch, "reason": reason, "code": 1000})

    def _reap(self):
        for _ in range(30):
            try:
                if os.waitpid(self.pid, os.WNOHANG)[0]:
                    return
            except OSError:
                return
            time.sleep(0.1)
        try:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        except OSError:
            pass

    def kill(self, reason="Shell ended", end_shell=True):
        self._finish(reason)
        if self.tmux and end_shell:
            tmux_kill(self.name)
        try:
            os.kill(self.pid, signal.SIGHUP)
        except OSError:
            pass

class WinShellSession:
    """Windows' version of ShellSession: PowerShell in a Windows pseudo console (ConPTY, Windows 10
    1809 and later), so typing, colours and resizing behave like a real terminal. Like ShellSession
    it keeps running when the browser leaves and replays what was on screen when it comes back."""

    def __init__(self, name, cols, rows, argv=None):
        from ctypes import wintypes

        self.name = name
        self.alive = True
        self.tmux = False
        self.fd = -1
        self.pid = 0
        self.cols = min(500, max(10, int(cols or 80)))
        self.rows = min(300, max(4, int(rows or 24)))
        self.scrollback = bytearray()
        self._lock = threading.Lock()
        self.attached = None
        self._pending = bytearray()
        self._write_cv = threading.Condition()
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self._k32 = k32
        if not hasattr(k32, "CreatePseudoConsole"):
            raise RuntimeError("The terminal needs Windows 10 (version 1809) or later.")

        class COORD(ctypes.Structure):
            _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]

        class STARTUPINFOW(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR), ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
                        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD), ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
                        ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD), ("dwFillAttribute", wintypes.DWORD),
                        ("dwFlags", wintypes.DWORD), ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD), ("lpReserved2", ctypes.c_void_p),
                        ("hStdInput", wintypes.HANDLE), ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE)]

        class STARTUPINFOEXW(ctypes.Structure):
            _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", ctypes.c_void_p)]

        class PROCESS_INFORMATION(ctypes.Structure):
            _fields_ = [("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE), ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD)]

        self._COORD = COORD
        k32.CreatePipe.argtypes = [ctypes.POINTER(wintypes.HANDLE), ctypes.POINTER(wintypes.HANDLE), ctypes.c_void_p, wintypes.DWORD]
        k32.CreatePseudoConsole.argtypes = [COORD, wintypes.HANDLE, wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p)]
        k32.CreatePseudoConsole.restype = ctypes.c_long
        k32.ResizePseudoConsole.argtypes = [ctypes.c_void_p, COORD]
        k32.ResizePseudoConsole.restype = ctypes.c_long
        k32.ClosePseudoConsole.argtypes = [ctypes.c_void_p]
        k32.ClosePseudoConsole.restype = None
        k32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.c_size_t)]
        k32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
        k32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
        k32.CreateProcessW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p]
        k32.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
        k32.WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
        k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
        k32.CloseHandle.argtypes = [wintypes.HANDLE]

        in_read, in_write, out_read, out_write = wintypes.HANDLE(), wintypes.HANDLE(), wintypes.HANDLE(), wintypes.HANDLE()
        if not k32.CreatePipe(ctypes.byref(in_read), ctypes.byref(in_write), None, 0) or not k32.CreatePipe(ctypes.byref(out_read), ctypes.byref(out_write), None, 0):
            raise RuntimeError("Couldn’t start a terminal on this computer")
        self._hpc = ctypes.c_void_p()
        hr = k32.CreatePseudoConsole(COORD(self.cols, self.rows), in_read, out_write, 0, ctypes.byref(self._hpc))
        k32.CloseHandle(in_read)
        k32.CloseHandle(out_write)
        if hr != 0:
            k32.CloseHandle(in_write)
            k32.CloseHandle(out_read)
            raise RuntimeError("Couldn’t start a terminal on this computer")
        self._in, self._out = in_write, out_read

        size = ctypes.c_size_t()
        k32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
        attrs = ctypes.create_string_buffer(size.value)
        si = STARTUPINFOEXW()
        si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEXW)
        si.StartupInfo.dwFlags = 0x00000100
        si.lpAttributeList = ctypes.cast(attrs, ctypes.c_void_p)
        pi = PROCESS_INFORMATION()
        try:
            if not k32.InitializeProcThreadAttributeList(attrs, 1, 0, ctypes.byref(size)):
                raise RuntimeError("Couldn’t start a terminal on this computer")
            if not k32.UpdateProcThreadAttribute(attrs, 0, 0x00020016, self._hpc, ctypes.sizeof(ctypes.c_void_p), None, None):
                raise RuntimeError("Couldn’t start a terminal on this computer")
            shell = shutil.which("pwsh.exe") or shutil.which("powershell.exe") or os.environ.get("COMSPEC") or "cmd.exe"
            cmdline = ctypes.create_unicode_buffer(subprocess.list2cmdline([shell, "-NoLogo"] if "powershell" in shell.lower() or "pwsh" in shell.lower() else [shell]))
            if not k32.CreateProcessW(None, cmdline, None, None, False, 0x00080000, None, os.path.expanduser("~"), ctypes.byref(si), ctypes.byref(pi)):
                raise RuntimeError(f"Couldn’t start {os.path.basename(shell)}")
        except Exception:
            self._close_console()
            raise
        finally:
            k32.DeleteProcThreadAttributeList(attrs)
        k32.CloseHandle(pi.hThread)
        self._proc = pi.hProcess
        self.pid = int(pi.dwProcessId)
        threading.Thread(target=self._pump, daemon=True).start()
        threading.Thread(target=self._write_loop, daemon=True).start()
        threading.Thread(target=self._wait, daemon=True).start()

    def _close_console(self):
        hpc, self._hpc = getattr(self, "_hpc", None), None
        if hpc:
            self._k32.ClosePseudoConsole(hpc)

    def resize(self, cols, rows):
        try:
            c = min(500, max(10, int(cols or 80)))
            r = min(300, max(4, int(rows or 24)))
            self.cols, self.rows = c, r
            if self._hpc:
                self._k32.ResizePseudoConsole(self._hpc, self._COORD(c, r))
        except (OSError, ValueError, TypeError):
            pass

    attach = ShellSession.attach
    detach = ShellSession.detach
    _finish = ShellSession._finish

    def write(self, data):
        if not data or not self.alive:
            return False
        overflow = False
        with self._write_cv:
            if self.alive:
                if len(self._pending) + len(data) > SHELL_IN_MAX:
                    overflow = True
                else:
                    self._pending += data
                    self._write_cv.notify()
        if overflow:
            self.kill("The terminal stopped reading")
            return False
        return True

    def _write_loop(self):
        from ctypes import wintypes

        while True:
            with self._write_cv:
                while self.alive and not self._pending:
                    self._write_cv.wait()
                if not self.alive:
                    return
                chunk, self._pending = bytes(self._pending), bytearray()
            done = wintypes.DWORD()
            buf = ctypes.create_string_buffer(chunk, len(chunk))
            if not self._k32.WriteFile(self._in, buf, len(chunk), ctypes.byref(done), None):
                return

    def _pump(self):
        from ctypes import wintypes

        buf = ctypes.create_string_buffer(65536)
        got = wintypes.DWORD()
        try:
            while self.alive:
                if not self._k32.ReadFile(self._out, buf, 65536, ctypes.byref(got), None) or got.value == 0:
                    break
                data = buf.raw[: got.value]
                with self._lock:
                    self.scrollback += data
                    _trim_scrollback(self.scrollback)
                    target = self.attached
                if target is not None and not target.closed:
                    target.out(data)
        finally:
            self._finish("Shell ended")
            self._close_console()
            for h in (self._in, self._out):
                self._k32.CloseHandle(h)

    def _wait(self):
        self._k32.WaitForSingleObject(self._proc, 0xFFFFFFFF)
        self._k32.CloseHandle(self._proc)
        self._proc = None
        self._close_console()

    def kill(self, reason="Shell ended", end_shell=True):
        self._finish(reason)
        with self._write_cv:
            self._write_cv.notify_all()
        proc = self._proc
        if proc:
            self._k32.TerminateProcess(proc, 1)
        self._close_console()

class ShellChannel(Channel):
    """Channel adapter attached to a persistent ShellSession (close detaches without SIGHUP)."""

    def __init__(self, conn, ch, session):
        super().__init__(conn, ch)
        self.session = session

    @property
    def fd(self):
        return self.session.fd

    @property
    def pid(self):
        return self.session.pid

    def resize(self, cols, rows):
        self.session.resize(cols, rows)

    def write(self, data):
        if self.closed:
            return
        if not self.session.write(data):
            self.closed = True

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.session.detach(self)

_shell_sessions = {}
_shell_sessions_lock = threading.Lock()

def open_shell_session(conn, ch, cols, rows, name="main", fresh=False):
    sname = name if isinstance(name, str) and SESSION_NAME.match(name) else "main"
    old = None
    with _shell_sessions_lock:
        existing = _shell_sessions.get(sname)
        if existing is not None and (fresh or not existing.alive):
            old = _shell_sessions.pop(sname, None)
            existing = None
        if existing is None:
            if len(_shell_sessions) >= MAX_SHELL_SESSIONS:
                raise RuntimeError(f"At most {MAX_SHELL_SESSIONS} terminal sessions can run at once")
            if old is not None or fresh:
                tmux_kill(sname)
            kept = tmux_has(sname)
            argv = tmux_attach_argv(sname, cols, rows)
            session = (WinShellSession if IS_WINDOWS else ShellSession)(sname, cols, rows, argv)
            _shell_sessions[sname] = session
            resumed = bool(argv) and kept
        else:
            session = existing
            resumed = True
    if old is not None:
        old.kill("Started a new session", end_shell=False)
    channel = ShellChannel(conn, ch, session)
    session.attach(channel, cols, rows, resumed)
    return channel

def kill_shell_session(name="*"):
    with _shell_sessions_lock:
        if name == "*":
            targets = list(_shell_sessions.values())
            _shell_sessions.clear()
        else:
            s = _shell_sessions.pop(name, None)
            targets = [s] if s is not None else []
    for s in targets:
        s.kill("Shell ended")
    return len(targets)

def _tab_sort_key(name):
    return (name != "main", [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", name)])

def shell_tab_names(memory, tmux_names):
    """Tab names for this computer: main, plus shells whose names are terminal tabs."""
    names = {"main"}
    for raw in list(memory or []) + list(tmux_names or []):
        name = raw if isinstance(raw, str) else ""
        if name == "main" or TAB_NAME.match(name):
            names.add(name)
    return sorted(names, key=_tab_sort_key)

def tmux_session_names():
    """Session names on this connector's tmux server. Empty when tmux isn't there."""
    if not tmux_available():
        return []
    try:
        out = subprocess.run(
            _tmux_base() + ["list-sessions", "-F", "#{session_name}"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=10,
            text=True,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if out.returncode != 0:
        return []
    return [line for line in (out.stdout or "").splitlines() if line]

def terminal_tabs():
    with _shell_sessions_lock:
        memory = list(_shell_sessions)
    return shell_tab_names(memory, tmux_session_names())

def terminal_close_tab(name):
    name = "" if name is None else str(name)
    if name != "main" and not TAB_NAME.match(name):
        raise RuntimeError("That isn’t a terminal tab")
    kill_shell_session(name)
    tmux_kill(name)
    return terminal_tabs()

class Screen(Channel):
    def __init__(self, conn, ch):
        super().__init__(conn, ch)
        vnc_start()
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            self.sock.connect(VNC_SOCK)
        except OSError:
            vnc_release()
            raise
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self):
        while not self.closed:
            try:
                data = self.sock.recv(65536)
            except OSError:
                break
            if not data:
                break
            self.out(data)
        self.ended("The screen sharing ended")

    def write(self, data):
        try:
            self.sock.sendall(data)
        except OSError:
            self.ended("The screen sharing ended")

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass
        vnc_release()

_DES_PC1 = (57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4)
_DES_PC2 = (14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32)
_DES_SHIFTS = (1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1)
_DES_IP = (58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7)
_DES_FP = (40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25)
_DES_E = (32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1)
_DES_P = (16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25)
_DES_S = (
    (14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13),
    (15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9),
    (10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12),
    (7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14),
    (2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3),
    (12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13),
    (4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12),
    (13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11),
)

def _permute(block, table, width):
    out = 0
    for pos in table:
        out = (out << 1) | ((block >> (width - pos)) & 1)
    return out

def des_block(key, block, decrypt=False):
    """Single-block DES (ECB), standard bit order: only for VNC's password scheme, never for secrecy."""
    k = _permute(int.from_bytes(key, "big"), _DES_PC1, 64)
    c, d = k >> 28, k & 0xFFFFFFF
    subkeys = []
    for shift in _DES_SHIFTS:
        c = ((c << shift) | (c >> (28 - shift))) & 0xFFFFFFF
        d = ((d << shift) | (d >> (28 - shift))) & 0xFFFFFFF
        subkeys.append(_permute((c << 28) | d, _DES_PC2, 56))
    if decrypt:
        subkeys.reverse()
    b = _permute(int.from_bytes(block, "big"), _DES_IP, 64)
    left, right = b >> 32, b & 0xFFFFFFFF
    for sk in subkeys:
        x = _permute(right, _DES_E, 32) ^ sk
        f = 0
        for i in range(8):
            six = (x >> (42 - 6 * i)) & 0x3F
            f = (f << 4) | _DES_S[i][(((six & 0x20) >> 4) | (six & 1)) * 16 + ((six >> 1) & 0xF)]
        left, right = right, left ^ _permute(f, _DES_P, 32)
    return _permute((right << 32) | left, _DES_FP, 64).to_bytes(8, "big")

_VNC_STORE_KEY = bytes.fromhex("e84ad660c4721ae0")

def vnc_stored_password(blob):
    """The password from a VNC server's stored (obscured) 8 bytes."""
    if not blob or len(blob) < 8:
        return b""
    return des_block(_VNC_STORE_KEY, bytes(blob[:8]), decrypt=True).split(b"\0", 1)[0]

def vnc_auth_response(password, challenge):
    """VNC authentication: the 16-byte challenge DES-encrypted with the password, each key byte's bits reversed."""
    key = bytes(int(f"{b:08b}"[::-1], 2) for b in (bytes(password)[:8] + b"\0" * 8)[:8])
    return des_block(key, challenge[:8]) + des_block(key, challenge[8:16])

def _recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        part = sock.recv(n - len(buf))
        if not part:
            raise RuntimeError("The screen sharing program closed the connection.")
        buf += part
    return buf

def tightvnc_settings(read_reg=None):
    """TightVNC's port and password on this PC, or None when it isn't installed."""
    if read_reg is None:
        def read_reg(name):
            import winreg

            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\TightVNC\Server") as k:
                return winreg.QueryValueEx(k, name)[0] if name else True
    try:
        read_reg(None)
    except OSError:
        return None

    def value(name, default):
        try:
            return read_reg(name)
        except OSError:
            return default

    port = value("RfbPort", 5900)
    return {"port": int(port) if str(port).isdigit() else 5900, "password": vnc_stored_password(value("Password", b"")), "auth": bool(value("UseVncAuthentication", 1))}

TIGHTVNC_WORDS = {
    "who": "TightVNC",
    "no_kind": "TightVNC asked for a kind of sign-in the connector doesn’t know.",
    "no_password": "TightVNC wants a password the connector can’t find. Run the connector’s installer again.",
    "wrong_password": "TightVNC didn’t accept the connector’s password. Run the connector’s installer again.",
}

def vnc_sign_in(sock, password, words=None):
    """Do the VNC handshake with the screen sharing program, signing in with its password."""
    w = words or TIGHTVNC_WORDS
    version = _recv_exact(sock, 12)
    if not version.startswith(b"RFB "):
        raise RuntimeError("The screen sharing program didn’t answer like a VNC server.")
    minor = int(version[8:11] or b"0")
    if minor >= 7:
        sock.sendall(b"RFB 003.008\n")
        n = _recv_exact(sock, 1)[0]
        if n == 0:
            reason = _recv_exact(sock, struct.unpack(">I", _recv_exact(sock, 4))[0])
            raise RuntimeError(f"{w['who']} refused the connection: {reason.decode('utf-8', 'replace')[:160]}")
        types = _recv_exact(sock, n)
        kind = 2 if 2 in types else 1 if 1 in types else None
        if kind is None:
            raise RuntimeError(w["no_kind"])
        sock.sendall(bytes([kind]))
    else:
        sock.sendall(b"RFB 003.003\n")
        kind = struct.unpack(">I", _recv_exact(sock, 4))[0]
        if kind not in (1, 2):
            raise RuntimeError(f"{w['who']} refused the connection.")
    if kind == 2:
        if not password:
            raise RuntimeError(w["no_password"])
        sock.sendall(vnc_auth_response(password, _recv_exact(sock, 16)))
    if kind == 2 or minor >= 8:
        if struct.unpack(">I", _recv_exact(sock, 4))[0] != 0:
            raise RuntimeError(w["wrong_password"])

# A Mac's desktop is Apple's Screen Sharing, signed in to on this Mac with the VNC password the installer
# made (kept in mac-screen-password, 0600). macOS lets only the person turn Screen Sharing on.
MAC_SCREEN_PASSWORD = os.path.join(DATA_DIR, "mac-screen-password")
MAC_SCREEN_PORT = 5900
# These reach the web as a status line (200 characters) and as a closed session's reason (123 bytes), so each
# stays under 120 bytes. The install command shows the full steps and the password.
MAC_SCREEN_SETUP = "Run the connector’s install command again for the steps."
MAC_SCREEN_WORDS = {
    "who": "Screen Sharing",
    "no_kind": "Screen Sharing needs its VNC password option on. Run the install command again for the steps.",
    "no_password": "Desktop isn’t set up on this Mac. Run the install command again with Desktop chosen.",
    "wrong_password": "Screen Sharing refused the connector’s password. Run the install command again to see it.",
}

def mac_screen_settings(path=None):
    """The port and password for Screen Sharing on this Mac, or None when Desktop wasn't set up."""
    try:
        with open(path or MAC_SCREEN_PASSWORD, "rb") as f:
            pw = f.read().strip()
    except OSError:
        return None
    if not pw:
        return None
    return {"port": MAC_SCREEN_PORT, "password": pw[:8], "auth": True}

_mac_screen_seen = [0.0, None]

def mac_screen_status_paced(now=None, status=None):
    """mac_screen_status, at most once a minute while it works and every check while it doesn't, so
    turning Screen Sharing on shows up quickly and a working one isn't knocked on every 10 seconds."""
    now = time.monotonic() if now is None else now
    at, last = _mac_screen_seen
    # Working: once a minute. Not working: again after 10 seconds, so two checks in one hello cost one probe.
    if last is not None and now - at < (60 if last[0] else 10):
        return last
    result = (status or mac_screen_status)()
    _mac_screen_seen[0], _mac_screen_seen[1] = now, result
    return result

def mac_screen_status(settings=None, connect=None):
    """Whether Screen Sharing on this Mac is on and takes a VNC password: (ok, why). It only reads the
    greeting and the kinds of sign-in offered, and never signs in, so nothing shows on the Mac."""
    cfg = mac_screen_settings() if settings is None else settings
    if not cfg:
        return False, MAC_SCREEN_WORDS["no_password"]
    try:
        sock = connect(cfg["port"]) if connect else socket.create_connection(("127.0.0.1", cfg["port"]), timeout=2)
    except OSError:
        return False, "Screen Sharing is off on this Mac. " + MAC_SCREEN_SETUP
    try:
        sock.settimeout(3)
        version = _recv_exact(sock, 12)
        if not version.startswith(b"RFB "):
            return False, "Something else answers on port 5900, where Screen Sharing should be."
        sock.sendall(b"RFB 003.008\n")
        n = _recv_exact(sock, 1)[0]
        types = _recv_exact(sock, n) if n else b""
        if n == 0:
            reason = _recv_exact(sock, struct.unpack(">I", _recv_exact(sock, 4))[0]).decode("utf-8", "replace")
            return False, f"Screen Sharing refused: {reason[:80]}"
        if 2 not in types:
            return False, MAC_SCREEN_WORDS["no_kind"]
        return True, ""
    except (OSError, RuntimeError, ValueError):
        return False, "Screen Sharing didn’t answer. Turn it off and on in System Settings › General › Sharing."
    finally:
        try:
            sock.close()
        except OSError:
            pass

class WinScreen(Channel):
    """The Windows screen: TightVNC on this PC, signed in to here. The viewer gets its own handshake
    with no password (its version, "no sign-in needed", OK), then everything is passed through."""

    @staticmethod
    def settings():
        return tightvnc_settings()

    words = TIGHTVNC_WORDS
    not_running = "TightVNC isn’t running on this computer. Start the “TightVNC Server” service, or restart the computer."

    def __init__(self, conn, ch, settings=None, connect=None):
        super().__init__(conn, ch)
        cfg = settings if settings is not None else self.settings()
        if not cfg:
            raise RuntimeError(desktop_kind()["why"] or self.words["no_password"])
        try:
            self.sock = connect(cfg["port"]) if connect else socket.create_connection(("127.0.0.1", cfg["port"]), timeout=5)
        except OSError:
            raise RuntimeError(self.not_running) from None
        try:
            self.sock.settimeout(10)
            vnc_sign_in(self.sock, cfg["password"] if cfg.get("auth", True) else b"", self.words)
            self.sock.settimeout(None)
        except (OSError, RuntimeError, ValueError) as e:
            self.sock.close()
            raise RuntimeError(str(e) if isinstance(e, RuntimeError) else f"{self.words['who']} didn’t finish signing in.") from None
        self._viewer = bytearray()
        self._stage = "version"
        self.out(b"RFB 003.008\n")
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self):
        while not self.closed:
            try:
                data = self.sock.recv(65536)
            except OSError:
                break
            if not data:
                break
            self.out(data)
        self.ended("The screen sharing ended")

    def write(self, data):
        if self._stage != "open":
            self._viewer += data
            if self._stage == "version" and len(self._viewer) >= 12:
                del self._viewer[:12]
                self._stage = "security"
                self.out(b"\x01\x01")
            if self._stage == "security" and len(self._viewer) >= 1:
                del self._viewer[:1]
                self._stage = "open"
                self.out(b"\x00\x00\x00\x00")
            if self._stage != "open" or not self._viewer:
                return
            data, self._viewer = bytes(self._viewer), bytearray()
        try:
            self.sock.sendall(data)
        except OSError:
            self.ended("The screen sharing ended")

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass

RFB_TILE = 64
ENC_RAW = 0
ENC_ZRLE = 16
ENC_TIGHT = 7
ENC_DESKTOP_SIZE = -223
# A changed area at least this big goes as a JPEG when the viewer takes them (Tight, with a quality
# level). Smaller ones (a typed letter, a blinking cursor) stay exact.
JPEG_MIN_AREA = 64 * 64 * 2
# Once the screen has been still this long, what went as a JPEG is sent again exactly, so text is sharp.
REFINE_AFTER = 0.3
TIGHT_MAX_LENGTH = (1 << 22) - 1
SCREEN_MIN_GAP = 0.08
SCREEN_CHUNK = 1 << 20
# One picture update stops once it holds this much; the rest goes when the viewer asks again, which
# it does only after taking this one. So a busy screen (a photo, a video) never runs far ahead of a
# slow viewer, and the server never has to drop it for falling behind (it does past 1 MB waiting).
SCREEN_UPDATE_BUDGET = 256 * 1024
# The widest rectangle, in squares, so one rectangle can't overshoot that budget by much.
SCREEN_RECT_TILES = 16

def _cpixels(src, red_first):
    """BGRx pixels as ZRLE's three-byte pixels, in the order the viewer asked for."""
    out = bytearray(len(src) // 4 * 3)
    if red_first:
        out[0::3] = src[2::4]
        out[2::3] = src[0::4]
    else:
        out[0::3] = src[0::4]
        out[2::3] = src[2::4]
    out[1::3] = src[1::4]
    return out

def _pixels32(src, red_first):
    """BGRx pixels as the viewer's 32-bit pixels."""
    if not red_first:
        return bytes(src)
    out = bytearray(src)
    out[0::4] = src[2::4]
    out[2::4] = src[0::4]
    return bytes(out)

def _rect_bytes(frame, stride, x, y, w, h):
    start = y * stride + x * 4
    if w * 4 == stride:
        return frame[start:start + h * stride]
    return b"".join(frame[start + r * stride:start + r * stride + w * 4] for r in range(h))

def changed_tiles(prev, cur, width, height):
    """The 64-pixel squares that differ, as rectangles, joined along each row of squares."""
    stride = width * 4
    rects = []
    for ty in range(0, height, RFB_TILE):
        th = min(RFB_TILE, height - ty)
        band = slice(ty * stride, (ty + th) * stride)
        if prev is not None and prev[band] == cur[band]:
            continue
        run = None
        for tx in range(0, width, RFB_TILE):
            tw = min(RFB_TILE, width - tx)
            same = prev is not None and all(
                prev[(ty + r) * stride + tx * 4:(ty + r) * stride + (tx + tw) * 4] == cur[(ty + r) * stride + tx * 4:(ty + r) * stride + (tx + tw) * 4]
                for r in range(th)
            )
            if same:
                if run:
                    rects.append(run)
                    run = None
            elif run:
                run = (run[0], ty, run[2] + tw, th)
            else:
                run = (tx, ty, tw, th)
        if run:
            rects.append(run)
    return rects

def tight_length(n):
    """Tight's compact length: 7 bits a byte, low first, at most 3 bytes."""
    if not 0 <= n <= TIGHT_MAX_LENGTH:
        raise ValueError("too long for Tight")
    out = bytearray([n & 0x7F])
    if n > 0x7F:
        out[0] |= 0x80
        out.append((n >> 7) & 0x7F)
        if n > 0x3FFF:
            out[1] |= 0x80
            out.append((n >> 14) & 0xFF)
    return bytes(out)

def tight_jpeg_rect(x, y, w, h, data):
    """One Tight rectangle holding a JPEG (compression control 0x90)."""
    return struct.pack(">HHHHi", x, y, w, h, ENC_TIGHT) + b"\x90" + tight_length(len(data)) + data

def tile_rects(tiles, width, height):
    """The squares, by their corners, as rectangles joined along each row, top to bottom, at most
    SCREEN_RECT_TILES wide."""
    rects = []
    for (tx, ty) in sorted(tiles, key=lambda t: (t[1], t[0])):
        if tx >= width or ty >= height:
            continue
        tw, th = min(RFB_TILE, width - tx), min(RFB_TILE, height - ty)
        last = rects[-1] if rects else None
        if last and last[1] == ty and last[0] + last[2] == tx and last[2] < SCREEN_RECT_TILES * RFB_TILE:
            rects[-1] = (last[0], ty, last[2] + tw, th)
        else:
            rects.append((tx, ty, tw, th))
    return rects

def tile_set(rect):
    """The 64-pixel squares a rectangle from changed_tiles covers, by their corners."""
    x, y, w, h = rect
    return {(tx, ty) for ty in range(y, y + h, RFB_TILE) for tx in range(x, x + w, RFB_TILE)}

def zrle_rect(z, frame, stride, x, y, w, h, red_first):
    """One ZRLE rectangle: its 64×64 tiles, each one colour or raw, through the session's zlib stream."""
    tiles = []
    for ty in range(y, y + h, RFB_TILE):
        th = min(RFB_TILE, y + h - ty)
        for tx in range(x, x + w, RFB_TILE):
            tw = min(RFB_TILE, x + w - tx)
            px = _rect_bytes(frame, stride, tx, ty, tw, th)
            if px == px[:4] * (tw * th):
                tiles.append(b"\x01" + bytes(_cpixels(px[:4], red_first)))
            else:
                tiles.append(b"\x00" + bytes(_cpixels(px, red_first)))
    data = z.compress(b"".join(tiles)) + z.flush(zlib.Z_SYNC_FLUSH)
    return struct.pack(">HHHHi", x, y, w, h, ENC_ZRLE) + struct.pack(">I", len(data)) + data

class RfbScreen:
    """A VNC server for a picture this process takes itself. Platform-free: `grab()` gives
    (width, height, BGRx bytes) or None, `pointer(mask, x, y)` and `key(down, keysym)` act on it.

    `feed(data)` takes what the viewer sends. `send(bytes)` sends to it. A thread sends pictures
    when the viewer has asked for one and something changed, so typing never waits for a picture.
    """

    def __init__(self, send, grab, pointer=None, key=None, name=b"Windows", min_gap=SCREEN_MIN_GAP, clock=time.monotonic, jpeg=None, refine_after=REFINE_AFTER):
        self.send, self.grab, self.pointer, self.key = send, grab, pointer, key
        # jpeg(frame, x, y, w, h, quality 0-9) gives JPEG bytes or None. Without it every picture is exact.
        self.jpeg, self.refine_after = jpeg, refine_after
        self.quality = None
        # The 64-pixel squares last sent as a JPEG, and when. Each goes again exactly once it has been
        # still for refine_after, even while other parts of the screen keep changing.
        self.lossy = {}
        # Squares the viewer still has old pixels for: left out of an update that was full. They go first next time.
        self.owed = set()
        self.thread = None
        self.name = name if isinstance(name, bytes) and 0 < len(name) <= 32 else b"desktop"
        self.min_gap, self.clock = min_gap, clock
        self.buf = bytearray()
        self.stage = "version"
        self.red_first = False
        self.encodings = set()
        self.wanted = threading.Event()
        self.full = True
        self.closed = False
        self.prev = None
        self.size = None
        self.z = zlib.compressobj(6)
        self.lock = threading.Lock()
        self.input_failed = set()
        first = grab()
        if not first:
            raise RuntimeError("This computer’s screen couldn’t be copied.")
        self.size = (first[0], first[1])
        self.first = first

    def start(self):
        """Say hello to the viewer and start sending pictures. Only once the connector has this
        channel in its list: the viewer answers at once, and an answer to an unlisted channel is lost."""
        self.send(b"RFB 003.008\n")
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def _act(self, what, fn, *args):
        """Move the mouse or press a key. One that fails is skipped (and noted once), not the end
        of the picture: a click Windows refuses shouldn't close the desktop."""
        try:
            fn(*args)
        except Exception as e:  # noqa: BLE001
            if what not in self.input_failed:
                self.input_failed.add(what)
                log("screen: the %s didn’t go through:" % what, repr(e)[:200])

    def feed(self, data):
        self.buf += data
        while not self.closed and self._one():
            pass

    def _take(self, n):
        if len(self.buf) < n:
            return None
        part = bytes(self.buf[:n])
        del self.buf[:n]
        return part

    def _one(self):
        b = self.buf
        if self.stage == "version":
            if len(b) < 12:
                return False
            if not bytes(b[:4]) == b"RFB ":
                raise RuntimeError("The viewer didn’t speak VNC")
            del b[:12]
            self.send(b"\x01\x01")
            self.stage = "security"
            return True
        if self.stage == "security":
            if len(b) < 1:
                return False
            del b[:1]
            self.send(struct.pack(">I", 0))
            self.stage = "init"
            return True
        if self.stage == "init":
            if len(b) < 1:
                return False
            del b[:1]
            w, h = self.size
            self.send(struct.pack(">HH", w, h) + _rfb_pixel_format() + struct.pack(">I", len(self.name)) + self.name)
            self.stage = "open"
            return True
        if not b:
            return False
        kind = b[0]
        need = {0: 20, 2: 4, 3: 10, 4: 8, 5: 6, 6: 8}.get(kind)
        if need is None:
            raise RuntimeError("The viewer sent something this screen doesn’t use")
        if len(b) < need:
            return False
        if kind == 2:
            count = struct.unpack(">H", bytes(b[2:4]))[0]
            if len(b) < 4 + 4 * count:
                return False
            body = self._take(4 + 4 * count)
            encodings = set(struct.unpack(">%di" % count, body[4:])) if count else set()
            levels = [e + 32 for e in encodings if -32 <= e <= -23]
            with self.lock:
                self.encodings = encodings
                self.quality = max(levels) if levels else None
            return True
        if kind == 6:
            length = struct.unpack(">I", bytes(b[4:8]))[0]
            if length > (1 << 20):
                raise RuntimeError("The viewer sent too much clipboard text")
            if len(b) < 8 + length:
                return False
            self._take(8 + length)
            return True
        body = self._take(need)
        if kind == 0:
            bpp, depth, big, true_colour, rmax, gmax, bmax, rshift, gshift, bshift = struct.unpack(">BBBBHHHBBB", body[4:17])
            if bpp != 32 or not true_colour or big or (rmax, gmax, bmax) != (255, 255, 255) or gshift != 8 or {rshift, bshift} != {0, 16}:
                raise RuntimeError("The viewer asked for colours this screen doesn’t send")
            with self.lock:
                self.red_first = rshift == 0
                self.full = True
        elif kind == 3:
            if not body[1]:
                with self.lock:
                    self.full = True
            self.wanted.set()
        elif kind == 4:
            if self.key:
                self._act("keyboard", self.key, bool(body[1]), struct.unpack(">I", body[4:8])[0])
        elif kind == 5:
            if self.pointer:
                x, y = struct.unpack(">HH", body[2:6])
                self._act("mouse", self.pointer, body[1], x, y)
        return True

    def run(self):
        last = 0.0
        frame = self.first
        self.first = None
        while not self.closed:
            if not self.wanted.wait(1.0) or self.closed:
                continue
            gap = self.min_gap - (self.clock() - last)
            if gap > 0:
                time.sleep(gap)
            if frame is None:
                try:
                    frame = self.grab()
                except Exception as e:  # noqa: BLE001 - a picture that fails is skipped, the last one stays
                    if "grab" not in self.input_failed:
                        self.input_failed.add("grab")
                        log("screen: a picture failed:", repr(e)[:200])
                    frame = None
            last = self.clock()
            if not frame:
                continue
            try:
                sent = self.update(frame)
            except Exception as e:  # noqa: BLE001 - the viewer went away mid-send
                log("screen: sending stopped:", repr(e)[:200])
                break
            frame = None
            if not sent:
                time.sleep(self.min_gap)

    def update(self, frame):
        """Send the parts of `frame` that changed. False when nothing did (the viewer keeps waiting)."""
        w, h, px = frame
        with self.lock:
            red_first, full = self.red_first, self.full
        head = []
        if (w, h) != self.size:
            if ENC_DESKTOP_SIZE not in self.encodings:
                return False
            self.size = (w, h)
            self.prev = None
            full = True
            head.append(struct.pack(">HHHHi", 0, 0, w, h, ENC_DESKTOP_SIZE))
        changed = set()
        for r in changed_tiles(None if full else self.prev, px, w, h):
            changed |= tile_set(r)
        with self.lock:
            encodings, quality = set(self.encodings), self.quality
        if full:
            self.lossy = {}
            self.owed = set()
        now = self.clock()
        # What the viewer still owes from last time goes first, so a part that keeps changing can't
        # starve the rest; then what changed since.
        owed = self.owed - {t for t in self.owed if t[0] >= w or t[1] >= h}
        rects = tile_rects(owed, w, h) + tile_rects(changed - owed, w, h)
        changed |= owed
        # JPEG squares that have been still long enough go again exactly, joined along each row.
        stale = {t for t, at in self.lossy.items() if t not in changed and now - at >= self.refine_after}
        for t in stale:
            self.lossy.pop(t, None)
        exact_again = tile_rects(stale, w, h)
        if not rects and not head and not exact_again:
            return False
        with self.lock:
            self.full = False
        self.wanted.clear()
        stride = w * 4
        lossy_ok = self.jpeg is not None and ENC_TIGHT in encodings and quality is not None
        body = []
        size = 0
        self.owed = set()
        for (x, y, rw, rh) in rects + exact_again:
            if body and size >= SCREEN_UPDATE_BUDGET:
                # Full: the rest goes on the viewer's next request, from the picture as it is then.
                # A changed square is owed; a sharp copy of a JPEG square waits as still-stale.
                for t in tile_set((x, y, rw, rh)):
                    if t in changed:
                        self.owed.add(t)
                    else:
                        self.lossy[t] = now - self.refine_after
                continue
            if lossy_ok and rw * rh >= JPEG_MIN_AREA and (x, y) in changed:
                try:
                    data = self.jpeg(frame, x, y, rw, rh, quality)
                except Exception as e:  # noqa: BLE001 - a JPEG that fails goes exact instead
                    if "jpeg" not in self.input_failed:
                        self.input_failed.add("jpeg")
                        log("screen: a JPEG failed:", repr(e)[:200])
                    data = None
                if data and len(data) <= TIGHT_MAX_LENGTH:
                    body.append(tight_jpeg_rect(x, y, rw, rh, data))
                    size += len(body[-1])
                    for t in tile_set((x, y, rw, rh)):
                        self.lossy[t] = now
                    continue
            for t in tile_set((x, y, rw, rh)):
                self.lossy.pop(t, None)
            if ENC_ZRLE in encodings:
                body.append(zrle_rect(self.z, px, stride, x, y, rw, rh, red_first))
            else:
                body.append(struct.pack(">HHHHi", x, y, rw, rh, ENC_RAW) + _pixels32(_rect_bytes(px, stride, x, y, rw, rh), red_first))
            size += len(body[-1])
        self.send(struct.pack(">BxH", 0, len(head) + len(body)) + b"".join(head) + b"".join(body))
        self.prev = px
        return True

    def close(self):
        self.closed = True
        self.wanted.set()

_KEYSYM_VK = {
    0xFF08: 0x08, 0xFF09: 0x09, 0xFF0D: 0x0D, 0xFF1B: 0x1B, 0xFFFF: 0x2E, 0xFF63: 0x2D,
    0xFF50: 0x24, 0xFF57: 0x23, 0xFF55: 0x21, 0xFF56: 0x22,
    0xFF51: 0x25, 0xFF52: 0x26, 0xFF53: 0x27, 0xFF54: 0x28,
    0xFFE1: 0xA0, 0xFFE2: 0xA1, 0xFFE3: 0xA2, 0xFFE4: 0xA3, 0xFFE9: 0xA4, 0xFFEA: 0xA5,
    0xFFE7: 0x5B, 0xFFE8: 0x5C, 0xFFEB: 0x5B, 0xFFEC: 0x5C, 0xFFE5: 0x14, 0xFF67: 0x5D,
    0xFF61: 0x2C, 0xFF13: 0x13, 0xFF14: 0x91, 0xFF7F: 0x90, 0xFF8D: 0x0D,
    0xFFAA: 0x6A, 0xFFAB: 0x6B, 0xFFAD: 0x6D, 0xFFAE: 0x6E, 0xFFAF: 0x6F,
    0x0020: 0x20,
}
_KEYSYM_VK.update({0xFFBE + i: 0x70 + i for i in range(12)})
_KEYSYM_VK.update({0xFFB0 + i: 0x60 + i for i in range(10)})
_EXTENDED_VK = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0xA3, 0xA5, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0x2C}
_MODIFIER_VK = {0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C}

def keysym_char(keysym):
    """The character a keysym types, or None for a key that isn't one."""
    if 0x20 <= keysym <= 0x7E or 0xA0 <= keysym <= 0xFF:
        return chr(keysym)
    if 0x01000100 <= keysym <= 0x0110FFFF:
        return chr(keysym - 0x01000000)
    return None

def plan_key(down, keysym, held):
    """What to press for one key from the viewer: ("vk", vk, extended) or ("char", text), or None.

    `held` is the set of modifier keys down now; it is updated. With Ctrl, Alt or the Windows key
    held a letter goes as its key, so shortcuts like Ctrl+C work; on its own it goes as the character.
    """
    vk = _KEYSYM_VK.get(keysym)
    if vk is not None:
        if vk in _MODIFIER_VK:
            (held.add if down else held.discard)(vk)
        return ("vk", vk, vk in _EXTENDED_VK or keysym == 0xFF8D)
    ch = keysym_char(keysym)
    if ch is None:
        return None
    if held:
        return ("shortcut", ch)
    return ("char", ch)

class _WinInput:
    """The mouse and keyboard, through SendInput, as the person signed in to this PC."""

    def __init__(self, origin):
        from ctypes import wintypes as wt

        self.wt = wt
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        ulong_ptr = ctypes.c_size_t

        class MOUSEINPUT(ctypes.Structure):
            _fields_ = [("dx", wt.LONG), ("dy", wt.LONG), ("mouseData", wt.DWORD), ("dwFlags", wt.DWORD), ("time", wt.DWORD), ("dwExtraInfo", ulong_ptr)]

        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [("wVk", wt.WORD), ("wScan", wt.WORD), ("dwFlags", wt.DWORD), ("time", wt.DWORD), ("dwExtraInfo", ulong_ptr)]

        class HARDWAREINPUT(ctypes.Structure):
            _fields_ = [("uMsg", wt.DWORD), ("wParamL", wt.WORD), ("wParamH", wt.WORD)]

        class _U(ctypes.Union):
            _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]

        class INPUT(ctypes.Structure):
            _anonymous_ = ("u",)
            _fields_ = [("type", wt.DWORD), ("u", _U)]

        self.MOUSEINPUT, self.KEYBDINPUT, self.INPUT = MOUSEINPUT, KEYBDINPUT, INPUT
        self.user32.SendInput.argtypes = (wt.UINT, ctypes.POINTER(INPUT), ctypes.c_int)
        self.user32.SendInput.restype = wt.UINT
        self.user32.MapVirtualKeyW.argtypes = (wt.UINT, wt.UINT)
        self.user32.MapVirtualKeyW.restype = wt.UINT
        self.user32.VkKeyScanW.argtypes = (wt.WCHAR,)
        self.user32.VkKeyScanW.restype = ctypes.c_short
        self.origin = origin
        self.buttons = 0
        self.held = set()
        self.pressed = {}

    def _send(self, items):
        if not items:
            return
        arr = (self.INPUT * len(items))(*items)
        self.user32.SendInput(len(items), arr, ctypes.sizeof(self.INPUT))

    def _mouse(self, flags, dx=0, dy=0, data=0):
        return self.INPUT(type=0, mi=self.MOUSEINPUT(dx, dy, data & 0xFFFFFFFF, flags, 0, 0))

    def _kb(self, vk=0, scan=0, flags=0):
        return self.INPUT(type=1, ki=self.KEYBDINPUT(vk, scan, flags, 0, 0))

    def pointer(self, mask, x, y):
        ox, oy, w, h = self.origin
        ax = int((x * 65535) / max(1, w - 1))
        ay = int((y * 65535) / max(1, h - 1))
        items = [self._mouse(0x0001 | 0x8000 | 0x4000, ax, ay)]
        for bit, down, up in ((1, 0x0002, 0x0004), (2, 0x0020, 0x0040), (4, 0x0008, 0x0010)):
            if mask & bit and not self.buttons & bit:
                items.append(self._mouse(down))
            elif self.buttons & bit and not mask & bit:
                items.append(self._mouse(up))
        for bit, flag, amount in ((8, 0x0800, 120), (16, 0x0800, -120), (32, 0x1000, -120), (64, 0x1000, 120)):
            if mask & bit and not self.buttons & bit:
                items.append(self._mouse(flag, data=amount))
        self.buttons = mask
        self._send(items)

    def key(self, down, keysym):
        plan = plan_key(down, keysym, self.held)
        if plan is None:
            return
        if down:
            self.pressed[keysym] = plan
        else:
            plan = self.pressed.pop(keysym, plan)
        up = 0 if down else 0x0002
        if plan[0] == "vk":
            vk, extended = plan[1], plan[2]
            scan = self.user32.MapVirtualKeyW(vk, 0)
            self._send([self._kb(vk, scan, up | (0x0001 if extended else 0))])
            return
        ch = plan[1]
        if plan[0] == "shortcut" and len(ch) == 1:
            found = self.user32.VkKeyScanW(ch)
            if found != -1 and (found & 0xFF) != 0xFF:
                vk = found & 0xFF
                self._send([self._kb(vk, self.user32.MapVirtualKeyW(vk, 0), up)])
                return
        units = ch.encode("utf-16-le")
        self._send([self._kb(0, struct.unpack("<H", units[i:i + 2])[0], 0x0004 | up) for i in range(0, len(units), 2)])

class _WinGrab:
    """Copies everything on every screen, with the mouse pointer drawn in, as BGRx rows."""

    def __init__(self):
        from ctypes import wintypes as wt

        u = self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        g = self.gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
        try:
            u.SetProcessDpiAwarenessContext.argtypes = (ctypes.c_void_p,)
            if not u.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
                raise OSError
        except (AttributeError, OSError):
            try:
                ctypes.WinDLL("shcore").SetProcessDpiAwareness(2)
            except (AttributeError, OSError):
                try:
                    u.SetProcessDPIAware()
                except (AttributeError, OSError):
                    pass
        h = ctypes.c_void_p
        u.GetDC.argtypes, u.GetDC.restype = (h,), h
        u.ReleaseDC.argtypes = (h, h)
        u.GetSystemMetrics.argtypes, u.GetSystemMetrics.restype = (ctypes.c_int,), ctypes.c_int
        g.CreateCompatibleDC.argtypes, g.CreateCompatibleDC.restype = (h,), h
        g.CreateDIBSection.argtypes = (h, ctypes.c_void_p, wt.UINT, ctypes.POINTER(ctypes.c_void_p), h, wt.DWORD)
        g.CreateDIBSection.restype = h
        g.SelectObject.argtypes, g.SelectObject.restype = (h, h), h
        g.BitBlt.argtypes = (h, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, h, ctypes.c_int, ctypes.c_int, wt.DWORD)
        g.DeleteObject.argtypes = (h,)
        g.DeleteDC.argtypes = (h,)

        class CURSORINFO(ctypes.Structure):
            _fields_ = [("cbSize", wt.DWORD), ("flags", wt.DWORD), ("hCursor", h), ("ptScreenPos", wt.POINT)]

        class ICONINFO(ctypes.Structure):
            _fields_ = [("fIcon", wt.BOOL), ("xHotspot", wt.DWORD), ("yHotspot", wt.DWORD), ("hbmMask", h), ("hbmColor", h)]

        self.CURSORINFO, self.ICONINFO = CURSORINFO, ICONINFO
        u.GetCursorInfo.argtypes = (ctypes.POINTER(CURSORINFO),)
        u.GetIconInfo.argtypes = (h, ctypes.POINTER(ICONINFO))
        u.DrawIconEx.argtypes = (h, ctypes.c_int, ctypes.c_int, h, ctypes.c_int, ctypes.c_int, wt.UINT, h, wt.UINT)
        self.mem = None
        self.bmp = None
        self.bits = None
        self.size = None
        self.origin = self._origin()

    def _origin(self):
        m = self.user32.GetSystemMetrics
        return (m(76), m(77), max(1, m(78)), max(1, m(79)))

    def _surface(self, w, h):
        self._free()
        screen = self.user32.GetDC(None)
        try:
            self.mem = self.gdi32.CreateCompatibleDC(screen)
            header = struct.pack("<IiiHHIIiiII", 40, w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
            info = ctypes.create_string_buffer(header + b"\x00" * 4)
            bits = ctypes.c_void_p()
            self.bmp = self.gdi32.CreateDIBSection(screen, info, 0, ctypes.byref(bits), None, 0)
            if not self.bmp or not bits.value:
                raise RuntimeError("This computer’s screen couldn’t be copied.")
            self.gdi32.SelectObject(self.mem, self.bmp)
            self.bits = bits.value
            self.size = (w, h)
        finally:
            self.user32.ReleaseDC(None, screen)

    def _free(self):
        if self.mem:
            self.gdi32.DeleteDC(self.mem)
        if self.bmp:
            self.gdi32.DeleteObject(self.bmp)
        self.mem = self.bmp = self.bits = None

    def _cursor(self, ox, oy):
        info = self.CURSORINFO()
        info.cbSize = ctypes.sizeof(info)
        if not self.user32.GetCursorInfo(ctypes.byref(info)) or not info.flags & 1 or not info.hCursor:
            return
        icon = self.ICONINFO()
        if not self.user32.GetIconInfo(info.hCursor, ctypes.byref(icon)):
            return
        try:
            self.user32.DrawIconEx(self.mem, info.ptScreenPos.x - ox - icon.xHotspot, info.ptScreenPos.y - oy - icon.yHotspot, info.hCursor, 0, 0, 0, None, 3)
        finally:
            for bm in (icon.hbmMask, icon.hbmColor):
                if bm:
                    self.gdi32.DeleteObject(bm)

    def grab(self):
        ox, oy, w, h = self.origin = self._origin()
        if self.size != (w, h):
            self._surface(w, h)
        screen = self.user32.GetDC(None)
        try:
            if not self.gdi32.BitBlt(self.mem, 0, 0, w, h, screen, ox, oy, 0x00CC0020 | 0x40000000):
                return None
        finally:
            self.user32.ReleaseDC(None, screen)
        self._cursor(ox, oy)
        return (w, h, ctypes.string_at(self.bits, w * h * 4))

    def close(self):
        self._free()

def windows_screen_ready():
    """Whether this PC can share its screen without TightVNC (a desktop this process can copy)."""
    if not IS_WINDOWS:
        return False
    try:
        user32 = ctypes.WinDLL("user32")
        return user32.GetSystemMetrics(78) > 0 and user32.GetSystemMetrics(79) > 0
    except (AttributeError, OSError):
        return False

class WinBuiltinScreen(Channel):
    """The Windows screen without TightVNC: RfbScreen with GDI pictures and SendInput."""

    def __init__(self, conn, ch, grab=None, inputs=None):
        super().__init__(conn, ch)
        self.grabber = grab or _WinGrab()
        self.inputs = inputs or _WinInput(self.grabber.origin)
        if hasattr(self.inputs, "origin"):
            original = self.grabber.grab

            def grab_and_track():
                frame = original()
                self.inputs.origin = self.grabber.origin
                return frame

            grab_fn = grab_and_track
        else:
            grab_fn = self.grabber.grab
        self.screen = RfbScreen(self.send_pieces, grab_fn, pointer=self.inputs.pointer, key=self.inputs.key, name=b"Windows")

    def send_pieces(self, data):
        for i in range(0, len(data), SCREEN_CHUNK):
            if self.closed:
                return
            self.out(data[i:i + SCREEN_CHUNK])

    def begin(self):
        """Called once this channel is in the connector's list (see Connection._open_vnc)."""
        self.screen.start()

    def write(self, data):
        if self.closed:
            return
        try:
            self.screen.feed(data)
        except Exception as e:  # noqa: BLE001 - this desktop ends, saying why; the connector stays
            log("screen:", repr(e)[:200])
            self.ended(str(e)[:200] or "The screen sharing ended")

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.screen.close()
        try:
            self.grabber.close()
        except Exception:  # noqa: BLE001
            pass

def open_windows_screen(conn, ch, settings=None, builtin=None):
    """TightVNC when it's on this PC and answers (it also shows the lock screen and administrator
    prompts); otherwise the connector's own screen sharing."""
    try:
        cfg = settings if settings is not None else tightvnc_settings()
    except Exception:  # noqa: BLE001
        cfg = None
    if cfg:
        try:
            return WinScreen(conn, ch, settings=cfg)
        except RuntimeError:
            pass
    return (builtin or WinBuiltinScreen)(conn, ch)

class MacScreen(WinScreen):
    """A Mac's screen: Apple's Screen Sharing on this Mac, signed in to here with the connector's VNC
    password. Like TightVNC, the viewer gets a handshake with no password and then the screen itself,
    with the mouse and keyboard."""

    words = MAC_SCREEN_WORDS
    not_running = "Screen Sharing is off on this Mac. " + MAC_SCREEN_SETUP

    @staticmethod
    def settings():
        return mac_screen_settings()

# ---- The Mac's screen without Screen Sharing ------------------------------------------------------
# The connector copies the screen with CoreGraphics and moves the mouse and types with CGEvent, both
# Apple's own frameworks, reached through ctypes. Nothing listens on the network: Screen Sharing can
# stay off. It runs in a child process started for each viewing ("mac-screen-serve"), speaking VNC on
# its stdin and stdout, so macOS's Screen Recording and Accessibility answers are always the current
# ones (a running process doesn't see a permission given after it started), and a crash inside a
# framework ends that viewing, not the connector.

MAC_MAX_SIDE = 1920
MAC_MIN_GAP = 0.05
MAC_FRAMEWORK = "/System/Library/Frameworks/%s.framework/%s"

def mac_python_place(executable=None):
    """How macOS lists the connector in Privacy & Security, and the file to add there with +.
    Homebrew's and python.org's Pythons are framework builds: their python3 starts Python.app, so the
    list says "Python". A plain build (the connector's own) is listed under its file name."""
    try:
        real = os.path.realpath(executable or sys.executable)
    except (OSError, ValueError):
        return ("python3", "")
    fw = re.match(r"(.*/Python\.framework/Versions/[^/]+)/", real)
    if fw:
        return ("Python", fw.group(1) + "/Resources/Python.app")
    return (os.path.basename(real) or "python3", real)

def mac_python_name(executable=None):
    return mac_python_place(executable)[0]

MAC_CHECK_FAILED = "The connector couldn’t check this Mac’s permissions for the desktop. It tries again shortly."

def mac_need_screen(name=None):
    return "Allow %s in System Settings › Privacy & Security › Screen Recording, for the desktop." % (name or mac_python_name())

def mac_need_input(name=None):
    return "Allow %s in System Settings › Privacy & Security › Accessibility, for mouse and keyboard." % (name or mac_python_name())

class CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]

class CGSize(ctypes.Structure):
    _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]

class CGRect(ctypes.Structure):
    _fields_ = [("origin", CGPoint), ("size", CGSize)]

class _MacCG:
    """CoreGraphics, CoreFoundation, ImageIO and the accessibility check, through ctypes."""

    def __init__(self, load=None):
        load = load or (lambda name: ctypes.CDLL("/usr/lib/libobjc.A.dylib" if name == "objc" else MAC_FRAMEWORK % (name, name)))
        self.load = load
        self.cg = cg = load("CoreGraphics")
        self.cf = cf = load("CoreFoundation")
        self.io = io = load("ImageIO")
        self.ax = ax = load("ApplicationServices")
        vp, u32, sz = ctypes.c_void_p, ctypes.c_uint32, ctypes.c_size_t

        def fn(lib, name, res, *args):
            f = getattr(lib, name)
            f.restype, f.argtypes = res, list(args)
            return f

        self.main_display = fn(cg, "CGMainDisplayID", u32)
        self.display_bounds = fn(cg, "CGDisplayBounds", CGRect, u32)
        self.display_image = fn(cg, "CGDisplayCreateImage", vp, u32)
        self.image_width = fn(cg, "CGImageGetWidth", sz, vp)
        self.image_release = fn(cg, "CGImageRelease", None, vp)
        self.rgb = fn(cg, "CGColorSpaceCreateDeviceRGB", vp)
        self.space_release = fn(cg, "CGColorSpaceRelease", None, vp)
        self.bitmap = fn(cg, "CGBitmapContextCreate", vp, vp, sz, sz, sz, sz, vp, u32)
        self.context_release = fn(cg, "CGContextRelease", None, vp)
        self.interpolation = fn(cg, "CGContextSetInterpolationQuality", None, vp, ctypes.c_int)
        self.draw = fn(cg, "CGContextDrawImage", None, vp, CGRect, vp)
        self.provider = fn(cg, "CGDataProviderCreateWithData", vp, vp, vp, sz, vp)
        self.provider_release = fn(cg, "CGDataProviderRelease", None, vp)
        self.image_create = fn(cg, "CGImageCreate", vp, sz, sz, sz, sz, sz, vp, u32, vp, vp, ctypes.c_bool, ctypes.c_int)
        self.mouse_event = fn(cg, "CGEventCreateMouseEvent", vp, vp, u32, CGPoint, u32)
        self.key_event = fn(cg, "CGEventCreateKeyboardEvent", vp, vp, ctypes.c_uint16, ctypes.c_bool)
        self.key_text = fn(cg, "CGEventKeyboardSetUnicodeString", None, vp, ctypes.c_ulong, ctypes.POINTER(ctypes.c_uint16))
        self.set_flags = fn(cg, "CGEventSetFlags", None, vp, ctypes.c_uint64)
        self.set_field = fn(cg, "CGEventSetIntegerValueField", None, vp, u32, ctypes.c_int64)
        self.post = fn(cg, "CGEventPost", None, u32, vp)
        # The non-variadic scroll event (macOS 10.13+): ctypes can't call a variadic one on Apple silicon.
        self.scroll_event = fn(cg, "CGEventCreateScrollWheelEvent2", vp, vp, u32, u32, ctypes.c_int32, ctypes.c_int32, ctypes.c_int32)
        self.release = fn(cf, "CFRelease", None, vp)
        self.data_create = fn(cf, "CFDataCreateMutable", vp, vp, ctypes.c_long)
        self.data_length = fn(cf, "CFDataGetLength", ctypes.c_long, vp)
        self.data_bytes = fn(cf, "CFDataGetBytePtr", vp, vp)
        self.string = fn(cf, "CFStringCreateWithCString", vp, vp, ctypes.c_char_p, u32)
        self.number = fn(cf, "CFNumberCreate", vp, vp, ctypes.c_long, vp)
        self.dict_create = fn(cf, "CFDictionaryCreate", vp, vp, ctypes.POINTER(vp), ctypes.POINTER(vp), ctypes.c_long, vp, vp)
        self.dest_create = fn(io, "CGImageDestinationCreateWithData", vp, vp, vp, sz, vp)
        self.dest_add = fn(io, "CGImageDestinationAddImage", None, vp, vp, vp)
        self.dest_finish = fn(io, "CGImageDestinationFinalize", ctypes.c_bool, vp)
        self.quality_key = vp.in_dll(io, "kCGImageDestinationLossyCompressionQuality").value
        self.key_callbacks = ctypes.addressof(ctypes.c_byte.in_dll(cf, "kCFTypeDictionaryKeyCallBacks"))
        self.value_callbacks = ctypes.addressof(ctypes.c_byte.in_dll(cf, "kCFTypeDictionaryValueCallBacks"))
        self.true = vp.in_dll(cf, "kCFBooleanTrue").value
        # Frameworks may hand back autoreleased objects; a thread with no pool would keep them for ever.
        objc = load("objc")
        self.pool_push = fn(objc, "objc_autoreleasePoolPush", vp)
        self.pool_pop = fn(objc, "objc_autoreleasePoolPop", None, vp)
        self.trusted = fn(ax, "AXIsProcessTrusted", ctypes.c_ubyte)
        self.trusted_ask = fn(ax, "AXIsProcessTrustedWithOptions", ctypes.c_ubyte, vp)
        self.prompt_key = vp.in_dll(ax, "kAXTrustedCheckOptionPrompt").value
        # Screen Recording's own check and request arrived in macOS 10.15. Before that no permission is needed.
        try:
            self.screen_check = fn(cg, "CGPreflightScreenCaptureAccess", ctypes.c_bool)
            self.screen_ask = fn(cg, "CGRequestScreenCaptureAccess", ctypes.c_bool)
        except AttributeError:
            self.screen_check = self.screen_ask = None

    def pooled(self, work, *args):
        token = self.pool_push()
        try:
            return work(*args)
        finally:
            self.pool_pop(token)

    def layout_keys(self):
        """Each character on the Mac's current keyboard layout, unshifted, with its key code: shortcuts
        are matched by character, so on AZERTY ⌘A is the key labelled A, not the US one (which is Q)."""
        carbon = self.load("Carbon")
        vp = ctypes.c_void_p
        current = carbon.TISCopyCurrentKeyboardLayoutInputSource
        current.restype, current.argtypes = vp, []
        prop = carbon.TISGetInputSourceProperty
        prop.restype, prop.argtypes = vp, [vp, vp]
        kbd = carbon.LMGetKbdType
        kbd.restype, kbd.argtypes = ctypes.c_uint8, []
        translate = carbon.UCKeyTranslate
        translate.restype = ctypes.c_int32
        translate.argtypes = [vp, ctypes.c_uint16, ctypes.c_uint16, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_uint16)]
        key = vp.in_dll(carbon, "kTISPropertyUnicodeKeyLayoutData").value
        src = current()
        if not src:
            return {}
        out = {}
        try:
            data = prop(src, key)
            if not data:
                return {}
            layout = self.data_bytes(data)
            kind = kbd()
            # macOS matches shortcuts on the Command layer first (it is QWERTY on "– QWERTY ⌘" layouts),
            # then the plain one; the Shift layer finds AZERTY's digits. Modifier states are Carbon's >> 8:
            # cmdKey 1, shiftKey 2.
            for mods in (1, 0, 2):
                for code in range(128):
                    dead = ctypes.c_uint32(0)
                    n = ctypes.c_ulong(0)
                    buf = (ctypes.c_uint16 * 4)()
                    # kUCKeyActionDisplay (3), no dead keys (kUCKeyTranslateNoDeadKeysMask).
                    if translate(layout, code, 3, mods, kind, 1, ctypes.byref(dead), 4, ctypes.byref(n), buf) == 0 and n.value == 1:
                        ch = chr(buf[0]).lower()
                        if ch.isprintable() and ch not in out:
                            out[ch] = code
        finally:
            self.release(src)
        return out

    def screen_allowed(self):
        return True if self.screen_check is None else bool(self.screen_check())

    def input_allowed(self):
        return bool(self.trusted())

    def ask(self):
        """Ask macOS for both permissions: it adds the connector to each list and may show its own prompt."""
        if self.screen_ask is not None and not self.screen_allowed():
            self.screen_ask()
        if not self.input_allowed():
            keys = (ctypes.c_void_p * 1)(self.prompt_key)
            values = (ctypes.c_void_p * 1)(self.true)
            opts = self.dict_create(None, keys, values, 1, self.key_callbacks, self.value_callbacks)
            try:
                self.trusted_ask(opts)
            finally:
                if opts:
                    self.release(opts)

# BGRx in memory: 32-bit little-endian words, alpha skipped first (CoreGraphics' native layout).
MAC_BGRX = (2 << 12) | 6

class _MacGrab:
    """The main display as BGRx, at its size in points (not Retina pixels), at most MAC_MAX_SIDE across."""

    def __init__(self, cg, max_side=MAC_MAX_SIDE):
        self.cg, self.max_side = cg, max_side
        self.space = cg.rgb()
        self.ctx = None
        self.buf = None
        self.size = None
        self.origin = (0.0, 0.0)
        self.scale = 1.0
        self.lock = threading.Lock()

    def grab(self):
        return self.cg.pooled(self._grab)

    def _grab(self):
        cg = self.cg
        display = cg.main_display()
        bounds = cg.display_bounds(display)
        pw, ph = bounds.size.width, bounds.size.height
        if pw <= 0 or ph <= 0:
            return None
        k = min(1.0, float(self.max_side) / max(pw, ph))
        w, h = max(1, int(round(pw * k))), max(1, int(round(ph * k)))
        img = cg.display_image(display)
        if not img:
            return None
        try:
            if (w, h) != self.size:
                if self.ctx:
                    cg.context_release(self.ctx)
                self.buf = ctypes.create_string_buffer(w * h * 4)
                self.ctx = cg.bitmap(ctypes.addressof(self.buf), w, h, 8, w * 4, self.space, MAC_BGRX)
                if not self.ctx:
                    self.size = None
                    return None
                cg.interpolation(self.ctx, 4)
                self.size = (w, h)
            cg.draw(self.ctx, CGRect(CGPoint(0, 0), CGSize(w, h)), img)
        finally:
            cg.image_release(img)
        with self.lock:
            self.origin = (bounds.origin.x, bounds.origin.y)
            self.scale = pw / float(w)
        return (w, h, self.buf.raw)

    def place(self, x, y):
        """A point on the picture as a point on the Mac's screen."""
        with self.lock:
            (ox, oy), k = self.origin, self.scale
        return (ox + (x + 0.5) * k, oy + (y + 0.5) * k)

    def close(self):
        if self.ctx:
            self.cg.context_release(self.ctx)
            self.ctx = None
        if self.space:
            self.cg.space_release(self.space)
            self.space = None

def mac_jpeg_quality(level):
    """The viewer's quality level (0-9) as ImageIO's JPEG quality (0-1)."""
    return min(0.92, 0.25 + 0.075 * max(0, min(9, int(level))))

class _MacJpeg:
    """JPEGs of parts of a BGRx picture, made by ImageIO without copying the picture."""

    def __init__(self, cg):
        self.cg = cg
        self.space = cg.rgb()
        self.kind = cg.string(None, b"public.jpeg", 0x08000100)
        self.options = {}

    def _options(self, level):
        opts = self.options.get(level)
        if opts is None:
            cg = self.cg
            q = ctypes.c_double(mac_jpeg_quality(level))
            number = cg.number(None, 6, ctypes.addressof(q))
            keys = (ctypes.c_void_p * 1)(cg.quality_key)
            values = (ctypes.c_void_p * 1)(number)
            opts = cg.dict_create(None, keys, values, 1, cg.key_callbacks, cg.value_callbacks)
            cg.release(number)
            self.options[level] = opts
        return opts

    def __call__(self, frame, x, y, w, h, level):
        return self.cg.pooled(self._jpeg, frame, x, y, w, h, level)

    def _jpeg(self, frame, x, y, w, h, level):
        cg = self.cg
        fw, fh, px = frame
        stride = fw * 4
        held = ctypes.c_char_p(px)
        base = ctypes.cast(held, ctypes.c_void_p).value + y * stride + x * 4
        provider = cg.provider(None, base, (h - 1) * stride + w * 4, None)
        if not provider:
            return None
        img = data = dest = None
        try:
            img = cg.image_create(w, h, 8, 32, stride, self.space, MAC_BGRX, provider, None, False, 0)
            data = cg.data_create(None, 0)
            if not img or not data:
                return None
            dest = cg.dest_create(data, self.kind, 1, None)
            if not dest:
                return None
            cg.dest_add(dest, img, self._options(level))
            if not cg.dest_finish(dest):
                return None
            n = cg.data_length(data)
            return ctypes.string_at(cg.data_bytes(data), n) if n > 0 else None
        finally:
            del held
            for ref in (dest, data):
                if ref:
                    cg.release(ref)
            if img:
                cg.image_release(img)
            cg.provider_release(provider)

# keysym to the Mac's virtual key code (US layout positions, which shortcuts use on every layout).
_MAC_KEYS = {
    0xFF08: 51, 0xFF09: 48, 0xFF0D: 36, 0xFF8D: 76, 0xFF1B: 53, 0xFFFF: 117, 0xFF50: 115, 0xFF57: 119,
    0xFF55: 116, 0xFF56: 121, 0xFF51: 123, 0xFF52: 126, 0xFF53: 124, 0xFF54: 125, 0x0020: 49, 0xFFE5: 57,
    0xFF6A: 114, 0xFFAA: 67, 0xFFAB: 69, 0xFFAD: 78, 0xFFAE: 65, 0xFFAF: 75,
}
_MAC_KEYS.update({0xFFBE + i: c for i, c in enumerate((122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111))})
_MAC_KEYS.update({0xFFB0 + i: c for i, c in enumerate((82, 83, 84, 85, 86, 87, 88, 89, 91, 92))})
# Modifier keysyms: (key code, flag). Control is Control, Alt is Option, the Windows/Super key is Command.
_MAC_MODIFIERS = {
    0xFFE1: (56, 0x20000), 0xFFE2: (60, 0x20000), 0xFFE3: (59, 0x40000), 0xFFE4: (62, 0x40000),
    0xFFE9: (58, 0x80000), 0xFFEA: (61, 0x80000), 0xFFE7: (55, 0x100000), 0xFFE8: (54, 0x100000),
    0xFFEB: (55, 0x100000), 0xFFEC: (54, 0x100000),
}
_MAC_CHAR_KEYS = dict(zip("asdfhgzxcv", (0, 1, 2, 3, 4, 5, 6, 7, 8, 9)))
_MAC_CHAR_KEYS.update(dict(zip("bqweryt123465=97-80]ou[ip", (11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35))))
_MAC_CHAR_KEYS.update({"l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50})
_MAC_SHIFTED = dict(zip('!@#$%^&*()_+{}|:"<>?~', "1234567890-=[]\\;',./`"))
# Control or Command makes a key a shortcut. Option alone types (Option+L is "@" on a German Mac).
_MAC_SHORTCUT_FLAGS = 0x40000 | 0x100000
_MAC_OPTION = 0x80000

def mac_char_key(ch, layout=None):
    """The key code that gives a character on the Mac's layout, for shortcuts, or None.

    macOS matches a shortcut by the character its layout gives, so the layout's own map comes first. A
    layout without Latin letters (Russian, Greek…) uses QWERTY for shortcuts, as macOS does; so does a
    Mac whose layout couldn't be read."""
    low = ch.lower()
    if layout and "a" in layout:
        if low in layout:
            return layout[low]
        base = _MAC_SHIFTED.get(low)
        return layout.get(base) if base else None
    low = _MAC_SHIFTED.get(low, low)
    return _MAC_CHAR_KEYS.get(low)

class _MacEvents:
    """Posting mouse, scroll and key events with CGEvent."""

    def __init__(self, cg):
        self.cg = cg

    def _post(self, ev, flags):
        if not ev:
            raise RuntimeError("the event couldn’t be made")
        try:
            self.cg.set_flags(ev, flags)
            self.cg.post(0, ev)
        finally:
            self.cg.release(ev)

    def mouse(self, kind, x, y, button, clicks, flags):
        ev = self.cg.mouse_event(None, kind, CGPoint(x, y), button)
        if ev and clicks:
            self.cg.set_field(ev, 1, clicks)
        self._post(ev, flags)

    def scroll(self, dy, dx, flags):
        self._post(self.cg.scroll_event(None, 1, 2, dy, dx, 0), flags)

    def key(self, code, down, flags, text=None):
        ev = self.cg.key_event(None, code, down)
        if ev and text:
            units = text.encode("utf-16-le")
            arr = (ctypes.c_uint16 * (len(units) // 2)).from_buffer_copy(units)
            self.cg.key_text(ev, len(units) // 2, arr)
        self._post(ev, flags)

# CGEvent types: (down, up, dragged, CG button number), by VNC button bit.
_MAC_BUTTONS = ((1, (1, 2, 6, 0)), (4, (3, 4, 7, 1)), (2, (25, 26, 27, 2)))
_MAC_MOVED = 5
MAC_DOUBLE_CLICK = 0.5

class _MacInput:
    """The viewer's mouse and keys as Mac events. `events` posts them, `place` maps picture points."""

    def __init__(self, events, place, clock=time.monotonic, layout=None):
        self.events, self.place, self.clock, self.layout = events, place, clock, layout
        self.mask = 0
        self.at = None
        self.flags = 0
        self.held = {}
        self.down = {}
        self.last_press = {}
        self._last_xy = (0, 0)

    def _clicks(self, bit, x, y):
        now = self.clock()
        prev = self.last_press.get(bit)
        n = 1
        if prev and now - prev[0] <= MAC_DOUBLE_CLICK and abs(prev[1] - x) <= 4 and abs(prev[2] - y) <= 4:
            n = min(3, prev[3] + 1)
        self.last_press[bit] = (now, x, y, n)
        return n

    def pointer(self, mask, x, y):
        self._last_xy = (x, y)
        gx, gy = self.place(x, y)
        before = self.mask
        if (gx, gy) != self.at:
            for bit, (_d, _u, dragged, button) in _MAC_BUTTONS:
                if before & bit:
                    self.events.mouse(dragged, gx, gy, button, 0, self.flags)
                    break
            else:
                self.events.mouse(_MAC_MOVED, gx, gy, 0, 0, self.flags)
            self.at = (gx, gy)
        changed = mask ^ before
        for bit, (down, up, _drag, button) in _MAC_BUTTONS:
            if changed & bit:
                if mask & bit:
                    self.events.mouse(down, gx, gy, button, self._clicks(bit, gx, gy), self.flags)
                else:
                    self.events.mouse(up, gx, gy, button, self.last_press.get(bit, (0, 0, 0, 1))[3], self.flags)
        # Wheel "buttons" scroll once as they go down.
        rising = mask & ~before
        for bit, dy, dx in ((8, 1, 0), (16, -1, 0), (32, 0, 1), (64, 0, -1)):
            if rising & bit:
                self.events.scroll(dy, dx, self.flags)
        self.mask = mask

    def key(self, down, keysym):
        mod = _MAC_MODIFIERS.get(keysym)
        if mod:
            code, flag = mod
            if down:
                self.held[keysym] = flag
            else:
                self.held.pop(keysym, None)
            self.flags = 0
            for f in self.held.values():
                self.flags |= f
            self.events.key(code, bool(down), self.flags)
            return
        if not down:
            plan = self.down.pop(keysym, None)
            if plan:
                code, text, flags = plan
                self.events.key(code, False, self.flags & ~_MAC_OPTION if text else self.flags, text)
            return
        code = _MAC_KEYS.get(keysym)
        text = None
        if code is None:
            # noVNC sends the euro sign as X11's old keysym for it.
            ch = "\u20ac" if keysym == 0x20AC else keysym_char(keysym)
            if ch is None:
                return
            shortcut = mac_char_key(ch, self.layout) if self.flags & _MAC_SHORTCUT_FLAGS else None
            if self.flags & _MAC_SHORTCUT_FLAGS and shortcut is None:
                # A shortcut must name a real key: as text it would go out as key code 0 (A, or Q on AZERTY).
                shortcut = mac_char_key(ch)
                if shortcut is None:
                    return
            if shortcut is not None:
                code = shortcut
            else:
                # A character goes as itself, whatever the Mac's keyboard layout is.
                code, text = 0, ch
        flags = self.flags & ~_MAC_OPTION if text else self.flags
        self.down[keysym] = (code, text, flags)
        self.events.key(code, True, flags, text)

    def release_all(self):
        """Let go of every key and button still down: a viewer that leaves mid-press mustn't leave
        Command, Shift or a mouse button held on the Mac."""
        for keysym in list(self.down):
            try:
                self.key(False, keysym)
            except Exception:  # noqa: BLE001
                pass
        for keysym in list(self.held):
            try:
                self.key(False, keysym)
            except Exception:  # noqa: BLE001
                pass
        if self.mask & 7 and self.at is not None:
            try:
                self.pointer(self.mask & ~7, *self._last_xy)
            except Exception:  # noqa: BLE001
                pass

def mac_screen_serve(cg=None, stdin_fd=0, out=None, err=None):
    """A child process's whole job: serve the Mac's screen as VNC on stdin/stdout. Its first line on stderr
    is "ready" or "error: <why>"."""
    out = out or sys.stdout.buffer
    err = err or sys.stderr
    lock = threading.Lock()

    def say(line):
        err.write(line + "\n")
        err.flush()

    def send(data):
        with lock:
            out.write(data)
            out.flush()

    grabber = None
    try:
        cg = cg or _MacCG()
        if not cg.screen_allowed():
            say("error: " + mac_need_screen())
            return 2
        if not cg.input_allowed():
            say("error: " + mac_need_input())
            return 2
        try:
            layout = cg.layout_keys()
        except Exception as e:  # noqa: BLE001 - shortcuts then go by US positions
            say("layout: " + repr(e)[:150])
            layout = None
        grabber = _MacGrab(cg)
        inputs = _MacInput(_MacEvents(cg), grabber.place, layout=layout)
        screen = RfbScreen(send, grabber.grab, pointer=inputs.pointer, key=inputs.key, name=b"Mac", min_gap=MAC_MIN_GAP, jpeg=_MacJpeg(cg))
    except Exception as e:  # noqa: BLE001 - said back to the person
        say("error: " + ((str(e) if isinstance(e, RuntimeError) else "") or "This Mac’s screen couldn’t be copied.")[:150])
        if grabber:
            grabber.close()
        return 1
    def stop(_sig, _frame):
        raise SystemExit(0)

    try:
        signal.signal(signal.SIGTERM, stop)
    except (ValueError, OSError):
        pass  # not the main thread (tests)
    say("ready")
    screen.start()
    try:
        while True:
            data = os.read(stdin_fd, 65536)
            if not data:
                break
            screen.feed(data)
    except SystemExit:
        pass
    except Exception as e:  # noqa: BLE001
        say("ended: " + repr(e)[:200])
    finally:
        screen.close()
        # Nothing held on the Mac after this viewing, and the picture freed only once nothing draws.
        inputs.release_all()
        thread = screen.thread
        if thread:
            thread.join(2)
        if not (thread and thread.is_alive()):
            grabber.close()
    return 0

def mac_screen_status_now(cg=None):
    """Whether this process may copy the screen and send mouse and keys (for "mac-screen-status")."""
    try:
        cg = cg or _MacCG()
        return {"screen": cg.screen_allowed(), "input": cg.input_allowed()}
    except Exception as e:  # noqa: BLE001 - a framework or symbol that's missing isn't a permission
        return {"screen": False, "input": False, "error": repr(e)[:200]}

def _mac_child(command, timeout=10):
    """Run this connector again as a child: macOS checks its permissions afresh for a new process."""
    return subprocess.run([sys.executable, "-I", os.path.realpath(__file__), command], capture_output=True, text=True, timeout=timeout)

def mac_builtin_status(run=None):
    try:
        r = (run or _mac_child)("mac-screen-status")
        got = json.loads((r.stdout or "").strip().splitlines()[-1])
        out = {"screen": bool(got.get("screen")), "input": bool(got.get("input"))}
        if got.get("error"):
            out["error"] = str(got["error"])[:200]
        return out
    except Exception as e:  # noqa: BLE001
        return {"screen": False, "input": False, "error": repr(e)[:200]}

_mac_builtin_cache = {"at": None, "status": None}

def mac_builtin_status_paced(now=None, status=None):
    """mac_builtin_status at most once a minute while it's all allowed, every 10 s while it isn't."""
    now = time.monotonic() if now is None else now
    at, last = _mac_builtin_cache["at"], _mac_builtin_cache["status"]
    if last is not None and at is not None:
        ok = last.get("screen") and last.get("input")
        if now - at < (60 if ok else 10):
            return last
    last = (status or mac_builtin_status)()
    _mac_builtin_cache["at"], _mac_builtin_cache["status"] = now, last
    return last

def mac_desktop_kind(builtin=None, sharing=None, has_sharing=None):
    """The Mac's desktop: the connector's own when macOS allows it; Screen Sharing if it was set up
    before and answers; otherwise what to allow."""
    st = (builtin or mac_builtin_status_paced)()
    if st.get("screen") and st.get("input"):
        return {"kind": "mac", "ok": True, "why": ""}
    if (has_sharing or _mac_sharing_set_up)():
        ok, why = (sharing or mac_screen_status_paced)()
        if ok:
            return {"kind": "macvnc", "ok": True, "why": ""}
    return {"kind": "mac", "ok": False, "why": mac_status_why(st)}

def mac_status_why(st):
    """What to do so the connector's own desktop works, from a mac_builtin_status answer."""
    if st.get("error"):
        log("desktop: checking the permissions:", st["error"][:200])
        return MAC_CHECK_FAILED
    return mac_need_input() if st.get("screen") else mac_need_screen()

def _mac_sharing_set_up():
    try:
        return mac_screen_settings() is not None
    except Exception:  # noqa: BLE001
        return False

_mac_asked = threading.Event()

def mac_screen_ask_once(status=None, run=None):
    """When the connector starts with Desktop allowed: ask macOS for what's missing, once per start."""
    if _mac_asked.is_set():
        return False
    _mac_asked.set()
    st = (status or mac_builtin_status)()
    if st.get("screen") and st.get("input"):
        return False
    try:
        (run or _mac_child)("mac-screen-ask", 30)
    except Exception as e:  # noqa: BLE001
        log("desktop: asking macOS failed:", repr(e)[:200])
    return True

MAC_SCREEN_BACKLOG = 1 << 20

class MacBuiltinScreen(Channel):
    """The Mac's screen from a "mac-screen-serve" child: VNC bytes passed through its stdin and stdout.
    What the viewer sends is queued for the child by its own thread, so a child that stops reading
    ends this viewing, never the connector's other channels."""

    def __init__(self, conn, ch, argv=None, ready_timeout=15):
        super().__init__(conn, ch)
        argv = argv or [sys.executable, "-I", os.path.realpath(__file__), "mac-screen-serve"]
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True, bufsize=0)
        self.last_words = ""
        self.lock = threading.Lock()
        self._cv = threading.Condition(self.lock)
        self._out = bytearray()
        self._writer = None
        line, rest = self._first_line(ready_timeout)
        if line != "ready":
            self._stop()
            why = line[len("error: "):] if line.startswith("error: ") else ""
            raise RuntimeError(why or "This Mac’s screen couldn’t be copied.")
        threading.Thread(target=self._drain, args=(rest,), daemon=True).start()
        self._writer = threading.Thread(target=self._write_loop, daemon=True)
        self._writer.start()

    def _first_line(self, timeout):
        """The child's "ready" or "error: …" line (other lines before it are only logged), and what came after."""
        fd = self.proc.stderr.fileno()
        got = b""
        end = time.monotonic() + timeout
        while True:
            while b"\n" in got:
                raw, got = got.split(b"\n", 1)
                line = raw.decode("utf-8", "replace").strip()
                if line == "ready" or line.startswith("error: "):
                    return line, got
                if line:
                    log("desktop:", line[:200])
            left = end - time.monotonic()
            if left <= 0:
                return "", got
            ready, _w, _x = select.select([fd], [], [], left)
            if not ready:
                return "", got
            part = os.read(fd, 4096)
            if not part:
                return "", got
            got += part

    def _drain(self, rest=b""):
        for raw in rest.split(b"\n") + list(iter(self.proc.stderr.readline, b"")):
            text = raw.decode("utf-8", "replace").strip()
            if text:
                self.last_words = text[:200]
                log("desktop:", text[:200])

    def begin(self):
        """Called once this channel is in the connector's list: the child's hello is already waiting."""
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self):
        fd = self.proc.stdout.fileno()
        while not self.closed:
            try:
                data = os.read(fd, SCREEN_CHUNK)
            except OSError:
                break
            if not data:
                break
            self.out(data)
        self.ended("The screen sharing ended")

    def write(self, data):
        if not data:
            return
        with self.lock:
            if self.closed:
                return
            overflow = len(self._out) + len(data) > MAC_SCREEN_BACKLOG
            if not overflow:
                self._out.extend(data)
                self._cv.notify()
        if overflow:
            self.ended("The Mac’s screen stopped answering", 1011)

    def _write_loop(self):
        """The only user of the child's stdin, so its fd can't be closed (and reused) mid-write."""
        fd = self.proc.stdin.fileno()
        try:
            while True:
                with self.lock:
                    while not self._out and not self.closed:
                        self._cv.wait()
                    if self.closed:
                        return
                    data = bytes(self._out)
                    self._out.clear()
                try:
                    view = memoryview(data)
                    while view:
                        view = view[os.write(fd, view):]
                except (OSError, ValueError):
                    self.ended("The screen sharing ended")
                    return
        finally:
            try:
                self.proc.stdin.close()
            except OSError:
                pass

    def _stop(self):
        """End the child: first its input (it lets go of held keys and buttons), then, if it lingers, SIGTERM."""
        if self._writer is not None:
            # The writer closes the child's input as it leaves. One stuck mid-write is ended by SIGTERM below.
            self._writer.join(1)
        else:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
        for wait, then in ((2, self.proc.terminate), (2, self.proc.kill)):
            try:
                self.proc.wait(wait)
                return
            except subprocess.TimeoutExpired:
                try:
                    then()
                except OSError:
                    return

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self._cv.notify_all()
        # Waiting for the child mustn't hold up the connector's other channels.
        threading.Thread(target=self._stop, daemon=True).start()

def open_mac_screen(conn, ch, status=None, builtin=None, sharing=None, has_sharing=None):
    """The connector's own screen when macOS allows it; Apple's Screen Sharing if it was set up before."""
    st = (status or mac_builtin_status)()
    problem = None
    if st.get("screen") and st.get("input"):
        try:
            return (builtin or MacBuiltinScreen)(conn, ch)
        except RuntimeError as e:
            problem = str(e)
    if (has_sharing or _mac_sharing_set_up)():
        try:
            return (sharing or MacScreen)(conn, ch)
        except RuntimeError as e:
            problem = problem or str(e)
    raise RuntimeError(problem or mac_status_why(st))

class GuestVnc(Channel):
    def __init__(self, conn, ch, sock):
        super().__init__(conn, ch)
        self.sock = sock
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self):
        while not self.closed:
            try:
                data = self.sock.recv(65536)
            except OSError:
                break
            if not data:
                break
            self.out(data)
        self.ended("The screen sharing ended")

    def write(self, data):
        try:
            self.sock.sendall(data)
        except OSError:
            self.ended("The screen sharing ended")

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass

_GUEST_ID = re.compile(r"^[a-f0-9]{8}$")
_GUEST_SCREEN = re.compile(r"^([a-f0-9]{8})(?:\.([2-4]))?$")

def open_guest_vnc(conn, ch, guest, data_dir, run):
    hit = _GUEST_SCREEN.fullmatch(guest) if isinstance(guest, str) else None
    if not hit:
        raise RuntimeError("That virtual machine isn’t valid")
    guest_id = hit.group(1)
    monitor = int(hit.group(2) or "1")
    sock_name = "vnc.sock" if monitor == 1 else "vnc-%d.sock" % (monitor - 1)
    try:
        err, out = run([sys.executable, VM_HELPER, "vnc-path", guest])
    except (OSError, subprocess.SubprocessError, ValueError, TypeError) as e:
        raise RuntimeError((str(e) or "VM helper failed")[:300])
    err_rest = (err or "").strip()
    if err_rest:
        raise RuntimeError(err_rest.split("\n")[-1][:300])
    printed = (out or "").strip()
    expected = os.path.join(data_dir, "vms", guest_id, sock_name)
    real = os.path.realpath(printed) if printed else ""
    if real != os.path.realpath(expected):
        raise RuntimeError("That virtual machine isn’t valid")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(real)
    except OSError:
        sock.close()
        raise RuntimeError("isn’t running")
    return sock

_PART = re.compile(r"^[^\x00-\x1f\\/]{1,200}$")

def _roots(home, config, data):
    return (
        os.path.realpath(home or os.path.expanduser("~")),
        os.path.realpath(config or CONFIG_DIR),
        os.path.realpath(data or DATA_DIR),
    )

def _under(path, root):
    path = os.path.realpath(path)
    if IS_WINDOWS:
        path, root = os.path.normcase(path), os.path.normcase(root)
    return path == root or path.startswith(root + os.sep)

def _close_fd(fd):
    if fd is not None and fd >= 0:
        os.close(fd)

def _blocked(path, config, data):
    return _under(path, config) or _under(path, data)

def split_home_path(rel, allow_empty=False):
    """The relative path the server asked for, or a RuntimeError the person can read."""
    rel = str("" if rel is None else rel).strip()
    if rel.startswith("/") or rel.startswith("~") or "\\" in rel or "\x00" in rel:
        raise RuntimeError("Use a path inside your home folder")
    if rel == "":
        if allow_empty:
            return []
        raise RuntimeError("Name the file")
    parts = [p for p in rel.split("/") if p]
    if not parts:
        raise RuntimeError("Name the file")
    for part in parts:
        if part in (".", "..") or not _PART.match(part):
            raise RuntimeError(f"“{part[:60]}” isn’t a path in your home folder")
    if len("/".join(parts)) > 1024:
        raise RuntimeError("That path is too long")
    return parts

def _fd_real(fd):
    if IS_MAC:
        import fcntl

        return os.path.realpath(fcntl.fcntl(fd, 50, b"\0" * 1024).split(b"\0", 1)[0].decode())
    return os.path.realpath(f"/proc/self/fd/{fd}")

def resolve_home(rel, want, home=None, config=None, data=None):
    """Open a file or directory under home. want is 'file', 'dir', or 'any'. Caller closes the fd."""
    home, config, data = _roots(home, config, data)
    parts = split_home_path(rel, allow_empty=(want == "dir" and str(rel or "").strip() == ""))
    cur = home
    try:
        for i, part in enumerate(parts):
            last = i == len(parts) - 1
            nxt = os.path.join(cur, part)
            try:
                lst = os.lstat(nxt)
            except OSError as e:
                raise RuntimeError("That file isn’t in your home folder") from e
            if stat.S_ISLNK(lst.st_mode):
                try:
                    target = os.path.realpath(nxt)
                except OSError as e:
                    raise RuntimeError(f"“{part[:60]}” leads outside your home folder") from e
                if not _under(target, home) or _blocked(target, config, data):
                    raise RuntimeError(f"“{part[:60]}” leads outside your home folder")
                cur = target
                if last:
                    break
                if not os.path.isdir(cur):
                    raise RuntimeError(f"“{part[:60]}” isn’t a folder")
                continue
            cur = nxt
            if last:
                break
            if not stat.S_ISDIR(lst.st_mode):
                raise RuntimeError(f"“{part[:60]}” isn’t a folder")
        if not _under(cur, home) or _blocked(cur, config, data):
            raise RuntimeError("That path isn’t in your home folder")
        if IS_WINDOWS:
            real = os.path.realpath(cur)
            if not _under(real, home) or _blocked(real, config, data):
                raise RuntimeError("That path isn’t in your home folder")
            st = os.stat(real)
            if stat.S_ISDIR(st.st_mode):
                if want == "file":
                    raise RuntimeError("That isn’t a file")
                return -1, st, real, (parts[-1] if parts else "")
            if want == "dir":
                raise RuntimeError("That isn’t a folder")
            if not stat.S_ISREG(st.st_mode):
                raise RuntimeError("That isn’t a file")
            return os.open(real, os.O_RDONLY | getattr(os, "O_BINARY", 0)), st, real, (parts[-1] if parts else "")
        if want == "dir" or (want == "any" and os.path.isdir(cur) and not os.path.islink(cur)):
            fd = os.open(cur, os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK)
        else:
            try:
                kind = os.lstat(cur)
            except OSError as e:
                raise RuntimeError("That file isn’t in your home folder") from e
            if not stat.S_ISREG(kind.st_mode):
                raise RuntimeError("That isn’t a file")
            fd = os.open(cur, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            real = _fd_real(fd)
            st = os.fstat(fd)
            if not _under(real, home) or _blocked(real, config, data):
                raise RuntimeError("That path isn’t in your home folder")
            if want == "file" and not stat.S_ISREG(st.st_mode):
                raise RuntimeError("That isn’t a file")
            if want == "dir" and not stat.S_ISDIR(st.st_mode):
                raise RuntimeError("That isn’t a folder")
            if want == "any" and not (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)):
                raise RuntimeError("That isn’t a file")
        except Exception:
            os.close(fd)
            raise
        return fd, st, real, (parts[-1] if parts else "")
    except RuntimeError:
        raise
    except OSError as e:
        raise RuntimeError("That file isn’t in your home folder") from e

def files_stat(args, home=None, config=None, data=None):
    rel = (args or {}).get("path")
    fd, st, _real, name = resolve_home(rel, "any", home, config, data)
    _close_fd(fd)
    return {"name": name, "size": st.st_size if stat.S_ISREG(st.st_mode) else 0, "mtime": int(st.st_mtime * 1000), "dir": stat.S_ISDIR(st.st_mode)}

LIST_PAGE = 1000

def _list_offset(args):
    raw = (args or {}).get("offset") or 0
    try:
        offset = int(raw)
    except (TypeError, ValueError):
        offset = 0
    if offset < 0:
        offset = 0
    return offset

def clip_files_list(args, home=None, config=None, data=None):
    rel = (args or {}).get("path") or ""
    offset = _list_offset(args)
    home_r, config_r, data_r = _roots(home, config, data)
    fd, _st, real, _name = resolve_home(rel, "dir", home, config, data)
    _close_fd(fd)
    entries, truncated = [], False
    try:
        names = sorted(os.listdir(real), key=str.lower)
    except OSError as e:
        raise RuntimeError("That folder isn’t in your home folder") from e
    seen = 0
    for name in names:
        if not _PART.match(name):
            continue
        full = os.path.join(real, name)
        try:
            target = os.path.realpath(full)
            s = os.stat(full)
        except OSError:
            continue
        if not _under(target, home_r) or _blocked(target, config_r, data_r):
            continue
        if seen < offset:
            seen += 1
            continue
        if len(entries) >= LIST_PAGE:
            truncated = True
            break
        entries.append({"name": name, "size": s.st_size if stat.S_ISREG(s.st_mode) else 0, "mtime": int(s.st_mtime * 1000), "dir": stat.S_ISDIR(s.st_mode)})
        seen += 1
    shown = rel.strip().strip("/")
    out = {"path": shown, "entries": entries, "truncated": truncated, "offset": offset}
    if truncated:
        out["next"] = seen
    return out

def prepare_write(rel, size, home=None, config=None, data=None):
    """A temporary file in the destination folder. Nothing is replaced: the name must be free."""
    if type(size) is not int or size < 0 or size > 2**62:
        raise RuntimeError("That file’s size isn’t usable")
    parts = split_home_path(rel)
    parent, name = "/".join(parts[:-1]), parts[-1]
    tmp = ".incoming." + base64.urlsafe_b64encode(os.urandom(9)).decode().rstrip("=")
    if IS_WINDOWS:
        return _prepare_write_windows(parent, name, tmp, size, home, config, data)
    dirfd, _st, _real, _name = resolve_home(parent, "dir", home, config, data)
    fd = None
    try:
        try:
            os.lstat(name, dir_fd=dirfd)
        except FileNotFoundError:
            pass
        else:
            raise RuntimeError("A file with that name is already there")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dirfd)
        os.fchmod(fd, 0o600)
    except Exception:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
            try:
                os.unlink(tmp, dir_fd=dirfd)
            except OSError:
                pass
        try:
            os.close(dirfd)
        except OSError:
            pass
        raise
    return {"dirfd": dirfd, "fd": fd, "tmp": tmp, "name": name, "size": size}

def _prepare_write_windows(parent, name, tmp, size, home, config, data):
    _fd, _st, real, _name = resolve_home(parent, "dir", home, config, data)
    target = os.path.join(real, name)
    if os.path.lexists(target):
        raise RuntimeError("A file with that name is already there")
    path = os.path.join(real, tmp)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    return {"dirfd": None, "dir": real, "fd": fd, "tmp": tmp, "name": name, "size": size}

def commit_write(prep):
    os.fsync(prep["fd"])
    os.close(prep["fd"])
    prep["fd"] = None
    if prep.get("dir") is not None:
        try:
            os.rename(os.path.join(prep["dir"], prep["tmp"]), os.path.join(prep["dir"], prep["name"]))
        except OSError as e:
            abort_write(prep)
            if isinstance(e, FileExistsError):
                raise RuntimeError("A file with that name is already there") from e
            raise RuntimeError("Couldn’t save that file") from e
        prep["dir"] = None
        return
    try:
        os.link(prep["tmp"], prep["name"], src_dir_fd=prep["dirfd"], dst_dir_fd=prep["dirfd"])
    except OSError as e:
        abort_write(prep)
        if e.errno == 17:
            raise RuntimeError("A file with that name is already there") from e
        raise RuntimeError("Couldn’t save that file") from e
    os.unlink(prep["tmp"], dir_fd=prep["dirfd"])
    os.fsync(prep["dirfd"])
    os.close(prep["dirfd"])
    prep["dirfd"] = None

def abort_write(prep):
    if not prep:
        return
    fd, prep["fd"] = prep.get("fd"), None
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
    if prep.get("dir") is not None and prep.get("tmp"):
        try:
            os.unlink(os.path.join(prep["dir"], prep["tmp"]))
        except OSError:
            pass
        prep["dir"] = None
    dirfd = prep.get("dirfd")
    if dirfd is not None and prep.get("tmp"):
        try:
            os.unlink(prep["tmp"], dir_fd=dirfd)
        except OSError:
            pass
    if dirfd is not None:
        prep["dirfd"] = None
        try:
            os.close(dirfd)
        except OSError:
            pass


def _transfer_chunk(value, fallback):
    if type(value) is int and 1024 <= value <= 1024 * 1024:
        return value
    return fallback


def _transfer_window(value, fallback):
    if type(value) is int and 1 <= value <= 32:
        return value
    return fallback


class FileRead(Channel):
    """Send a home-folder file in chunks, pausing until the server has caught up."""

    def __init__(self, conn, ch, rel, home=None, config=None, data=None, chunk=None, window=None, fd=None, size=None, mtime=None):
        super().__init__(conn, ch)
        if fd is None:
            fd, st, _real, _name = resolve_home(rel, "file", home, config, data)
            size, mtime = st.st_size, int(st.st_mtime * 1000)
        self.fd, self.left, self.pending = fd, size, 0
        self.chunk = _transfer_chunk(chunk, FILE_CHUNK)
        self.window = _transfer_window(window, FILE_WINDOW)
        self.cv = threading.Condition()
        self.conn.send({"op": "file", "ch": ch, "size": size, "mtime": mtime})
        threading.Thread(target=self.pump, daemon=True).start()

    def write(self, _data):
        return

    def ack(self, n=1):
        with self.cv:
            try:
                n = int(n or 1)
            except (TypeError, ValueError):
                n = 1
            self.pending = max(0, self.pending - max(1, n))
            self.cv.notify_all()

    def pump(self):
        try:
            while not self.closed and self.left:
                timed_out = False
                with self.cv:
                    waited = 0
                    while self.pending >= self.window and not self.closed:
                        if not self.cv.wait(timeout=5):
                            waited += 5
                            if waited >= 60:
                                timed_out = True
                                break
                        else:
                            waited = 0
                    if self.closed:
                        return
                    if not timed_out:
                        self.pending += 1
                if timed_out:
                    self.ended("The server stopped reading", 1011)
                    return
                try:
                    data = os.read(self.fd, min(self.chunk, self.left))
                except OSError:
                    self.ended("Couldn’t read that file", 1011)
                    return
                if not data:
                    break
                self.left -= len(data)
                self.out(data)
            if not self.closed:
                self.ended("" if self.left == 0 else "The file changed while it was being read", 1000 if self.left == 0 else 1011)
        finally:
            if not self.closed:
                self.ended("Couldn’t read that file", 1011)

    def close(self):
        if self.closed:
            return
        self.closed = True
        with self.cv:
            self.cv.notify_all()
        try:
            os.close(self.fd)
        except OSError:
            pass

class FileWrite(Channel):
    """Receive a file into a temporary name, then link it into place. An existing file is left alone."""

    def __init__(self, conn, ch, rel, size, home=None, config=None, data=None):
        super().__init__(conn, ch)
        self.prep = prepare_write(rel, size if type(size) is int else -1, home, config, data)
        self.got, self.expect, self.committing = 0, size, False
        self.lock = threading.Lock()
        try:
            self.conn.send({"op": "file", "ch": ch, "ready": True})
        except Exception:
            abort_write(self.prep)
            self.prep = None
            raise

    def write(self, data):
        if not data:
            return
        with self.lock:
            if self.closed or self.committing or not self.prep:
                return
            if len(data) > 1024 * 1024 or self.got + len(data) > self.expect:
                self._fail("That file is larger than it said")
                return
            try:
                view = memoryview(data)
                while len(view):
                    wrote = os.write(self.prep["fd"], view)
                    if wrote <= 0:
                        raise OSError("short write")
                    view = view[wrote:]
            except OSError as error:
                if error.errno in (errno.ENOSPC, errno.EDQUOT):
                    self._fail("That computer is out of space")
                else:
                    self._fail("Couldn’t write that file")
                return
            self.got += len(data)
        self.conn.send({"op": "ack", "ch": self.ch})

    def commit(self):
        threading.Thread(target=self._commit, daemon=True).start()

    def _commit(self):
        with self.lock:
            if self.closed or self.committing or not self.prep:
                return
            self.committing = True
            if self.got != self.expect:
                self._fail("The file arrived short")
                return
            prep, self.prep = self.prep, None
        try:
            commit_write(prep)
        except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
            self.conn.send({"op": "closed", "ch": self.ch, "code": 1011, "reason": str(e)[:200]})
            self.closed = True
            return
        self.ended("")

    def _fail(self, reason):
        prep, self.prep = self.prep, None
        self.closed = True
        abort_write(prep)
        self.conn.send({"op": "closed", "ch": self.ch, "code": 1011, "reason": reason[:200]})

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            prep, self.prep = self.prep, None
        abort_write(prep)


_VM_BACKUP_ID = re.compile(r"^[\w][\w.-]{0,150}$")
_VM_BACKUP_FILE = re.compile(r"^(?:[a-z][a-z0-9]{0,15}\.qcow2|machine\.json|seed\.iso)$")
_LXC_BACKUP_FILE = re.compile(r"^([a-z]([a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz(?:\.sha256)?$")
_STORE_SOURCE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


def _resolved(path):
    """Where a path really leads, even before it exists: links in the part that exists are followed."""
    path = os.path.abspath(path)
    rest = []
    while not os.path.lexists(path):
        parent = os.path.dirname(path)
        if parent == path:
            break
        rest.append(os.path.basename(path))
        path = parent
    return os.path.join(os.path.realpath(path), *reversed(rest))


def backup_channel_path(spec, data_dir=None):
    spec = spec or {}
    store = spec.get("store")
    root = data_dir if data_dir is not None else DATA_DIR
    if store == "vm":
        backup_id, name = spec.get("backupId"), spec.get("name")
        if not isinstance(backup_id, str) or _VM_BACKUP_ID.fullmatch(backup_id) is None:
            raise RuntimeError("That backup isn’t valid")
        if not isinstance(name, str) or _VM_BACKUP_FILE.fullmatch(name) is None:
            raise RuntimeError("That backup isn’t valid")
        folder = os.path.join(root, "vms", "backups", backup_id)
        path = os.path.join(folder, name)
    elif store == "lxc":
        name = spec.get("name")
        if not isinstance(name, str) or _LXC_BACKUP_FILE.fullmatch(name) is None:
            raise RuntimeError("That backup isn’t valid")
        folder = os.path.join(root, "container-backups")
        path = os.path.join(folder, name)
    elif store == "computer":
        source, rel = spec.get("source"), str(spec.get("path") or "").replace("\\", "/")
        parts = [p for p in rel.split("/") if p]
        if not isinstance(source, str) or _STORE_SOURCE.fullmatch(source) is None:
            raise RuntimeError("That backup isn’t valid")
        if not parts or any(p in (".", "..") or "\x00" in p or len(p) > 200 for p in parts):
            raise RuntimeError("That backup isn’t valid")
        folder = os.path.join(root, "computer-stores", source)
        path = os.path.join(folder, *parts)
    else:
        raise RuntimeError("That backup isn’t valid")
    if os.path.islink(path) or os.path.islink(folder):
        raise RuntimeError("That path isn’t allowed")
    real_root = os.path.realpath(root)
    real_folder = _resolved(folder)
    real_path = _resolved(path)
    if real_folder != real_root and not real_folder.startswith(real_root + os.sep):
        raise RuntimeError("That path isn’t allowed")
    if real_path != real_folder and not real_path.startswith(real_folder + os.sep):
        raise RuntimeError("That path isn’t allowed")
    return path


class BackupRead(FileRead):
    """Send one backup file on the binary channel, with the window the server asked for."""

    def __init__(self, conn, ch, spec, data_dir=None):
        path = backup_channel_path(spec, data_dir)
        if not os.path.isfile(path):
            raise RuntimeError("That backup doesn’t exist")
        fd = os.open(path, os.O_RDONLY)
        try:
            st = os.fstat(fd)
            FileRead.__init__(self, conn, ch, None, fd=fd, size=st.st_size, mtime=int(st.st_mtime * 1000), chunk=spec.get("chunk"), window=spec.get("window"))
        except Exception:
            os.close(fd)
            raise


class BackupWrite(Channel):
    """Receive one backup file, replacing the copy already there."""

    def __init__(self, conn, ch, spec, size, data_dir=None):
        super().__init__(conn, ch)
        if type(size) is not int or size < 0:
            raise RuntimeError("That backup’s size isn’t usable")
        self.path = backup_channel_path(spec, data_dir)
        os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
        self.fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        self.got, self.expect, self.committing = 0, size, False
        self.lock = threading.Lock()
        try:
            self.conn.send({"op": "file", "ch": ch, "ready": True})
        except Exception:
            self._drop()
            raise

    def write(self, data):
        if not data:
            return
        with self.lock:
            if self.closed or self.committing or self.fd is None:
                return
            if len(data) > 1024 * 1024 or self.got + len(data) > self.expect:
                self._fail("That backup is larger than it said")
                return
            try:
                view = memoryview(data)
                while len(view):
                    wrote = os.write(self.fd, view)
                    if wrote <= 0:
                        raise OSError("short write")
                    view = view[wrote:]
            except OSError as error:
                if error.errno in (errno.ENOSPC, errno.EDQUOT):
                    self._fail("That computer is out of space")
                else:
                    self._fail("Couldn’t write that backup")
                return
            self.got += len(data)
        self.conn.send({"op": "ack", "ch": self.ch})

    def commit(self):
        threading.Thread(target=self._commit, daemon=True).start()

    def _commit(self):
        with self.lock:
            if self.closed or self.committing or self.fd is None:
                return
            self.committing = True
            if self.got != self.expect:
                self._fail("The backup arrived short")
                return
            fd, self.fd = self.fd, None
        try:
            os.fsync(fd)
            os.close(fd)
        except OSError:
            self.conn.send({"op": "closed", "ch": self.ch, "code": 1011, "reason": "Couldn’t write that backup"})
            self.closed = True
            return
        self.ended("")

    def _fail(self, reason):
        self._drop()
        self.closed = True
        self.conn.send({"op": "closed", "ch": self.ch, "code": 1011, "reason": reason[:200]})

    def _drop(self):
        fd, self.fd = self.fd, None
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(self.path)
        except OSError:
            pass

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            keep = self.committing
            fd, self.fd = self.fd, None
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if keep:
            return
        try:
            os.unlink(self.path)
        except OSError:
            pass


# ---------------------------------------------------------------------------------------------
# Manage: the only things the server can ask for (there is no "run this command").
PLUGIN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
REPO = re.compile(r"^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SHA = re.compile(r"^[0-9a-f]{40}$")
THEME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,79}$")

def container_exec_argv(cmd, no_new_privs=None, systemd_run=None, cwd=None, env=None):
    """How Podman or Docker starts. NoNewPrivileges blocks Fedora's switch into the container domain.
    The container must leave this unit's cgroup, or the unit's stop kills it and the move times out."""
    cmd = [str(part) for part in (cmd or [])]
    base = os.path.basename(cmd[0]) if cmd else ""
    if base not in ("podman", "docker"):
        return cmd
    if no_new_privs is None:
        no_new_privs = _no_new_privs()
    if systemd_run is None:
        systemd_run = shutil.which("systemd-run") or ""
    if not (no_new_privs and systemd_run):
        return cmd
    argv = [systemd_run, "--user", "--quiet", "--wait", "--collect", "--pipe", "-p", "Delegate=yes", "-p", "KillMode=process"]
    if cwd:
        argv.append("--same-dir")
    if isinstance(env, dict):
        for key in ("APP_DATA_DIR", "APP_DATA_ROOT", "CONTAINERS_CONF_OVERRIDE"):
            value = env.get(key)
            if isinstance(value, str) and value and "\n" not in value and "\0" not in value and len(value) <= 4096:
                argv.extend(["-E", key + "=" + value])
    argv.append("--")
    argv.extend(cmd)
    return argv

def command_error_line(stderr, stdout, fallback):
    """The line that says why a command failed. Podman's last line only names the plugin it ran."""
    raw = (stderr or "").strip() or (stdout or "").strip()
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    useful = [line for line in lines if not line.startswith(">>>>") and not line.startswith("Error: executing ")]
    text = useful[-1] if useful else (lines[-1] if lines else fallback)
    return text[:300]

def containers_override_text(provider, selinux):
    """Podman settings for one run. Prefer podman-compose, and skip SELinux labels when they stop the container."""
    lines = []
    if provider:
        lines.append("[engine]")
        lines.append("compose_providers = [%s]" % json.dumps(str(provider)))
    if selinux:
        lines.append("[containers]")
        lines.append("label = false")
    return ("\n".join(lines) + "\n") if lines else ""

def _selinux_enforcing():
    try:
        result = subprocess.run(["getenforce"], capture_output=True, text=True, timeout=3)
        if result.returncode == 0:
            return (result.stdout or "").strip().lower() == "enforcing"
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        with open("/sys/fs/selinux/enforce", encoding="utf-8") as fh:
            return fh.read().strip() == "1"
    except OSError:
        return False

def containers_override_env():
    text = containers_override_text(shutil.which("podman-compose") or "", _selinux_enforcing())
    if not text:
        return {}
    os.makedirs(DATA_DIR, mode=0o700, exist_ok=True)
    path = os.path.join(DATA_DIR, "containers.override.conf")
    current = ""
    try:
        with open(path, encoding="utf-8") as fh:
            current = fh.read()
    except OSError:
        current = ""
    if current != text:
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    return {"CONTAINERS_CONF_OVERRIDE": path}

def run(cmd, **kw):
    extra = containers_override_env()
    keep_err = kw.pop("keep_err", False)
    env = kw.get("env")
    if extra:
        env = os.environ.copy() if env is None else dict(env)
        env.update(extra)
        kw["env"] = env
    cmd = container_exec_argv(cmd, cwd=kw.get("cwd"), env=env)
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=kw.pop("timeout", 300), **kw)
    if r.returncode != 0:
        raise RuntimeError(command_error_line(r.stderr, r.stdout, f"{cmd[0]} failed"))
    out = r.stdout or ""
    if keep_err and r.stderr:
        out = out + ("" if not out or out.endswith("\n") else "\n") + r.stderr
    return out

def plugin_install(args):
    pid, repo, commit = str(args.get("id", "")), str(args.get("repo", "")), str(args.get("commit", ""))
    if not (PLUGIN_ID.match(pid) and ".." not in pid and REPO.match(repo) and SHA.match(commit)):
        raise RuntimeError("That plugin’s details don’t look right")
    if not shutil.which("omarchy-plugin-validate"):
        raise RuntimeError("This computer’s Omarchy doesn’t support plugins yet. Update Omarchy first.")
    pdir = os.path.expanduser("~/.config/omarchy/plugins")
    os.makedirs(pdir, exist_ok=True)
    target = os.path.join(pdir, pid)
    if os.path.exists(target):
        raise RuntimeError("That plugin is already installed")
    stage = os.path.join(pdir, f".add.tmp.{os.urandom(6).hex()}")
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0")
    try:
        if shutil.which("omarchy-git-url-check"):
            run(["omarchy-git-url-check", repo + ".git"])
        os.mkdir(stage)
        run(["git", "init", "-q"], cwd=stage, env=env)
        run(["git", "fetch", "-q", "--depth", "1", "--", repo + ".git", commit], cwd=stage, env=env)
        run(["git", "-c", "advice.detachedHead=false", "checkout", "-q", commit], cwd=stage, env=env)
        if run(["git", "rev-parse", "HEAD"], cwd=stage).strip() != commit:
            raise RuntimeError("The plugin’s code didn’t match the verified version")
        run(["omarchy-plugin-validate", stage])
        with open(os.path.join(stage, "manifest.json")) as f:
            if json.load(f).get("id") != pid:
                raise RuntimeError("The plugin’s manifest doesn’t match its listing")
        os.rename(stage, target)
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    subprocess.run(["omarchy-shell", "shell", "rescanPlugins"], capture_output=True, timeout=30)
    for _ in range(20):
        if subprocess.run(["omarchy-plugin-enable", pid], capture_output=True, timeout=30).returncode == 0:
            return True
        time.sleep(0.25)
    raise RuntimeError("Added, but it couldn’t be turned on. Turn it on from the Omarchy menu → Plugins.")

def plugin_remove(args):
    pid = str(args.get("id", ""))
    if not (PLUGIN_ID.match(pid) and ".." not in pid):
        raise RuntimeError("Unknown plugin")
    if not os.path.isdir(os.path.expanduser(f"~/.config/omarchy/plugins/{pid}")):
        raise RuntimeError("That plugin isn’t installed")
    run(["omarchy-plugin-remove", pid, "--yes"])
    return True

def theme_set(args):
    name = str(args.get("name", ""))
    if not THEME.match(name) or not shutil.which("omarchy-theme-set"):
        raise RuntimeError("That theme can’t be set here")
    run(["omarchy-theme-set", name], timeout=120)
    return True

def reboot(_args):
    if IS_WINDOWS:
        run(["shutdown", "/r", "/t", "0"], timeout=30, creationflags=_WIN_NO_WINDOW)
        return True
    if IS_MAC:
        _mac_power("restart")
        return True
    if shutil.which("systemctl"):
        run(["systemctl", "reboot"], timeout=30)
    else:
        run(["reboot"], timeout=30)
    return True

APP_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$")

_LIBRARY_KEY = re.compile(r"^[A-Z][A-Z0-9_]{0,40}$")
_CLOCK_FILES = {"/etc/localtime", "/etc/timezone"}
_REFUSED_ROOTS = ("/root", "/boot", "/proc", "/run/user", "/var/lib", "/usr", "/bin", "/sbin")

def _library_home(home):
    base = os.path.expanduser("~") if not home else str(home)
    base = os.path.abspath(base).rstrip("/") or "/"
    bases = [base]
    if os.path.exists(base):
        real = os.path.realpath(base)
        if real not in bases:
            bases.append(real)
    return bases

def _refused_library_path(path, bases):
    """Same places the server refuses, judged after the destination has resolved links."""
    if path in _CLOCK_FILES:
        return False
    if path in ("/", "/home") or path in bases:
        return True
    if any(path == root or path.startswith(root + "/") for root in _REFUSED_ROOTS):
        return True
    if path == "/etc" or path.startswith("/etc/"):
        return True
    for base in bases:
        if path == base or path.startswith(base + "/"):
            return any(part.startswith(".") for part in path[len(base):].split("/") if part)
    return path.startswith("/home/")

def _checked_library_path(path, home):
    """The folder this computer will lend, or None when the value is not a path. Refused links raise."""
    path = str(path or "").rstrip("/")
    if not path.startswith("/") or "\0" in path or "\n" in path or "\r" in path:
        return None
    bases = _library_home(home)
    probe = path
    while not os.path.lexists(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    if not os.path.lexists(probe):
        raise RuntimeError(f"{path} isn’t a folder.")
    real_probe = os.path.realpath(probe)
    target = real_probe if probe == path else real_probe + path[len(probe):]
    if path not in _CLOCK_FILES and (_refused_library_path(path, bases) or _refused_library_path(target, bases)):
        raise RuntimeError(f"{path} leads outside the folders an app can use.")
    if not os.path.isdir(path):
        raise RuntimeError(f"{path} isn’t a folder.")
    return path if path in _CLOCK_FILES else os.path.realpath(path)

def library_paths(libraries, home=None):
    """Absolute library folders must already exist on this computer. `inside` is created with the app."""
    if not isinstance(libraries, dict):
        return
    for key, value in libraries.items():
        if not _LIBRARY_KEY.fullmatch(str(key)) or value == "inside":
            continue
        _checked_library_path(value, home)

def library_env(libraries, dest, home=None):
    if not isinstance(libraries, dict):
        return ""
    lines = []
    for key, value in libraries.items():
        if not _LIBRARY_KEY.fullmatch(str(key)):
            continue
        if value == "inside":
            folder = os.path.join(dest, "library", str(key).lower())
            os.makedirs(folder, mode=0o700, exist_ok=True)
            lines.append(f"{key}={folder}")
            continue
        checked = _checked_library_path(value, home)
        if checked is None:
            continue
        lines.append(f"{key}={checked}")
    return ("\n".join(lines) + "\n") if lines else ""

LAN_HELPER = "/usr/local/libexec/omarchy-connector/helper.py"
WIRED_NEEDED = "A wired connection is needed."
LAN_NAME_TAKEN = "A guest cannot use this server’s name."
LAN_NAME_USED = "That name is already used on this computer."
_APP_LAN_LOCK = threading.Lock()
IFNAME = re.compile(r"^[a-z0-9-]{1,15}$")
HOST_NETWORK_LINE = re.compile(r"""^(\s*)network_mode:\s*['"]?host['"]?\s*$""")
HOSTNAME_LINE = re.compile(r"""^(\s*)hostname:\s*['"]?([^'"\s]+)['"]?\s*$""")
SERVICE_KEY = re.compile(r"^([ \t]+)([A-Za-z0-9._-]+):\s*$")

def _sanitize_hostname(name):
    text = re.sub(r"[^a-z0-9-]+", "-", str(name or "").lower())
    text = re.sub(r"^-+|-+$", "", text)[:63]
    return re.sub(r"-+$", "", text)

def _hostname_taken(guest_host, server_host):
    published = _sanitize_hostname(guest_host)
    server = str(server_host or "")
    if not published or not server:
        return False
    short = server.split(".")[0]
    return published == _sanitize_hostname(server) or published == _sanitize_hostname(short)

def macvlan_name(app_id):
    name = "mc-%s" % app_id
    if IFNAME.fullmatch(name):
        return name
    return "mc-%s" % hashlib.sha256(str(app_id).encode("utf-8")).hexdigest()[:12]

def app_lan_hostname(app_id, server_host=None):
    host = _sanitize_hostname(app_id) or "app"
    server = socket.gethostname() if server_host is None else server_host
    if _hostname_taken(host, server):
        host = _sanitize_hostname("%s-app" % host) or "app"
    if _hostname_taken(host, server):
        host = "app"
    return host

def chosen_app_lan_name(app_id, lan_name, server_host=None):
    raw = str(lan_name or "").strip()
    if raw.lower().endswith(".local"):
        raw = raw[:-6]
    return _sanitize_hostname(raw) or app_lan_hostname(app_id, server_host)

def _compose_hostname(dest):
    try:
        with open(_compose_path(dest), encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        return ""
    _lines, services = _compose_services(text)
    names = [svc["name"] for svc in services]
    web = str(_read_lan_meta(dest).get("web") or "")
    if web in names:
        wanted = web
    elif "web" in names:
        wanted = "web"
    elif names:
        wanted = names[0]
    else:
        return ""
    for svc in services:
        if svc["name"] == wanted:
            return str(svc.get("hostname") or "")
    return ""

def _published_lan_name(app_id, dest):
    meta = _read_lan_meta(dest)
    if meta.get("lanName"):
        return chosen_app_lan_name(app_id, meta.get("lanName"))
    kept = _compose_hostname(dest)
    if kept:
        return chosen_app_lan_name(app_id, kept)
    return app_lan_hostname(app_id)

def _assert_chosen_lan_name(app_id, lan_name, dest_root):
    chosen = chosen_app_lan_name(app_id, lan_name)
    if _hostname_taken(chosen, socket.gethostname()):
        raise RuntimeError(LAN_NAME_TAKEN)
    if os.path.isdir(dest_root):
        for other in os.listdir(dest_root):
            if other == app_id or not APP_ID.match(other):
                continue
            other_dest = os.path.join(dest_root, other)
            meta = _read_lan_meta(other_dest)
            if meta.get("lanIdentity") is True and _published_lan_name(other, other_dest) == chosen:
                raise RuntimeError(LAN_NAME_USED)
    return chosen

def current_lan_link():
    try:
        route = str(run(["ip", "-o", "route", "show", "default"]) or "")
    except Exception:
        return {"ok": False, "reason": WIRED_NEEDED}
    match = re.search(r"^default\b.*\bdev\s+(\S+)", route, re.M)
    iface = match.group(1) if match else ""
    if not iface:
        return {"ok": False, "reason": WIRED_NEEDED}
    try:
        links = json.loads(run(["ip", "-j", "link", "show", "dev", iface]) or "[]")
    except Exception:
        return {"ok": False, "reason": WIRED_NEEDED}
    link = None
    if isinstance(links, list):
        link = next((row for row in links if isinstance(row, dict) and row.get("ifname") == iface), links[0] if links else None)
    link_type = str((link or {}).get("link_type") or "")
    kind = 1 if link_type == "ether" else int((link or {}).get("type") or 0)
    wireless = False
    try:
        wireless = bool(re.search(r"\bwifi\b", str(run(["ip", "-d", "link", "show", "dev", iface]) or ""), re.I))
    except Exception:
        wireless = False
    if not wireless:
        try:
            run(["ls", "/sys/class/net/%s/wireless" % iface])
            wireless = True
        except Exception:
            wireless = False
    if not wireless:
        try:
            info = str(run(["iw", "dev", iface, "info"]) or "")
            wireless = bool(re.search(r"^\s*Interface\s+\S+", info, re.M) or re.search(r"\btype\s+(managed|AP|IBSS|mesh point)\b", info))
        except Exception:
            wireless = False
    if wireless or kind != 1 or not iface:
        return {"ok": False, "reason": WIRED_NEEDED}
    return {"ok": True, "iface": iface}

def lan_link(_args=None):
    link = current_lan_link()
    return {"wiredLan": link.get("ok") is True}

def lan_helper(verb, args):
    return run(helper_exec_argv(["sudo", "-n", LAN_HELPER, verb, *args]))

def _compose_services(text):
    lines = str(text or "").splitlines()
    services = []
    current = None
    in_services = False
    service_indent = None
    for i, line in enumerate(lines):
        if re.match(r"^services:\s*$", line):
            in_services = True
            current = None
            service_indent = None
            continue
        if in_services and line and not line.startswith(" ") and not line.startswith("\t"):
            in_services = False
            current = None
        if not in_services:
            continue
        match = SERVICE_KEY.match(line)
        if match:
            indent = match.group(1)
            if service_indent is None:
                service_indent = indent
            if indent != service_indent:
                if current is not None:
                    current["end"] = i + 1
                continue
            current = {"name": match.group(2), "start": i, "end": i + 1, "host": False, "hostname": "", "indent": indent}
            services.append(current)
            continue
        if current is None:
            continue
        current["end"] = i + 1
        if HOST_NETWORK_LINE.match(line):
            current["host"] = True
        host_line = HOSTNAME_LINE.match(line)
        if host_line:
            current["hostname"] = host_line.group(2)
    return lines, services

def _page_port(value):
    try:
        port = int(value)
    except (TypeError, ValueError):
        return 0
    return port if 1 <= port <= 65535 else 0

def _drop_service_lan_network(lines):
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        match = re.match(r"^(\s*)networks:\s*$", line)
        if not match:
            out.append(line)
            i += 1
            continue
        indent = match.group(1)
        block = [line]
        i += 1
        while i < len(lines) and (not lines[i].strip() or lines[i].startswith(indent + " ") or lines[i].startswith(indent + "\t")):
            block.append(lines[i])
            i += 1
        kept = [block[0]]
        skip = False
        child = indent + "  "
        for row in block[1:]:
            if re.match(r"^%s-\s*lan\s*$" % re.escape(child), row):
                continue
            if re.match(r"^%slan:\s*$" % re.escape(child), row):
                skip = True
                continue
            if skip:
                if not row.strip() or row.startswith(child + " ") or row.startswith(child + "\t"):
                    continue
                skip = False
            kept.append(row)
        if any(row.strip() for row in kept[1:]):
            out.extend(kept)
    return out

def _strip_compose_lan_network(text):
    lines = str(text or "").splitlines()
    out = []
    i = 0
    while i < len(lines):
        if re.match(r"^networks:\s*$", lines[i]):
            block = [lines[i]]
            i += 1
            while i < len(lines) and (not lines[i] or lines[i][:1] in (" ", "\t")):
                block.append(lines[i])
                i += 1
            kept = [block[0]]
            skip = False
            for row in block[1:]:
                if re.match(r"^  lan:\s*$", row):
                    skip = True
                    continue
                if skip:
                    if not row.strip() or row.startswith("    "):
                        continue
                    skip = False
                kept.append(row)
            if any(row.strip() for row in kept[1:]):
                out.extend(kept)
            continue
        out.append(lines[i])
        i += 1
    body = "\n".join(out)
    return body + ("\n" if str(text or "").endswith("\n") or body else "")

def rewrite_app_lan_compose(app_id, text, lan_identity=False, web=None, iface="", macvlan="", port=0, lan_name=""):
    lines, services = _compose_services(text)
    guest = chosen_app_lan_name(app_id, lan_name) if lan_identity else app_lan_hostname(app_id)
    if not lan_identity:
        inserts = []
        for svc in services:
            if not svc["host"]:
                continue
            if svc["hostname"] and not _hostname_taken(svc["hostname"], socket.gethostname()):
                continue
            replaced = False
            prop = (svc.get("indent") or "  ") + "  "
            for i in range(svc["start"] + 1, svc["end"]):
                if HOSTNAME_LINE.match(lines[i]):
                    lines[i] = "%shostname: %s" % (prop, guest)
                    replaced = True
                    break
            if not replaced:
                inserts.append((svc["start"] + 1, "%shostname: %s" % (prop, guest)))
        for at, row in reversed(inserts):
            lines.insert(at, row)
        return "\n".join(lines) + ("\n" if str(text or "").endswith("\n") or lines else "")
    host_names = [svc["name"] for svc in services if svc["host"]]
    web_name = ""
    if isinstance(web, dict):
        web_name = str(web.get("service") or "")
    names = [svc["name"] for svc in services]
    if not host_names:
        if web_name in names:
            lan_names = [web_name]
        elif "web" in names:
            lan_names = ["web"]
        elif names:
            lan_names = [names[0]]
        else:
            lan_names = []
    else:
        lan_names = host_names
    page_port = _page_port(port)
    if not page_port and isinstance(web, dict):
        page_port = _page_port(web.get("port"))
    rebuilt = []
    i = 0
    while i < len(lines):
        line = lines[i]
        svc = next((row for row in services if row["start"] == i), None)
        if not svc:
            rebuilt.append(line)
            i += 1
            continue
        rebuilt.append(line)
        block = lines[svc["start"] + 1:svc["end"]]
        kept = []
        saw_host = False
        saw_name = False
        saw_ports = False
        prop = (svc.get("indent") or "  ") + "  "
        for item in block:
            if HOST_NETWORK_LINE.match(item):
                continue
            if HOSTNAME_LINE.match(item) and svc["name"] in lan_names:
                kept.append("%shostname: %s" % (prop, guest))
                saw_host = True
                continue
            if re.match(r"^\s*container_name:\s*", item):
                saw_name = True
                kept.append(item)
                continue
            if re.match(r"^\s*ports:\s*", item):
                saw_ports = True
                kept.append(item)
                continue
            kept.append(item)
        kept = _drop_service_lan_network(kept)
        if svc["name"] in lan_names:
            if not saw_host:
                kept.insert(0, "%shostname: %s" % (prop, guest))
            if not saw_name:
                kept.insert(0, "%scontainer_name: %s_%s_1" % (prop, app_id, svc["name"]))
            if host_names and page_port and not any("127.0.0.1:" in row for row in kept):
                if not saw_ports:
                    kept.append("%sports:" % prop)
                kept.append('%s  - "127.0.0.1:%s:%s"' % (prop, page_port, page_port))
        rebuilt.extend(kept)
        i = svc["end"]
    return _strip_compose_lan_network("\n".join(rebuilt) + ("\n" if str(text or "").endswith("\n") or rebuilt else ""))

def pin_app_container_names(app_id, text):
    lines, services = _compose_services(text)
    inserts = []
    for svc in services:
        if svc["host"]:
            continue
        saw_name = False
        for i in range(svc["start"] + 1, svc["end"]):
            if re.match(r"^\s*container_name:\s*", lines[i]):
                saw_name = True
                break
        if not saw_name:
            prop = (svc.get("indent") or "  ") + "  "
            inserts.append((svc["start"] + 1, "%scontainer_name: %s_%s_1" % (prop, app_id, svc["name"])))
    for at, row in reversed(inserts):
        lines.insert(at, row)
    return "\n".join(lines) + ("\n" if str(text or "").endswith("\n") or lines else "")

def _lan_meta_path(dest):
    return os.path.join(dest, "lan.json")

def _read_lan_meta(dest):
    try:
        with open(_lan_meta_path(dest), encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def _write_lan_meta(dest, meta):
    path = _lan_meta_path(dest)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(meta).encode())
    finally:
        os.close(fd)

def ensure_app_macvlan(app_id, dest, web=None, lan_name=""):
    link = current_lan_link()
    if not link.get("ok"):
        raise RuntimeError(link.get("reason") or WIRED_NEEDED)
    dev = macvlan_name(app_id)
    lan_helper("lan-macvlan-add", [link["iface"], dev])
    prev = _read_lan_meta(dest)
    meta = {"lanIdentity": True, "lanMacvlan": dev}
    chosen = chosen_app_lan_name(app_id, lan_name or prev.get("lanName") or "")
    if chosen:
        meta["lanName"] = chosen
    service = ""
    if isinstance(web, dict) and web.get("service"):
        service = str(web.get("service"))
    elif prev.get("web"):
        service = str(prev.get("web"))
    if service:
        meta["web"] = service
    _write_lan_meta(dest, meta)
    return link["iface"], dev

def drop_app_macvlan(dest):
    meta = _read_lan_meta(dest)
    dev = str(meta.get("lanMacvlan") or "")
    if not dev and meta.get("lanIdentity") is True:
        dev = macvlan_name(os.path.basename(dest.rstrip("/")))
    if not dev:
        return
    try:
        lan_helper("lan-macvlan-del", [dev])
    except Exception:
        pass

def _compose_path(dest):
    path = os.path.join(dest, "compose.yml")
    if not os.path.isfile(path) and os.path.isfile(os.path.join(dest, "compose.omarchy.yml")):
        return os.path.join(dest, "compose.omarchy.yml")
    return path

def lan_web_container(app_id, dest, web=None):
    path = _compose_path(dest)
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        text = ""
    lines, services = _compose_services(text)
    names = [svc["name"] for svc in services]
    wanted = ""
    if isinstance(web, dict):
        wanted = str(web.get("service") or "")
    if wanted not in names:
        wanted = str(_read_lan_meta(dest).get("web") or "")
    if wanted not in names:
        wanted = "web" if "web" in names else (names[0] if names else "")
    svc = next((row for row in services if row["name"] == wanted), None)
    if svc:
        for item in lines[svc["start"] + 1:svc["end"]]:
            match = re.match(r"""^\s*container_name:\s*['"]?([^'"\s]+)['"]?\s*$""", item)
            if match:
                return match.group(1)
    return "%s_%s_1" % (app_id, wanted or "web")

def app_lan_ipv4(app_id, dest):
    meta = _read_lan_meta(dest)
    if meta.get("lanIdentity") is not True:
        return ""
    container = lan_web_container(app_id, dest)
    engine = "podman" if shutil.which("podman") else "docker" if shutil.which("docker") else ""
    if engine not in ("podman", "docker"):
        return ""
    dev = str(meta.get("lanMacvlan") or macvlan_name(app_id))
    try:
        out = str(run([engine, "exec", container, "ip", "-4", "-o", "addr", "show", "dev", dev]) or "")
    except Exception:
        return ""
    match = re.search(r"\binet\s+(\d{1,3}(?:\.\d{1,3}){3})\b", out)
    return match.group(1) if match else ""

def attach_app_macvlan(app_id, dest, web=None):
    meta = _read_lan_meta(dest)
    if meta.get("lanIdentity") is not True:
        return
    container = lan_web_container(app_id, dest, web=web)
    engine = "podman" if shutil.which("podman") else "docker" if shutil.which("docker") else ""
    if engine not in ("podman", "docker"):
        raise RuntimeError("Podman isn’t on this computer, so this app can’t take a LAN address.")
    pid = str(run([engine, "inspect", "--format", "{{.State.Pid}}", container]) or "").strip()
    if re.fullmatch(r"[1-9][0-9]{0,9}", pid) is None:
        raise RuntimeError("That app isn’t running, so it can’t take a LAN address.")
    lan_helper("lan-macvlan-attach", [str(meta.get("lanMacvlan") or macvlan_name(app_id)), pid])

def protect_app_compose(app_id, dest, lan_identity=False, web=None, port=0):
    path = _compose_path(dest)
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        return
    iface = ""
    macvlan = ""
    if lan_identity:
        meta = _read_lan_meta(dest)
        if not web and meta.get("web"):
            web = {"service": meta.get("web")}
        if meta.get("lanIdentity") is not True:
            iface, macvlan = ensure_app_macvlan(app_id, dest, web=web)
        else:
            iface, macvlan = "", str(meta.get("lanMacvlan") or macvlan_name(app_id))
        lan_name = str(meta.get("lanName") or "")
    else:
        lan_name = ""
    next_text = rewrite_app_lan_compose(app_id, text, lan_identity=lan_identity, web=web, iface=iface, macvlan=macvlan, port=port, lan_name=lan_name)
    if next_text != text:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, next_text.encode())
        finally:
            os.close(fd)

def ensure_unqualified_registries():
    config_home = os.environ.get("XDG_CONFIG_HOME")
    if not config_home:
        home = os.environ.get("HOME") or os.path.expanduser("~")
        config_home = os.path.join(home, ".config")
    path = os.path.join(config_home, "containers", "registries.conf")
    if os.path.isfile(path):
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write('unqualified-search-registries = ["docker.io"]\n')

def app_install(args):
    apps = (args or {}).get("apps")
    if not isinstance(apps, list) or not apps:
        raise RuntimeError("Nothing to install")
    checked = []
    for app in apps:
        app_id = str((app or {}).get("appId", ""))
        compose = (app or {}).get("compose")
        if not APP_ID.match(app_id) or ".." in app_id or not isinstance(compose, str) or not compose or len(compose) > 200_000 or "\0" in compose:
            raise RuntimeError("That app can’t be installed here")
        libraries = (app or {}).get("libraries") if isinstance((app or {}).get("libraries"), dict) else {}
        library_paths(libraries)
        lan_identity = (app or {}).get("lanIdentity") is True
        lan_name = str((app or {}).get("lanName") or "") if lan_identity else ""
        web = (app or {}).get("web") if isinstance((app or {}).get("web"), dict) else None
        port = _page_port((app or {}).get("port"))
        checked.append((app_id, compose, libraries, lan_identity, web, port, lan_name))
    if not shutil.which("podman") and not shutil.which("docker"):
        raise RuntimeError("Podman isn’t on this computer, so this app can’t be installed here.")
    root = os.path.expanduser("~/.local/share/omarchy-connector/apps")
    os.makedirs(root, mode=0o700, exist_ok=True)
    for app_id, compose, libraries, lan_identity, web, port, lan_name in checked:
        dest = os.path.join(root, app_id)
        existed = os.path.isdir(dest)
        prev_lan = {}
        prev_compose = None
        prev_compose_path = None
        prev_env = None
        claimed_lan = False
        mutated = False
        held_lan = False
        replaced = False
        try:
            if lan_identity:
                _APP_LAN_LOCK.acquire()
                held_lan = True
                existed = os.path.isdir(dest)
                prev_lan = _read_lan_meta(dest) if existed else {}
                if existed:
                    compose_path = _compose_path(dest)
                    env_path = os.path.join(dest, ".env")
                    if os.path.isfile(compose_path):
                        prev_compose_path = compose_path
                        with open(compose_path, encoding="utf-8") as fh:
                            prev_compose = fh.read()
                    if os.path.isfile(env_path):
                        with open(env_path, encoding="utf-8") as fh:
                            prev_env = fh.read()
                lan_name = _assert_chosen_lan_name(app_id, lan_name, root)
                os.makedirs(dest, mode=0o700, exist_ok=True)
                mutated = True
                env_text = library_env(libraries, dest)
                if env_text:
                    env_path = os.path.join(dest, ".env")
                    env_fd = os.open(env_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                    try:
                        os.write(env_fd, env_text.encode())
                    finally:
                        os.close(env_fd)
                iface, macvlan = ensure_app_macvlan(app_id, dest, web=web, lan_name=lan_name)
                claimed_lan = True
            else:
                os.makedirs(dest, mode=0o700, exist_ok=True)
                env_text = library_env(libraries, dest)
                if env_text:
                    env_path = os.path.join(dest, ".env")
                    env_fd = os.open(env_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                    try:
                        os.write(env_fd, env_text.encode())
                    finally:
                        os.close(env_fd)
                iface = ""
                macvlan = ""
            compose = rewrite_app_lan_compose(app_id, compose, lan_identity=lan_identity, web=web, iface=iface, macvlan=macvlan, port=port, lan_name=lan_name)
            compose = pin_app_container_names(app_id, compose)
            path = os.path.join(dest, "compose.yml")
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, compose.encode())
            finally:
                os.close(fd)
            replaced = True
            # An install that failed before this version may have left its containers under the old project
            # name (the app id), holding the container names pinned above. Take them down first; volumes stay.
            try:
                run(_compose_engine() + ["-p", app_id, "-f", "compose.yml", "down", "--remove-orphans"], cwd=dest, timeout=120)
            except Exception:
                pass
            try:
                ensure_unqualified_registries()
                _compose(dest, "up", "-d")
                if lan_identity:
                    attach_app_macvlan(app_id, dest, web=web)
            except RuntimeError as e:
                raise RuntimeError(str(e) or "Podman isn’t on this computer, so this app can’t be installed here.") from e
        except Exception:
            live_lan = existed and mutated and prev_compose is not None and prev_lan.get("lanIdentity") is True
            if lan_identity and live_lan:
                _write_lan_meta(dest, prev_lan)
                fd = os.open(prev_compose_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                try:
                    os.write(fd, prev_compose.encode())
                finally:
                    os.close(fd)
                new_compose = os.path.join(dest, "compose.yml")
                if prev_compose_path != new_compose and os.path.isfile(new_compose):
                    try:
                        os.remove(new_compose)
                    except OSError:
                        pass
            elif lan_identity and claimed_lan:
                drop_app_macvlan(dest)
                if existed:
                    try:
                        os.remove(_lan_meta_path(dest))
                    except OSError:
                        pass
            if existed and mutated:
                env_path = os.path.join(dest, ".env")
                if prev_env is not None:
                    env_fd = os.open(env_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                    try:
                        os.write(env_fd, prev_env.encode())
                    finally:
                        os.close(env_fd)
                elif os.path.isfile(env_path):
                    try:
                        os.remove(env_path)
                    except OSError:
                        pass
            if live_lan and replaced:
                try:
                    _compose(dest, "down", "--remove-orphans")
                except Exception:
                    pass
                try:
                    _compose(dest, "up", "-d")
                    attach_app_macvlan(app_id, dest)
                except Exception:
                    pass
            if not existed and os.path.isdir(dest):
                shutil.rmtree(dest, ignore_errors=True)
            raise
        finally:
            if held_lan:
                _APP_LAN_LOCK.release()
    return True

MOVE_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}--[0-9]{10,16}\.tar\.gz$")
VOLUME_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$")

def _app_id(value):
    app_id = str(value or "")
    if not APP_ID.match(app_id) or ".." in app_id:
        raise RuntimeError("Unknown app")
    return app_id

def _apps_root():
    root = os.path.expanduser("~/.local/share/omarchy-connector/apps")
    os.makedirs(root, mode=0o700, exist_ok=True)
    return root

_PORT_MAP = re.compile(r"""^[\s-]*['"]?(?:(?:\d{1,3}\.){3}\d{1,3}:)?(\d{1,5}):(\d{1,5})(?:/(?:tcp|udp))?['"]?\s*$""")
_LISTING_PORT = re.compile(r"""port:\s*['"]?(\d{1,5})['"]?\s*$""")
_HOST_NETWORK = re.compile(r"""(^|\n)\s*network_mode:\s*['"]?host['"]?\s*($|\n)""")

def published_host_ports(text):
    """Host ports a compose file publishes. The container's own port is the number after the colon."""
    ports = []
    for line in str(text or "").splitlines():
        match = _PORT_MAP.match(line.strip())
        if not match:
            continue
        host = int(match.group(1))
        if 1 <= host <= 65535 and host not in ports:
            ports.append(host)
    return ports

def listing_page_port(text):
    """The page port from an app listing: the top-level port, or the one under web:."""
    top = 0
    web = 0
    in_web = False
    for line in str(text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        match = _LISTING_PORT.match(stripped)
        if indent == 0:
            in_web = stripped.startswith("web:")
            if match:
                top = int(match.group(1))
        elif in_web and match:
            web = int(match.group(1))
    port = top or web
    return port if 1 <= port <= 65535 else 0

def app_page_ports(compose, listing, host_network=None):
    """Ports this app actually listens on. A published port wins. Host networking uses the listing."""
    published = published_host_ports(compose)
    if published:
        return published
    if host_network is None:
        host_network = bool(_HOST_NETWORK.search(str(compose or "")))
    if host_network:
        port = listing_page_port(listing)
        return [port] if port else []
    return []

def _read_app_text(dest, names):
    for name in names:
        path = os.path.join(dest, name)
        if os.path.isfile(path):
            with open(path, encoding="utf-8", errors="replace") as fh:
                return fh.read(200_000)
    return ""

def app_tunnel_port(app_id, port, root=None):
    """The port a page tunnel may dial: 127.0.0.1, and only a port this app publishes."""
    app_id = _app_id(app_id)
    try:
        listen = int(port)
    except (TypeError, ValueError):
        raise RuntimeError("That app has no page on this computer")
    if listen < 1 or listen > 65535:
        raise RuntimeError("That app has no page on this computer")
    base = root if root is not None else _apps_root()
    dest = os.path.join(base, app_id)
    if not os.path.isdir(dest):
        raise RuntimeError("That app isn’t on this computer")
    compose = _read_app_text(dest, ("compose.yml", "compose.omarchy.yml"))
    listing = _read_app_text(dest, ("omarchy-app.yml", "app.yml"))
    if listen not in app_page_ports(compose, listing):
        raise RuntimeError("That app has no page on this computer")
    return listen

def _moves_dir():
    root = os.path.expanduser("~/.local/share/omarchy-connector/app-moves")
    os.makedirs(root, mode=0o700, exist_ok=True)
    return root

def _move_path(file):
    name = str(file or "")
    if not MOVE_FILE.match(name):
        raise RuntimeError("Unknown archive")
    return os.path.join(_moves_dir(), name)

def _cmd_ok(argv):
    try:
        return subprocess.run(container_exec_argv(argv), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False

def app_runtime_missing(podman, docker, compose, volumes):
    """What this computer still needs before an app can move here. A named volume needs Podman."""
    missing = []
    if not (podman or (docker and not volumes)):
        missing.append("podman")
    if not compose:
        missing.append("compose")
    return missing

def app_runtime(args):
    volumes = bool((args or {}).get("volumes"))
    podman = bool(shutil.which("podman"))
    docker = bool(shutil.which("docker"))
    compose = False
    if podman and (shutil.which("podman-compose") or shutil.which("docker-compose") or _cmd_ok(["podman", "compose", "version"])):
        compose = True
    elif docker and (shutil.which("docker-compose") or _cmd_ok(["docker", "compose", "version"])):
        compose = True
    missing = app_runtime_missing(podman, docker, compose, volumes)
    return {"ok": not missing, "missing": missing}

def _compose_engine():
    if shutil.which("podman"):
        return ["podman", "compose"]
    if shutil.which("docker"):
        return ["docker", "compose"]
    raise RuntimeError("Podman isn’t on this computer, so this app can’t be moved here.")

def _ps_rows(text):
    raw = str(text or "").strip()
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        return [parsed]
    if isinstance(parsed, list):
        return [row for row in parsed if isinstance(row, dict)]
    rows = []
    for line in raw.splitlines():
        line = line.strip()
        if not line or line[0] not in "{[":
            continue
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict):
            rows.append(item)
        elif isinstance(item, list):
            rows.extend(row for row in item if isinstance(row, dict))
    return rows

def compose_reports_running(text):
    """True only when a container list shows one still running. An immediate exit is not a successful start."""
    for row in _ps_rows(text):
        if str(row.get("State") or row.get("state") or "").lower() == "running":
            return True
    return False

def compose_project_running(text, project):
    """True when this compose project has a running container. podman-compose has no ps --format json."""
    project = str(project or "")
    if not project:
        return False
    for row in _ps_rows(text):
        if str(row.get("State") or row.get("state") or "").lower() != "running":
            continue
        labels = row.get("Labels") or row.get("labels") or {}
        if isinstance(labels, str):
            parsed = {}
            for part in labels.split(","):
                if "=" in part:
                    key, value = part.split("=", 1)
                    parsed[key.strip()] = value.strip()
            labels = parsed
        if not isinstance(labels, dict):
            labels = {}
        labeled = str(labels.get("com.docker.compose.project") or labels.get("io.podman.compose.project") or "")
        if labeled:
            if labeled == project:
                return True
            continue
        names = row.get("Names") or row.get("names") or row.get("Name") or row.get("name") or ""
        if isinstance(names, str):
            names = [names]
        for name in names if isinstance(names, list) else []:
            text_name = str(name)
            if text_name == project or text_name.startswith(project + "-") or text_name.startswith(project + "_"):
                return True
    return False

def _compose_files(dest):
    files = ["-f", "compose.yml"]
    if os.path.isfile(os.path.join(dest, "compose.usb.yml")):
        files += ["-f", "compose.usb.yml"]
    return files

def _compose(dest, *args, **kw):
    app_id = os.path.basename(dest)
    if not os.path.isfile(os.path.join(dest, "compose.yml")) and os.path.isfile(os.path.join(dest, "compose.omarchy.yml")):
        shutil.copyfile(os.path.join(dest, "compose.omarchy.yml"), os.path.join(dest, "compose.yml"))
    env = os.environ.copy()
    env["APP_DATA_DIR"] = dest
    env["APP_DATA_ROOT"] = dest
    return run(_compose_engine() + ["-p", f"omarchy-{app_id}", *_compose_files(dest), *args], cwd=dest, env=env, timeout=kw.get("timeout", 600), keep_err=kw.get("keep_err", False))

def _assert_compose_running(dest):
    app_id = os.path.basename(dest)
    project = "omarchy-%s" % app_id
    engine = "podman" if shutil.which("podman") else "docker"
    if not shutil.which(engine):
        raise RuntimeError("The app started, then stopped. The copy on the old computer was left in place.")
    text = run([engine, "ps", "-a", "--format", "json"], timeout=60)
    if not compose_project_running(text, project):
        raise RuntimeError("The app started, then stopped. The copy on the old computer was left in place.")

def _remember_volume(names, src):
    src = str(src or "").strip().strip("'\"")
    if not src or src.startswith(("/", ".", "~", "$")) or "${" in src:
        return
    if VOLUME_NAME.match(src) and src not in names:
        names.append(src)

def _logical_volumes(compose_text):
    names = []
    for line in str(compose_text or "").splitlines():
        stripped = line.strip()
        if stripped.startswith("- "):
            body = stripped[2:].strip().strip("'\"")
            if body.startswith(("type:", "source:", "target:", "read_only:", "consistency:")):
                if body.startswith("source:"):
                    _remember_volume(names, body.split(":", 1)[1])
            else:
                _remember_volume(names, body.split(":", 1)[0])
        elif stripped.startswith("source:"):
            _remember_volume(names, stripped.split(":", 1)[1])
    return names

def _volume_names(app_id, logical):
    return [f"omarchy-{app_id}_{logical}", f"{app_id}_{logical}", logical]

def _export_volumes(app_id, compose_text, folder):
    logicals = _logical_volumes(compose_text)
    if not logicals:
        return
    os.makedirs(folder, mode=0o700, exist_ok=True)
    if not shutil.which("podman"):
        raise RuntimeError("This app keeps data in a Podman volume, and Podman isn’t available to read it.")
    try:
        listed = json.loads(run(["podman", "volume", "ls", "--format", "json"], timeout=60) or "[]")
    except (RuntimeError, ValueError) as e:
        raise RuntimeError("This app keeps data in a Podman volume, and that volume couldn’t be read.") from e
    if not isinstance(listed, list):
        raise RuntimeError("This app keeps data in a Podman volume, and that volume couldn’t be read.")
    have = {str(row.get("Name") or "") for row in listed if isinstance(row, dict)}
    for logical in logicals:
        found = next((name for name in _volume_names(app_id, logical) if name in have), "")
        if not found:
            continue
        run(["podman", "volume", "export", found, "-o", os.path.join(folder, f"{logical}.tar")], timeout=60 * 60)

def _access_denied(exc):
    current = exc
    seen = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, PermissionError):
            return True
        if isinstance(current, OSError) and current.errno in (errno.EACCES, errno.EPERM):
            return True
        current = current.__cause__ or current.__context__
    return "permission denied" in str(exc).lower()

def archive_owner_mode(text):
    try:
        data = json.loads(text or "")
    except ValueError:
        return ""
    if isinstance(data, dict) and data.get("archiveOwners") == "podman-namespace":
        return "podman-namespace"
    return ""

def _archive_owner_mode_file(path):
    listed = subprocess.run(["tar", "-xOf", path, "record.json"], capture_output=True, timeout=60)
    if listed.returncode != 0 or not listed.stdout:
        return ""
    return archive_owner_mode(listed.stdout[:65536].decode("utf-8", "replace"))

def namespace_tar_pack(out, parent, app_id, stage, extras):
    cmd = ["podman", "unshare", "tar", "--numeric-owner", "-czf", out, "-C", parent, app_id]
    if extras:
        cmd.extend(["-C", stage, *extras])
    return cmd

def namespace_tar_extract(archive, dest):
    return ["podman", "unshare", "tar", "--numeric-owner", "-xzf", archive, "-C", dest]

def _write_namespace_record(stage):
    path = os.path.join(stage, "record.json")
    data = {"archiveOwners": "podman-namespace"}
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as fh:
                old = json.load(fh)
            if isinstance(old, dict):
                data = old
                data["archiveOwners"] = "podman-namespace"
        except (OSError, ValueError):
            data = {"archiveOwners": "podman-namespace"}
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(data).encode())
    finally:
        os.close(fd)

def _assert_archive_listing(path, app_id):
    names = subprocess.run(["tar", "-tzf", path], capture_output=True, text=True, timeout=120)
    if names.returncode != 0:
        raise RuntimeError("That archive isn’t safe")
    for line in names.stdout.splitlines():
        if line and _unsafe_member(line, app_id):
            raise RuntimeError("That archive isn’t safe")
    kinds = subprocess.run(["tar", "-tvzf", path], capture_output=True, text=True, timeout=120)
    if kinds.returncode != 0:
        raise RuntimeError("That archive isn’t safe")
    for line in kinds.stdout.splitlines():
        if line and line[0] not in "dlh-":
            raise RuntimeError("That archive isn’t safe")

def _rm_tree(path):
    if not path or not os.path.exists(path):
        return
    if shutil.which("podman"):
        try:
            run(["podman", "unshare", "rm", "-rf", path], timeout=180)
            if not os.path.exists(path):
                return
        except RuntimeError:
            pass
    shutil.rmtree(path, ignore_errors=True)

def _pack_app_archive(out, src, app_id, stage):
    parent = os.path.dirname(src)
    volumes = os.path.join(stage, "volumes")
    env_path = ""
    try:
        env_path = _stage_env(src, stage)
        with tarfile.open(out, "w:gz") as tar:
            tar.add(src, arcname=app_id)
            if os.path.isdir(volumes):
                tar.add(volumes, arcname="volumes")
            if env_path:
                tar.add(env_path, arcname="env.json")
        return
    except (OSError, tarfile.TarError) as exc:
        if not _access_denied(exc):
            raise
        try:
            os.unlink(out)
        except OSError:
            pass
        if not shutil.which("podman"):
            raise RuntimeError("This app’s files belong to its container, and Podman isn’t available to pack them.") from exc
        _write_namespace_record(stage)
        extras = ["record.json"]
        if env_path:
            extras.append("env.json")
        if os.path.isdir(volumes):
            extras.append("volumes")
        run(namespace_tar_pack(out, parent, app_id, stage, extras), timeout=60 * 60)

def _unsafe_member(name, app_id):
    norm = str(name or "").replace("\\", "/").lstrip("./")
    while norm.startswith("./"):
        norm = norm[2:]
    norm = norm.rstrip("/")
    if not norm or norm.startswith("/") or ".." in norm.split("/"):
        return True
    if norm in ("record.json", "env.json", "volumes"):
        return False
    if norm == app_id or norm.startswith(app_id + "/"):
        return False
    if norm.startswith("volumes/"):
        rest = norm[len("volumes/"):]
        if not rest.endswith(".tar"):
            return True
        return not VOLUME_NAME.match(rest[:-4])
    return True

def _safe_extract(path, dest_root, app_id):
    if _archive_owner_mode_file(path) == "podman-namespace":
        _assert_archive_listing(path, app_id)
        if not shutil.which("podman"):
            raise RuntimeError("This app’s files belong to its container, and Podman isn’t available to restore them.")
        run(namespace_tar_extract(path, dest_root), timeout=60 * 60)
        return
    with tarfile.open(path, "r:gz") as tar:
        members = []
        for member in tar.getmembers():
            if _unsafe_member(member.name, app_id):
                raise RuntimeError("That archive isn’t safe")
            members.append(member)
        kwargs = {"members": members}
        if hasattr(tarfile, "data_filter"):
            kwargs["filter"] = "data"
        tar.extractall(dest_root, **kwargs)

def _write_move_env(dest, raw):
    lines = [f"APP_DATA_DIR={dest}", f"APP_DATA_ROOT={dest}"]
    if isinstance(raw, dict):
        for key, value in list(raw.items())[:64]:
            name = str(key)
            if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", name) or name in ("APP_DATA_DIR", "APP_DATA_ROOT"):
                continue
            text = str(value)
            if text.startswith("__APP__"):
                text = dest + text[len("__APP__"):]
            if not text or "\n" in text or "\0" in text or len(text) > 2000:
                continue
            lines.append(f"{name}={text}")
    path = os.path.join(dest, ".env.move")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, ("\n".join(lines) + "\n").encode())
    finally:
        os.close(fd)
    env_path = os.path.join(dest, ".env")
    if not os.path.exists(env_path):
        os.replace(path, env_path)
    else:
        os.unlink(path)

def _import_volumes(app_id, folder):
    if not os.path.isdir(folder):
        return
    tars = [name for name in os.listdir(folder) if name.endswith(".tar")]
    if not tars:
        return
    if not shutil.which("podman"):
        raise RuntimeError("This app keeps data in a Podman volume, and Podman isn’t available to restore it.")
    for name in sorted(tars):
        logical = name[:-4]
        if not VOLUME_NAME.match(logical):
            raise RuntimeError("That archive isn’t safe")
        target = f"omarchy-{app_id}_{logical}"
        try:
            run(["podman", "volume", "create", target], timeout=60)
        except RuntimeError:
            pass
        run(["podman", "volume", "import", target, os.path.join(folder, name)], timeout=60 * 60)

def _stage_env(src, stage):
    existing = os.path.join(src, "env.json")
    if os.path.isfile(existing):
        return existing
    dotenv = os.path.join(src, ".env")
    if not os.path.isfile(dotenv):
        return ""
    out = {}
    with open(dotenv, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            text = line.strip()
            if not text or text.startswith("#") or "=" not in text:
                continue
            key, value = text.split("=", 1)
            key = key.strip()
            value = value.strip().strip("'\"")
            if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key) or key in ("APP_DATA_DIR", "APP_DATA_ROOT"):
                continue
            if value.startswith(src):
                value = "__APP__" + value[len(src):]
            elif value.startswith("/"):
                continue
            if (not value) or ("\n" in value) or ("\0" in value) or len(value) > 2000:
                continue
            out[key] = value
            if len(out) >= 64:
                break
    if not out:
        return ""
    dest = os.path.join(stage, "env.json")
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(out).encode())
    finally:
        os.close(fd)
    return dest

def app_export_begin(args):
    app_id = _app_id((args or {}).get("appId"))
    src = os.path.join(_apps_root(), app_id)
    if not os.path.isdir(src):
        raise RuntimeError("That app isn’t installed")
    stopped = False
    try:
        _compose(src, "stop")
        stopped = True
    except RuntimeError:
        pass
    drop_app_macvlan(src)
    compose_text = ""
    for candidate in ("compose.yml", "compose.omarchy.yml"):
        path = os.path.join(src, candidate)
        if os.path.isfile(path):
            with open(path, encoding="utf-8", errors="replace") as fh:
                compose_text = fh.read()
            break
    stamp = str(int(time.time() * 1000))
    file = f"{app_id}--{stamp}.tar.gz"
    out = _move_path(file)
    stage = os.path.join(_moves_dir(), ".%s-%s" % (app_id, stamp))
    os.makedirs(stage, mode=0o700, exist_ok=True)
    try:
        try:
            _export_volumes(app_id, compose_text, os.path.join(stage, "volumes"))
            meta = _read_lan_meta(src)
            if meta.get("lanIdentity") is True and not meta.get("lanName"):
                meta["lanName"] = _published_lan_name(app_id, src)
                _write_lan_meta(src, meta)
            _pack_app_archive(out, src, app_id, stage)
        except Exception:
            if os.path.isdir(src):
                try:
                    _compose(src, "up", "-d")
                    meta = _read_lan_meta(src)
                    if meta.get("lanIdentity") is True:
                        web = {"service": meta.get("web")} if meta.get("web") else None
                        ensure_app_macvlan(app_id, src, web=web)
                        attach_app_macvlan(app_id, src, web=web)
                except RuntimeError:
                    pass
            try:
                os.unlink(out)
            except OSError:
                pass
            raise
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    return {"file": file, "size": os.path.getsize(out)}

def app_export_abort(args):
    app_id = _app_id((args or {}).get("appId"))
    try:
        app_export_delete(args)
    except RuntimeError:
        pass
    dest = os.path.join(_apps_root(), app_id)
    if os.path.isdir(dest):
        _compose(dest, "up", "-d")
        meta = _read_lan_meta(dest)
        if meta.get("lanIdentity") is True:
            web = {"service": meta.get("web")} if meta.get("web") else None
            try:
                ensure_app_macvlan(app_id, dest, web=web)
                attach_app_macvlan(app_id, dest, web=web)
            except Exception:
                pass
    return True

def app_export_chunk(args):
    path = _move_path((args or {}).get("file"))
    offset = int((args or {}).get("offset") or 0)
    length = int((args or {}).get("length") or 0)
    if offset < 0 or length < 1 or length > 1024 * 1024:
        raise RuntimeError("Bad copy window")
    with open(path, "rb") as fh:
        fh.seek(offset)
        blob = fh.read(length)
    return {"data": base64.b64encode(blob).decode(), "bytes": len(blob)}

def app_export_delete(args):
    try:
        os.unlink(_move_path((args or {}).get("file")))
    except OSError:
        pass
    return True

def app_import_begin(args):
    app_id = _app_id((args or {}).get("appId"))
    if os.path.isdir(os.path.join(_apps_root(), app_id)):
        raise RuntimeError("That app is already on this computer")
    file = f"{app_id}--{int(time.time())}.tar.gz"
    path = _move_path(file)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.close(fd)
    return {"file": file}

def app_import_chunk(args):
    path = _move_path((args or {}).get("file"))
    offset = int((args or {}).get("offset") or 0)
    if offset < 0:
        raise RuntimeError("Bad copy window")
    blob = base64.b64decode(str((args or {}).get("data") or ""), validate=True)
    if len(blob) > 1024 * 1024:
        raise RuntimeError("Bad copy window")
    with open(path, "r+b") as fh:
        fh.seek(offset)
        fh.write(blob)
    return True

def app_import_finish(args):
    app_id = _app_id((args or {}).get("appId"))
    path = _move_path((args or {}).get("file"))
    root = _apps_root()
    dest = os.path.join(root, app_id)
    if os.path.isdir(dest):
        raise RuntimeError("That app is already on this computer")
    stage = os.path.join(_moves_dir(), ".in-%s-%d" % (app_id, int(time.time() * 1000)))
    os.makedirs(stage, mode=0o700)
    try:
        _safe_extract(path, stage, app_id)
        src = os.path.join(stage, app_id)
        if not os.path.isdir(src):
            raise RuntimeError("That archive has no app")
        os.rename(src, dest)
        plan = (args or {}).get("moveStorage")
        if not isinstance(plan, dict):
            record_path = os.path.join(stage, "record.json")
            if os.path.isfile(record_path):
                try:
                    with open(record_path, encoding="utf-8") as fh:
                        loaded = json.load(fh)
                    if isinstance(loaded, dict) and isinstance(loaded.get("moveStorage"), dict):
                        plan = loaded["moveStorage"]
                except (OSError, ValueError):
                    plan = None
        apply_move_storage(dest, plan)
        raw_env = {}
        env_path = os.path.join(stage, "env.json")
        if os.path.isfile(env_path):
            try:
                with open(env_path, encoding="utf-8") as fh:
                    loaded = json.load(fh)
                if isinstance(loaded, dict):
                    raw_env = loaded
            except (OSError, ValueError):
                raw_env = {}
        try:
            _import_volumes(app_id, os.path.join(stage, "volumes"))
            _write_move_env(dest, raw_env)
            record = {}
            record_path = os.path.join(stage, "record.json")
            if os.path.isfile(record_path):
                try:
                    with open(record_path, encoding="utf-8") as fh:
                        loaded = json.load(fh)
                    if isinstance(loaded, dict):
                        record = loaded
                except (OSError, ValueError):
                    record = {}
            meta = _read_lan_meta(dest)
            lan_on = meta.get("lanIdentity") is True or record.get("lanIdentity") is True
            web = None
            if lan_on:
                written = {"lanIdentity": True, "lanMacvlan": str(meta.get("lanMacvlan") or record.get("lanMacvlan") or macvlan_name(app_id))}
                kept = str(meta.get("lanName") or record.get("lanName") or _compose_hostname(dest) or "")
                with _APP_LAN_LOCK:
                    lan_name = _assert_chosen_lan_name(app_id, kept, root)
                    written["lanName"] = lan_name
                    service = str(meta.get("web") or record.get("lanWeb") or record.get("web") or "")
                    if service:
                        written["web"] = service
                        web = {"service": service}
                    _write_lan_meta(dest, written)
                    protect_app_compose(app_id, dest, lan_identity=True, web=web)
                    ensure_app_macvlan(app_id, dest, web=web, lan_name=written.get("lanName") or "")
            else:
                protect_app_compose(app_id, dest, lan_identity=False)
            ensure_unqualified_registries()
            _compose(dest, "up", "-d")
            _assert_compose_running(dest)
            if lan_on:
                attach_app_macvlan(app_id, dest, web=web)
        except Exception:
            try:
                _compose(dest, "down", "--volumes", "--remove-orphans")
            except RuntimeError:
                pass
            drop_app_macvlan(dest)
            _rm_tree(dest)
            raise
    finally:
        _rm_tree(stage)
        try:
            os.unlink(path)
        except OSError:
            pass
    return True

def app_remove(args):
    app_id = _app_id((args or {}).get("appId"))
    dest = os.path.join(_apps_root(), app_id)
    if os.path.isdir(dest):
        try:
            _compose(dest, "down", "--volumes", "--remove-orphans")
        except RuntimeError:
            pass
        drop_app_macvlan(dest)
        _rm_tree(dest)
    return True

def _row_names(row):
    names = row.get("Names") or row.get("names") or row.get("Name") or row.get("name") or ""
    if isinstance(names, str):
        return [names]
    if isinstance(names, list):
        return [str(name) for name in names if name]
    return []

def _row_labels(row):
    labels = row.get("Labels") or row.get("labels") or {}
    if isinstance(labels, str):
        parsed = {}
        for part in labels.split(","):
            if "=" in part:
                key, value = part.split("=", 1)
                parsed[key.strip()] = value.strip()
        return parsed
    return labels if isinstance(labels, dict) else {}

def _row_in_project(row, project):
    if str(row.get("State") or row.get("state") or "").lower() != "running":
        return False
    labels = _row_labels(row)
    labeled = str(labels.get("com.docker.compose.project") or labels.get("io.podman.compose.project") or "")
    if labeled:
        return labeled == project
    for name in _row_names(row):
        if name == project or name.startswith(project + "-") or name.startswith(project + "_"):
            return True
    return False

def app_shell_container(text, project):
    """The running container for this compose project. The name is checked before it is executed."""
    project = str(project or "")
    if not project:
        return ""
    for row in _ps_rows(text):
        if not _row_in_project(row, project):
            continue
        for name in _row_names(row):
            if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,128}", name):
                return name
    return ""

def app_shell_argv(app_id, ps_text=None, engine=None):
    """A shell in that app's container. The browser does not choose the command or the container."""
    app_id = _app_id(app_id)
    project = "omarchy-%s" % app_id
    engine = engine or ("podman" if shutil.which("podman") else "docker" if shutil.which("docker") else "")
    if engine not in ("podman", "docker"):
        raise RuntimeError("Podman isn’t on this computer, so this app has no terminal.")
    if ps_text is None:
        ps_text = run([engine, "ps", "--format", "json"], timeout=30)
    name = app_shell_container(ps_text, project)
    if not name:
        raise RuntimeError("That app isn’t running")
    return [engine, "exec", "-i", name, "sh", "-c", "command -v bash >/dev/null 2>&1 && exec bash || exec sh"]

def _app_dir(app_id):
    dest = os.path.join(_apps_root(), app_id)
    if not os.path.isdir(dest):
        raise RuntimeError("That app isn’t on this computer")
    return dest

def _app_running(app_id):
    project = "omarchy-%s" % app_id
    engine = "podman" if shutil.which("podman") else "docker" if shutil.which("docker") else ""
    if not engine:
        return False
    text = run([engine, "ps", "-a", "--format", "json"], timeout=60)
    return compose_project_running(text, project)

def app_control(args):
    """Start, stop, restart, or read logs for an app installed on this computer."""
    app_id = _app_id((args or {}).get("appId"))
    verb = str((args or {}).get("verb") or "")
    dest = _app_dir(app_id)
    if verb == "state":
        running = _app_running(app_id)
        out = {"state": "running" if running else "stopped"}
        if running:
            addr = app_lan_ipv4(app_id, dest)
            if addr:
                out["lanAddress"] = addr
        return out
    if verb == "logs":
        text = _compose(dest, "logs", "--no-color", "--tail", "500", keep_err=True)
        if not isinstance(text, str):
            text = ""
        return {"logs": text[-200_000:]}
    if verb == "start":
        meta = _read_lan_meta(dest)
        web = {"service": meta.get("web")} if meta.get("web") else None
        protect_app_compose(app_id, dest, lan_identity=meta.get("lanIdentity") is True, web=web)
        ensure_unqualified_registries()
        _compose(dest, "up", "-d")
        if meta.get("lanIdentity") is True:
            ensure_app_macvlan(app_id, dest, web=web)
            attach_app_macvlan(app_id, dest, web=web)
        return {"state": "running" if _app_running(app_id) else "stopped"}
    if verb == "stop":
        _compose(dest, "stop")
        drop_app_macvlan(dest)
        return {"state": "stopped"}
    if verb == "restart":
        meta = _read_lan_meta(dest)
        web = {"service": meta.get("web")} if meta.get("web") else None
        protect_app_compose(app_id, dest, lan_identity=meta.get("lanIdentity") is True, web=web)
        ensure_unqualified_registries()
        _compose(dest, "up", "-d", "--force-recreate")
        if meta.get("lanIdentity") is True:
            ensure_app_macvlan(app_id, dest, web=web)
            attach_app_macvlan(app_id, dest, web=web)
        return {"state": "running" if _app_running(app_id) else "stopped"}
    raise RuntimeError("Unknown action")

def restore_apps_after_boot():
    root = os.path.expanduser("~/.local/share/omarchy-connector/apps")
    if not os.path.isdir(root):
        return
    for app_id in sorted(os.listdir(root)):
        dest = os.path.join(root, app_id)
        if not os.path.isdir(dest) or not APP_ID.match(app_id):
            continue
        try:
            meta = _read_lan_meta(dest)
            lan_on = meta.get("lanIdentity") is True
            web = {"service": meta.get("web")} if meta.get("web") else None
            path = _compose_path(dest)
            before = ""
            if os.path.isfile(path):
                with open(path, encoding="utf-8") as fh:
                    before = fh.read()
            protect_app_compose(app_id, dest, lan_identity=lan_on, web=web)
            after = before
            if os.path.isfile(path):
                with open(path, encoding="utf-8") as fh:
                    after = fh.read()
            running = _app_running(app_id)
            if running and after != before:
                _compose(dest, "up", "-d", "--force-recreate")
            if running and lan_on:
                ensure_app_macvlan(app_id, dest, web=web)
                attach_app_macvlan(app_id, dest, web=web)
        except Exception:
            pass
    threading.Thread(target=_retry_lan_apps_after_boot, args=(root,), name="lan-apps", daemon=True).start()

def _retry_lan_apps_after_boot(root):
    deadline = time.time() + 120
    done = set()
    while time.time() < deadline:
        try:
            names = sorted(os.listdir(root))
        except OSError:
            return
        pending = False
        for app_id in names:
            if app_id in done:
                continue
            dest = os.path.join(root, app_id)
            if not os.path.isdir(dest) or not APP_ID.match(app_id):
                continue
            try:
                meta = _read_lan_meta(dest)
                if meta.get("lanIdentity") is not True:
                    done.add(app_id)
                    continue
                if not _app_running(app_id):
                    pending = True
                    continue
                web = {"service": meta.get("web")} if meta.get("web") else None
                ensure_app_macvlan(app_id, dest, web=web)
                attach_app_macvlan(app_id, dest, web=web)
                done.add(app_id)
            except Exception:
                pending = True
        if not pending:
            return
        time.sleep(0.25)

def restore_containers_after_boot():
    helper = LXC_HELPER
    if not os.path.isfile(helper):
        return
    try:
        subprocess.run([sys.executable, helper, "boot-protect"], capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.SubprocessError):
        pass

USB_SYS = re.compile(r"^[0-9]+-[0-9.]+$")
USB_ID = re.compile(r"^[A-Za-z0-9._:-]{1,160}$")
USB_SERIAL = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
USB_SERIAL_PATH = re.compile(r"^/dev/(serial/by-id/usb-[A-Za-z0-9._+-]+|ttyUSB[0-9]+|ttyACM[0-9]+)$")
USB_BY_ID_PATH = re.compile(r"^/dev/serial/by-id/usb-[A-Za-z0-9._+:@=#-]+$")
USB_TTY_NODE = re.compile(r"^/dev/tty(?:USB|ACM)[0-9]+$")

def _usb_hex(text, width):
    t = (text or "").strip().lower()
    if not re.fullmatch(r"[0-9a-f]+", t or ""):
        return ""
    return t.zfill(width)[-width:]

def _usb_text(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().strip()
    except OSError:
        return ""

def _usb_excluded(root, name, devdir):
    if _usb_hex(_usb_text(os.path.join(devdir, "bDeviceClass")), 2) in ("08", "09"):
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
        cls = _usb_hex(_usb_text(os.path.join(iface, "bInterfaceClass")), 2)
        if cls in ("08", "09"):
            return True
        sub = _usb_hex(_usb_text(os.path.join(iface, "bInterfaceSubClass")), 2)
        proto = _usb_hex(_usb_text(os.path.join(iface, "bInterfaceProtocol")), 2)
        if cls == "03" and sub == "01" and proto in ("01", "02"):
            return True
    return False

def _usb_bind(device):
    path = device.get("path") or ""
    node = device.get("node") or ""
    if USB_SERIAL_PATH.fullmatch(path):
        return "%s:%s" % (path, path)
    if not USB_BY_ID_PATH.fullmatch(path):
        return None
    if USB_TTY_NODE.fullmatch(node):
        return "%s:%s" % (node, node)
    return {"source": path, "target": path, "permissions": "rwm"}

def _yaml_quote(value):
    text = str(value)
    if re.fullmatch(r"[A-Za-z0-9_./:@+=#-]+", text):
        return text
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'

def compose_service_names(text):
    names = []
    in_services = False
    for line in str(text or "").splitlines():
        if re.match(r"^services:\s*$", line):
            in_services = True
            continue
        if not in_services:
            continue
        if line and not line.startswith((" ", "\t", "#")):
            break
        match = re.match(r"^  ([A-Za-z0-9_.-]{1,64}):\s*(?:#.*)?$", line)
        if match:
            names.append(match.group(1))
    return names

def app_usb_overlay(service_names, devices):
    """Compose overlay that passes this computer's serial sticks into the app. Paths come from the scan."""
    blocks = []
    for name in service_names:
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", str(name or "")):
            continue
        binds = []
        for device in devices or []:
            bind = _usb_bind(device)
            if isinstance(bind, str):
                binds.append("      - %s" % _yaml_quote(bind))
            elif isinstance(bind, dict):
                binds.append("      - source: %s" % _yaml_quote(bind["source"]))
                binds.append("        target: %s" % _yaml_quote(bind["target"]))
                binds.append("        permissions: rwm")
        if binds:
            blocks.append("  %s:\n    devices:\n%s" % (name, "\n".join(binds)))
    if not blocks:
        return ""
    return "services:\n" + "\n".join(blocks) + "\n"

def app_usb_list(sysfs=None, by_id=None):
    """Serial and Zigbee sticks on this computer. Hubs, disks, and the keyboard and mouse stay out."""
    root = sysfs or "/sys/bus/usb/devices"
    serial_dir = by_id or "/dev/serial/by-id"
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
        if _usb_excluded(root, name, devdir):
            continue
        vendor = _usb_hex(_usb_text(os.path.join(devdir, "idVendor")), 4)
        product = _usb_hex(_usb_text(os.path.join(devdir, "idProduct")), 4)
        if not vendor or not product:
            continue
        serial = _usb_text(os.path.join(devdir, "serial"))
        manufacturer = _usb_text(os.path.join(devdir, "manufacturer"))
        product_name = _usb_text(os.path.join(devdir, "product"))
        devices.append({
            "vendorId": vendor,
            "productId": product,
            "serial": serial or None,
            "name": product_name or " ".join(part for part in (manufacturer, product_name) if part) or "%s:%s" % (vendor, product),
            "path": None,
            "node": None,
            "id": ("%s-%s-%s" % (vendor, product, serial)) if serial and USB_SERIAL.fullmatch(serial) else ("%s-%s" % (vendor, product)),
        })
    try:
        links = sorted(os.listdir(serial_dir))
    except OSError:
        links = []
    for link in links:
        if not link.startswith("usb-"):
            continue
        target = os.path.realpath(os.path.join(serial_dir, link))
        stem = re.sub(r"-if\d+.*$", "", link)
        by_serial = [d for d in devices if d.get("serial") and (stem.endswith("_" + d["serial"]) or stem.endswith("-" + d["serial"]))]
        match = None
        for device in by_serial:
            if match is None or len(device["serial"]) > len(match["serial"]):
                match = device
        if match is None:
            lowered = link.lower()
            match = next((d for d in devices if ("%s_%s" % (d["vendorId"], d["productId"])) in lowered), None)
        if match is None:
            continue
        match["path"] = "/dev/serial/by-id/%s" % link
        match["node"] = target
        if USB_ID.fullmatch(link):
            match["id"] = link
    for device in devices:
        if not USB_ID.fullmatch(str(device.get("id") or "")):
            device["id"] = "%s-%s" % (device["vendorId"], device["productId"])
        if device.get("path") and not USB_BY_ID_PATH.fullmatch(device["path"]) and not USB_SERIAL_PATH.fullmatch(device["path"]):
            device["path"] = None
            device["node"] = None
    return devices

def app_usb(args, sysfs=None, by_id=None):
    """List this computer's sticks, or pass the chosen ones into an app. The browser does not send a path."""
    verb = str((args or {}).get("verb") or "")
    if verb == "list":
        return {"devices": app_usb_list(sysfs, by_id)}
    if verb != "apply":
        raise RuntimeError("Unknown action")
    app_id = _app_id((args or {}).get("appId"))
    dest = _app_dir(app_id)
    raw_ids = (args or {}).get("devices") or []
    if not isinstance(raw_ids, list) or len(raw_ids) > 16:
        raise RuntimeError("Choose a USB device")
    wanted = []
    for item in raw_ids:
        device_id = str(item or "")
        if not USB_ID.fullmatch(device_id) or ".." in device_id:
            raise RuntimeError("Choose a USB device")
        wanted.append(device_id)
    present = {d["id"]: d for d in app_usb_list(sysfs, by_id)}
    chosen = [present[device_id] for device_id in wanted if present.get(device_id) and present[device_id].get("path")]
    compose = _read_app_text(dest, ("compose.yml", "compose.omarchy.yml"))
    overlay = app_usb_overlay(compose_service_names(compose), chosen)
    path = os.path.join(dest, "compose.usb.yml")
    if not overlay:
        try:
            os.unlink(path)
        except OSError:
            pass
    else:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(overlay)
    try:
        running = _app_running(app_id)
    except RuntimeError:
        running = False
    return {"applied": [d["id"] for d in chosen], "running": running}

def _folder_read(path):
    """Bytes in a folder, and whether this user can read every file a copy would take."""
    if not os.path.isdir(path) or os.path.islink(path) or not os.access(path, os.R_OK | os.X_OK):
        return None, False
    state = {"total": 0, "readable": True}

    def unreadable(_err):
        state["readable"] = False

    for root, dirs, files in os.walk(path, followlinks=False, onerror=unreadable):
        dirs[:] = [name for name in dirs if not os.path.islink(os.path.join(root, name))]
        for name in files:
            child = os.path.join(root, name)
            if os.path.islink(child):
                continue
            if not os.access(child, os.R_OK):
                state["readable"] = False
                continue
            try:
                state["total"] += os.lstat(child).st_size
            except OSError:
                state["readable"] = False
    return state["total"], state["readable"]

def _place_report(ident, path, home):
    """One typed folder, judged on this computer after links are resolved."""
    empty = {"id": ident, "exists": False, "directory": False, "refused": False, "resolved": "", "freeBytes": None}
    path = str(path or "").rstrip("/")
    if not path.startswith("/") or "\0" in path or "\n" in path or "\r" in path:
        return {**empty, "refused": True}
    bases = _library_home(home)
    if path not in _CLOCK_FILES and _refused_library_path(path, bases):
        return {**empty, "refused": True}
    probe = path
    while not os.path.lexists(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    if not os.path.lexists(probe):
        return empty
    real_probe = os.path.realpath(probe)
    target = real_probe if probe == path else real_probe + path[len(probe):]
    if path not in _CLOCK_FILES and _refused_library_path(target, bases):
        return {**empty, "refused": True, "resolved": target}
    if not os.path.isdir(path):
        return {**empty, "exists": os.path.lexists(path), "resolved": target}
    resolved = os.path.realpath(path)
    if _refused_library_path(resolved, bases):
        return {**empty, "refused": True, "resolved": resolved}
    try:
        free = shutil.disk_usage(resolved).free
    except OSError:
        free = None
    writable = os.path.isdir(resolved) and not os.path.islink(resolved) and os.access(resolved, os.W_OK | os.X_OK)
    return {"id": ident, "exists": True, "directory": True, "refused": False, "resolved": resolved, "freeBytes": free, "writable": writable}

def app_move_sources(args, home=None):
    """The compose file and folder paths of an app on this computer. Passwords stay here."""
    app_id = _app_id((args or {}).get("appId"))
    dest = os.path.join(_apps_root(), app_id)
    if not os.path.isdir(dest):
        raise RuntimeError("That app isn’t on this computer.")
    env = {}
    env_path = os.path.join(dest, ".env")
    if os.path.isfile(env_path):
        with open(env_path, encoding="utf-8", errors="replace") as fh:
            for line in fh.read(200_000).splitlines():
                if "=" not in line or line.startswith("#"):
                    continue
                key, value = line.split("=", 1)
                if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
                    continue
                text = value.strip().strip("'\"").rstrip("/")
                if text.startswith("/") and "\n" not in text and "\0" not in text:
                    env[key] = text
    return {
        "appDir": os.path.realpath(dest),
        "home": _library_home(home)[0],
        "compose": _read_app_text(dest, ("compose.omarchy.yml", "compose.yml")),
        "env": env,
    }

def app_storage_check(args, home=None, sysfs=None, by_id=None):
    """Report folders and devices for a move. A missing folder is not an error; the sheet stays off."""
    args = args or {}
    places = []
    for item in (args.get("places") or [])[:16]:
        if isinstance(item, dict):
            places.append(_place_report(str(item.get("id") or ""), item.get("path"), home))
    sizes = []
    for item in (args.get("sizes") or [])[:16]:
        if not isinstance(item, dict):
            continue
        path = str(item.get("path") or "")
        amount, readable = _folder_read(path)
        sizes.append({"id": str(item.get("id") or ""), "bytes": amount, "readable": readable})
    by_device = {}
    for row in app_usb_list(sysfs, by_id):
        if isinstance(row, dict) and row.get("id"):
            by_device[row.get("id")] = row
    devices = []
    for item in (args.get("devices") or [])[:16]:
        if not isinstance(item, dict):
            continue
        device = str(item.get("device") or "")
        found = by_device.get(device) if device else None
        entry = {"id": str(item.get("id") or ""), "present": bool(found)}
        if found:
            vendor = found.get("vendorId")
            product = found.get("productId")
            if (
                isinstance(vendor, str)
                and re.fullmatch(r"[0-9a-fA-F]{4}", vendor)
                and isinstance(product, str)
                and re.fullmatch(r"[0-9a-fA-F]{4}", product)
            ):
                entry["vendorId"] = vendor
                entry["productId"] = product
                serial = found.get("serial")
                if isinstance(serial, str) and serial and "\0" not in serial and "\n" not in serial:
                    entry["serial"] = serial
        devices.append(entry)
    return {"places": places, "sizes": sizes, "devices": devices, "home": _library_home(home)[0]}

def _lent_paths(plan):
    paths = {}
    for item in plan.get("lent") or []:
        if not isinstance(item, dict) or item.get("kind") == "usb":
            continue
        path = str(item.get("path") or "").rstrip("/")
        if path.startswith("/"):
            paths[path] = item.get("id")
    return paths

def _longest_covering(paths, pairs):
    """The closest saved folder that contains each lent path. /mnt/media does not contain /mnt/media-other."""
    names = []
    for path in paths:
        best = None
        best_len = -1
        for key, value in pairs:
            if not value or value == "/" or not path:
                continue
            if path == value or path.startswith(value + "/"):
                if len(value) > best_len:
                    best = key
                    best_len = len(value)
        if best and best not in names:
            names.append(best)
    return names

def rewrite_env_text(text, plan):
    """Drop a lent path on start. Otherwise write only the path the new computer confirmed."""
    paths = _lent_paths(plan)
    attached = {}
    for item in plan.get("attachments") or []:
        if isinstance(item, dict) and item.get("id") and isinstance(item.get("path"), str):
            attached[item["id"]] = item["path"]
    parsed = []
    pairs = []
    for line in str(text or "").split("\n"):
        if "=" not in line or line.startswith("#"):
            parsed.append((line, None, None))
            continue
        key, value = line.split("=", 1)
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key):
            parsed.append((line, None, None))
            continue
        clean = value.strip().strip("'\"").rstrip("/")
        parsed.append((line, key, clean))
        pairs.append((key, clean))
    covering = set(_longest_covering(list(paths), pairs)) if plan.get("choice") == "start" else set()
    variables = []
    lines = []
    for line, key, clean in parsed:
        if key is None:
            lines.append(line)
            continue
        if key in covering:
            if key not in variables:
                variables.append(key)
            continue
        ident = paths.get(clean)
        if not ident:
            lines.append(line)
            continue
        if key not in variables:
            variables.append(key)
        if plan.get("choice") == "start":
            continue
        dest = attached.get(ident)
        if not dest:
            continue
        lines.append("%s=%s" % (key, dest))
    body = "\n".join(lines)
    if text.endswith("\n") or body:
        if not body.endswith("\n"):
            body += "\n"
    return body, variables

def _volume_source(line):
    text = line.strip()
    if text.startswith("- "):
        text = text[2:].strip().strip("'\"")
        return text.split(":")[0].strip().strip("'\"")
    if text.startswith("source:"):
        return text.split(":", 1)[1].strip().strip("'\"")
    return ""

def rewrite_compose_text(text, paths, variables):
    """Remove volume lines that would attach a folder this move left behind."""
    path_set = {str(path).rstrip("/") for path in paths}
    names = set(variables)
    lines = str(text or "").splitlines(keepends=True)
    out = []
    skip_indent = None
    for line in lines:
        if skip_indent is not None:
            if line.strip() and (len(line) - len(line.lstrip(" "))) > skip_indent:
                continue
            skip_indent = None
        src = _volume_source(line).rstrip("/")
        drop = src in path_set or any(src == "${%s}" % name or src.startswith("${%s}/" % name) for name in names)
        if drop:
            if line.strip().startswith("- source:"):
                skip_indent = len(line) - len(line.lstrip(" "))
            continue
        out.append(line)
    return "".join(out)

def _folder_archive_name():
    base = int(time.time() * 1000000)
    for bump in range(1000):
        file = "folder--%d.tar.gz" % (base + bump)
        if not os.path.exists(os.path.join(_moves_dir(), file)):
            return file
    raise RuntimeError("That folder can’t be copied right now.")

def app_folder_begin(args, home=None):
    """Open an empty archive for a folder that is already on this computer."""
    path = _checked_library_path((args or {}).get("path"), home)
    if not path:
        raise RuntimeError("That folder isn’t on this computer.")
    file = _folder_archive_name()
    out = _move_path(file)
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.close(fd)
    return {"file": file}

def _clear_copied_names(path, names):
    """Remove only names a copy wrote. An empty directory goes. A directory that still has other files stays."""
    ordered = sorted((_folder_copy_name(name) for name in names), key=len, reverse=True)
    for name in ordered:
        if not name:
            continue
        full = os.path.normpath(os.path.join(path, name))
        if full == path or not full.startswith(path + os.sep):
            continue
        try:
            if os.path.islink(full) or os.path.isfile(full):
                os.unlink(full)
            elif os.path.isdir(full):
                os.rmdir(full)
        except OSError:
            pass

def app_folder_unpack(args, home=None):
    """Extract a folder archive into a folder this computer already has. The archive is then removed."""
    path = _checked_library_path((args or {}).get("path"), home)
    if not path:
        raise RuntimeError("That folder isn’t on this computer.")
    archive = _move_path((args or {}).get("file"))
    names = []
    refused = False
    try:
        with tarfile.open(archive, "r:gz") as tar:
            for member in tar.getmembers():
                name = str(member.name or "")
                if name.startswith("/") or name.startswith("\\") or ".." in name.split("/"):
                    refused = True
                    raise RuntimeError("That archive isn’t safe")
                cleaned = _folder_copy_name(name[2:] if name.startswith("./") else name)
                if cleaned:
                    names.append(cleaned)
            kwargs = {}
            if hasattr(tarfile, "data_filter"):
                kwargs["filter"] = "data"
            tar.extractall(path, **kwargs)
    except Exception:
        if not refused:
            _clear_copied_names(path, names)
        raise
    try:
        os.unlink(archive)
    except OSError:
        pass
    return {"ok": True, "files": names}

def _folder_copy_name(name):
    text = str(name or "").strip()
    if not text or text in (".", "./") or text.startswith("/") or text.startswith("\\") or ".." in text.split("/"):
        return ""
    return text

def app_folder_clear(args, home=None):
    """Remove only the files a failed copy wrote. The folder the person prepared stays."""
    path = _checked_library_path((args or {}).get("path"), home)
    if not path:
        raise RuntimeError("That folder isn’t on this computer.")
    names = (args or {}).get("files")
    if not isinstance(names, list):
        return True
    _clear_copied_names(path, names)
    return True

def app_folder_pack(args, home=None):
    """Pack a folder's contents so another computer can copy them. The folder stays here."""
    path = _checked_library_path((args or {}).get("path"), home)
    if not path:
        raise RuntimeError("That folder isn’t on this computer.")
    file = _folder_archive_name()
    out = _move_path(file)
    run(["tar", "-C", path, "-czf", out, "."], timeout=60 * 60)
    return {"file": file, "size": os.path.getsize(out)}

def apply_move_storage(dest, plan):
    """Rewrite the installed app so the old absolute path is not what it starts with."""
    if not isinstance(plan, dict) or plan.get("choice") not in ("start", "copy", "relocate"):
        return
    env_path = os.path.join(dest, ".env")
    variables = []
    for name in plan.get("variables") or []:
        if isinstance(name, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) and name not in variables:
            variables.append(name)
    if os.path.isfile(env_path):
        with open(env_path, encoding="utf-8", errors="replace") as fh:
            text = fh.read()
        rewritten, learned = rewrite_env_text(text, plan)
        for name in learned:
            if name not in variables:
                variables.append(name)
        fd = os.open(env_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, rewritten.encode())
        finally:
            os.close(fd)
    if plan.get("choice") != "start":
        return
    paths = list(_lent_paths(plan))
    for name in ("compose.omarchy.yml", "compose.yml"):
        path = os.path.join(dest, name)
        if not os.path.isfile(path):
            continue
        with open(path, encoding="utf-8", errors="replace") as fh:
            text = fh.read()
        updated = rewrite_compose_text(text, paths, variables)
        if updated == text:
            continue
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, updated.encode())
        finally:
            os.close(fd)

APP_MOVE_ACTIONS = {
    "app-export-begin": app_export_begin,
    "app-export-chunk": app_export_chunk,
    "app-export-delete": app_export_delete,
    "app-export-abort": app_export_abort,
    "app-import-begin": app_import_begin,
    "app-import-chunk": app_import_chunk,
    "app-import-finish": app_import_finish,
    "app-remove": app_remove,
    "app-runtime": app_runtime,
    "app-control": app_control,
    "app-usb": app_usb,
    "app-storage-check": app_storage_check,
    "app-move-sources": app_move_sources,
    "app-folder-begin": app_folder_begin,
    "app-folder-unpack": app_folder_unpack,
    "app-folder-pack": app_folder_pack,
    "app-folder-clear": app_folder_clear,
}

def _mac_power(what):
    run(["osascript", "-e", f'tell application "System Events" to {what}'], timeout=30)

def shutdown(_args):
    if IS_WINDOWS:
        run(["shutdown", "/s", "/t", "0"], timeout=30, creationflags=_WIN_NO_WINDOW)
        return True
    if IS_MAC:
        _mac_power("shut down")
        return True
    if shutil.which("systemctl"):
        run(["systemctl", "poweroff"], timeout=30)
    else:
        run(["poweroff"], timeout=30)
    return True

def suspend(_args):
    if IS_WINDOWS:
        run(["rundll32.exe", "powrprof.dll,SetSuspendState", "0,1,0"], timeout=30, creationflags=_WIN_NO_WINDOW)
        return True
    if IS_MAC:
        run(["pmset", "sleepnow"], timeout=30)
        return True
    if shutil.which("systemctl"):
        run(["systemctl", "suspend"], timeout=30)
        return True
    raise RuntimeError("This computer can’t sleep from here")

def _exit_for_restart():
    if IS_WINDOWS:
        try:
            env = dict(os.environ, MODC_CONNECTOR_AFTER=str(os.getpid()))
            subprocess.Popen([sys.executable, os.path.abspath(__file__)], cwd=CONFIG_DIR, env=env, creationflags=_WIN_NO_WINDOW | getattr(subprocess, "DETACHED_PROCESS", 0), close_fds=True)
        except OSError:
            pass
    os._exit(0)

_single_copy = None

def windows_end_stray_copies(run_cmd=None):
    """End other copies of this connector (same command, same user), started before the one-copy
    rule existed. Only the copy holding the rule calls this. Returns the process ids it ended."""
    me, parent = os.getpid(), os.getppid()
    script = (
        "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { "
        "$_.ProcessId -ne %d -and $_.ProcessId -ne %d -and $_.CommandLine -and "
        "$_.CommandLine -like '*omarchy-connector*agent.py*' } | ForEach-Object { "
        "Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }" % (me, parent)
    )
    try:
        r = (run_cmd or subprocess.run)(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, text=True, timeout=60, creationflags=_WIN_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as e:
        log("stray copies:", e)
        return []
    ended = [int(x) for x in (r.stdout or "").split() if x.strip().isdigit() and int(x) not in (me, parent)]
    if ended:
        log("ended %d older cop%s of the connector that kept replacing this one (pid %s)" % (len(ended), "y" if len(ended) == 1 else "ies", ", ".join(map(str, ended))))
    return ended

def windows_single_copy(wait=None, kernel32=None):
    """One connector per Windows sign-in. The scheduled task starts it at sign-in and every five
    minutes, which Windows skips only while the task's own copy runs. After an update the running
    copy is one the old one started, so the task started more, and each copy that connected pushed
    the one before off the server: on, off, on. A named mutex settles it. A copy started by an
    update waits for the old one to finish; any other copy finds one already running and leaves.
    True to carry on, False to leave."""
    global _single_copy
    if wait is None:
        wait = bool(os.environ.pop("MODC_CONNECTOR_AFTER", ""))
    k = kernel32
    if k is None:
        from ctypes import wintypes as wt

        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.CreateMutexW.argtypes = (ctypes.c_void_p, wt.BOOL, wt.LPCWSTR)
        k.CreateMutexW.restype = wt.HANDLE
        k.WaitForSingleObject.argtypes = (wt.HANDLE, wt.DWORD)
        k.WaitForSingleObject.restype = wt.DWORD
    handle = k.CreateMutexW(None, False, "Local\\MyOwnDataCenterConnector")
    if not handle:
        return True
    got = k.WaitForSingleObject(handle, 90_000 if wait else 0)
    if got in (0, 0x80):
        _single_copy = handle
        return True
    return False

def update_self(args, cfg, cafile=None, target_path=None, on_restart=None, fetch=None, fetch_named=None, abilities=None, data_dir=None, helper_path=None, sudo_install=None):
    expected = str((args or {}).get("sha256", "")).strip().lower()
    if not re.match(r"^[0-9a-f]{64}$", expected):
        raise RuntimeError("Bad connector checksum")
    if fetch is not None:
        body = fetch()
    else:
        server = str((cfg or {}).get("server", "")).rstrip("/")
        u = urllib.parse.urlsplit(server)
        if u.scheme != "https" or not u.hostname:
            raise RuntimeError("Invalid server address")
        ctx = _ssl_context(cafile)
        req = urllib.request.Request(
            server + "/connector/agent.py",
            headers={"Authorization": f"Bearer {cfg['id']}:{cfg['key']}", "User-Agent": f"omarchy-connector/{VERSION}"},
            method="GET",
        )
        try:
            with _urlopen(req, ctx, 60, (cfg or {}).get("dial", "")) as r:
                body = r.read(2 * 1024 * 1024 + 1)
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"Couldn’t download connector update (HTTP {e.code})")
        except (urllib.error.URLError, OSError) as e:
            raise RuntimeError(f"Couldn’t download connector update: {e}")
    if not body or len(body) > 2 * 1024 * 1024:
        raise RuntimeError("The connector download was empty or too large")
    actual = hashlib.sha256(body).hexdigest()
    if actual != expected:
        raise RuntimeError("The connector download didn’t match the expected checksum")
    try:
        ast.parse(body.decode("utf-8"))
    except (UnicodeDecodeError, SyntaxError):
        raise RuntimeError("The connector download wasn’t valid Python")
    target = os.path.realpath(target_path or __file__)
    parent = os.path.dirname(target)
    tmp = os.path.join(parent, f".agent.py.{os.getpid()}.{os.urandom(4).hex()}.tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o700)
        with os.fdopen(fd, "wb") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)
    except OSError as e:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise RuntimeError(f"Couldn’t replace connector script: {e}")
    helpers = {"updated": [], "skipped": []}
    if abilities:
        helpers = sync_connector_files(
            cfg,
            abilities,
            fetch_named=fetch_named,
            data_dir=data_dir,
            helper_path=helper_path,
            sudo_install=sudo_install,
            expected=(args or {}).get("files"),
        )
    restart_fn = on_restart or _exit_for_restart
    t = threading.Timer(0.3, restart_fn)
    t.daemon = True
    t.start()
    return {"sha256": actual, "restarting": True, "helpers": helpers}

WINDOWS_ABILITIES = ("terminal", "files", "manage", "desktop")
MAC_ABILITIES = ("terminal", "files", "manage", "desktop")
LXC_ABILITIES = ("terminal", "files", "manage", "backup", "services")
MAC_LABEL = "org.myowndatacenter.connector"
LXC_MARKERS = ("/dev/incus/sock", "/dev/lxd/sock")

def in_lxc(environ=None, exists=None, data_dir=None):
    """True inside an Incus/LXC system container (or when install left a flag file)."""
    root = data_dir if data_dir is not None else DATA_DIR
    if os.path.isfile(os.path.join(root, "lxc")):
        return True
    check = exists or os.path.exists
    for path in LXC_MARKERS:
        if check(path):
            return True
    if environ is not None:
        raw = environ if isinstance(environ, (bytes, bytearray)) else str(environ).encode("utf-8", "replace")
    elif IS_WINDOWS or IS_MAC:
        raw = b""
    else:
        try:
            with open("/proc/1/environ", "rb") as f:
                raw = f.read()
        except OSError:
            raw = b""
    return b"container=lxc" in raw.split(b"\0")

def supported_abilities(abilities, windows=None, mac=None, lxc=None):
    windows = IS_WINDOWS if windows is None else windows
    mac = IS_MAC if mac is None else mac
    lxc = in_lxc() if lxc is None else lxc
    abilities = dict(abilities or {})
    only = WINDOWS_ABILITIES if windows else MAC_ABILITIES if mac else LXC_ABILITIES if lxc else None
    if only is not None:
        for k in ABILITY_NAMES:
            if k not in only:
                abilities[k] = False
    return abilities

def host_logs(args):
    """This computer's journal. connector is the connector unit. system is the host journal."""
    kind = str((args or {}).get("type") or "connector")
    try:
        lines = max(50, min(5000, int((args or {}).get("lines") or 1500)))
    except (TypeError, ValueError):
        lines = 1500
    if IS_WINDOWS:
        return windows_logs(kind, lines)
    if kind == "connector":
        cmd = ["journalctl", "--user", "-u", "omarchy-connector.service", "-n", str(lines), "--no-pager", "-o", "short-iso"]
    elif kind == "system":
        cmd = ["journalctl", "-n", str(lines), "--no-pager", "-o", "short-iso"]
    else:
        raise RuntimeError("Unknown log")
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as e:
        raise RuntimeError(str(e) or "Couldn’t read the logs")
    text = r.stdout or r.stderr or "No log lines."
    return {"logs": text[-400_000:]}

def windows_logs(kind, lines, log_file=None, run_cmd=None):
    """Windows has no journal. The connector: its own log file. The system: Windows' System event log,
    newest first."""
    if kind == "connector":
        path = log_file or LOG_FILE
        text = ""
        for p in (path + ".1", path):
            try:
                with open(p, encoding="utf-8", errors="replace") as f:
                    text += f.read()
            except OSError:
                pass
        rows = text.splitlines()[-lines:]
        return {"logs": "\n".join(rows) if rows else "No log lines yet. The connector writes here from version 0.9.157 on."}
    if kind == "system":
        cmd = ["wevtutil", "qe", "System", "/c:%d" % max(20, min(500, lines // 5)), "/rd:true", "/f:text"]
        try:
            r = (run_cmd or subprocess.run)(cmd, capture_output=True, text=True, timeout=30, creationflags=_WIN_NO_WINDOW)
        except (OSError, subprocess.SubprocessError) as e:
            raise RuntimeError(str(e) or "Couldn’t read Windows’ event log")
        return {"logs": (r.stdout or r.stderr or "No log lines.")[-400_000:]}
    raise RuntimeError("Unknown log")

_SIGN_IN_SHOW = ["-p", "Name", "-p", "Type", "-p", "Class", "-p", "State"]
_SIGN_IN_ID = re.compile(r"^[A-Za-z0-9]+$")

def sign_in_loginctl(args):
    """The two loginctl lists the People read already uses. Anything else is refused."""
    argv = args.get("args") if isinstance(args, dict) else None
    if argv == ["list-sessions", "--no-legend"]:
        cmd = ["loginctl", "list-sessions", "--no-legend"]
    elif (
        isinstance(argv, list)
        and len(argv) == 2 + len(_SIGN_IN_SHOW)
        and argv[0] == "show-session"
        and _SIGN_IN_ID.fullmatch(str(argv[1] or ""))
        and argv[2:] == _SIGN_IN_SHOW
    ):
        cmd = ["loginctl", *argv]
    else:
        raise RuntimeError("Unknown action")
    if not shutil.which("loginctl"):
        return None
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=8)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    return result.stdout or ""

_PROC_HZ = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") and not IS_WINDOWS else 100
_PROC_PAGE = os.sysconf("SC_PAGE_SIZE") if hasattr(os, "sysconf") and not IS_WINDOWS else 4096
_PROC_SESSION = {"systemd", "(sd-pam)", "sd-pam", "dbus-daemon", "dbus-broker", "dbus-broker-launch", "Hyprland", "hyprland", "sway", "gnome-shell", "kwin_wayland", "plasmashell", "Xorg", "uwsm", "login", "sshd", "tmux: server"}
_PROC_MODC = re.compile(r"omarchyd|omarchy-server|server/cli\.mjs|myowndatacenter|omarchy-connector|connector/agent\.py|/agent\.py\b", re.I)

def _proc_snapshot(proc="/proc"):
    out = {}
    try:
        ids = [d for d in os.listdir(proc) if d.isdigit()]
    except OSError:
        return out
    for d in ids:
        try:
            uid = os.stat(f"{proc}/{d}").st_uid
            with open(f"{proc}/{d}/stat", encoding="utf-8", errors="replace") as f:
                raw = f.read()
            with open(f"{proc}/{d}/cmdline", "rb") as f:
                args = [a.decode("utf-8", "replace") for a in f.read().split(b"\0") if a]
        except OSError:
            continue
        if not args:
            continue
        close = raw.rfind(")")
        fields = raw[close + 2 :].split(" ")
        try:
            out[int(d)] = {"pid": int(d), "uid": uid, "comm": raw[raw.find("(") + 1 : close], "ppid": int(fields[1]), "ticks": int(fields[11]) + int(fields[12]), "rss": int(fields[21]) * _PROC_PAGE, "args": args}
        except (IndexError, ValueError):
            continue
    return out

def _proc_name(p):
    first = os.path.basename(p["args"][0].split(" ")[0]) if p["args"] else ""
    return first or p["comm"]

def _proc_line(snap, me):
    line = {me}
    pid = me
    for _ in range(64):
        p = snap.get(pid)
        if not p or p["ppid"] <= 1 or p["ppid"] in line:
            break
        line.add(p["ppid"])
        pid = p["ppid"]
    return line

def _proc_user(uid):
    try:
        import pwd

        return pwd.getpwuid(uid).pw_name
    except Exception:  # noqa: BLE001
        return str(uid)

def _proc_keep(p, line):
    if p["pid"] == 1:
        return "The system"
    if p["uid"] != os.getuid():
        return f"Runs as {_proc_user(p['uid'])}"
    if p["pid"] in line or _PROC_MODC.search(" ".join(p["args"])):
        return "My Own Data Center"
    if p["comm"] in _PROC_SESSION or _proc_name(p) in _PROC_SESSION:
        return "Your sign-in session"
    return ""

def processes_list(_args=None, sample=0.5, proc="/proc", limit=40):
    if IS_WINDOWS or IS_MAC:
        raise RuntimeError("Seeing what’s running works on Linux computers for now.")
    first = _proc_snapshot(proc)
    time.sleep(sample)
    now = _proc_snapshot(proc)
    line = _proc_line(now, os.getpid())
    cores = os.cpu_count() or 1
    groups = {}
    for p in now.values():
        before = first.get(p["pid"])
        ticks = p["ticks"] - before["ticks"] if before and before["ticks"] <= p["ticks"] else 0
        keep = _proc_keep(p, line)
        modc = keep == "My Own Data Center"
        name = "My Own Data Center" if modc else _proc_name(p)
        key = (p["uid"], modc, name)
        g = groups.get(key)
        if not g:
            g = groups[key] = {"id": f"{p['uid']}:{'My Own Data Center' if modc else ''}:{name}", "name": name, "user": _proc_user(p["uid"]), "mine": p["uid"] == os.getuid(), "keep": "", "count": 0, "mem": 0, "cpu": 0.0, "pids": []}
        g["count"] += 1
        g["mem"] += p["rss"]
        g["cpu"] += 100.0 * ticks / _PROC_HZ / sample / cores
        g["pids"].append(p["pid"])
        if keep and not g["keep"]:
            g["keep"] = keep
    listed = sorted(groups.values(), key=lambda g: -g["mem"])
    for g in listed:
        g["cpu"] = round(g["cpu"], 1)
    mem_total = 0
    try:
        with open("/proc/meminfo", encoding="utf-8") as f:
            for row in f:
                if row.startswith("MemTotal:"):
                    mem_total = int(row.split()[1]) * 1024
                    break
    except OSError:
        pass
    return {"groups": listed[:limit], "more": max(0, len(listed) - limit), "memTotal": mem_total, "cores": cores, "at": int(time.time() * 1000)}

def processes_end(args, proc="/proc", kill=None):
    if IS_WINDOWS or IS_MAC:
        raise RuntimeError("Closing programs works on Linux computers for now.")
    kill = kill or os.kill
    name = str((args or {}).get("name") or "")
    pids = []
    for n in (args or {}).get("pids") or []:
        try:
            n = int(n)
        except (TypeError, ValueError):
            continue
        if n > 1 and n not in pids:
            pids.append(n)
    pids = pids[:500]
    if not name or not pids:
        raise RuntimeError("Nothing to close")
    snap = _proc_snapshot(proc)
    line = _proc_line(snap, os.getpid())
    sig = signal.SIGKILL if (args or {}).get("force") is True else signal.SIGTERM
    ended, refused = 0, ""
    for pid in pids:
        p = snap.get(pid)
        if not p or _proc_name(p) != name:
            continue
        keep = _proc_keep(p, line)
        if keep:
            refused = keep
            continue
        try:
            kill(pid, sig)
            ended += 1
        except OSError:
            pass
    if not ended and refused:
        raise RuntimeError(f"{name} can’t be closed from here: {refused.lower()}.")
    return {"ended": ended}

SCRATCH_NAME = re.compile(r"^[A-Za-z0-9._-]{1,180}$")
SCRATCH_CHUNK = 256 * 1024


def _scratch_file(args, need_name=True):
    folder = str((args or {}).get("folder") or "")
    name = str((args or {}).get("name") or "")
    folder = os.path.normpath(folder)
    if not folder.startswith("/") or folder == "/" or "\x00" in folder or any(part in ("", ".", "..") for part in folder.split("/")[1:]):
        raise RuntimeError("Choose a folder on this computer for scratch.")
    if need_name and not SCRATCH_NAME.match(name):
        raise RuntimeError("That scratch file name isn’t valid.")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    root = os.path.realpath(folder)
    if not need_name:
        return root, None
    path = os.path.join(root, name)
    if os.path.dirname(path) != root:
        raise RuntimeError("That scratch path is outside the folder.")
    return root, path


def scratch_write(args):
    _root, path = _scratch_file(args)
    offset = (args or {}).get("offset")
    if type(offset) is not int or offset < 0:
        raise RuntimeError("Bad scratch write")
    try:
        raw = base64.b64decode(str((args or {}).get("data") or ""), validate=True)
    except Exception:
        raise RuntimeError("Bad scratch write")
    if len(raw) > SCRATCH_CHUNK:
        raise RuntimeError("Bad scratch write")
    flags = os.O_WRONLY | os.O_CREAT
    if offset == 0:
        flags |= os.O_TRUNC
    fd = os.open(path, flags, 0o600)
    try:
        os.lseek(fd, offset, os.SEEK_SET)
        written = 0
        while written < len(raw):
            n = os.write(fd, raw[written:])
            if n <= 0:
                raise RuntimeError("Bad scratch write")
            written += n
    finally:
        os.close(fd)
    return {"ok": True}


def scratch_read(args):
    _root, path = _scratch_file(args)
    offset = (args or {}).get("offset")
    length = (args or {}).get("length")
    if type(offset) is not int or offset < 0 or type(length) is not int or length < 1 or length > SCRATCH_CHUNK:
        raise RuntimeError("Bad scratch read")
    if not os.path.isfile(path):
        raise RuntimeError("That scratch file isn’t there")
    with open(path, "rb") as fh:
        fh.seek(offset)
        raw = fh.read(length)
    return {"data": base64.b64encode(raw).decode("ascii"), "bytes": len(raw)}


def scratch_stat(args):
    _root, path = _scratch_file(args)
    if not os.path.isfile(path):
        return {"size": 0}
    return {"size": os.path.getsize(path)}


def scratch_delete(args):
    _root, path = _scratch_file(args)
    try:
        os.unlink(path)
    except OSError:
        pass
    return {"ok": True}


def scratch_scrub(args):
    _root, path = _scratch_file(args)
    if not os.path.isfile(path):
        raise RuntimeError("That scratch file isn’t there")
    helper = LXC_HELPER if os.path.isfile(LXC_HELPER) else os.path.join(os.path.dirname(os.path.abspath(__file__)), "lxc-helper.py")
    if not os.path.isfile(helper):
        raise RuntimeError("That computer can’t prepare the scratch copy.")
    import importlib.util
    spec = importlib.util.spec_from_file_location("lxc_helper", helper)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    share = (args or {}).get("sharePath")
    mod.scrub_instance_backup(path, share if isinstance(share, str) and share else None)
    return {"ok": True}


def scratch_convert(args):
    folder = str((args or {}).get("folder") or "")
    src = str((args or {}).get("src") or "")
    dest = str((args or {}).get("dest") or "")
    _scratch_file({"folder": folder, "name": src})
    _root, dest_path = _scratch_file({"folder": folder, "name": dest})
    src_path = os.path.join(_root, src)
    if not os.path.isfile(src_path):
        raise RuntimeError("That scratch file isn’t there")
    part = dest_path + ".part"
    try:
        subprocess.run(["qemu-img", "convert", "-O", "qcow2", src_path, part], check=True, timeout=6 * 60 * 60)
        size = int((args or {}).get("diskSizeGb") or 0)
        if size > 0:
            subprocess.run(["qemu-img", "resize", part, "%dG" % size], check=True, timeout=120)
        os.replace(part, dest_path)
    except Exception:
        try:
            os.unlink(part)
        except OSError:
            pass
        raise RuntimeError("That computer couldn’t convert the scratch disk. Install qemu-img there.")
    return {"ok": True}


ACTIONS = {"plugin-install": plugin_install, "plugin-remove": plugin_remove, "theme-set": theme_set, "reboot": reboot, "shutdown": shutdown, "suspend": suspend, "host-logs": host_logs, "sign-ins": sign_in_loginctl, "processes-list": processes_list, "processes-end": processes_end, "lan-link": lan_link, "scratch-write": scratch_write, "scratch-read": scratch_read, "scratch-stat": scratch_stat, "scratch-delete": scratch_delete, "scratch-convert": scratch_convert, "scratch-scrub": scratch_scrub}
HELPER = "/usr/local/libexec/omarchy-connector/helper.py"
VM_HELPER = os.path.join(DATA_DIR, "vm-helper.py")
VM_MULTI = os.path.join(DATA_DIR, "virtio-multi-output")
LXC_HELPER = os.path.join(DATA_DIR, "lxc-helper.py")
_CONNECTOR_FILES = (
    ("vm-helper.py", "vms", "user"),
    ("virtio-multi-output", "vms", "user"),
    ("lxc-helper.py", "containers", "user"),
    ("helper.py", ("storage", "containers"), "root"),
)
SETUP_SCRIPT_NAME = "machines-add-lxc"
INSTALL_SCRIPT_NAME = "install.sh"

def connector_download_names():
    return {item[0] for item in _CONNECTOR_FILES} | {SETUP_SCRIPT_NAME, INSTALL_SCRIPT_NAME}

def _download_connector_file(cfg, name, cafile=None):
    if name not in connector_download_names():
        raise RuntimeError("Unknown connector file")
    server = str((cfg or {}).get("server", "")).rstrip("/")
    u = urllib.parse.urlsplit(server)
    if u.scheme != "https" or not u.hostname:
        raise RuntimeError("Invalid server address")
    ctx = _ssl_context(cafile)
    req = urllib.request.Request(
        server + "/connector/" + name,
        headers={"Authorization": f"Bearer {cfg['id']}:{cfg['key']}", "User-Agent": f"omarchy-connector/{VERSION}"},
        method="GET",
    )
    try:
        with _urlopen(req, ctx, 60, (cfg or {}).get("dial", "")) as r:
            body = r.read(2 * 1024 * 1024 + 1)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Couldn’t download {name} (HTTP {e.code})")
    except (urllib.error.URLError, OSError) as e:
        raise RuntimeError(f"Couldn’t download {name}: {e}")
    if not body or len(body) > 2 * 1024 * 1024:
        raise RuntimeError(f"The {name} download was empty or too large")
    return body

def _default_sudo_install(src, dest):
    try:
        r = subprocess.run(["sudo", "-n", "install", "-D", "-m", "755", src, dest], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return False
    return r.returncode == 0

def _write_private(dest, body):
    parent = os.path.dirname(dest)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    tmp = os.path.join(parent, f".{os.path.basename(dest)}.{os.getpid()}.{os.urandom(4).hex()}.tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o700)
        with os.fdopen(fd, "wb") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, dest)
        os.chmod(dest, 0o700)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise

_ANSI = re.compile(br"\x1b\[[0-?]*[ -/]*[@-~]")
_SUDO_PROMPT = re.compile(br"(?:\[sudo\] password for \S+:[ \t]*|Password:[ \t]*)$", re.IGNORECASE)

def sudo_password_prompt(data):
    """True when this terminal's latest output is sudo waiting for a password."""
    if not isinstance(data, (bytes, bytearray)):
        return False
    return _SUDO_PROMPT.search(_ANSI.sub(b"", bytes(data))) is not None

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

def setup_exec_argv(script_path, args, no_new_privs=None, systemd_run=None):
    """How a setup script starts. The connector keeps NoNewPrivileges, so sudo runs in a sibling user unit."""
    if no_new_privs is None:
        no_new_privs = _no_new_privs()
    if systemd_run is None:
        systemd_run = shutil.which("systemd-run") or ""
    if no_new_privs and systemd_run:
        return [systemd_run, "--user", "--quiet", "--pty", "--wait", "--collect", "--", script_path, *list(args or [])]
    return [script_path, *list(args or [])]

def helper_exec_argv(argv, no_new_privs=None, systemd_run=None):
    """How a root helper starts. The connector keeps NoNewPrivileges, so sudo runs in a sibling user unit."""
    argv = [str(part) for part in (argv or [])]
    if no_new_privs is None:
        no_new_privs = _no_new_privs()
    if systemd_run is None:
        systemd_run = shutil.which("systemd-run") or ""
    if no_new_privs and systemd_run:
        return [systemd_run, "--user", "--quiet", "--wait", "--collect", "--pipe", "-p", "KillMode=process", "--", *argv]
    return argv

class SetupTask(Channel):
    """One setup script on a terminal of its own. Keystrokes are delivered only while sudo is asking."""

    def __init__(self, conn, ch, script_path, args=None, failure="Setup didn’t finish", on_success=None):
        super().__init__(conn, ch)
        if pty is None:
            raise RuntimeError("This computer can’t run that setup in a terminal")
        self._lock = threading.Lock()
        self._awaiting = False
        self._tail = b""
        self._answered_tail = b""
        self._line = bytearray()
        self._pending = bytearray()
        self._write_cv = threading.Condition()
        self._failure = failure
        self._on_success = on_success
        self._args = [str(a) for a in (args or [])]
        me = pwd.getpwuid(os.getuid())
        pid, fd = pty.fork()
        if pid == 0:
            try:
                signal.signal(signal.SIGPIPE, signal.SIG_DFL)
                signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
                os.chdir(me.pw_dir)
                env = dict(os.environ)
                env.update(TERM="xterm-256color", COLORTERM="truecolor", HOME=me.pw_dir, USER=me.pw_name, LOGNAME=me.pw_name, SHELL=me.pw_shell or "/bin/bash", LANG=os.environ.get("LANG") or "C.UTF-8")
                argv = setup_exec_argv(script_path, self._args)
                os.execvpe(argv[0], argv, env)
            except BaseException:  # noqa: BLE001
                pass
            os._exit(127)
        self.pid, self.fd = pid, fd
        flags = fcntl.fcntl(self.fd, fcntl.F_GETFL)
        fcntl.fcntl(self.fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        threading.Thread(target=self.pump, daemon=True).start()
        threading.Thread(target=self._write_loop, daemon=True).start()

    def pump(self):
        try:
            while not self.closed:
                try:
                    ready, _, _ = select.select([self.fd], [], [], 0.2)
                    if not ready:
                        continue
                    data = os.read(self.fd, 65536)
                    if not data:
                        break
                    self.out(data)
                    with self._lock:
                        self._tail = (self._tail + data)[-800:]
                        if self._tail != self._answered_tail and sudo_password_prompt(self._tail):
                            self._awaiting = True
                except BlockingIOError:
                    continue
                except OSError:
                    break
            code = self.reap()
            if code == 0 and self._on_success:
                try:
                    self._on_success()
                except Exception:  # noqa: BLE001 - a hello must not hide that the task finished
                    pass
            self.ended("" if code == 0 else self._failure)
        finally:
            try:
                os.close(self.fd)
            except OSError:
                pass

    def reap(self):
        for _ in range(30):
            try:
                pid, status = os.waitpid(self.pid, os.WNOHANG)
                if pid:
                    return os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1
            except OSError:
                return 0
            time.sleep(0.1)
        try:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        except OSError:
            pass
        return 1

    def write(self, data):
        if not data or self.closed:
            return
        line = None
        with self._lock:
            if not self._awaiting:
                return
            self._line += data
            if len(self._line) > 1024:
                self._line.clear()
                self._awaiting = False
                self._answered_tail = bytes(self._tail)
                return
            nl = next((i for i, b in enumerate(self._line) if b in (10, 13)), None)
            if nl is None:
                return
            line = bytes(self._line[:nl]) + b"\n"
            self._line.clear()
            self._awaiting = False
            self._answered_tail = bytes(self._tail)
        with self._write_cv:
            if not self.closed:
                self._pending += line
                self._write_cv.notify()

    def _write_loop(self):
        while not self.closed:
            with self._write_cv:
                if not self._pending and not self.closed:
                    self._write_cv.wait(0.2)
                if self.closed or not self._pending:
                    continue
                data = bytes(self._pending)
            try:
                n = os.write(self.fd, data)
            except BlockingIOError:
                try:
                    select.select([], [self.fd], [], 0.2)
                except (OSError, ValueError):
                    return
                continue
            except OSError:
                return
            if n:
                with self._write_cv:
                    del self._pending[:n]

    def close(self):
        if self.closed:
            return
        self.closed = True
        cv = getattr(self, "_write_cv", None)
        if cv is not None:
            with cv:
                cv.notify_all()
        try:
            os.kill(self.pid, signal.SIGHUP)
        except OSError:
            pass

def open_setup_task(conn, ch, body, work_dir):
    if not isinstance(body, (bytes, bytearray)) or not bytes(body).startswith(b"#!"):
        raise RuntimeError("The setup script from this server is not usable")
    os.makedirs(work_dir, mode=0o700, exist_ok=True)
    path = os.path.join(work_dir, SETUP_SCRIPT_NAME)
    _write_private(path, bytes(body))
    return SetupTask(conn, ch, path)

_TASK_FILES = {"task-update", "task-screen-share", "task-connector", "task-app-runtime", "install.sh"}
_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{20,80}$")
_CA_RE = re.compile(r"^[0-9a-f]{64}$")

def task_update_command(pkg, omarchy):
    """The update this computer runs for itself. Non-interactive, so the only prompt is sudo."""
    if omarchy:
        return "omarchy update -y"
    command = {
        "apt": "sudo DEBIAN_FRONTEND=noninteractive apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get upgrade -y",
        "dnf": "sudo dnf upgrade --refresh -y",
        "pacman": "sudo pacman -Syu --noconfirm",
        "zypper": "sudo zypper --non-interactive update",
        "winget": "winget upgrade --all --accept-package-agreements --accept-source-agreements",
        "brew": "brew upgrade",
        "softwareupdate": "sudo softwareupdate -i -a",
    }.get(pkg or "", "")
    return without_sudo(command)

def task_app_runtime_command(pkg):
    """Install Podman and Compose. The package names are fixed here. A request cannot name another package."""
    commands = {
        "pacman": "sudo pacman -S --needed --noconfirm podman podman-compose",
        "apt": "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose",
        "dnf": "sudo dnf install -y podman podman-compose",
        "zypper": "sudo zypper --non-interactive install podman podman-compose",
    }
    command = commands.get(pkg or "")
    if not command:
        raise RuntimeError("This computer’s package manager can’t install Podman from here.")
    return without_sudo(command)

def task_screen_share_command(pkg, desktop):
    kind = (desktop or {}).get("kind")
    if kind == "macos":
        return "brew install ffmpeg"
    portal_packages = {
        "pacman": "gst-plugin-pipewire",
        "apt": "gstreamer1.0-tools gstreamer1.0-pipewire",
        "dnf": "gstreamer1-plugin-pipewire",
        "zypper": "gstreamer-plugin-pipewire",
    }
    if kind == "portal":
        if (pkg or "") not in portal_packages:
            raise RuntimeError("This computer’s package manager can’t install screen sharing from here.")
        pkg_name = portal_packages[pkg]
    elif kind == "software":
        pkg_name = "ffmpeg"
    else:
        pkg_name = "wayvnc" if kind == "wlroots" else "x11vnc" if kind == "x11" else ""
    if not pkg_name:
        why = str((desktop or {}).get("why") or "").strip()
        raise RuntimeError(why or "Screen sharing can’t be installed on this computer.")
    root = hasattr(os, "geteuid") and os.geteuid() == 0
    s = "" if root else "sudo "
    if pkg == "pacman":
        return (
            "if command -v omarchy >/dev/null 2>&1; then\n"
            f"  if ls /var/lib/pacman/sync/*.db >/dev/null 2>&1 && omarchy pkg add {pkg_name}; then :; else\n"
            "    echo 'Updating Omarchy first (omarchy update), so its package lists are current. This can take a while.'\n"
            + ("" if root else "    sudo -v\n")
            + "    omarchy update -y || { echo 'Omarchy could not update. Run omarchy update on this computer (Omarchy menu, Update), then try Install screen sharing again.'; exit 1; }\n"
            f"    omarchy pkg add {pkg_name}\n"
            "  fi\n"
            f"elif ls /var/lib/pacman/sync/*.db >/dev/null 2>&1 && {s}pacman -S --needed --noconfirm {pkg_name}; then :; else\n"
            "  echo 'Refreshing the package lists and updating this computer first (pacman -Syu). This can take a while.'\n"
            f"  {s}pacman -Syu --needed --noconfirm {pkg_name}\n"
            "fi"
        )
    commands = {
        "apt": f"sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y {pkg_name}",
        "dnf": f"sudo dnf install -y {pkg_name}",
        "zypper": f"sudo zypper --non-interactive install {pkg_name}",
    }
    command = commands.get(pkg or "")
    if not command:
        raise RuntimeError("This computer’s package manager can’t install screen sharing from here.")
    return without_sudo(command, root)

def _bash_task(command):
    return ("#!/usr/bin/env bash\nset -euo pipefail\n" + command + "\n").encode()

def permissions_argv(cfg, fields):
    """Arguments for this server's installer. The server address is the one this connector dials."""
    server = str((cfg or {}).get("server", "")).rstrip("/")
    parts = urllib.parse.urlsplit(server)
    if parts.scheme != "https" or not parts.hostname:
        raise RuntimeError("This computer doesn’t know this server")
    token = str((fields or {}).get("token", ""))
    ca = str((fields or {}).get("ca", "")).lower()
    allow = str((fields or {}).get("allow", ""))
    if not _TOKEN_RE.match(token) or not _CA_RE.match(ca):
        raise RuntimeError("Change permissions again so this computer can update")
    if allow and any(name not in ABILITY_NAMES for name in allow.split(",")):
        raise RuntimeError("Those permissions aren’t valid")
    argv = ["--server", server, "--ca", ca, "--token", token, "--source", server + "/api/connector"]
    if allow:
        argv += ["--allow", allow]
    dial = _dial_ip((cfg or {}).get("dial", ""))
    if dial:
        argv += ["--dial", dial]
    return argv

_HELPER_LABEL = {
    "vm-helper.py": "Virtual machine helper",
    "virtio-multi-output": "Monitor helper",
    "lxc-helper.py": "Container helper",
    "helper.py": "Storage helper",
}

def accepted_connector_files(fields):
    """Names and checksums for this update. A command, a script, or a path from the browser is not accepted."""
    raw = (fields or {}).get("files")
    if not isinstance(raw, list) or len(raw) > 8:
        raise RuntimeError("This server didn’t send the connector files")
    known = {item[0] for item in _CONNECTOR_FILES}
    accepted = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict):
            raise RuntimeError("This server didn’t send the connector files")
        name = item.get("name")
        if name == "agent.py":
            continue
        if not isinstance(name, str) or name not in known or name in seen:
            raise RuntimeError("This server didn’t send the connector files")
        sha = str(item.get("sha256", "")).strip().lower()
        if not re.match(r"^[0-9a-f]{64}$", sha):
            raise RuntimeError("This server didn’t send the connector files")
        seen.add(name)
        accepted.append({"name": name, "sha256": sha})
    return accepted

def _checked_connector_body(cfg, name, sha, fetch_named=None):
    body = fetch_named(name) if fetch_named is not None else _download_connector_file(cfg, name)
    if not isinstance(body, (bytes, bytearray)):
        body = bytes(body)
    if not body or len(body) > 2 * 1024 * 1024:
        raise RuntimeError(f"The {name} download was empty or too large")
    if hashlib.sha256(body).hexdigest() != sha:
        raise RuntimeError("The connector download didn’t match the expected checksum")
    try:
        ast.parse(body.decode("utf-8"))
    except (UnicodeDecodeError, SyntaxError):
        raise RuntimeError("The connector download wasn’t valid Python")
    return bytes(body)

def _stage_root_helper(root, body):
    os.makedirs(root, mode=0o700, exist_ok=True)
    tmp = os.path.join(root, f".helper.py.{os.getpid()}.{os.urandom(4).hex()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(body)
        f.flush()
        os.fsync(f.fileno())
    return tmp

def _connector_bash(staged, dest, notes):
    """The only shell this task runs. It installs the staged root helper and nothing else."""
    lines = ["#!/usr/bin/env bash", "set -euo pipefail"]
    for note in notes:
        lines.append("printf '%s\\n' " + shlex.quote(note))
    if staged:
        stage = shlex.quote(staged)
        lines.append("stage=" + stage)
        lines.append("trap 'rm -f \"$stage\"' EXIT")
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            lines.append("printf '%s\\n' " + shlex.quote("Installing the storage helper."))
            lines.append("install -D -m 755 \"$stage\" " + shlex.quote(dest))
        else:
            lines.append("printf '%s\\n' " + shlex.quote("Installing the storage helper. If sudo asks, type your password."))
            lines.append("sudo install -D -m 755 \"$stage\" " + shlex.quote(dest))
        lines.append("printf '%s\\n' " + shlex.quote("Storage helper updated."))
    return ("\n".join(lines) + "\n").encode()

def build_connector_task(cfg, fields, abilities=None, fetch_named=None, data_dir=None, helper_path=None):
    """Replace every connector file this computer may run. The root helper is the only sudo.

    agent.py is not replaced here: replacing it restarts this process before sudo can finish.
    The server updates that file first, then opens this task. User-owned helpers are written
    before the script runs. The script's only privileged command is sudo install of the helper
    that was just checksummed. fields may contain a command; it is ignored.
    """
    files = {item["name"]: item["sha256"] for item in accepted_connector_files(fields)}
    abilities = abilities or {}
    root = data_dir if data_dir is not None else DATA_DIR
    dest_helper = helper_path or HELPER
    paths = {
        "vm-helper.py": os.path.join(root, "vm-helper.py"),
        "virtio-multi-output": os.path.join(root, "virtio-multi-output"),
        "lxc-helper.py": os.path.join(root, "lxc-helper.py"),
        "helper.py": dest_helper,
    }
    notes = []
    staged = None
    ready = []
    for name, ability, kind in _CONNECTOR_FILES:
        if name not in files:
            continue
        needed = ability if isinstance(ability, (tuple, list)) else (ability,)
        if not any(abilities.get(one) for one in needed):
            continue
        ready.append((name, kind, _checked_connector_body(cfg, name, files[name], fetch_named)))
    for name, kind, body in ready:
        label = _HELPER_LABEL[name]
        dest = paths[name]
        if _file_sha256(dest) == files[name]:
            notes.append(f"{label} is current.")
            continue
        if kind == "root":
            staged = _stage_root_helper(root, body)
            continue
        _write_private(dest, body)
        notes.append(f"{label} updated.")
    if not notes and not staged:
        notes.append("Connector is current.")
    return {"filename": "task-connector", "body": _connector_bash(staged, dest_helper, notes), "argv": []}

def build_named_task(name, cfg, fields=None, pkg=None, omarchy=None, desktop=None, abilities=None, fetch_named=None, data_dir=None, helper_path=None):
    """What a named task runs. A command in fields is ignored: the browser only names the task."""
    if name == "connector":
        return build_connector_task(cfg, fields, abilities=abilities, fetch_named=fetch_named, data_dir=data_dir, helper_path=helper_path)
    if name == "update":
        if omarchy is None:
            omarchy = bool(omarchy_facts().get("omarchy"))
        if pkg is None:
            pkg = package_manager()
        command = task_update_command(pkg, omarchy)
        if not command:
            raise RuntimeError("This computer doesn’t have an update command")
        return {"filename": "task-update", "body": _bash_task(command), "argv": []}
    if name == "screen-share":
        if pkg is None:
            pkg = package_manager()
        desk = desktop_kind() if desktop is None else desktop
        return {"filename": "task-screen-share", "body": _bash_task(task_screen_share_command(pkg, desk)), "argv": []}
    if name == "app-runtime":
        if pkg is None:
            pkg = package_manager()
        return {"filename": "task-app-runtime", "body": _bash_task(task_app_runtime_command(pkg)), "argv": []}
    if name == "permissions":
        return {"filename": "install.sh", "body": None, "argv": permissions_argv(cfg, fields)}
    raise RuntimeError("This computer doesn’t know that task")

def open_named_task(conn, ch, body, work_dir, filename, args=None, on_success=None):
    if filename not in _TASK_FILES:
        raise RuntimeError("This computer doesn’t know that task")
    if not isinstance(body, (bytes, bytearray)) or not bytes(body).startswith(b"#!"):
        raise RuntimeError("The task from this server is not usable")
    os.makedirs(work_dir, mode=0o700, exist_ok=True)
    path = os.path.join(work_dir, filename)
    _write_private(path, bytes(body))
    return SetupTask(conn, ch, path, args or [], "It didn’t finish", on_success=on_success)

def sync_connector_files(cfg, abilities, fetch_named=None, data_dir=None, helper_path=None, sudo_install=None, expected=None):
    """Replace helpers this computer is allowed to run when the server's copy differs."""
    abilities = abilities or {}
    root = data_dir if data_dir is not None else DATA_DIR
    paths = {
        "vm-helper.py": os.path.join(root, "vm-helper.py"),
        "virtio-multi-output": os.path.join(root, "virtio-multi-output"),
        "lxc-helper.py": os.path.join(root, "lxc-helper.py"),
        "helper.py": helper_path or HELPER,
    }
    wanted = {}
    for item in expected or []:
        if isinstance(item, dict) and item.get("name") in paths:
            sha = str(item.get("sha256", "")).strip().lower()
            if re.match(r"^[0-9a-f]{64}$", sha):
                wanted[item["name"]] = sha
    install_root = sudo_install or _default_sudo_install
    updated, skipped = [], []
    for name, ability, kind in _CONNECTOR_FILES:
        needed = ability if isinstance(ability, (tuple, list)) else (ability,)
        if not any(abilities.get(one) for one in needed):
            continue
        dest = paths[name]
        try:
            body = fetch_named(name) if fetch_named is not None else _download_connector_file(cfg, name)
            if not isinstance(body, (bytes, bytearray)):
                body = bytes(body)
            if not body or len(body) > 2 * 1024 * 1024:
                raise RuntimeError("empty or too large")
            actual = hashlib.sha256(body).hexdigest()
            if name in wanted and actual != wanted[name]:
                raise RuntimeError("checksum")
            ast.parse(body.decode("utf-8"))
            if _file_sha256(dest) == actual:
                continue
            if kind == "root":
                os.makedirs(root, mode=0o700, exist_ok=True)
                tmp = os.path.join(root, f".{name}.{os.getpid()}.{os.urandom(4).hex()}.tmp")
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                try:
                    with os.fdopen(fd, "wb") as f:
                        f.write(body)
                        f.flush()
                        os.fsync(f.fileno())
                    if not install_root(tmp, dest):
                        raise RuntimeError("sudo")
                finally:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
            else:
                _write_private(dest, body)
        except Exception:  # noqa: BLE001 - one helper must not block the others or the reconnect
            skipped.append(name)
            continue
        updated.append(name)
    return {"updated": updated, "skipped": skipped}

def helper(verb, *args, stdin=None):
    kw = {}
    if stdin is not None:
        kw["input"] = stdin
    r = subprocess.run(["sudo", "-n", HELPER, verb, *args], capture_output=True, text=True, timeout=600, **kw)
    if r.returncode:
        raise RuntimeError((r.stderr or r.stdout or "Storage helper failed").strip().split("\n")[-1][:300])
    return r.stdout.strip()

def storage_status(_args):
    try:
        ok = helper("ping") == "ok"
    except Exception:
        ok = False
    zfs = False
    if ok:
        try:
            zfs = helper("zfs-available") == "yes"
        except Exception:
            zfs = False
    return {"helperAvailable": ok, "zfsAvailable": zfs}

def storage_disks(_args):
    return json.loads(helper("disks"))

def storage_unmount(args):
    helper("umount", args["device"])
    return True

def storage_mount(args):
    helper("mount", args["device"])
    return True

def storage_format(args):
    fs = args.get("filesystem")
    if fs not in ("blank", "ext4", "exfat"):
        raise RuntimeError("Choose blank, ext4 or exfat")
    helper("format", args["device"], fs)
    return True

def storage_pools(_args):
    return json.loads(helper("pools"))

def storage_importable(_args):
    return json.loads(helper("importable"))

def storage_create_pool(args):
    name = args.get("name")
    profile = args.get("profile")
    devices = args.get("devices") or []
    if args.get("fs") == "zfs":
        helper("zfs-create", name, profile, *devices)
    else:
        helper("pool-create", name, profile, *devices)
    return True

def storage_add_to_pool(args):
    helper("pool-add", args.get("name"), args.get("device"))
    return True

def storage_import_pool(args):
    uuid = str(args.get("uuid") or "")
    if uuid.startswith("zfs:"):
        extra = ["force"] if args.get("force") is True else []
        helper("zfs-import", uuid[4:], *extra)
    else:
        helper("pool-import", args.get("name"), uuid)
    return True

def storage_forget_pool(args):
    if args.get("kind") == "zfs":
        helper("zfs-export", args.get("name"))
    else:
        helper("pool-forget", args.get("name"))
    return True

def storage_scrub(args):
    if args.get("kind") == "zfs":
        helper("zfs-scrub", args.get("name"))
    else:
        helper("pool-scrub", args.get("name"))
    return True

def storage_set_sleep(args):
    helper("sleep", args.get("device"), str(args.get("minutes")))
    return True

def storage_grow_status(_args):
    raw = helper("grow-status")
    if not raw or raw == "null":
        return None
    return json.loads(raw)

def storage_grow(args):
    pw = args.get("password") if isinstance(args, dict) else ""
    if not isinstance(pw, str):
        pw = ""
    if len(pw) > 512 or re.search(r"[\r\n]", pw):
        raise RuntimeError("Bad password")
    return json.loads(helper("grow-system", stdin=(pw + "\n") if pw else ""))

STORAGE_ACTIONS = {
    "storage-status": storage_status,
    "storage-disks": storage_disks,
    "storage-unmount": storage_unmount,
    "storage-mount": storage_mount,
    "storage-format": storage_format,
    "storage-pools": storage_pools,
    "storage-importable": storage_importable,
    "storage-createPool": storage_create_pool,
    "storage-addToPool": storage_add_to_pool,
    "storage-importPool": storage_import_pool,
    "storage-forgetPool": storage_forget_pool,
    "storage-scrub": storage_scrub,
    "storage-setSleep": storage_set_sleep,
    "storage-grow-status": storage_grow_status,
    "storage-grow": storage_grow,
}

VM_ACTIONS = {
    "vm-status": "status",
    "vm-fetch": "fetch",
    "vm-disk-create": "disk-create",
    "vm-seed": "seed",
    "vm-define": "define",
    "vm-start": "start",
    "vm-shutdown": "shutdown",
    "vm-reboot": "reboot",
    "vm-destroy": "destroy",
    "vm-suspend": "suspend",
    "vm-resume": "resume",
    "vm-undefine": "undefine",
    "vm-drop-domain": "drop-domain",
    "vm-state": "state",
    "vm-vnc-path": "vnc-path",
    "vm-inspect": "inspect",
    "vm-stats": "stats",
    "vm-ga-ping": "ga-ping",
    "vm-ga-exec": "ga-exec",
    "vm-ga-status": "ga-status",
    "vm-write-nixos-config": "write-nixos-config",
    "vm-read-nixos-config": "read-nixos-config",
    "vm-disk-add": "disk-add",
    "vm-disk-resize": "disk-resize",
    "vm-disk-delete": "disk-delete",
    "vm-blank-file": "blank-file",
    "vm-change-media": "change-media",
    "vm-managedsave": "managedsave",
    "vm-managedsave-remove": "managedsave-remove",
    "vm-snap-create": "snap-create",
    "vm-snap-apply": "snap-apply",
    "vm-snap-delete": "snap-delete",
    "vm-snap-list": "snap-list",
    "vm-backup": "backup",
    "vm-backup-list": "backup-list",
    "vm-backup-read": "backup-read",
    "vm-backup-delete": "backup-delete",
    "vm-backup-import": "backup-import",
    "vm-backup-files": "backup-files",
    "vm-backup-chunk": "backup-chunk",
    "vm-backup-put": "backup-put",
    "vm-backup-retag": "backup-retag",
    "vm-migrate-probe": "migrate-probe",
    "vm-guest-copy": "guest-copy",
    "vm-monitor": "monitor",
    "vm-usb-list": "usb-list",
    "vm-attach-device": "attach-device",
    "vm-detach-device": "detach-device",
    "vm-dumpxml": "dumpxml",
}
_VM_POSITIONALS = {
    "status": (),
    "fetch": ("imageId", "catalogUrl"),
    "disk-create": ("guestId", "sizeGb", "imageId?"),
    "seed": ("guestId", "name"),
    "define": ("guestId",),
    "start": ("guestId",),
    "shutdown": ("guestId",),
    "reboot": ("guestId",),
    "destroy": ("guestId",),
    "suspend": ("guestId",),
    "resume": ("guestId",),
    "undefine": ("guestId",),
    "drop-domain": ("guestId",),
    "state": (),
    "vnc-path": ("guestId",),
    "inspect": ("guestId",),
    "stats": (),
    "ga-ping": ("guestId",),
    "ga-exec": ("guestId",),
    "ga-status": ("guestId", "pid"),
    "write-nixos-config": ("guestId",),
    "read-nixos-config": ("guestId",),
    "disk-add": ("guestId", "file", "sizeGb"),
    "disk-resize": ("guestId", "file", "sizeGb", "target?"),
    "disk-delete": ("guestId", "file"),
    "blank-file": ("guestId", "file"),
    "change-media": ("guestId", "target", "source"),
    "managedsave": ("guestId",),
    "managedsave-remove": ("guestId",),
    "snap-create": ("guestId", "name"),
    "snap-apply": ("guestId", "name"),
    "snap-delete": ("guestId", "name"),
    "snap-list": ("guestId", "file"),
    "backup": ("guestId", "backupId"),
    "backup-list": (),
    "backup-read": ("backupId",),
    "backup-delete": ("backupId",),
    "backup-import": ("guestId",),
    "backup-files": ("backupId",),
    "backup-chunk": ("backupId",),
    "backup-put": ("backupId",),
    "backup-retag": ("backupId", "sourceId"),
    "migrate-probe": (),
    "guest-copy": (),
    "monitor": ("guestId",),
    "usb-list": (),
    "attach-device": ("guestId",),
    "detach-device": ("guestId",),
    "dumpxml": ("guestId",),
}
_VM_JSON = frozenset(("seed", "define", "ga-exec", "write-nixos-config", "snap-create", "snap-apply", "snap-delete", "backup", "backup-import", "backup-chunk", "backup-put", "guest-copy", "monitor", "attach-device", "detach-device"))
_PROGRESS = re.compile(r"^PROGRESS (\d+)$")

def _process_abilities():
    try:
        with open(CONFIG) as f:
            return supported_abilities(json.load(f).get("abilities", {}))
    except (OSError, ValueError, TypeError):
        return {}

def _info_libvirt(abilities=None):
    if abilities is None:
        abilities = _process_abilities()
    if not abilities.get("vms"):
        return False
    try:
        out = vm_call("vm-status", {}, allowed=abilities)
        data = json.loads(out) if isinstance(out, str) else out
        return isinstance(data, dict) and data.get("libvirt") is True
    except Exception:
        return False

def _vm_arg(value):
    if isinstance(value, bool) or value is None:
        raise RuntimeError("Unknown action")
    if isinstance(value, int):
        value = str(value)
    elif not isinstance(value, str):
        raise RuntimeError("Unknown action")
    if len(value) > 500 or any(ch.isspace() for ch in value):
        raise RuntimeError("That argument isn’t valid")
    return value

def _take_progress(text, progress):
    kept = []
    for line in (text or "").splitlines():
        m = _PROGRESS.match(line.strip())
        if m:
            if progress:
                progress(int(m.group(1)) / 100)
        elif line.strip():
            kept.append(line)
    return "\n".join(kept)

def _read_progress(stream, kept, progress):
    for line in stream:
        m = _PROGRESS.match(line.strip())
        if m:
            if progress:
                try:
                    progress(int(m.group(1)) / 100)
                except Exception:
                    pass
        elif line.strip():
            kept.append(line.rstrip("\n"))

def _vm_spawn(argv, stdin=None, progress=None):
    verb = argv[2] if len(argv) > 2 else ""
    timeout = 6 * 60 * 60 if verb in ("fetch", "disk-create", "disk-add", "disk-resize", "backup", "guest-copy", "backup-import", "snap-create", "snap-apply", "snap-delete") else 2 * 60
    if isinstance(stdin, bytes):
        stdin = stdin.decode("utf-8")
    if progress is None:
        r = subprocess.run(argv, input="" if stdin is None else stdin, capture_output=True, text=True, timeout=timeout)
        err, out = r.stderr or "", r.stdout or ""
        if r.returncode and not err.strip():
            err = (out.strip() or "VM helper failed")
        return err, out
    proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace")
    err_lines, out_lines = [], []
    err_reader = threading.Thread(target=_read_progress, args=(proc.stderr, err_lines, progress), daemon=True)
    out_reader = threading.Thread(target=_read_progress, args=(proc.stdout, out_lines, progress), daemon=True)
    err_reader.start()
    out_reader.start()
    try:
        proc.stdin.write("" if stdin is None else stdin)
        proc.stdin.close()
    except (BrokenPipeError, OSError):
        pass
    try:
        code = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)
        raise
    finally:
        err_reader.join(timeout=5)
        out_reader.join(timeout=5)
        for stream in (proc.stdout, proc.stderr, proc.stdin):
            try:
                stream.close()
            except Exception:
                pass
    err, out = "\n".join(err_lines), "\n".join(out_lines)
    if code and not err.strip():
        err = (out.strip() or "VM helper failed")
    return err, out

def vm_call(name, args, allowed, spawn=None, stdin=None, progress=None):
    if not (allowed or {}).get("vms"):
        raise RuntimeError("This computer doesn’t allow virtual machines")
    verb = VM_ACTIONS.get(name)
    if not verb:
        raise RuntimeError("Unknown action")
    args = dict(args or {})
    positionals = []
    for key in _VM_POSITIONALS[verb]:
        optional = key.endswith("?")
        key = key[:-1] if optional else key
        if key not in args or args[key] is None or args[key] == "":
            if optional:
                args.pop(key, None)
                continue
            raise RuntimeError("Unknown action")
        positionals.append(_vm_arg(args.pop(key)))
    body = stdin
    if body is None and verb in _VM_JSON:
        body = args.pop("spec") if verb == "define" and "spec" in args else args
        if not isinstance(body, str):
            body = json.dumps(body)
    argv = [sys.executable, VM_HELPER, verb, *positionals]
    run = spawn or _vm_spawn
    try:
        if run is _vm_spawn:
            err, out = _vm_spawn(argv, stdin=body, progress=progress)
        else:
            err, out = run(argv, stdin=body)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError) as e:
        raise RuntimeError((str(e) or "VM helper failed")[:300])
    err_rest = _take_progress(err, None if run is _vm_spawn else progress)
    out_rest = _take_progress(out, None if run is _vm_spawn else progress)
    if err_rest.strip():
        raise RuntimeError(err_rest.strip().split("\n")[-1][:300])
    return (out_rest or "").strip()

LXC_ACTIONS = {
    "lxc-status": "status",
    "lxc-list": "list",
    "lxc-launch": "launch",
    "lxc-start": "start",
    "lxc-pause": "pause",
    "lxc-stop": "stop",
    "lxc-restart": "restart",
    "lxc-force-stop": "force-stop",
    "lxc-delete": "delete",
    "lxc-write-config": "write-config",
    "lxc-read-config": "read-config",
    "lxc-ensure-nixos-image": "ensure-nixos-image",
    "lxc-guest-exec": "guest-exec",
    "lxc-first-setup": "first-setup",
    "lxc-config": "config",
    "lxc-add-port": "add-port",
    "lxc-remove-port": "remove-port",
    "lxc-snapshot": "snapshot",
    "lxc-list-dir": "list-dir",
    "lxc-file-tool": "file-tool",
    "lxc-file-stage": "file-stage",
    "lxc-file-chunk": "file-chunk",
    "lxc-file-drop": "file-drop",
    "lxc-push-file": "push-file",
    "lxc-backups": "backups",
    "lxc-backup": "backup",
    "lxc-backup-stat": "backup-stat",
    "lxc-backup-chunk": "backup-chunk",
    "lxc-backup-put": "backup-put",
    "lxc-migrate-probe": "migrate-probe",
    "lxc-restore-backup": "restore-backup",
    "lxc-rename-backup": "rename-backup",
    "lxc-delete-backup": "delete-backup",
    "lxc-allow-backups": "allow-backups",
    "lxc-copy": "copy",
    "lxc-publish": "publish",
    "lxc-delete-template": "delete-template",
    "lxc-templates": "templates",
    "lxc-disk-add": "add-disk",
}
_LXC_POSITIONALS = {
    "status": (),
    "list": (),
    "launch": (),
    "start": ("name",),
    "pause": ("name",),
    "stop": ("name",),
    "restart": ("name",),
    "force-stop": ("name",),
    "delete": ("name",),
    "write-config": (),
    "read-config": ("name",),
    "ensure-nixos-image": (),
    "guest-exec": (),
    "first-setup": (),
    "config": (),
    "add-port": (),
    "remove-port": (),
    "snapshot": (),
    "list-dir": (),
    "file-tool": (),
    "file-stage": (),
    "file-chunk": (),
    "file-drop": (),
    "push-file": (),
    "backups": (),
    "backup": (),
    "backup-stat": (),
    "backup-chunk": (),
    "backup-put": (),
    "migrate-probe": (),
    "restore-backup": (),
    "rename-backup": (),
    "delete-backup": (),
    "allow-backups": (),
    "copy": (),
    "publish": (),
    "delete-template": (),
    "templates": (),
    "add-disk": (),
}
_LXC_JSON = frozenset((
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
_LXC_LONG = frozenset(("launch", "ensure-nixos-image", "guest-exec", "backup", "restore-backup", "copy", "publish", "push-file", "file-tool", "file-stage"))

def _lxc_spawn(argv, stdin=None):
    verb = argv[2] if len(argv) > 2 else ""
    timeout = 30 * 60 if verb in _LXC_LONG else 2 * 60
    if isinstance(stdin, bytes):
        stdin = stdin.decode("utf-8")
    r = subprocess.run(argv, input="" if stdin is None else stdin, capture_output=True, text=True, timeout=timeout)
    err, out = r.stderr or "", r.stdout or ""
    if r.returncode and not err.strip():
        err = (out.strip() or "LXC helper failed")
    return err, out

def lxc_call(name, args, allowed, spawn=None, stdin=None):
    if not (allowed or {}).get("containers"):
        raise RuntimeError("This computer doesn’t allow system containers")
    verb = LXC_ACTIONS.get(name)
    if not verb:
        raise RuntimeError("Unknown action")
    args = dict(args or {})
    positionals = []
    for key in _LXC_POSITIONALS[verb]:
        if key not in args or args[key] is None or args[key] == "":
            raise RuntimeError("Unknown action")
        positionals.append(_vm_arg(args.pop(key)))
    body = stdin
    if body is None and verb == "guest-exec":
        raw_args = args.get("args") if args.get("args") is not None else []
        if not isinstance(raw_args, list):
            raise RuntimeError("Unknown action")
        kept = {"name": args.get("name"), "path": args.get("path"), "args": raw_args}
        if isinstance(args.get("input"), str):
            kept["input"] = args.get("input")
        body = json.dumps(kept)
    elif body is None and verb in _LXC_JSON:
        body = dict(args)
        body.pop("command", None)
        body = json.dumps(body)
    argv = [sys.executable, LXC_HELPER, verb, *positionals]
    run = spawn or _lxc_spawn
    try:
        err, out = run(argv, stdin=body)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError) as e:
        raise RuntimeError((str(e) or "LXC helper failed")[:300])
    err_rest = _take_progress(err, None)
    out_rest = _take_progress(out, None)
    if err_rest.strip():
        raise RuntimeError(err_rest.strip().split("\n")[-1][:300])
    return (out_rest or "").strip()

def _restic_arch():
    m = os.uname().machine
    return {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(m)

def _restic_version(path):
    try:
        out = subprocess.run([path, "version"], capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(r"restic (\d+)\.(\d+)\.(\d+)", out)
    return (int(m.group(1)), int(m.group(2))) if m else None

def restic_path(fetch=None):
    system = shutil.which("restic")
    if system and (_restic_version(system) or (0, 0)) >= (0, 14):
        return system
    mine = os.path.join(DATA_DIR, f"restic-{RESTIC_VERSION}")
    if _restic_version(mine):
        return mine
    arch = _restic_arch()
    if not arch:
        raise RuntimeError("Install restic on this computer (its package is called restic), then try again")
    url = f"https://github.com/restic/restic/releases/download/v{RESTIC_VERSION}/restic_{RESTIC_VERSION}_linux_{arch}.bz2"
    packed = fetch(url) if fetch else urllib.request.urlopen(url, timeout=120).read()
    if hashlib.sha256(packed).hexdigest() != RESTIC_SHA256[arch]:
        raise RuntimeError("The downloaded backup engine didn’t match its published checksum, so it wasn’t used")
    os.makedirs(DATA_DIR, mode=0o700, exist_ok=True)
    tmp = f"{mine}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o700)
    with os.fdopen(fd, "wb") as f:
        f.write(bz2.decompress(packed))
    os.replace(tmp, mine)
    if not _restic_version(mine):
        raise RuntimeError("The backup engine (restic) didn’t start on this computer")
    return mine

FOLDER = re.compile(r"^[^\x00-\x1f/][^\x00-\x1f]{0,199}\Z")

def home_folder(rel):
    """A folder in the home folder, by its relative name; refuses anything that leads outside it."""
    rel = str(rel).rstrip("/")
    if not rel.strip() or not FOLDER.match(rel) or any(p in ("..", ".") for p in rel.split("/")):
        raise RuntimeError(f"“{rel[:60]}” isn’t a folder in your home folder")
    home = os.path.realpath(os.path.expanduser("~"))
    full = os.path.realpath(os.path.join(home, rel))
    if full != home and not full.startswith(home + os.sep):
        raise RuntimeError(f"“{rel[:60]}” leads outside your home folder")
    return full

def backup_folders(_args):
    home = os.path.expanduser("~")
    out = []
    for name in sorted(os.listdir(home), key=str.lower):
        if name.startswith(".") or not os.path.isdir(os.path.join(home, name)):
            continue
        try:
            home_folder(name)
        except RuntimeError:
            continue
        out.append({"name": name})
    return {"home": home, "folders": out[:200]}

class _Relay(http.server.ThreadingHTTPServer):
    daemon_threads = True

def start_relay(cfg):
    u = urllib.parse.urlsplit(cfg["server"])
    ctx = _ssl_context(CA_FILE)
    secret = base64.urlsafe_b64encode(os.urandom(18)).decode().rstrip("=")
    auth = f"Bearer {cfg['id']}:{cfg['key']}"

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _forward(self):
            prefix = f"/{secret}/"
            if not self.path.startswith(prefix):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            rest = self.path[len(prefix):]
            headers = {"Authorization": auth}
            for h in ("Content-Type", "Content-Length", "Range", "Accept"):
                if self.headers.get(h):
                    headers[h] = self.headers[h]
            length = int(self.headers.get("Content-Length") or 0)
            peer = _dial_ip(cfg.get("dial", "")) or u.hostname
            conn = http.client.HTTPSConnection(peer, u.port or 443, context=ctx, timeout=600)
            headers_sent = False
            try:
                conn.putrequest(self.command, "/connector/backup/" + rest, skip_accept_encoding=True)
                for k, v in headers.items():
                    conn.putheader(k, v)
                conn.endheaders()
                left = length
                while left > 0:
                    chunk = self.rfile.read(min(1 << 20, left))
                    if not chunk:
                        break
                    conn.send(chunk)
                    left -= len(chunk)
                if left > 0:
                    conn.close()
                    return
                r = conn.getresponse()
                self.send_response(r.status)
                body_len = r.getheader("Content-Length")
                for h in ("Content-Type", "Content-Length", "Content-Range"):
                    if r.getheader(h):
                        self.send_header(h, r.getheader(h))
                if body_len is None:
                    data = r.read()
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    headers_sent = True
                    self.wfile.write(data)
                    return
                self.end_headers()
                headers_sent = True
                sent = 0
                need = int(body_len)
                while sent < need:
                    chunk = r.read(min(1 << 20, need - sent))
                    if not chunk:
                        if self.command == "HEAD":
                            break
                        self.close_connection = True
                        try:
                            self.connection.close()
                        except OSError:
                            pass
                        return
                    self.wfile.write(chunk)
                    sent += len(chunk)
            except OSError:
                if headers_sent:
                    self.close_connection = True
                    try:
                        self.connection.close()
                    except OSError:
                        pass
                else:
                    try:
                        self.send_response(502)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except OSError:
                        pass
            finally:
                conn.close()

        do_GET = do_HEAD = do_POST = do_DELETE = _forward

    server = _Relay(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"rest:http://127.0.0.1:{server.server_address[1]}/{secret}/"

_restic_running = False
_restic_proc = None

def _backup_password_dir(sweep):
    runtime = os.path.join(RUNTIME, "omarchy-connector") if os.path.isdir(RUNTIME) else DATA_DIR
    if sweep:
        try:
            names = os.listdir(runtime)
        except OSError:
            names = []
        for name in names:
            if name.startswith("backup-"):
                try:
                    os.unlink(os.path.join(runtime, name))
                except OSError:
                    pass
    return runtime

def _on_connector_stop(signum, frame):
    if _restic_running:
        proc = _restic_proc
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
        _backup_password_dir(True)
        raise SystemExit
    signal.signal(signum, signal.SIG_DFL)
    os.kill(os.getpid(), signum)

def _restic_env(repo, password):
    runtime = _backup_password_dir(False)
    os.makedirs(runtime, mode=0o700, exist_ok=True)
    pw = os.path.join(runtime, f"backup-{os.urandom(6).hex()}")
    fd = os.open(pw, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(password)
    keep = ("PATH", "HOME", "USER", "LANG", "TMPDIR")
    env = {k: os.environ[k] for k in keep if k in os.environ}
    cache = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "omarchy-connector", "restic")
    env.update(RESTIC_REPOSITORY=repo, RESTIC_PASSWORD_FILE=pw, RESTIC_CACHE_DIR=cache, RESTIC_PROGRESS_FPS="0.5")
    return env, pw

def _run_restic(conn, call_id, args, repo, password, step):
    global _restic_running, _restic_proc
    env, pw = _restic_env(repo, password)
    last = [0.0]
    summary = {}
    errors = []
    previous = None
    _restic_running = True

    def _on_term(signum, frame):
        raise SystemExit

    try:
        if threading.current_thread() is threading.main_thread():
            previous = signal.signal(signal.SIGTERM, _on_term)
        p = subprocess.Popen([restic_path()] + args, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        _restic_proc = p
        def drain_err():
            for line in p.stderr:
                errors.append(line.strip())
                del errors[:-20]
        err_thread = threading.Thread(target=drain_err, daemon=True)
        err_thread.start()
        for line in p.stdout:
            try:
                m = json.loads(line)
            except ValueError:
                continue
            kind = m.get("message_type")
            if kind == "status" and time.time() - last[0] > 2:
                last[0] = time.time()
                conn.send({"op": "progress", "id": call_id, "percent": m.get("percent_done", 0), "step": step})
            elif kind == "summary":
                summary = m
        code = p.wait()
        err_thread.join()
    finally:
        try:
            os.unlink(pw)
        except OSError:
            pass
        proc = _restic_proc
        _restic_proc = None
        _restic_running = False
        if previous is not None:
            signal.signal(signal.SIGTERM, previous)
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
    if code not in (0, 3):
        raise RuntimeError(next((e for e in reversed(errors) if e), f"restic stopped ({code})")[:300])
    return summary, code, errors

def backup_run(conn, call_id, args, cfg):
    password = str(args.get("password", ""))
    if not password or "\n" in password:
        raise RuntimeError("No password for the backup store")
    folders, skipped = [], []
    for rel in args.get("folders") or []:
        try:
            full = home_folder(rel)
        except RuntimeError:
            skipped.append(str(rel)[:200])
            continue
        (folders if os.path.isdir(full) else skipped).append(full if os.path.isdir(full) else rel)
    if not folders:
        raise RuntimeError("None of the chosen folders are on this computer")
    restic_path()
    server, repo = start_relay(cfg)
    try:
        host = socket.gethostname() or "computer"
        cache_excludes = ["--exclude-caches", "--exclude", "**/.cache", "--exclude", "**/.Trash-*", "--exclude", "**/node_modules/.cache"]
        summary, code, errors = _run_restic(conn, call_id, ["backup", "--json", "--host", host, "--tag", "computer"] + cache_excludes + folders, repo, password, "Backing up")
    finally:
        server.shutdown()
    return {"added": summary.get("data_added", 0), "files": summary.get("total_files_processed", 0), "skipped": skipped, "unreadable": code == 3}

def backup_restore(conn, call_id, args, cfg):
    password = str(args.get("password", ""))
    snap = str(args.get("snapshot", ""))
    if not re.match(r"^[0-9a-f]{8,64}$", snap) or not password:
        raise RuntimeError("Bad restore")
    home = os.path.realpath(os.path.expanduser("~"))
    target = os.path.join(home, "Restored", time.strftime("%Y-%m-%d %H%M"))
    n = 2
    while os.path.exists(target):
        target = os.path.join(home, "Restored", time.strftime("%Y-%m-%d %H%M") + f" ({n})")
        n += 1
    restic_path()
    os.makedirs(target, mode=0o700)
    try:
        server, repo = start_relay(cfg)
        try:
            _run_restic(conn, call_id, ["restore", f"{snap}:{home}", "--target", target, "--json"], repo, password, "Restoring")
        finally:
            server.shutdown()
    except BaseException:
        try:
            os.rmdir(target)
        except OSError:
            pass
        raise
    return {"folder": target}

def home_files_mkdir(args, home=None, config=None, data=None):
    rel = (args or {}).get("path") or ""
    parts = split_home_path(rel) if rel else []
    if not parts:
        return True
    home_r, config_r, data_r = _roots(home, config, data)
    cur = home_r
    for part in parts:
        if not _PART.match(part):
            raise RuntimeError("That path isn’t in your home folder")
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            raise RuntimeError("That path isn’t in your home folder")
        if not os.path.isdir(cur):
            os.mkdir(cur, 0o755)
        real = os.path.realpath(cur)
        if not _under(real, home_r) or _blocked(real, config_r, data_r):
            raise RuntimeError("That path isn’t in your home folder")
    return True

def _free_target(directory, name, is_dir):
    target = os.path.join(directory, name)
    if not os.path.lexists(target):
        return target
    stem, ext = os.path.splitext(name)
    for n in range(2, 100):
        candidate = os.path.join(directory, f"{name} {n}" if is_dir else f"{stem} {n}{ext}")
        if not os.path.lexists(candidate):
            return candidate
    raise RuntimeError("That name is already there")

def files_transfer(args, copy, home=None, config=None, data=None):
    src = (args or {}).get("from")
    dest = (args or {}).get("to") or ""
    fd, st, real, name = resolve_home(src, "any", home, config, data)
    _close_fd(fd)
    if not name or os.path.islink(real):
        raise RuntimeError("That path isn’t in your home folder")
    dfd, _dst, dreal, _dname = resolve_home(dest, "dir", home, config, data)
    _close_fd(dfd)
    home_r, config_r, data_r = _roots(home, config, data)
    is_dir = stat.S_ISDIR(st.st_mode)
    target = _free_target(dreal, name, is_dir)
    if not _under(os.path.realpath(dreal), home_r) or _blocked(os.path.realpath(dreal), config_r, data_r):
        raise RuntimeError("That path isn’t in your home folder")
    if os.path.realpath(real) == os.path.realpath(target) or os.path.realpath(target).startswith(os.path.realpath(real) + os.sep):
        raise RuntimeError("That folder is inside itself")
    if not copy:
        try:
            os.rename(real, target)
            return {"path": os.path.relpath(target, home_r)}
        except OSError:
            pass
    if is_dir:
        shutil.copytree(real, target, symlinks=True, ignore=None if not copy else lambda _dir, names: [n for n in names if n.startswith(".")])
        if not copy:
            shutil.rmtree(real)
    else:
        shutil.copy2(real, target)
        if not copy:
            os.remove(real)
    placed = os.path.realpath(target)
    if not _under(placed, home_r) or _blocked(placed, config_r, data_r):
        shutil.rmtree(target, ignore_errors=True) if is_dir else os.remove(target)
        raise RuntimeError("That path isn’t in your home folder")
    return {"path": os.path.relpath(target, home_r)}

def files_delete(args, home=None, config=None, data=None):
    fd, st, real, name = resolve_home((args or {}).get("path"), "any", home, config, data)
    _close_fd(fd)
    if not name or os.path.islink(real):
        raise RuntimeError("That path isn’t in your home folder")
    if stat.S_ISDIR(st.st_mode):
        shutil.rmtree(real)
    else:
        os.remove(real)
    return True

def files_recents(args, home=None, config=None, data=None):
    home_r, config_r, data_r = _roots(home, config, data)
    found = []
    seen = 0
    stack = [home_r]
    while stack and seen < 8000:
        cur = stack.pop()
        try:
            names = os.listdir(cur)
        except OSError:
            continue
        for name in names:
            if name.startswith(".") or name == "node_modules" or not _PART.match(name):
                continue
            full = os.path.join(cur, name)
            try:
                if os.path.islink(full):
                    continue
                st = os.lstat(full)
                real = os.path.realpath(full)
            except OSError:
                continue
            if not _under(real, home_r) or _blocked(real, config_r, data_r):
                continue
            seen += 1
            if stat.S_ISDIR(st.st_mode):
                stack.append(full)
            elif stat.S_ISREG(st.st_mode):
                found.append({"name": name, "path": os.path.relpath(full, home_r), "size": st.st_size, "mtime": int(st.st_mtime * 1000), "dir": False})
    found.sort(key=lambda row: row["mtime"], reverse=True)
    return {"files": found[:40]}

def computer_store_put(args, data_dir=None):
    source = str((args or {}).get("source") or "")
    rel = str((args or {}).get("path") or "").replace("\\", "/")
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", source):
        raise RuntimeError("Bad computer store")
    parts = [p for p in rel.split("/") if p]
    if not parts or any(p in (".", "..") or "\x00" in p for p in parts):
        raise RuntimeError("Bad computer store path")
    try:
        raw = base64.b64decode(str((args or {}).get("data") or "").encode("ascii"), validate=True)
    except Exception:
        raise RuntimeError("Bad file payload")
    root = os.path.join(data_dir if data_dir is not None else DATA_DIR, "computer-stores", source)
    dest = os.path.join(root, *parts)
    root_real = os.path.realpath(root)
    parent_real = os.path.realpath(os.path.dirname(dest))
    if parent_real != root_real and not parent_real.startswith(root_real + os.sep):
        raise RuntimeError("Bad computer store path")
    os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
    offset = (args or {}).get("offset")
    if offset is None:
        tmp = dest + f".{os.getpid()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
            os.replace(tmp, dest)
        except OSError:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return {"ok": True, "path": rel, "size": len(raw)}
    try:
        offset = int(offset)
    except (TypeError, ValueError):
        raise RuntimeError("Bad computer store path")
    if offset < 0:
        raise RuntimeError("Bad computer store path")
    flags = os.O_RDWR | os.O_CREAT
    if offset == 0:
        flags |= os.O_TRUNC
    fd = os.open(dest, flags, 0o600)
    try:
        os.lseek(fd, offset, os.SEEK_SET)
        os.write(fd, raw)
    finally:
        os.close(fd)
    return {"ok": True, "path": rel, "size": offset + len(raw)}

def computer_store_delete(args, data_dir=None):
    source = computer_store_source(args)
    rel = str((args or {}).get("path") or "").replace("\\", "/")
    parts = [p for p in rel.split("/") if p]
    if not parts or any(p in (".", "..") or "\x00" in p for p in parts):
        raise RuntimeError("Bad computer store path")
    root = computer_store_root(source, data_dir)
    dest = os.path.join(root, *parts)
    root_real = os.path.realpath(root)
    dest_real = os.path.realpath(dest)
    if dest_real != root_real and not dest_real.startswith(root_real + os.sep):
        raise RuntimeError("Bad computer store path")
    try:
        os.unlink(dest)
    except FileNotFoundError:
        pass
    return {"ok": True, "path": rel}

def computer_store_source(args):
    source = str((args or {}).get("source") or "")
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", source):
        raise RuntimeError("Bad computer store")
    return source

def computer_store_root(source, data_dir=None):
    return os.path.join(data_dir if data_dir is not None else DATA_DIR, "computer-stores", source)

def computer_store_list(args, data_dir=None):
    source = computer_store_source(args)
    root = computer_store_root(source, data_dir)
    files = []
    if not os.path.isdir(root):
        return {"files": files}
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            abs_path = os.path.join(dirpath, name)
            rel = os.path.relpath(abs_path, root).replace(os.sep, "/")
            files.append(rel)
    files.sort()
    return {"files": files}

def computer_store_get(args, data_dir=None):
    source = computer_store_source(args)
    rel = str((args or {}).get("path") or "").replace("\\", "/")
    parts = [p for p in rel.split("/") if p]
    if not parts or any(p in (".", "..") or "\x00" in p for p in parts):
        raise RuntimeError("Bad computer store path")
    root = computer_store_root(source, data_dir)
    dest = os.path.join(root, *parts)
    root_real = os.path.realpath(root)
    dest_real = os.path.realpath(dest)
    if dest_real != root_real and not dest_real.startswith(root_real + os.sep):
        raise RuntimeError("Bad computer store path")
    if not os.path.isfile(dest):
        raise RuntimeError("Missing computer store file")
    size = os.path.getsize(dest)
    try:
        offset = int((args or {}).get("offset") or 0)
        length = int((args or {}).get("length") or size)
    except (TypeError, ValueError):
        raise RuntimeError("Bad computer store path")
    if offset < 0 or length < 0:
        raise RuntimeError("Bad computer store path")
    with open(dest, "rb") as f:
        f.seek(offset)
        raw = f.read(length)
    return {"data": base64.b64encode(raw).decode("ascii"), "bytes": len(raw), "size": size, "path": rel}

BACKUP_ACTIONS = {"backup-folders": lambda conn, cid, args, cfg: backup_folders(args), "backup-run": backup_run, "backup-restore": backup_restore, "computer-store-put": lambda conn, cid, args, cfg: computer_store_put(args), "computer-store-list": lambda conn, cid, args, cfg: computer_store_list(args), "computer-store-get": lambda conn, cid, args, cfg: computer_store_get(args), "computer-store-delete": lambda conn, cid, args, cfg: computer_store_delete(args)}

REPORT_INTERVAL = 3
DESKTOP_CHECK_INTERVAL = 10.0
HELLO_INTERVAL = 300

def report_wait(report_interval, desktop_check=None):
    """Wake often enough for the desktop check. Metrics still wait for their own gap."""
    desk = DESKTOP_CHECK_INTERVAL if desktop_check is None else desktop_check
    try:
        n = float(report_interval)
    except (TypeError, ValueError):
        n = float(REPORT_INTERVAL)
    if n != n or n <= 0 or n == float("inf"):
        n = float(REPORT_INTERVAL)
    return min(n, desk)

UNIT_NAME = re.compile(r"^[A-Za-z0-9@._:-]{1,128}$")
CONTAINER_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

def _container_engine():
    for name in ("podman", "docker"):
        if shutil.which(name):
            return name
    return ""

def _parse_systemd_units(stdout, scope):
    out = []
    for line in (stdout or "").splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split(None, 4)
        if len(parts) < 4:
            continue
        name, load, active, sub = parts[0], parts[1], parts[2], parts[3]
        desc = parts[4].strip() if len(parts) > 4 else ""
        if not UNIT_NAME.match(name):
            continue
        out.append({"name": name, "scope": scope, "load": load, "active": active, "sub": sub, "description": desc[:200]})
    return out

def _parse_containers_json(stdout, engine):
    text = (stdout or "").strip()
    if not text:
        return []
    rows = []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                rows = parsed
        except ValueError:
            rows = []
    else:
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    rows.append(obj)
            except ValueError:
                continue
    out = []
    for r in rows[:100]:
        if not isinstance(r, dict):
            continue
        names = r.get("Names")
        if isinstance(names, list):
            cname = str(names[0] if names else "").lstrip("/")
        else:
            cname = str(names or r.get("Name") or "").lstrip("/")
        cid = str(r.get("Id") or r.get("ID") or "")[:16]
        if not cname and not cid:
            continue
        out.append(
            {
                "id": cid,
                "name": cname or cid,
                "image": str(r.get("Image") or "")[:160],
                "state": str(r.get("State") or "").lower()[:32],
                "status": str(r.get("Status") or "")[:120],
                "engine": engine,
            }
        )
    return out

def services_list(_args):
    user_units = []
    failed_units = []
    if shutil.which("systemctl"):
        try:
            r = subprocess.run(["systemctl", "--user", "list-units", "--type=service", "--all", "--no-pager", "--no-legend", "--plain"], capture_output=True, text=True, timeout=15)
            user_units = _parse_systemd_units(r.stdout, "user")[:200]
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            r = subprocess.run(["systemctl", "--system", "list-units", "--type=service", "--state=failed", "--no-pager", "--no-legend", "--plain"], capture_output=True, text=True, timeout=15)
            failed_units = _parse_systemd_units(r.stdout, "system")[:50]
        except (OSError, subprocess.SubprocessError):
            pass
    engine = _container_engine()
    containers = []
    if engine:
        try:
            r = subprocess.run([engine, "ps", "-a", "--format", "json"], capture_output=True, text=True, timeout=15)
            if r.returncode == 0:
                containers = _parse_containers_json(r.stdout, engine)
        except (OSError, subprocess.SubprocessError):
            pass
    return {"systemd": user_units, "systemFailed": failed_units, "containers": containers, "engine": engine}

def services_logs(args):
    kind = str((args or {}).get("kind", ""))
    name = str((args or {}).get("name", ""))
    try:
        lines = max(10, min(1000, int((args or {}).get("lines") or 200)))
    except (TypeError, ValueError):
        lines = 200
    if kind == "user":
        if not UNIT_NAME.match(name):
            raise RuntimeError("Invalid service name")
        r = subprocess.run(["journalctl", "--user", "-u", name, "-n", str(lines), "--no-pager", "-o", "short-iso"], capture_output=True, text=True, timeout=20)
        text = r.stdout or r.stderr or "No log lines."
    elif kind == "system":
        if not UNIT_NAME.match(name):
            raise RuntimeError("Invalid service name")
        r = subprocess.run(["journalctl", "-u", name, "-n", str(lines), "--no-pager", "-o", "short-iso"], capture_output=True, text=True, timeout=20)
        text = r.stdout or r.stderr or "No log lines."
    elif kind == "container":
        if not CONTAINER_NAME.match(name):
            raise RuntimeError("Invalid container name")
        engine = _container_engine()
        if not engine:
            raise RuntimeError("No container runtime (podman or docker) is installed")
        r = subprocess.run([engine, "logs", "--tail", str(lines), name], capture_output=True, text=True, timeout=20)
        text = (r.stdout or "") + (r.stderr or "") or "No log lines."
    else:
        raise RuntimeError("Unknown service kind")
    return {"logs": text[-200_000:]}

def services_control(args):
    kind = str((args or {}).get("kind", ""))
    name = str((args or {}).get("name", ""))
    action = str((args or {}).get("action", ""))
    if action not in ("start", "stop", "restart"):
        raise RuntimeError("Choose start, stop or restart")
    if kind == "user":
        if not UNIT_NAME.match(name):
            raise RuntimeError("Invalid service name")
        run(["systemctl", "--user", action, name], timeout=45)
        return True
    if kind == "container":
        if not CONTAINER_NAME.match(name):
            raise RuntimeError("Invalid container name")
        engine = _container_engine()
        if not engine:
            raise RuntimeError("No container runtime (podman or docker) is installed")
        run([engine, action, name], timeout=45)
        return True
    raise RuntimeError("System services are read-only from the server")

SERVICES_ACTIONS = {
    "services-list": services_list,
    "services-logs": services_logs,
    "services-control": services_control,
}

FILE_MAX_BYTES = 20 * 1024 * 1024

def _file_roots(home=None):
    h = os.path.realpath(home or os.path.expanduser("~"))
    roots = {"Home": h}
    pools = os.path.join(h, "Pools")
    if os.path.isdir(pools):
        roots["Pools"] = os.path.realpath(pools)
    return roots

def _is_inside(path, root):
    return path == root or path.startswith(root + os.sep)

PRIVATE_HOME_DIRS = (
    ".ssh", ".gnupg", ".password-store", ".pki", ".aws", ".kube", ".docker",
    ".local/share/keyrings", ".mozilla", ".config/google-chrome", ".config/chromium",
    ".config/BraveSoftware", ".config/omarchy-connector",
)

def _is_private_connector_path(real_path, home=None):
    if _is_inside(real_path, os.path.realpath(CONFIG_DIR)):
        return True
    h = os.path.realpath(home or os.path.expanduser("~"))
    return any(_is_inside(real_path, os.path.join(h, d)) for d in PRIVATE_HOME_DIRS)

def _resolve_file_path(virtual, must_exist=True, home=None):
    if not isinstance(virtual, str) or not virtual.startswith("/") or "\x00" in virtual:
        raise RuntimeError("Invalid path")
    parts = [p for p in virtual.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        raise RuntimeError("Invalid path")
    roots = _file_roots(home)
    root_name = parts[0]
    if root_name not in roots:
        raise RuntimeError("Only /Home and /Pools can be accessed")
    root_real = roots[root_name]
    rel = parts[1:]
    candidate = os.path.join(root_real, *rel) if rel else root_real
    if must_exist:
        real = os.path.realpath(candidate)
        if not _is_inside(real, root_real) or _is_private_connector_path(real, home):
            raise RuntimeError("That path is outside the allowed folders")
        if not os.path.exists(real):
            raise RuntimeError("That file or folder doesn’t exist")
        return real, "/" + "/".join([root_name, *rel])
    parent_real = os.path.realpath(os.path.dirname(candidate))
    if not _is_inside(parent_real, root_real) or _is_private_connector_path(parent_real, home):
        raise RuntimeError("That path is outside the allowed folders")
    if not os.path.isdir(parent_real):
        raise RuntimeError("The parent folder doesn’t exist")
    leaf = parts[-1]
    target = os.path.join(parent_real, leaf)
    target_real = os.path.realpath(target)
    if not _is_inside(target_real, root_real) or _is_private_connector_path(target_real, home):
        raise RuntimeError("That path is outside the allowed folders")
    return target, "/" + "/".join([root_name, *rel])

def _link_itself(src, norm, home=None):
    """A link is renamed or trashed as the link; _resolve_file_path hands back what it points to."""
    parts = norm.strip("/").split("/")
    root_real = _file_roots(home)[parts[0]]
    parent = os.path.realpath(os.path.join(root_real, *parts[1:-1]))
    leaf = os.path.join(parent, parts[-1])
    if not os.path.islink(leaf):
        return src
    if not _is_inside(parent, root_real) or _is_private_connector_path(parent, home):
        raise RuntimeError("That path is outside the allowed folders")
    return leaf

def swarm_files_list(args, home=None):
    virtual = str((args or {}).get("path") or "/")
    if virtual.strip("/") == "":
        roots = _file_roots(home)
        items = [{"name": k, "path": f"/{k}", "isDir": True, "size": 0, "modified": 0} for k in roots]
        return {"path": "/", "items": items}
    real, norm = _resolve_file_path(virtual, must_exist=True, home=home)
    if not os.path.isdir(real):
        raise RuntimeError("That isn’t a folder")
    roots = _file_roots(home)
    root_real = roots[norm.split("/")[1]]
    items = []
    for entry in os.scandir(real):
        try:
            entry_real = os.path.realpath(entry.path)
            if not _is_inside(entry_real, root_real) or _is_private_connector_path(entry_real, home):
                continue
            st = os.stat(entry_real)
            items.append(
                {
                    "name": entry.name,
                    "path": f"{norm}/{entry.name}",
                    "isDir": os.path.isdir(entry_real),
                    "size": 0 if os.path.isdir(entry_real) else int(st.st_size),
                    "modified": int(st.st_mtime * 1000),
                }
            )
        except OSError:
            continue
    items.sort(key=lambda x: (not x["isDir"], x["name"].lower()))
    offset = _list_offset(args)
    page = items[offset : offset + LIST_PAGE]
    truncated = offset + len(page) < len(items)
    out = {"path": norm, "items": page, "truncated": truncated, "offset": offset}
    if truncated:
        out["next"] = offset + len(page)
    return out

def virtual_files_mkdir(args, home=None):
    target, norm = _resolve_file_path(str((args or {}).get("path") or ""), must_exist=False, home=home)
    os.mkdir(target)
    return {"path": norm}

def files_rename(args, home=None):
    src, norm = _resolve_file_path(str((args or {}).get("path") or ""), must_exist=True, home=home)
    new_name = str((args or {}).get("newName") or "").strip()
    if not new_name or "/" in new_name or "\\" in new_name or "\x00" in new_name or new_name in (".", ".."):
        raise RuntimeError("Invalid name")
    parent_virtual = "/" + "/".join(norm.strip("/").split("/")[:-1])
    if parent_virtual == "/":
        raise RuntimeError("Can’t rename a top-level folder")
    src = _link_itself(src, norm, home)
    dst, dst_norm = _resolve_file_path(f"{parent_virtual}/{new_name}", must_exist=False, home=home)
    if os.path.exists(dst):
        raise RuntimeError("Something with that name already exists")
    os.rename(src, dst)
    return {"path": dst_norm}

def files_trash(args, home=None):
    src, norm = _resolve_file_path(str((args or {}).get("path") or ""), must_exist=True, home=home)
    if len(norm.strip("/").split("/")) < 2:
        raise RuntimeError("Can’t trash a top-level folder")
    src = _link_itself(src, norm, home)
    h = os.path.realpath(home or os.path.expanduser("~"))
    trash_files = os.path.join(h, ".local", "share", "Trash", "files")
    trash_info = os.path.join(h, ".local", "share", "Trash", "info")
    os.makedirs(trash_files, mode=0o700, exist_ok=True)
    os.makedirs(trash_info, mode=0o700, exist_ok=True)
    base = os.path.basename(src)
    cand = base
    n = 2
    while os.path.exists(os.path.join(trash_files, cand)):
        cand = f"{base}.{n}"
        n += 1
    shutil.move(src, os.path.join(trash_files, cand))
    info_path = os.path.join(trash_info, f"{cand}.trashinfo")
    with open(info_path, "w", encoding="utf-8") as f:
        f.write(f"[Trash Info]\nPath={urllib.parse.quote(src)}\nDeletionDate={time.strftime('%Y-%m-%dT%H:%M:%S')}\n")
    return True

def files_read(args, home=None):
    src, norm = _resolve_file_path(str((args or {}).get("path") or ""), must_exist=True, home=home)
    if os.path.isdir(src):
        raise RuntimeError("Can’t download a folder")
    st = os.stat(src)
    if st.st_size > FILE_MAX_BYTES:
        raise RuntimeError("Files larger than 20 MB can’t be copied to or from a joined computer")
    with open(src, "rb") as f:
        raw = f.read(FILE_MAX_BYTES + 1)
    if len(raw) > FILE_MAX_BYTES:
        raise RuntimeError("Files larger than 20 MB can’t be copied to or from a joined computer")
    return {"path": norm, "name": os.path.basename(src), "size": len(raw), "data": base64.b64encode(raw).decode("ascii")}

def files_write(args, home=None):
    dst, norm = _resolve_file_path(str((args or {}).get("path") or ""), must_exist=False, home=home)
    if os.path.isdir(dst):
        raise RuntimeError("A folder already exists at that path")
    b64 = str((args or {}).get("data") or "")
    try:
        raw = base64.b64decode(b64.encode("ascii"), validate=True)
    except Exception:
        raise RuntimeError("Bad file payload")
    if len(raw) > FILE_MAX_BYTES:
        raise RuntimeError("Files larger than 20 MB can’t be copied to or from a joined computer")
    parent = os.path.dirname(dst)
    tmp = os.path.join(parent, f".omarchy-upload.{os.getpid()}.{os.urandom(4).hex()}.tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        os.replace(tmp, dst)
    except OSError as e:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise RuntimeError(f"Couldn’t save file: {e}")
    return {"path": norm, "size": len(raw)}

def files_list(args, home=None, config=None, data=None):
    raw_path = (args or {}).get("path")
    if isinstance(raw_path, str) and raw_path.startswith("/") and config is None and data is None:
        return swarm_files_list(args, home=home)
    return clip_files_list(args, home=home, config=config, data=data)

def files_mkdir(args, home=None, config=None, data=None):
    rel = (args or {}).get("path") or ""
    if isinstance(rel, str) and rel.startswith("/"):
        return virtual_files_mkdir(args, home=home)
    return home_files_mkdir(args, home=home, config=config, data=data)

FILES_ACTIONS = {
    "files-stat": files_stat,
    "files-list": files_list,
    "files-mkdir": files_mkdir,
    "files-rename": files_rename,
    "files-trash": files_trash,
    "files-read": files_read,
    "files-write": files_write,
    "files-copy": lambda args: files_transfer(args, True),
    "files-move": lambda args: files_transfer(args, False),
    "files-delete": files_delete,
    "files-recents": files_recents,
}

class Connection:
    def __init__(self, cfg):
        self.cfg = cfg
        self.connected_at = None
        self.allowed = supported_abilities(cfg.get("abilities", {}))
        self.channels = {}
        self._ch_lock = threading.Lock()
        self._ch_token = {}
        self.ws = None
        self.pkg = package_manager()

    def send(self, msg):
        try:
            self.ws.send_text(json.dumps(msg))
        except (OSError, AttributeError):
            pass

    def _ch_state(self):
        if not hasattr(self, "_ch_lock"):
            self._ch_lock = threading.Lock()
            self._ch_token = {}
        return self._ch_lock, self._ch_token

    def _start_task(self, ch, name, fields=None):
        token = object()
        lock, tokens = self._ch_state()
        with lock:
            tokens[ch] = token

        def start():
            task = None
            try:
                built = build_named_task(
                    name,
                    self.cfg,
                    fields or {},
                    pkg=getattr(self, "pkg", None),
                    abilities=getattr(self, "allowed", None),
                )
                body = built["body"]
                if body is None:
                    body = _download_connector_file(self.cfg, INSTALL_SCRIPT_NAME)
                with lock:
                    if tokens.get(ch) is not token:
                        return
                if name == "connector":
                    task = open_named_task(
                        self,
                        ch,
                        body,
                        DATA_DIR,
                        built["filename"],
                        built["argv"],
                        on_success=lambda: self.send({"op": "hello", "info": info(self.allowed), "abilities": self.allowed}),
                    )
                else:
                    task = open_named_task(self, ch, body, DATA_DIR, built["filename"], built["argv"])
            except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            with lock:
                if tokens.get(ch) is not token:
                    drop = True
                else:
                    self.channels[ch] = task
                    drop = False
            if drop and task is not None:
                task.close()

        threading.Thread(target=start, daemon=True).start()

    def _start_setup(self, ch):
        token = object()
        lock, tokens = self._ch_state()
        with lock:
            tokens[ch] = token

        def start():
            task = None
            try:
                body = _download_connector_file(self.cfg, SETUP_SCRIPT_NAME)
                with lock:
                    if tokens.get(ch) is not token:
                        return
                task = open_setup_task(self, ch, body, DATA_DIR)
            except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            with lock:
                if tokens.get(ch) is not token:
                    drop = True
                else:
                    self.channels[ch] = task
                    drop = False
            if drop and task is not None:
                task.close()

        threading.Thread(target=start, daemon=True).start()

    def _open_app(self, ch, app_id, port):
        token = object()
        lock, tokens = self._ch_state()
        with lock:
            tokens[ch] = token

        def start():
            sock = None
            try:
                listen = app_tunnel_port(app_id, port)
                sock = socket.create_connection(("127.0.0.1", listen), timeout=5)
                sock.settimeout(None)
                obj = AppTunnel(self, ch, sock)
                sock = None
            except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            with lock:
                if tokens.get(ch) is not token:
                    drop = True
                else:
                    self.channels[ch] = obj
                    drop = False
            if drop:
                obj.close()
                return
            self.send({"op": "ready", "ch": ch})

        threading.Thread(target=start, daemon=True).start()

    def _open_vnc(self, ch):
        token = object()
        lock, tokens = self._ch_state()
        with lock:
            tokens[ch] = token

        def start():
            try:
                obj = open_windows_screen(self, ch) if IS_WINDOWS else open_mac_screen(self, ch) if IS_MAC else Screen(self, ch)
            except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            with lock:
                if tokens.get(ch) is not token:
                    drop = True
                else:
                    self.channels[ch] = obj
                    drop = False
            if drop:
                obj.close()
                return
            begin = getattr(obj, "begin", None)
            if begin:
                try:
                    begin()
                except Exception as e:  # noqa: BLE001
                    obj.ended(str(e)[:200] or "The screen sharing ended")

        threading.Thread(target=start, daemon=True).start()

    def _open_guest_vnc(self, ch, guest):
        token = object()
        lock, tokens = self._ch_state()
        with lock:
            tokens[ch] = token

        def start():
            sock = None
            try:
                sock = open_guest_vnc(self, ch, guest, DATA_DIR, _vm_spawn)
                obj = GuestVnc(self, ch, sock)
            except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            with lock:
                if tokens.get(ch) is not token:
                    drop = True
                else:
                    self.channels[ch] = obj
                    drop = False
            if drop:
                obj.close()

        threading.Thread(target=start, daemon=True).start()

    def _report_every(self):
        try:
            n = float(getattr(self, "_report_interval", REPORT_INTERVAL))
        except (TypeError, ValueError):
            n = float(REPORT_INTERVAL)
        if n != n or n <= 0 or n == float("inf"):
            return float(REPORT_INTERVAL)
        return n

    def _apply_pace(self, msg):
        self._paced = True
        intervals = clamp_intervals(msg.get("intervals") if isinstance(msg, dict) else None)
        self._report_interval = clamp_report(msg.get("report") if isinstance(msg, dict) else None)
        sampler = getattr(self, "sampler", None)
        if sampler is not None and hasattr(sampler, "set_intervals"):
            sampler.set_intervals(intervals)

    def _report_wait(self):
        return report_wait(getattr(self, "_report_interval", REPORT_INTERVAL))

    def _report_step(self, live_sampler, last_hello, now):
        every = self._report_every()
        last_metrics = getattr(self, "_metrics_at", None)
        if last_metrics is None or now - last_metrics >= every:
            if live_sampler.active():
                snap = dict(live_sampler.peek())
                snap["updates"] = updates_waiting(self.pkg)
                self.send({"op": "metrics", "metrics": snap})
                self._metrics_at = now
            elif not getattr(self, "_watched", False) and not getattr(self, "_paced", False):
                self.send({"op": "metrics", "metrics": metrics(self.pkg, sampler=live_sampler)})
                self._metrics_at = now
        if now - last_hello >= HELLO_INTERVAL:
            self.send({"op": "hello", "info": info(self.allowed), "abilities": self.allowed})
            self._desk_seen, self._desk_at = desktop_kind(), now
            return now
        if self.allowed.get("desktop") and now - getattr(self, "_desk_at", 0.0) >= DESKTOP_CHECK_INTERVAL:
            desk = desktop_kind()
            seen = getattr(self, "_desk_seen", None)
            self._desk_seen, self._desk_at = desk, now
            if seen is not None and desk != seen:
                self.send({"op": "hello", "info": info(self.allowed), "abilities": self.allowed})
                return now
        return last_hello

    def run(self):
        self._desk_seen = None
        try:
            sync_connector_files(self.cfg, self.allowed)
        except Exception as e:  # noqa: BLE001 - a helper must not stop the connector from connecting
            log("connector files:", e)
        url = self.cfg["server"].replace("https://", "wss://", 1).rstrip("/") + "/connector/ws"
        self.ws = WS(url, {"Authorization": f"Bearer {self.cfg['id']}:{self.cfg['key']}", "User-Agent": f"omarchy-connector/{VERSION}"}, CA_FILE, self.cfg.get("dial", ""))
        self.connected_at = time.monotonic()
        with _local_lock:
            if _local["conn"] is self:
                _local["connected_since"] = time.time()
                _local["error"] = ""
        log("connected to", self.cfg["server"], "(pid %d)" % os.getpid())
        self.send({"op": "hello", "info": info(self.allowed), "abilities": self.allowed})
        stop = threading.Event()

        global _process_sampler
        if _process_sampler is None:
            _process_sampler = create_sampler()
        live_sampler = _process_sampler
        live_sampler.start()
        self.sampler = live_sampler

        def report():
            last_hello = time.monotonic()
            self._metrics_at = last_hello
            while not stop.wait(self._report_wait()):
                try:
                    last_hello = self._report_step(live_sampler, last_hello, time.monotonic())
                except (ConnectionError, socket.timeout) as e:
                    log("report:", e)
                    try:
                        self.ws.sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
                except Exception as e:  # noqa: BLE001
                    log("report:", e)

        threading.Thread(target=report, daemon=True).start()
        try:
            while True:
                op, data = self.ws.recv()
                if op == 0x2:
                    if len(data) >= 4:
                        ch = self.channels.get(struct.unpack(">I", data[:4])[0])
                        if ch:
                            try:
                                ch.write(data[4:])
                            except (ConnectionError, socket.timeout):
                                raise
                            except Exception as e:  # noqa: BLE001
                                log("channel:", repr(e)[:200])
                                try:
                                    ch.ended(str(e)[:200] or "That stopped working", 1011)
                                except Exception:  # noqa: BLE001
                                    pass
                    continue
                self.handle(json.loads(data))
        finally:
            stop.set()
            live_sampler.stop()
            for ch in list(self.channels.values()):
                ch.close()
            self.channels.clear()
            self.ws.close()

    def handle(self, msg):
        op = msg.get("op")
        if op == "open":
            ch = int(msg.get("ch", 0))
            kind = msg.get("kind")
            if kind == "file":
                if not self.allowed.get("files"):
                    return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow files"})
                try:
                    mode = msg.get("mode")
                    if mode == "read":
                        self.channels[ch] = FileRead(self, ch, msg.get("path"), chunk=msg.get("chunk"), window=msg.get("window"))
                    elif mode == "write":
                        self.channels[ch] = FileWrite(self, ch, msg.get("path"), msg.get("size"))
                    else:
                        raise RuntimeError("Say whether to read or write the file")
                except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                    self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            if kind == "backup":
                store = msg.get("store")
                ability = "containers" if store == "lxc" else "backup" if store == "computer" else "vms"
                if not self.allowed.get(ability):
                    label = "system containers" if ability == "containers" else "backups" if ability == "backup" else "virtual machines"
                    return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow " + label})
                try:
                    mode = msg.get("mode")
                    if mode == "read":
                        self.channels[ch] = BackupRead(self, ch, msg)
                    elif mode == "write":
                        self.channels[ch] = BackupWrite(self, ch, msg, msg.get("size"))
                    else:
                        raise RuntimeError("Say whether to read or write the backup")
                except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                    self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            # A page on this computer. The server names the app and the port. This dials 127.0.0.1
            # only when that app publishes the port. A browser never opens this channel itself.
            if kind == "app":
                self._open_app(ch, msg.get("app"), msg.get("port"))
                return
            if kind == "vnc" and "guest" in msg:
                if not self.allowed.get("vms"):
                    return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow virtual machines"})
                guest = msg.get("guest")
                if not isinstance(guest, str) or not _GUEST_SCREEN.match(guest):
                    return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "That virtual machine isn’t valid"})
                self._open_guest_vnc(ch, guest)
                return
            if kind == "setup":
                if not self.allowed.get("containers"):
                    return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow system containers"})
                self._start_setup(ch)
                return
            if kind == "task":
                task_name = msg.get("task")
                if task_name == "update":
                    if not self.allowed.get("manage"):
                        return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow managing it"})
                    self._start_task(ch, "update", msg)
                    return
                if task_name == "screen-share":
                    if not self.allowed.get("desktop"):
                        return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow the desktop"})
                    self._start_task(ch, "screen-share", msg)
                    return
                if task_name == "permissions":
                    self._start_task(ch, "permissions", msg)
                    return
                if task_name == "connector":
                    if not self.allowed.get("manage"):
                        return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow managing it"})
                    self._start_task(ch, "connector", msg)
                    return
                if task_name == "app-runtime":
                    if not self.allowed.get("manage"):
                        return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow managing it"})
                    self._start_task(ch, "app-runtime", msg)
                    return
                return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t know that task"})
            if kind == "lxc":
                if not self.allowed.get("containers"):
                    return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow system containers"})
                try:
                    argv = lxc_channel_argv(msg)
                    self.channels[ch] = Shell(self, ch, msg.get("cols"), msg.get("rows"), argv=argv)
                except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                    self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            if kind == "app-shell":
                if not self.allowed.get("terminal"):
                    return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": "This computer doesn’t allow the terminal"})
                try:
                    argv = app_shell_argv(msg.get("appId"))
                    self.channels[ch] = Shell(self, ch, msg.get("cols"), msg.get("rows"), argv=argv)
                except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                    self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
                return
            ability = "terminal" if kind == "pty" else "desktop" if kind == "vnc" else None
            if not ability or not self.allowed.get(ability):
                return self.send({"op": "closed", "ch": ch, "code": 1011, "reason": f"This computer doesn’t allow the {ability or 'that'}"})
            if kind == "vnc":
                self._open_vnc(ch)
                return
            try:
                if msg.get("session") or IS_WINDOWS:
                    self.channels[ch] = open_shell_session(self, ch, msg.get("cols"), msg.get("rows"), name=msg.get("session") or "main", fresh=bool(msg.get("fresh")))
                else:
                    self.channels[ch] = Shell(self, ch, msg.get("cols"), msg.get("rows"))
            except Exception as e:  # noqa: BLE001 - said back to the person, in plain words
                self.send({"op": "closed", "ch": ch, "code": 1011, "reason": str(e)[:200]})
        elif op == "kill":
            if self.allowed.get("terminal"):
                kill_shell_session(str(msg.get("session") or "*"))
        elif op == "resize":
            ch = self.channels.get(int(msg.get("ch", 0)))
            if isinstance(ch, (Shell, ShellChannel)):
                ch.resize(msg.get("cols"), msg.get("rows"))
        elif op == "ack":
            ch = self.channels.get(int(msg.get("ch", 0)))
            if isinstance(ch, FileRead):
                ch.ack(msg.get("n"))
        elif op == "commit":
            ch = self.channels.get(int(msg.get("ch", 0)))
            if isinstance(ch, (FileWrite, BackupWrite)):
                ch.commit()
        elif op == "close":
            ch_id = int(msg.get("ch", 0))
            lock, tokens = self._ch_state()
            with lock:
                existing = self.channels.pop(ch_id, None)
                if existing is None:
                    tokens[ch_id] = None
                else:
                    tokens.pop(ch_id, None)
            if existing:
                existing.close()
        elif op == "pace":
            self._apply_pace(msg)
        elif op == "watch":
            self._watched = True
            if isinstance(msg, dict) and isinstance(msg.get("intervals"), dict):
                self._apply_pace(msg)
            sampler = getattr(self, "sampler", None)
            if sampler is not None:
                def publish():
                    try:
                        snap = dict(sampler.wake())
                        snap["updates"] = updates_waiting(self.pkg)
                        self.send({"op": "metrics", "metrics": snap})
                    except Exception:
                        pass
                threading.Thread(target=publish, daemon=True).start()
        elif op == "call":
            threading.Thread(target=self.call, args=(msg,), daemon=True).start()
        elif op == "removed":
            log("removed from the server: stopping for good")
            forget()

    def call(self, msg):
        name = msg.get("name")
        try:
            if name == "wol":
                data = wol_action(msg.get("args") or {})
                return self.send({"op": "result", "id": msg.get("id"), "ok": True, "data": data})
            if name in ("terminal-tabs", "terminal-close-tab"):
                if not self.allowed.get("terminal"):
                    raise RuntimeError("This computer doesn’t allow the terminal")
                if name == "terminal-close-tab":
                    data = {"tabs": terminal_close_tab((msg.get("args") or {}).get("tab"))}
                else:
                    data = {"tabs": terminal_tabs()}
                return self.send({"op": "result", "id": msg.get("id"), "ok": True, "data": data})
            if name == "app-install":
                if not self.allowed.get("manage"):
                    raise RuntimeError("This computer doesn’t allow managing")
                data = app_install(msg.get("args") or {})
                return self.send({"op": "result", "id": msg.get("id"), "ok": True, "data": data})
            if name in APP_MOVE_ACTIONS:
                data = APP_MOVE_ACTIONS[name](msg.get("args") or {})
                return self.send({"op": "result", "id": msg.get("id"), "ok": True, "data": data})
            if name in FILES_ACTIONS:
                if not self.allowed.get("files"):
                    raise RuntimeError("This computer doesn’t allow files")
                data = FILES_ACTIONS[name](msg.get("args") or {})
                return self.send({"op": "result", "id": msg.get("id"), "ok": True, "data": data})
            if name in BACKUP_ACTIONS:
                if not self.allowed.get("backup"):
                    raise RuntimeError("This computer doesn’t allow backups")
                data = BACKUP_ACTIONS[name](self, msg.get("id"), msg.get("args") or {}, self.cfg)
                return self.send({"op": "result", "id": msg.get("id"), "ok": True, "data": data})
            if name in VM_ACTIONS or str(name).startswith("vm-"):
                data = vm_call(
                    name,
                    msg.get("args") or {},
                    allowed=self.allowed,
                    progress=lambda p: self.send({"op": "progress", "id": msg.get("id"), "percent": p, "step": "download"}),
                )
            elif name in LXC_ACTIONS or str(name).startswith("lxc-"):
                data = lxc_call(name, msg.get("args") or {}, allowed=self.allowed)
            elif name in STORAGE_ACTIONS or str(name).startswith("storage-"):
                if not self.allowed.get("storage"):
                    raise RuntimeError("This computer doesn’t allow Storage")
                fn = STORAGE_ACTIONS.get(name)
                if not fn:
                    raise RuntimeError("Unknown action")
                data = fn(msg.get("args") or {})
            elif name in SERVICES_ACTIONS or str(name).startswith("services-"):
                if not self.allowed.get("services"):
                    raise RuntimeError("This computer doesn’t allow managing services")
                fn = SERVICES_ACTIONS.get(name)
                if not fn:
                    raise RuntimeError("Unknown action")
                data = fn(msg.get("args") or {})
            elif name in FILES_ACTIONS or str(name).startswith("files-"):
                if not self.allowed.get("files"):
                    raise RuntimeError("This computer doesn’t allow file access")
                fn = FILES_ACTIONS.get(name)
                if not fn:
                    raise RuntimeError("Unknown action")
                data = fn(msg.get("args") or {})
            else:
                if not self.allowed.get("manage"):
                    raise RuntimeError("This computer doesn’t allow managing")
                if name == "update-self":
                    data = update_self(msg.get("args") or {}, self.cfg, abilities=self.allowed)
                else:
                    fn = ACTIONS.get(name)
                    if not fn:
                        raise RuntimeError("Unknown action")
                    data = fn(msg.get("args") or {})
            self.send({"op": "result", "id": msg.get("id"), "ok": True, "data": data})
            if name in ("plugin-install", "plugin-remove", "theme-set"):
                self.send({"op": "hello", "info": info(self.allowed), "abilities": self.allowed})
        except Exception as e:  # noqa: BLE001
            self.send({"op": "result", "id": msg.get("id"), "ok": False, "error": str(e)[:300]})

def forget():
    try:
        os.unlink(CONFIG)
    except OSError:
        pass
    try:
        if IS_WINDOWS:
            subprocess.run(["schtasks", "/Delete", "/TN", "OmarchyConnector", "/F"], capture_output=True, timeout=30, creationflags=_WIN_NO_WINDOW)
        elif IS_MAC:
            plist = os.path.expanduser(f"~/Library/LaunchAgents/{MAC_LABEL}.plist")
            try:
                os.unlink(plist)
            except OSError:
                pass
            subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{MAC_LABEL}"], capture_output=True, timeout=30)
        elif shutil.which("systemctl"):
            subprocess.run(["systemctl", "--user", "disable", "--now", "--no-block", "omarchy-connector.service"], capture_output=True, timeout=30)
        elif shutil.which("rc-service"):
            subprocess.run(["rc-service", "omarchy-connector", "stop"], capture_output=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        pass
    _backup_password_dir(True)
    if IS_MAC:
        try:
            os.unlink(MAC_SCREEN_PASSWORD)
        except OSError:
            pass
    os._exit(0)

def parse_capture_size(line):
    text = line or ""
    sized = re.search(r"width=\(int\)(\d+).*height=\(int\)(\d+)", text)
    if sized:
        return int(sized.group(1)), int(sized.group(2))
    if "Video:" in text:
        sized = re.search(r"(\d{2,5})x(\d{2,5})", text)
        if sized:
            return int(sized.group(1)), int(sized.group(2))
    return None

def _rfb_pixel_format():
    return struct.pack(">BBBBHHHBBB3x", 32, 24, 0, 1, 255, 255, 255, 16, 8, 0)

def _raw_frame(w, h, pixels):
    return struct.pack(">BxH", 0, 1) + struct.pack(">HHHHi", 0, 0, w, h, 0) + pixels

class FramePump:
    def __init__(self):
        self.lock = threading.Lock()
        self.frame = None
        self.dead = None
        self.ready = threading.Event()

    def put(self, frame):
        with self.lock:
            self.frame = frame
        self.ready.set()

    def fail(self, message):
        with self.lock:
            self.dead = message
        self.ready.set()

    def latest(self):
        with self.lock:
            return self.frame, self.dead

    def wait_frame(self, timeout):
        self.ready.wait(timeout)
        frame, dead = self.latest()
        if frame:
            return frame
        if dead:
            raise RuntimeError(dead)
        return None

def serve_vnc_client(conn, pump, first_wait=8, name=b"desktop"):
    """Speak RFB to one viewer. Each update request gets the newest picture, or the last one.

    name is the desktop name the viewer reads. portal, macos, and software name themselves
    so the viewer can say what that picture cannot do.
    """
    frame = pump.latest()[0] or pump.wait_frame(first_wait)
    if not frame:
        raise RuntimeError("The desktop didn’t send a picture.")
    w, h, pixels = frame
    conn.sendall(b"RFB 003.008\n")
    banner = _recv_exact(conn, 12)
    if not banner.startswith(b"RFB "):
        raise RuntimeError("The viewer didn’t speak VNC")
    conn.sendall(bytes([1, 1]))
    if _recv_exact(conn, 1) != b"\x01":
        raise RuntimeError("The viewer refused an open screen")
    conn.sendall(struct.pack(">I", 0))
    _recv_exact(conn, 1)
    if not isinstance(name, bytes) or not name or len(name) > 32:
        name = b"desktop"
    conn.sendall(struct.pack(">HH", w, h) + _rfb_pixel_format() + struct.pack(">I", len(name)) + name)
    while True:
        kind = _recv_exact(conn, 1)
        if kind == b"\x03":
            _recv_exact(conn, 9)
            current = pump.latest()[0] or (w, h, pixels)
            w, h, pixels = current
            conn.sendall(_raw_frame(w, h, pixels))
        elif kind == b"\x00":
            _recv_exact(conn, 19)
        elif kind == b"\x02":
            rest = _recv_exact(conn, 3)
            count = struct.unpack(">H", rest[1:3])[0]
            if count:
                _recv_exact(conn, 4 * count)
        elif kind == b"\x04":
            _recv_exact(conn, 7)
        elif kind == b"\x05":
            _recv_exact(conn, 5)
        elif kind == b"\x06":
            rest = _recv_exact(conn, 7)
            length = struct.unpack(">I", rest[3:7])[0]
            if length:
                _recv_exact(conn, length)
        else:
            raise RuntimeError("The viewer sent something this screen doesn’t use")

def _ffmpeg_command(kind):
    if kind == "macos":
        return ["ffmpeg", "-hide_banner", "-loglevel", "info", "-f", "avfoundation", "-framerate", "8", "-capture_cursor", "1", "-i", "Capture screen 0", "-pix_fmt", "bgr0", "-f", "rawvideo", "pipe:1"]
    if kind == "software":
        display = os.environ.get("DISPLAY") or ":0"
        return ["ffmpeg", "-hide_banner", "-loglevel", "info", "-f", "x11grab", "-draw_mouse", "1", "-framerate", "8", "-i", display, "-pix_fmt", "bgr0", "-f", "rawvideo", "pipe:1"]
    return None

PORTAL_PW_FD = 100
PORTAL_FRAME_FD = 101

def portal_capture_command(node):
    return [
        "gst-launch-1.0", "-v",
        "pipewiresrc", f"fd={PORTAL_PW_FD}", f"path={int(node)}", "do-timestamp=true",
        "!", "videoconvert",
        "!", "video/x-raw,format=BGRx",
        "!", "fdsink", f"fd={PORTAL_FRAME_FD}", "sync=false",
    ]

def _drain(stream):
    """Read a pipe until it closes, so a noisy child cannot fill it and stop."""
    try:
        while stream.read(65536):
            pass
    except Exception:
        pass

def _read_capture(proc, pump, frames=None):
    size_stream = proc.stdout if frames is not None else proc.stderr
    frame_stream = frames if frames is not None else proc.stdout
    if frames is not None and proc.stderr is not None:
        threading.Thread(target=_drain, args=(proc.stderr,), daemon=True).start()
    size = [None]
    dead = threading.Event()

    def read_size():
        try:
            for raw in iter(size_stream.readline, b""):
                found = parse_capture_size(raw.decode("utf-8", "replace"))
                if found and not size[0]:
                    size[0] = found
        except Exception:
            pass
        dead.set()

    threading.Thread(target=read_size, daemon=True).start()
    try:
        while not size[0] and not dead.is_set():
            time.sleep(0.05)
        if not size[0]:
            pump.fail("The desktop didn’t say how big the picture is.")
            return
        w, h = size[0]
        need = w * h * 4
        while True:
            buf = bytearray()
            while len(buf) < need:
                chunk = frame_stream.read(need - len(buf))
                if not chunk:
                    pump.fail("The screen capture stopped.")
                    return
                buf += chunk
            pump.put((w, h, bytes(buf)))
    except Exception as exc:
        pump.fail(str(exc) or "The screen capture stopped.")

def _dbus_pad(buf, base, align):
    pad = (-(base + len(buf))) % align
    if pad:
        buf.extend(b"\x00" * pad)

def _dbus_string(buf, base, text):
    raw = text.encode("utf-8")
    _dbus_pad(buf, base, 4)
    buf.extend(struct.pack("<I", len(raw)))
    buf.extend(raw + b"\x00")

def _dbus_signature(buf, text):
    raw = text.encode("ascii")
    buf.append(len(raw))
    buf.extend(raw + b"\x00")

def _dbus_variant_string(buf, base, text):
    _dbus_signature(buf, "s")
    _dbus_string(buf, base, text)

def dbus_method_call(serial, dest, path, interface, member, body):
    """One little-endian method call. body is (signature, bytes) or None."""
    fields = bytearray()
    base = 16

    def field(code, sig, write):
        _dbus_pad(fields, base, 8)
        fields.append(code)
        _dbus_signature(fields, sig)
        write(fields)

    def string_field(code, text):
        field(code, "s", lambda buf: _dbus_string(buf, base, text))

    def path_field(code, text):
        field(code, "o", lambda buf: _dbus_string(buf, base, text))

    path_field(1, path)
    string_field(2, interface)
    string_field(3, member)
    string_field(6, dest)
    body_sig, body_bytes = body or ("", b"")
    if body_sig:
        field(8, "g", lambda buf: _dbus_signature(buf, body_sig))
    header = bytearray(16)
    message = header + fields
    _dbus_pad(message, 0, 8)
    body_at = len(message)
    message.extend(body_bytes)
    struct.pack_into("<BBBBIII", message, 0, ord("l"), 1, 0, 1, len(body_bytes), serial, len(fields))
    return bytes(message), body_at

def _dbus_read_exact(sock, n, fds):
    buf = bytearray()
    while len(buf) < n:
        data, anc, _flags, _addr = sock.recvmsg(n - len(buf), 512)
        if not data:
            raise RuntimeError("The desktop portal closed the connection")
        buf.extend(data)
        for _level, typ, payload in anc:
            if typ == socket.SCM_RIGHTS:
                for i in range(0, len(payload), 4):
                    fds.append(struct.unpack("i", payload[i : i + 4])[0])
    return bytes(buf)

def dbus_read_message(sock):
    fds = []
    fixed = _dbus_read_exact(sock, 16, fds)
    endian = "<" if fixed[0:1] == b"l" else ">"
    mtype = fixed[1]
    body_len, serial, fields_len = struct.unpack(endian + "III", fixed[4:16])
    fields = _dbus_read_exact(sock, fields_len, fds)
    pad = (-(16 + fields_len)) % 8
    if pad:
        _dbus_read_exact(sock, pad, fds)
    body = _dbus_read_exact(sock, body_len, fds) if body_len else b""
    return {"type": mtype, "serial": serial, "fields": fields, "body": body, "endian": endian, "fds": fds}

def _dbus_take_string(buf, pos, endian, base):
    pos += (-(base + pos)) % 4
    (length,) = struct.unpack_from(endian + "I", buf, pos)
    pos += 4
    text = buf[pos : pos + length].decode("utf-8", "replace")
    return text, pos + length + 1

def dbus_field_map(fields, endian):
    """Header fields keyed by code. Strings and object paths are decoded. Others are left raw."""
    out = {}
    pos = 0
    base = 16
    while pos < len(fields):
        pos += (-(base + pos)) % 8
        if pos >= len(fields):
            break
        code = fields[pos]
        pos += 1
        sig_len = fields[pos]
        pos += 1
        sig = fields[pos : pos + sig_len].decode("ascii", "replace")
        pos += sig_len + 1
        if sig in ("s", "o"):
            text, pos = _dbus_take_string(fields, pos, endian, base)
            out[code] = text
        elif sig == "u":
            pos += (-(base + pos)) % 4
            (value,) = struct.unpack_from(endian + "I", fields, pos)
            out[code] = value
            pos += 4
        elif sig == "g":
            sig_len = fields[pos]
            pos += 1
            out[code] = fields[pos : pos + sig_len].decode("ascii", "replace")
            pos += sig_len + 1
        else:
            break
    return out

def dbus_connect():
    runtime = os.environ.get("XDG_RUNTIME_DIR") or RUNTIME
    addr = os.environ.get("DBUS_SESSION_BUS_ADDRESS") or ""
    path = ""
    if addr.startswith("unix:"):
        for part in addr[5:].split(","):
            if part.startswith("path="):
                path = part[5:]
    if not path:
        path = os.path.join(runtime, "bus")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(path)
    uid = str(os.getuid()).encode("ascii")
    sock.sendall(b"\0AUTH EXTERNAL " + uid.hex().encode("ascii") + b"\r\n")

    def line():
        buf = bytearray()
        while b"\r\n" not in buf:
            chunk = sock.recv(1)
            if not chunk:
                raise RuntimeError("The session bus closed the connection")
            buf.extend(chunk)
            if len(buf) > 256:
                break
        return bytes(buf).split(b"\r\n", 1)[0].decode("ascii", "replace")

    reply = line()
    if not reply.startswith("OK"):
        raise RuntimeError("The session bus refused this screen")
    sock.sendall(b"NEGOTIATE_UNIX_FD\r\n")
    agreed = line()
    if not agreed.startswith("AGREE_UNIX_FD"):
        raise RuntimeError("The session bus can’t hand over the screen connection")
    sock.sendall(b"BEGIN\r\n")
    # The bus ignores every other call until Hello. Serial 1 is that call; later calls start at 2.
    dbus_call(sock, 1, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "Hello", None)
    return sock

def dbus_call(sock, serial, dest, path, interface, member, body=None):
    payload, _at = dbus_method_call(serial, dest, path, interface, member, body)
    sock.sendall(payload)
    while True:
        msg = dbus_read_message(sock)
        fields = dbus_field_map(msg["fields"], msg["endian"])
        if msg["type"] == 2 and fields.get(5) == serial:
            msg["map"] = fields
            return msg
        if msg["type"] == 3 and fields.get(5) == serial:
            raise RuntimeError(fields.get(4) or "The desktop portal refused the request")

def _align_pos(pos, base, align):
    return pos + (-(base + pos)) % align

def _parse_variant(buf, pos, endian, base):
    sig_len = buf[pos]
    pos += 1
    sig = buf[pos : pos + sig_len].decode("ascii", "replace")
    pos += sig_len + 1
    value, pos = _parse_one(buf, pos, sig, endian, base)
    return value, pos

def _parse_one(buf, pos, sig, endian, base):
    if sig == "s" or sig == "o":
        return _dbus_take_string(buf, pos, endian, base)
    if sig == "u" or sig == "h":
        pos = _align_pos(pos, base, 4)
        (value,) = struct.unpack_from(endian + "I", buf, pos)
        return value, pos + 4
    if sig == "i":
        pos = _align_pos(pos, base, 4)
        (value,) = struct.unpack_from(endian + "i", buf, pos)
        return value, pos + 4
    if sig == "b":
        pos = _align_pos(pos, base, 4)
        (value,) = struct.unpack_from(endian + "I", buf, pos)
        return bool(value), pos + 4
    if sig == "d":
        pos = _align_pos(pos, base, 8)
        (value,) = struct.unpack_from(endian + "d", buf, pos)
        return value, pos + 8
    if sig == "y":
        return buf[pos], pos + 1
    if sig == "v":
        return _parse_variant(buf, pos, endian, base)
    if sig.startswith("a"):
        pos = _align_pos(pos, base, 4)
        (length,) = struct.unpack_from(endian + "I", buf, pos)
        pos += 4
        inner = sig[1:]
        pos = _align_pos(pos, base, _array_align(inner))
        end = pos + length
        if inner.startswith("{"):
            inner = inner[1:-1]
            key_sig, val_sig = inner[0], inner[1:]
            out = {}
            while pos < end:
                pos = _align_pos(pos, base, 8)
                if pos >= end:
                    break
                key, pos = _parse_one(buf, pos, key_sig, endian, base)
                val, pos = _parse_one(buf, pos, val_sig, endian, base)
                out[key] = val
            return out, end
        items = []
        while pos < end:
            if inner.startswith("("):
                pos = _align_pos(pos, base, 8)
            item, pos = _parse_one(buf, pos, inner, endian, base)
            items.append(item)
        return items, end
    if sig.startswith("("):
        pos = _align_pos(pos, base, 8)
        inner = sig[1:-1]
        values = []
        types = _split_sig(inner)
        for part in types:
            values.append(None)
            values[-1], pos = _parse_one(buf, pos, part, endian, base)
        return tuple(values), pos
    raise RuntimeError(f"Unsupported portal value {sig}")

def _split_sig(sig):
    parts = []
    i = 0
    while i < len(sig):
        if sig[i] == "a":
            start = i
            i += 1
            if sig[i] == "{":
                depth = 1
                i += 1
                while depth and i < len(sig):
                    depth += 1 if sig[i] == "{" else -1 if sig[i] == "}" else 0
                    i += 1
            elif sig[i] == "(":
                depth = 1
                i += 1
                while depth and i < len(sig):
                    depth += 1 if sig[i] == "(" else -1 if sig[i] == ")" else 0
                    i += 1
            else:
                i += 1
            parts.append(sig[start:i])
        elif sig[i] == "(":
            start = i
            depth = 1
            i += 1
            while depth and i < len(sig):
                depth += 1 if sig[i] == "(" else -1 if sig[i] == ")" else 0
                i += 1
            parts.append(sig[start:i])
        else:
            parts.append(sig[i])
            i += 1
    return parts

def _array_align(inner):
    """Alignment of one array element. The pad before the first one is outside the length."""
    if inner[:1] in ("{", "(", "x", "t", "d"):
        return 8
    if inner[:1] in ("y", "g", "v"):
        return 1
    return 4

def _dict_at(buf, base, pairs):
    """Append a{sv} at buf's end. base is the absolute message offset of buf[0].

    A dict entry aligns to 8. That first pad is outside the array length. Padding between
    entries is inside it. An empty dict still writes the pad so the next value lines up.
    Values are strings or uint32.
    """
    _dbus_pad(buf, base, 4)
    length_at = len(buf)
    buf.extend(struct.pack("<I", 0))
    _dbus_pad(buf, base, 8)
    start = len(buf)
    for key, value in pairs:
        _dbus_pad(buf, base, 8)
        _dbus_string(buf, base, str(key))
        if isinstance(value, int) and not isinstance(value, bool):
            _dbus_signature(buf, "u")
            _dbus_pad(buf, base, 4)
            buf.extend(struct.pack("<I", value & 0xFFFFFFFF))
        else:
            _dbus_variant_string(buf, base, "" if value is None else str(value))
    struct.pack_into("<I", buf, length_at, len(buf) - start)

def _dict_body(pairs):
    """Encode a{sv} as a whole message body. The body starts on an 8-byte boundary."""
    body = bytearray()
    _dict_at(body, 0, pairs)
    return "a{sv}", bytes(body)

def _portal_call_body(session, parent, pairs):
    """object path, an optional parent window, then a{sv}. base 0 matches an 8-aligned body."""
    body = bytearray()
    _dbus_string(body, 0, session)
    if parent is not None:
        _dbus_string(body, 0, parent)
    _dict_at(body, 0, pairs)
    return bytes(body)

def _portal_request(sock, serial, interface, member, body, token):
    msg = dbus_call(sock, serial, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", interface, member, body)
    path, _pos = _parse_one(msg["body"], 0, "o", msg["endian"], 0)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        sock.settimeout(max(0.1, deadline - time.monotonic()))
        event = dbus_read_message(sock)
        fields = dbus_field_map(event["fields"], event["endian"])
        if event["type"] == 4 and fields.get(3) == "Response" and fields.get(1) == path:
            code, pos = _parse_one(event["body"], 0, "u", event["endian"], 0)
            results, _pos = _parse_one(event["body"], pos, "a{sv}", event["endian"], 0)
            if code != 0:
                raise RuntimeError("The desktop didn’t allow sharing its screen")
            return results
    raise RuntimeError("The desktop didn’t answer the screen request")

def open_portal():
    """Ask the Wayland desktop for one monitor. Returns (pipewire node id, fd)."""
    sock = dbus_connect()
    token = "modc" + os.urandom(6).hex()
    session_token = "s" + os.urandom(6).hex()
    options = _dict_body((("handle_token", token), ("session_handle_token", session_token)))
    created = _portal_request(sock, 2, "org.freedesktop.portal.ScreenCast", "CreateSession", options, token)
    session = created.get("session_handle")
    if not isinstance(session, str) or not session.startswith("/"):
        raise RuntimeError("The desktop didn’t start a screen session")
    select = ("oa{sv}", _portal_call_body(session, None, (("types", 1), ("cursor_mode", 1))))
    _portal_request(sock, 3, "org.freedesktop.portal.ScreenCast", "SelectSources", select, token + "b")
    started = _portal_request(
        sock,
        4,
        "org.freedesktop.portal.ScreenCast",
        "Start",
        ("osa{sv}", _portal_call_body(session, "", ())),
        token + "c",
    )
    streams = started.get("streams") or []
    if not streams:
        raise RuntimeError("The desktop didn’t offer a screen")
    node = streams[0][0] if isinstance(streams[0], tuple) else streams[0]
    remote = dbus_call(
        sock,
        5,
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.ScreenCast",
        "OpenPipeWireRemote",
        ("oa{sv}", _portal_call_body(session, None, ())),
    )
    if not remote["fds"]:
        raise RuntimeError("The desktop didn’t hand over the screen connection")
    return int(node), remote["fds"][0], sock

def _put_fd(fd, target):
    """Move a raw descriptor onto target. The old number is closed."""
    if fd == target:
        return target
    os.dup2(fd, target)
    os.close(fd)
    return target

def _socket_off(sock, numbers):
    """Duplicate a socket until its descriptor is not one of numbers. The kernel socket stays."""
    banned = set(numbers)
    while sock is not None and sock.fileno() in banned:
        moved = sock.dup()
        sock.close()
        sock = moved
    return sock

def _place_portal_fds(pw, bus):
    """Put PipeWire on PORTAL_PW_FD. The session bus stays open on some other number."""
    bus = _socket_off(bus, (PORTAL_PW_FD, PORTAL_FRAME_FD))
    pw = _put_fd(pw, PORTAL_PW_FD)
    return pw, bus

def _start_capture(kind, tool):
    if kind == "portal":
        node, pw, bus = open_portal()
        pw, bus = _place_portal_fds(pw, bus)
        frame_r = None
        try:
            frame_r, frame_w = os.pipe()
            _put_fd(frame_w, PORTAL_FRAME_FD)
            proc = subprocess.Popen(
                portal_capture_command(node),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                pass_fds=(PORTAL_PW_FD, PORTAL_FRAME_FD),
            )
        except Exception:
            if frame_r is not None:
                os.close(frame_r)
            raise
        finally:
            for fd in (PORTAL_PW_FD, PORTAL_FRAME_FD):
                try:
                    os.close(fd)
                except OSError:
                    pass
        return proc, bus, os.fdopen(frame_r, "rb")
    cmd = _ffmpeg_command(kind)
    if not cmd or tool != "ffmpeg":
        raise RuntimeError("Screen sharing isn’t installed on this computer.")
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return proc, None, None

def _sock_is_ours(sock):
    root = os.path.realpath(os.path.join(RUNTIME, "omarchy-connector"))
    parent = os.path.realpath(os.path.dirname(sock))
    return parent == root

def _serve_one(conn, pump, first_wait, name=b"desktop"):
    try:
        serve_vnc_client(conn, pump, first_wait=first_wait, name=name)
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass

def serve_desktop(sock_path, kind, tool):
    if kind == "portal":
        allowed = tool == "gst-launch-1.0"
    elif kind in ("macos", "software"):
        allowed = tool == "ffmpeg"
    else:
        allowed = False
    if not allowed:
        raise SystemExit(2)
    if not _sock_is_ours(sock_path):
        raise SystemExit(2)
    os.makedirs(os.path.dirname(sock_path), mode=0o700, exist_ok=True)
    if os.path.exists(sock_path):
        os.unlink(sock_path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(sock_path)
    os.chmod(sock_path, 0o600)
    server.listen(2)
    if kind == "portal":
        server = _socket_off(server, (PORTAL_PW_FD, PORTAL_FRAME_FD))
    pump = FramePump()
    bus = None
    proc = None
    frames = None
    try:
        proc, bus, frames = _start_capture(kind, tool)
        threading.Thread(target=_read_capture, args=(proc, pump, frames), daemon=True).start()

        def when_capture_ends():
            code = proc.wait()
            pump.fail("The screen capture stopped (%s)." % code)

        threading.Thread(target=when_capture_ends, daemon=True).start()
        first_wait = 60 if kind == "portal" else 8
        label = kind.encode("ascii") if kind in ("portal", "macos", "software") else b"desktop"
        while True:
            _frame, dead = pump.latest()
            if dead or proc.poll() is not None:
                if not dead:
                    dead = "The screen capture stopped."
                print("ERROR: %s" % dead, file=sys.stderr)
                raise SystemExit(1)
            server.settimeout(0.5)
            try:
                conn, _addr = server.accept()
            except socket.timeout:
                continue
            except OSError:
                if pump.latest()[1] or proc.poll() is not None:
                    print("ERROR: The screen capture stopped.", file=sys.stderr)
                    raise SystemExit(1)
                raise
            threading.Thread(target=_serve_one, args=(conn, pump, first_wait, label), daemon=True).start()
    except SystemExit:
        raise
    except Exception as exc:
        print("ERROR: %s" % exc, file=sys.stderr)
        raise SystemExit(1)
    finally:
        try:
            server.close()
        except OSError:
            pass
        if bus is not None:
            try:
                bus.close()
            except OSError:
                pass
        if frames is not None:
            try:
                frames.close()
            except OSError:
                pass
        if proc is not None:
            for stream in (proc.stdout, proc.stderr, proc.stdin):
                if stream is None:
                    continue
                try:
                    stream.close()
                except OSError:
                    pass
            try:
                proc.terminate()
            except OSError:
                pass

USAGE = """MODC connector: joins this computer to a My Own Data Center server.

  agent.py                                run the connector (after enrolling)
  agent.py enroll SERVER TOKEN [ABILITIES]
                                          join using a one-time pairing token
  agent.py info                           print machine facts and metrics as JSON
  agent.py -h | --help | help             show this help"""

def enroll(server, token, abilities, dial=""):
    u = urllib.parse.urlsplit(server)
    if u.scheme != "https" or not u.hostname:
        raise SystemExit("The server address must start with https://")
    body = json.dumps({"token": token, "info": info(abilities), "abilities": abilities}).encode()
    try:
        ctx = _ssl_context(CA_FILE)
    except FileNotFoundError:
        raise SystemExit(f"Server certificate not found ({CA_FILE}). Run the install command from your server: in Machines, tap + and choose Add a computer.")
    except OSError as e:
        raise SystemExit(f"Couldn't read server certificate ({CA_FILE}): {e}")
    req = urllib.request.Request(server.rstrip("/") + "/connector/enroll", data=body, headers={"content-type": "application/json"}, method="POST")
    try:
        with _urlopen(req, ctx, 30, dial) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            raise SystemExit(json.load(e).get("error") or f"The server said {e.code}")
        except ValueError:
            raise SystemExit(f"The server said {e.code}")
    except urllib.error.URLError as e:
        raise SystemExit(f"Couldn't reach {server}: {e.reason}")
    except (OSError, ValueError) as e:
        raise SystemExit(f"Couldn't reach {server}: {e}")

LOCAL_FILE = os.path.join(CONFIG_DIR, "local.json")
_local = {"cfg": None, "conn": None, "connected_since": None, "error": ""}
_local_lock = threading.Lock()

def available_abilities(windows=None, mac=None, lxc=None):
    """The abilities this kind of computer can have at all."""
    on = supported_abilities({k: True for k in ABILITY_NAMES}, windows=windows, mac=mac, lxc=lxc)
    return [k for k in ABILITY_NAMES if on.get(k)]

def _save_config(cfg, path=None):
    path = path or CONFIG
    tmp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(cfg, f)
    os.replace(tmp, path)

def local_status():
    with _local_lock:
        cfg = _local["cfg"] or {}
        conn = _local["conn"]
        since = _local["connected_since"]
        error = _local["error"]
    connected = bool(conn is not None and since is not None)
    server = str(cfg.get("server", ""))
    return {
        "version": VERSION,
        "server": server,
        "serverHost": urllib.parse.urlsplit(server).hostname or server,
        "computer": socket.gethostname(),
        "connected": connected and not cfg.get("paused"),
        "since": int(since * 1000) if connected and since else None,
        "paused": bool(cfg.get("paused")),
        "error": "" if connected else error,
        "abilities": {k: bool(supported_abilities(cfg.get("abilities", {})).get(k)) for k in available_abilities()},
    }

def local_set_abilities(changes):
    """Turn this computer's abilities on or off here. The server can only use what's on."""
    if not isinstance(changes, dict):
        raise ValueError("abilities must be an object")
    with _local_lock:
        cfg = _local["cfg"]
        if cfg is None:
            raise RuntimeError("This computer isn’t joined to a server yet")
        allowed = dict(cfg.get("abilities", {}))
        for k, v in changes.items():
            if k in ABILITY_NAMES and isinstance(v, bool):
                allowed[k] = v
        allowed = supported_abilities(allowed)
        turned_on = [k for k in ABILITY_NAMES if allowed.get(k) and not cfg.get("abilities", {}).get(k)]
        cfg["abilities"] = allowed
        _save_config(cfg)
        conn = _local["conn"]
    if conn is not None:
        conn.allowed = allowed
        conn.send({"op": "hello", "info": info(allowed), "abilities": allowed})
        if turned_on:
            def fetch():
                try:
                    sync_connector_files(cfg, allowed)
                except Exception as e:  # noqa: BLE001
                    log("connector files:", e)

            threading.Thread(target=fetch, daemon=True).start()
    return local_status()

def local_set_paused(paused):
    with _local_lock:
        cfg = _local["cfg"]
        if cfg is None:
            raise RuntimeError("This computer isn’t joined to a server yet")
        if paused:
            cfg["paused"] = True
        else:
            cfg.pop("paused", None)
        _save_config(cfg)
        conn = _local["conn"]
    if paused and conn is not None and getattr(conn, "ws", None) is not None:
        try:
            conn.ws.sock.shutdown(socket.SHUT_RDWR)
        except (OSError, AttributeError):
            pass
    return local_status()

class _LocalHandler(http.server.BaseHTTPRequestHandler):
    token = ""

    def log_message(self, *a):  # noqa: D401 - quiet
        pass

    def _reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _allowed(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        if host not in ("127.0.0.1", "localhost") or self.headers.get("Origin"):
            return False
        given = (self.headers.get("Authorization") or "").strip()
        given = given[7:].strip() if given.startswith("Bearer ") else ""
        return bool(self.token) and hmac.compare_digest(given.encode(), self.token.encode())

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 64 * 1024:
            raise ValueError("too large")
        return json.loads(self.rfile.read(n) or b"{}")

    def do_GET(self):  # noqa: N802
        if not self._allowed():
            return self._reply(403, {"error": "forbidden"})
        if self.path == "/v1/status":
            return self._reply(200, local_status())
        return self._reply(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        if not self._allowed():
            return self._reply(403, {"error": "forbidden"})
        try:
            body = self._body()
            if self.path == "/v1/abilities":
                return self._reply(200, local_set_abilities(body.get("abilities")))
            if self.path == "/v1/pause":
                return self._reply(200, local_set_paused(body.get("paused") is True))
            return self._reply(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001
            return self._reply(400, {"error": str(e)[:300]})

def start_local_control(path=None, host="127.0.0.1"):
    """Listen on 127.0.0.1 for the MODC app, and say where (and the token) in local.json."""
    token = base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip("=")
    handler = type("LocalHandler", (_LocalHandler,), {"token": token})
    server = http.server.ThreadingHTTPServer((host, 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    path = path or LOCAL_FILE
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"port": server.server_address[1], "token": token, "pid": os.getpid()}, f)
    os.replace(tmp, path)
    return server

def local_activity(conn=None):
    """Who is using this computer from the server right now: screens shared, terminals open."""
    if conn is None:
        with _local_lock:
            conn = _local["conn"]
    out = {"screen": 0, "terminal": 0}
    if conn is None:
        return out
    for ch in list(getattr(conn, "channels", {}).values()):
        if getattr(ch, "closed", False):
            continue
        if isinstance(ch, (Screen, WinScreen, WinBuiltinScreen)):
            out["screen"] += 1
        elif isinstance(ch, (Shell, ShellChannel)):
            out["terminal"] += 1
    return out

def tray_view(status, activity):
    """What the tray shows: its colour, tooltip, red dot, and menu lines."""
    host = status.get("serverHost") or "your server"
    if status.get("paused"):
        mood, line = "paused", "Paused · %s can’t reach this PC" % host
    elif status.get("connected"):
        mood, line = "connected", "Connected to My Own Data Center · %s" % host
    else:
        mood, line = "offline", "Not connected · trying %s" % host
    using = []
    if activity.get("screen"):
        using.append("seeing this screen")
    if activity.get("terminal"):
        using.append("using a terminal here")
    busy = " and ".join(using)
    tip = line + ("\n%s is %s" % (host, busy) if busy else "")
    return {
        "mood": mood,
        "dot": bool(busy),
        "tip": tip[:127],
        "line": line,
        "busy": ("%s is %s" % (host, busy)) if busy else "",
        "pause": "Resume connection" if status.get("paused") else "Pause connection",
        "server": status.get("server") or "",
    }

def tray_notice(before, after, host):
    """A notice for a change worth knowing about: a screen share or terminal starting or ending."""
    if after.get("screen") and not before.get("screen"):
        return ("Your screen is being shared", "%s is seeing this screen through My Own Data Center." % host)
    if before.get("screen") and not after.get("screen"):
        return ("Screen sharing ended", "%s is no longer seeing this screen." % host)
    if after.get("terminal") and not before.get("terminal"):
        return ("A terminal is open on this PC", "%s opened a terminal here through My Own Data Center." % host)
    return None

_TRAY_COLOURS = {"connected": (0x3D, 0xDC, 0x4A), "paused": (0x9A, 0x9A, 0xA0), "offline": (0xFF, 0x9F, 0x0A)}

def tray_icon_pixels(mood, dot, size=32):
    """The icon as BGRA rows (top row first): a dark rounded tile with three server bars in the
    state's colour, and a red dot in the corner while someone is using this PC."""
    r, g, b = _TRAY_COLOURS.get(mood, _TRAY_COLOURS["offline"])
    px = bytearray(size * size * 4)
    radius = size * 0.22
    bar_left, bar_right = round(size * 0.22), round(size * 0.78)
    bars = [(round(size * y0), round(size * y1)) for (y0, y1) in ((0.20, 0.34), (0.43, 0.57), (0.66, 0.80))]
    dot_c, dot_r = (size * 0.80, size * 0.20), size * 0.19
    for y in range(size):
        for x in range(size):
            cx = min(max(x + 0.5, radius), size - radius)
            cy = min(max(y + 0.5, radius), size - radius)
            if (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 > radius * radius:
                continue
            colour = (0x1C, 0x1C, 0x1E)
            if bar_left <= x < bar_right and any(y0 <= y < y1 for (y0, y1) in bars):
                colour = (r, g, b)
            if dot and (x + 0.5 - dot_c[0]) ** 2 + (y + 0.5 - dot_c[1]) ** 2 <= dot_r * dot_r:
                colour = (0xFF, 0x45, 0x3A)
            i = (y * size + x) * 4
            px[i:i + 4] = bytes((colour[2], colour[1], colour[0], 0xFF))
    return bytes(px)

class WinTray:
    """The icon itself: a hidden window, Shell_NotifyIcon, and a timer that keeps it current."""

    WM_TRAY = 0x8000 + 1

    def __init__(self, status=None, activity=None, set_paused=None, open_url=None):
        self.status = status or local_status
        self.activity = activity or local_activity
        self.set_paused = set_paused or local_set_paused
        self.open_url = open_url
        self.view = None
        self.icon = None
        self.icons = {}
        self.last_activity = {"screen": 0, "terminal": 0}

    def run(self):
        import ctypes.wintypes as wt

        u = ctypes.WinDLL("user32", use_last_error=True)
        g = ctypes.WinDLL("gdi32", use_last_error=True)
        sh = ctypes.WinDLL("shell32", use_last_error=True)
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        self.u, self.g, self.sh = u, g, sh
        LRESULT = ctypes.c_ssize_t
        WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)

        class WNDCLASSEXW(ctypes.Structure):
            _fields_ = [("cbSize", wt.UINT), ("style", wt.UINT), ("lpfnWndProc", WNDPROC), ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                        ("hInstance", wt.HINSTANCE), ("hIcon", wt.HICON), ("hCursor", wt.HICON), ("hbrBackground", wt.HBRUSH),
                        ("lpszMenuName", wt.LPCWSTR), ("lpszClassName", wt.LPCWSTR), ("hIconSm", wt.HICON)]

        class NOTIFYICONDATAW(ctypes.Structure):
            _fields_ = [("cbSize", wt.DWORD), ("hWnd", wt.HWND), ("uID", wt.UINT), ("uFlags", wt.UINT), ("uCallbackMessage", wt.UINT),
                        ("hIcon", wt.HICON), ("szTip", wt.WCHAR * 128), ("dwState", wt.DWORD), ("dwStateMask", wt.DWORD),
                        ("szInfo", wt.WCHAR * 256), ("uVersion", wt.UINT), ("szInfoTitle", wt.WCHAR * 64), ("dwInfoFlags", wt.DWORD),
                        ("guidItem", ctypes.c_ubyte * 16), ("hBalloonIcon", wt.HICON)]

        class ICONINFO(ctypes.Structure):
            _fields_ = [("fIcon", wt.BOOL), ("xHotspot", wt.DWORD), ("yHotspot", wt.DWORD), ("hbmMask", wt.HBITMAP), ("hbmColor", wt.HBITMAP)]

        self.NOTIFYICONDATAW, self.ICONINFO = NOTIFYICONDATAW, ICONINFO
        u.DefWindowProcW.argtypes = (wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
        u.DefWindowProcW.restype = LRESULT
        u.CreateWindowExW.argtypes = (wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID)
        u.CreateWindowExW.restype = wt.HWND
        u.RegisterClassExW.argtypes = (ctypes.POINTER(WNDCLASSEXW),)
        u.RegisterWindowMessageW.argtypes = (wt.LPCWSTR,)
        u.RegisterWindowMessageW.restype = wt.UINT
        u.SetTimer.argtypes = (wt.HWND, ctypes.c_size_t, wt.UINT, ctypes.c_void_p)
        u.CreatePopupMenu.restype = wt.HMENU
        u.AppendMenuW.argtypes = (wt.HMENU, wt.UINT, ctypes.c_size_t, wt.LPCWSTR)
        u.TrackPopupMenu.argtypes = (wt.HMENU, wt.UINT, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, ctypes.c_void_p)
        u.DestroyMenu.argtypes = (wt.HMENU,)
        u.SetForegroundWindow.argtypes = (wt.HWND,)
        u.PostMessageW.argtypes = (wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
        u.GetCursorPos.argtypes = (ctypes.POINTER(wt.POINT),)
        u.CreateIconIndirect.argtypes = (ctypes.POINTER(ICONINFO),)
        u.CreateIconIndirect.restype = wt.HICON
        u.DestroyIcon.argtypes = (wt.HICON,)
        u.GetMessageW.argtypes = (ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT)
        u.TranslateMessage.argtypes = (ctypes.POINTER(wt.MSG),)
        u.DispatchMessageW.argtypes = (ctypes.POINTER(wt.MSG),)
        u.DispatchMessageW.restype = LRESULT
        g.CreateBitmap.argtypes = (ctypes.c_int, ctypes.c_int, wt.UINT, wt.UINT, ctypes.c_void_p)
        g.CreateBitmap.restype = wt.HBITMAP
        g.CreateDIBSection.argtypes = (wt.HDC, ctypes.c_void_p, wt.UINT, ctypes.POINTER(ctypes.c_void_p), wt.HANDLE, wt.DWORD)
        g.CreateDIBSection.restype = wt.HBITMAP
        g.DeleteObject.argtypes = (wt.HGDIOBJ,)
        sh.Shell_NotifyIconW.argtypes = (wt.DWORD, ctypes.POINTER(NOTIFYICONDATAW))
        sh.ShellExecuteW.argtypes = (wt.HWND, wt.LPCWSTR, wt.LPCWSTR, wt.LPCWSTR, wt.LPCWSTR, ctypes.c_int)
        sh.ShellExecuteW.restype = wt.HINSTANCE
        k.GetModuleHandleW.argtypes = (wt.LPCWSTR,)
        k.GetModuleHandleW.restype = wt.HMODULE

        taskbar_created = u.RegisterWindowMessageW("TaskbarCreated")

        def proc(hwnd, msg, wparam, lparam):
            try:
                if msg == self.WM_TRAY:
                    if lparam in (0x0205, 0x0202, 0x007B):
                        self.menu()
                    return 0
                if msg == 0x0113:
                    self.refresh()
                    return 0
                if msg == taskbar_created:
                    self.shown = False
                    self.refresh(force=True)
                    return 0
            except Exception as e:  # noqa: BLE001 - the icon, never the connection
                log("tray:", repr(e)[:200])
            return u.DefWindowProcW(hwnd, msg, wparam, lparam)

        self._proc = WNDPROC(proc)
        inst = k.GetModuleHandleW(None)
        wc = WNDCLASSEXW(cbSize=ctypes.sizeof(WNDCLASSEXW), lpfnWndProc=self._proc, hInstance=inst, lpszClassName="MODCConnectorTray")
        u.RegisterClassExW(ctypes.byref(wc))
        self.hwnd = u.CreateWindowExW(0, "MODCConnectorTray", "My Own Data Center", 0, 0, 0, 0, 0, None, None, inst, None)
        if not self.hwnd:
            raise OSError("no window for the tray icon")
        self.shown = False
        self.refresh(force=True)
        u.SetTimer(self.hwnd, 1, 2000, None)
        msg = wt.MSG()
        while u.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            u.TranslateMessage(ctypes.byref(msg))
            u.DispatchMessageW(ctypes.byref(msg))

    def _hicon(self, mood, dot):
        key = (mood, dot)
        if key in self.icons:
            return self.icons[key]
        import ctypes.wintypes as wt

        size = 32
        header = struct.pack("<IiiHHIIiiII", 40, size, -size, 1, 32, 0, 0, 0, 0, 0, 0)
        info = ctypes.create_string_buffer(header + b"\x00" * 4)
        bits = ctypes.c_void_p()
        colour = self.g.CreateDIBSection(None, info, 0, ctypes.byref(bits), None, 0)
        pixels = tray_icon_pixels(mood, dot, size)
        ctypes.memmove(bits, pixels, len(pixels))
        mask = self.g.CreateBitmap(size, size, 1, 1, None)
        ii = self.ICONINFO(fIcon=True, hbmMask=mask, hbmColor=colour)
        icon = self.u.CreateIconIndirect(ctypes.byref(ii))
        self.g.DeleteObject(colour)
        self.g.DeleteObject(mask)
        self.icons[key] = icon
        return icon

    def _notify(self, op, flags, title="", text=""):
        nid = self.NOTIFYICONDATAW()
        nid.cbSize = ctypes.sizeof(self.NOTIFYICONDATAW)
        nid.hWnd = self.hwnd
        nid.uID = 1
        nid.uFlags = flags
        nid.uCallbackMessage = self.WM_TRAY
        nid.hIcon = self.icon
        nid.szTip = self.view["tip"]
        if title or text:
            nid.uFlags |= 0x10
            nid.szInfoTitle = title[:63]
            nid.szInfo = text[:255]
            nid.dwInfoFlags = 0x1
        return self.sh.Shell_NotifyIconW(op, ctypes.byref(nid))

    def refresh(self, force=False):
        status = self.status()
        activity = self.activity()
        view = tray_view(status, activity)
        notice = tray_notice(self.last_activity, activity, status.get("serverHost") or "Your server")
        self.last_activity = activity
        if not force and view == self.view and not notice:
            return
        self.view = view
        self.icon = self._hicon(view["mood"], view["dot"])
        flags = 0x1 | 0x2 | 0x4
        if not self.shown:
            self.shown = bool(self._notify(0, flags))
        else:
            self._notify(1, flags)
        if notice and self.shown:
            self._notify(1, flags, *notice)

    def menu(self):
        import ctypes.wintypes as wt

        self.refresh()
        v = self.view
        m = self.u.CreatePopupMenu()
        self.u.AppendMenuW(m, 0x1, 0, v["line"])
        if v["busy"]:
            self.u.AppendMenuW(m, 0x1, 0, v["busy"])
        self.u.AppendMenuW(m, 0x800, 0, None)
        self.u.AppendMenuW(m, 0x0 if v["server"] else 0x1, 1, "Open My Own Data Center")
        self.u.AppendMenuW(m, 0x0, 2, v["pause"])
        pt = wt.POINT()
        self.u.GetCursorPos(ctypes.byref(pt))
        self.u.SetForegroundWindow(self.hwnd)
        cmd = self.u.TrackPopupMenu(m, 0x0100 | 0x0002, pt.x, pt.y, 0, self.hwnd, None)
        self.u.PostMessageW(self.hwnd, 0, 0, 0)
        self.u.DestroyMenu(m)
        if cmd == 1 and v["server"]:
            (self.open_url or (lambda url: self.sh.ShellExecuteW(None, "open", url, None, None, 1)))(v["server"])
        elif cmd == 2:
            self.set_paused(v["pause"] == "Pause connection")
            self.refresh(force=True)

def start_windows_tray(cfg):
    """The tray icon on a Windows PC, in its own thread. Off with "tray": false."""
    if not IS_WINDOWS or cfg.get("tray") is False:
        return None

    def run():
        try:
            WinTray().run()
        except Exception as e:  # noqa: BLE001 - the icon is a courtesy; the connector carries on
            log("tray:", repr(e)[:200])

    t = threading.Thread(target=run, name="tray", daemon=True)
    t.start()
    return t

def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if args in (["-h"], ["--help"], ["help"], ["help", "enroll"], ["help", "info"]):
        print(USAGE)
        return
    if args[:1] == ["enroll"]:
        if "-h" in args[1:] or "--help" in args[1:]:
            print(USAGE)
            return
        if len(args) not in (3, 4) or args[1].startswith("-") or (len(args) == 4 and args[3].startswith("-")):
            print("Use: agent.py enroll SERVER TOKEN [ABILITIES]", file=sys.stderr)
            raise SystemExit(2)
        server, token = args[1], args[2]
        abilities = supported_abilities({k: k in args[3].split(",") for k in ABILITY_NAMES} if len(args) > 3 else {})
        dial = _dial_ip(os.environ.get("OMARCHY_SERVER_DIAL", ""))
        r = enroll(server, token, abilities, dial)
        os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)
        cfg = {"server": server, "id": r["id"], "key": r["key"], "abilities": abilities}
        if dial:
            cfg["dial"] = dial
        fd = os.open(CONFIG, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(cfg, f)
        print(r.get("name", ""))
        return
    if args == ["mac-screen-serve"]:
        # One viewing of this Mac's screen, for the connector that started this process (MacBuiltinScreen).
        # Its cleanup has run; leave at once, as a picture thread can be stuck writing to a closed viewing.
        code = mac_screen_serve()
        try:
            sys.stderr.flush()
        except (OSError, ValueError):
            pass
        os._exit(code)
    if args == ["mac-screen-status"]:
        print(json.dumps(mac_screen_status_now()))
        return
    if args == ["mac-python"]:
        # For the installer: how Privacy & Security lists this connector, and the file to add with +.
        name, path = mac_python_place()
        print(name)
        print(path)
        return
    if args == ["mac-screen-ask"]:
        try:
            _MacCG().ask()
        except Exception as e:  # noqa: BLE001
            print(repr(e)[:200], file=sys.stderr)
        return
    if args == ["mac-screen-check"]:
        # The installer asks whether Screen Sharing is ready on this Mac, to show the steps only if not.
        ok, why = mac_screen_status()
        if not ok:
            print(why, file=sys.stderr)
        raise SystemExit(0 if ok else 1)
    if args[:1] == ["info"]:
        if "-h" in args[1:] or "--help" in args[1:]:
            print(USAGE)
            return
        if len(args) != 1:
            print("Use: agent.py info", file=sys.stderr)
            raise SystemExit(2)
        print(json.dumps({"info": info(), "metrics": metrics(package_manager())}, indent=2))
        return
    if args[:1] == ["desktop-serve"]:
        if len(args) != 4:
            raise SystemExit(2)
        serve_desktop(args[1], args[2], args[3])
        return
    if args:
        print(f"Unknown option or command: {args[0]}\nUse: agent.py [enroll SERVER TOKEN [ABILITIES] | info | --help]", file=sys.stderr)
        raise SystemExit(2)
    try:
        with open(CONFIG) as f:
            cfg = json.load(f)
    except (OSError, ValueError):
        sys.exit("Not joined to a server yet. Run the install command from your server: in Machines, tap + and choose Add a computer.")
    if IS_WINDOWS:
        try:
            if not windows_single_copy():
                log("another copy of the connector is already running for this user; this one is leaving (pid %d)" % os.getpid())
                return
        except Exception as e:  # noqa: BLE001
            log("single copy:", e)
    log("starting, version", VERSION, "(pid %d)" % os.getpid())
    if not IS_WINDOWS:
        try:
            restore_apps_after_boot()
        except Exception as e:  # noqa: BLE001
            log("lan apps:", e)
        try:
            restore_containers_after_boot()
        except Exception as e:  # noqa: BLE001
            log("lan containers:", e)
    if IS_WINDOWS:
        threading.Thread(target=windows_end_stray_copies, name="strays", daemon=True).start()
    if IS_MAC and supported_abilities(cfg.get("abilities", {})).get("desktop"):
        # macOS lists the connector under Screen Recording and Accessibility only once it asks.
        threading.Thread(target=mac_screen_ask_once, name="mac-ask", daemon=True).start()
    _backup_password_dir(True)
    signal.signal(signal.SIGTERM, _on_connector_stop)
    with _local_lock:
        _local["cfg"] = cfg
    try:
        start_local_control()
    except Exception as e:  # noqa: BLE001 - the tray app is optional; connecting isn't
        log("local control:", e)
    try:
        start_windows_tray(cfg)
    except Exception as e:  # noqa: BLE001 - the icon is optional; connecting isn't
        log("tray:", e)
    delay = 2
    while True:
        while cfg.get("paused"):
            time.sleep(1)
            delay = 2
        conn = Connection(cfg)
        with _local_lock:
            _local["conn"] = conn
        try:
            conn.run()
        except Exception as e:  # noqa: BLE001
            with _local_lock:
                _local["error"] = str(e)[:200]
            if reconnect_action(e) == "forget":
                log("the server refused this computer's key; it was removed from the server")
                forget()
            else:
                log("connection:", e)
                if IS_WINDOWS and _single_copy and "Replaced" in str(e):
                    windows_end_stray_copies()
        finally:
            with _local_lock:
                _local["conn"] = None
                _local["connected_since"] = None
        if conn.connected_at and time.monotonic() - conn.connected_at > 30:
            delay = 2
        if cfg.get("paused"):
            continue
        time.sleep(delay)
        delay = min(60, delay * 2)

if __name__ == "__main__":
    main()
